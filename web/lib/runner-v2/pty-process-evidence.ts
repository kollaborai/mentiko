import { recordAgentAttemptProcess, type AgentAttemptRecord } from "@/lib/runner-v2/agent-attempt";

/** Older daemons could return the bridge PID before the PTY child was ready.
 * Upgrade evidence from the owning registry before removal. Never associate a
 * reused session with an older attempt. */
export function confirmPtyProcessEvidence(path: string, attempt: AgentAttemptRecord, session: string,
  registry: { name: string; childPid?: unknown; bridgePid?: unknown } | undefined, ownsSession: boolean): AgentAttemptRecord {
  if (attempt.processEvidence?.processSessionIdVerified) {
    if (ownsSession && registry && registry.childPid !== attempt.processEvidence.processPid) {
      throw new Error(`PTY session identity changed or is unavailable for ${attempt.id}`);
    }
    return attempt;
  }
  const childPid = registry?.childPid;
  if (ownsSession && typeof childPid === "number" && Number.isSafeInteger(childPid) && childPid > 0) {
    const previousPid = attempt.processEvidence?.processPid;
    if (previousPid !== undefined && previousPid !== childPid && previousPid !== registry?.bridgePid) {
      throw new Error(`PTY session identity changed for ${attempt.id}`);
    }
    return recordAgentAttemptProcess({ runJsonPath: path, attemptId: attempt.id, processPid: childPid,
      ptySessionId: session, processSessionIdVerified: true });
  }
  if (attempt.processEvidence?.processPid !== undefined) {
    throw new Error(`PTY session leader identity is unverified for ${attempt.id}`);
  }
  const allocated = new Set(["pty_allocated", "process_spawned", "ready_for_instructions", "instructions_submitted", "completed", "completion_failed", "stuck"]);
  const mayHaveSpawned = Boolean(attempt.capacitySlotAcquiredAt && !attempt.capacitySlotReleasedAt
    && (allocated.has(attempt.phase) || attempt.transitions.some((transition) => allocated.has(transition.to))
      || attempt.processEvidence?.ptySessionId));
  if ((ownsSession && registry) || attempt.ptySpawnPendingAt || mayHaveSpawned) {
    throw new Error(`PTY allocation identity is unverified for ${attempt.id}`);
  }
  return attempt;
}
