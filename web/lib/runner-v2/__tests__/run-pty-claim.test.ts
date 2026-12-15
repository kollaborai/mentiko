/** @jest-environment node */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptAgentAttemptForCompletion, createAgentAttempt, fenceRunAttempts, transitionAgentAttempt } from "@/lib/runner-v2/agent-attempt";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError } from "@/lib/runner-v2/file-claim";
import { RunPtyOwnershipLostError, withOwnedRunPtyMutation } from "@/lib/runner-v2/run-pty-claim";
import { assertRunAgentAttemptCurrent, createRunRecord, StaleRunAgentAttemptError, updateRunJson } from "@/lib/runner-v2/run-state";

it("rechecks an old worker after stop or resume releases the shared claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mentiko-pty-claim-"));
  const path = join(dir, "run.json");
  updateRunJson(path, () => ({ ...createRunRecord({ runId: "run-claim", chainName: "chain", goal: "claim" }), status: "running" }));
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-claim", agentId: "writer" });
  const release = acquireExclusiveFileClaim(join(dir, ".resume-claim"), { waitTimeoutMs: 0 });
  const action = jest.fn(async () => "removed");
  const pending = withOwnedRunPtyMutation({ runJsonPath: path, attemptId: attempt.id }, action);
  updateRunJson(path, (run) => fenceRunAttempts({ ...run!, status: "stopped" }, new Date().toISOString(), { cause: "stop", releaseCapacity: false }));
  release();
  await expect(pending).rejects.toBeInstanceOf(RunPtyOwnershipLostError);
  expect(action).not.toHaveBeenCalled();
});

it("keeps stop and resume out while a PTY mutation is in progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mentiko-pty-claim-"));
  const path = join(dir, "run.json");
  updateRunJson(path, () => ({ ...createRunRecord({ runId: "run-claim", chainName: "chain", goal: "claim" }), status: "running" }));
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-claim", agentId: "writer" });
  let finish!: () => void;
  const mutation = withOwnedRunPtyMutation({ runJsonPath: path, attemptId: attempt.id }, () => new Promise<void>((resolve) => { finish = resolve; }));
  await Promise.resolve();
  expect(() => acquireExclusiveFileClaim(join(dir, ".resume-claim"), { waitTimeoutMs: 0 })).toThrow(ExclusiveFileClaimBusyError);
  finish();
  await mutation;
});

it("revokes a stuck direct worker even after the run becomes running again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mentiko-pty-claim-"));
  const path = join(dir, "run.json");
  updateRunJson(path, () => ({ ...createRunRecord({ runId: "run-claim", chainName: "chain", goal: "claim" }), status: "running" }));
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-claim", agentId: "writer" });
  for (const to of ["lease_acquired", "pty_allocated", "process_spawned", "ready_for_instructions", "stuck"] as const) {
    transitionAgentAttempt({ runJsonPath: path, attemptId: attempt.id, to });
  }
  updateRunJson(path, (run) => fenceRunAttempts(run!, new Date().toISOString(), { cause: "resume", releaseCapacity: true }));
  const action = jest.fn(async () => "removed");
  await expect(withOwnedRunPtyMutation({ runJsonPath: path, attemptId: attempt.id }, action)).rejects.toBeInstanceOf(RunPtyOwnershipLostError);
  expect(action).not.toHaveBeenCalled();
});

it("rejects a fenced completion even before a replacement attempt exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "mentiko-pty-claim-"));
  const path = join(dir, "run.json");
  updateRunJson(path, () => ({ ...createRunRecord({ runId: "run-claim", chainName: "chain", goal: "claim" }), status: "running" }));
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-claim", agentId: "writer" });
  let fenced = updateRunJson(path, (run) => fenceRunAttempts({ ...run!, status: "stopped" }, new Date().toISOString(), { cause: "stop", releaseCapacity: true }));
  const guard = { runId: "run-claim", agentId: "writer", attemptId: attempt.id };
  expect(() => assertRunAgentAttemptCurrent(fenced, guard)).toThrow(StaleRunAgentAttemptError);
  fenced = { ...fenced, status: "running" };
  expect(() => assertRunAgentAttemptCurrent(fenced, guard)).toThrow(StaleRunAgentAttemptError);
  expect(adoptAgentAttemptForCompletion({ runJsonPath: path, runId: "run-claim", agentId: "writer" }).id).toBe(attempt.id);
});
