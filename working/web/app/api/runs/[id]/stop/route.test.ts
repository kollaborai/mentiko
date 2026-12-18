/** @jest-environment node */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockRemove = jest.fn();
const mockTerminate = jest.fn();
let mockRunsDir = "";
jest.mock("@/lib/auth/rbac-auth", () => ({ requirePermission: async () => null }));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: async () => "team", getOrgIdFromRequest: async () => "org",
}));
jest.mock("@/lib/auth/run-acl", () => ({ checkRunAccess: async () => ({ ok: true }) }));
jest.mock("@/lib/links/link-run-runtime", () => ({ resolveLinkRunsDir: () => mockRunsDir }));
jest.mock("@/lib/runner-v2/pty-scope", () => ({
  removeRunPtySessions: (...args: unknown[]) => mockRemove(...args),
}));
jest.mock("@/lib/runs/run-process", () => ({ terminateRunProcess: (...args: unknown[]) => mockTerminate(...args) }));
jest.mock("@/lib/system/system-logger", () => ({ writeLog: jest.fn() }));

import { POST } from "./route";
import { createAgentAttempt, transitionAgentAttempt } from "@/lib/runner-v2/agent-attempt";
import { persistRoutedLaunchJob } from "@/lib/runner-v2/launch-job";
import { createRunRecord, readRunJson, updateRunJson } from "@/lib/runner-v2/run-state";

it("fences the launch before cleanup and retains capacity when cleanup fails", async () => {
  mockRunsDir = mkdtempSync(join(tmpdir(), "mentiko-stop-test-"));
  const runDir = join(mockRunsDir, "run-stop");
  mkdirSync(runDir);
  const path = join(runDir, "run.json");
  updateRunJson(path, () => ({
    ...createRunRecord({ runId: "run-stop", chainName: "chain", goal: "stop" }),
    status: "running", agents: [{ id: "writer", name: "Writer", status: "running", session: "writer" }],
  }));
  const job = persistRoutedLaunchJob({ runJsonPath: path, runDir, runId: "run-stop", chainPath: join(runDir, "chain.json"), occurrenceId: "old", targetAgentIds: ["writer"] });
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-stop", agentId: "writer", launchJobId: job.id });
  transitionAgentAttempt({ runJsonPath: path, attemptId: attempt.id, to: "queued" });
  transitionAgentAttempt({ runJsonPath: path, attemptId: attempt.id, to: "lease_acquired" });
  mockRemove.mockImplementation(async () => {
    const run = readRunJson(path);
    expect(run.status).toBe("stopped");
    expect((run.runnerV2 as { launchJobs: Record<string, { status: string }> }).launchJobs[job.id].status).toBe("blocked");
    throw new Error("daemon unavailable");
  });
  const response = await POST(new Request("http://localhost/api/runs/run-stop/stop") as never, { params: Promise.resolve({ id: "run-stop" }) } as never);
  expect(response.status).toBe(200);
  expect((await response.json()).data.ptyCleanupPending).toBe(true);
  expect(mockTerminate).toHaveBeenCalledWith("run-stop");
  expect(mockRemove).toHaveBeenCalledWith("team", "org", expect.objectContaining({ id: "run-stop" }), path);
  const stopped = readRunJson(path).runnerV2 as { attempts: Array<{ phase: string; capacitySlotAcquiredAt?: string; capacitySlotReleasedAt?: string }> };
  expect(stopped.attempts[0]).toMatchObject({ phase: "released", capacitySlotAcquiredAt: expect.any(String) });
  expect(stopped.attempts[0].capacitySlotReleasedAt).toBeUndefined();
});
