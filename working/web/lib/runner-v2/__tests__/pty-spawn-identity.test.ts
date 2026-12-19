import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentAttempt, markAgentPtySpawnPending } from "@/lib/runner-v2/agent-attempt";
import { confirmPtyProcessEvidence, monitorOwnerToken, ownsPtyMonitor } from "@/lib/runner-v2/pty-process-evidence";
import { updateRunJson } from "@/lib/runner-v2/run-state";

it("never adopts a same-name registry entry without the pending spawn's identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "m-spawn-"));
  try {
    const path = join(dir, "run.json");
    updateRunJson(path, () => ({ id: "run-test", chain: "chain", goal: "", started: new Date().toISOString(),
      status: "running", agents: [{ id: "a", name: "A", status: "running", session: "same" }] }));
    const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-test", agentId: "a", leaseId: "same" });
    const token = markAgentPtySpawnPending(path, attempt.id);
    expect(() => confirmPtyProcessEvidence(path, { ...attempt, ptySpawnPendingAt: new Date().toISOString() },
      "same", { name: "same", childPid: 12345 }, true)).toThrow();
    const owned = { ...attempt, ptySpawnToken: token };
    expect(ownsPtyMonitor(owned, { ownerToken: monitorOwnerToken(attempt.id) })).toBe(true);
    expect(ownsPtyMonitor(owned, { ownerToken: "monitor:another-attempt" })).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
