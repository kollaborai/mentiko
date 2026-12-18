import { dirname, join } from "node:path";
import { sendDaemonCommand } from "@/lib/pty/daemon-command";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError } from "@/lib/runner-v2/file-claim";
import { type AgentAttemptRecord, readRunnerV2AttemptState } from "@/lib/runner-v2/agent-attempt";
import { attemptPtySocket, listPtySocket } from "@/lib/runner-v2/pty-scope";
import { updateRunJson, readRunJson, type RunMutationObserver } from "@/lib/runner-v2/run-state";
import { routingState } from "@/lib/runner-v2/routing-state";
import { confirmPtyProcessEvidence, ownsPtyMonitor } from "@/lib/runner-v2/pty-process-evidence";

export function markPtyCleanupPending(path: string, runId: string, attemptId: string, session: string,
  now = new Date(), onMutation?: RunMutationObserver): void {
  updateRunJson(path, (run) => {
    if (!run || run.id !== runId) throw new Error("PTY cleanup run identity mismatch");
    const state = routingState(run);
    if (!state.attempts?.some((a) => a.id === attemptId && a.runId === runId)) return run;
    return { ...run, runnerV2: { ...state, attempts: state.attempts.map((a) => a.id === attemptId
      ? { ...a, ptyCleanupPendingAt: a.ptyCleanupPendingAt || now.toISOString(), ptyCleanupSession: a.ptyCleanupSession || session } : a) } };
  }, undefined, onMutation);
}

export function finishPtyCleanup(path: string, attemptId: string, now = new Date()): number {
  let released = 0;
  updateRunJson(path, (run) => {
    if (!run) throw new Error("missing run for PTY cleanup");
    const state = routingState(run);
    const attempts = (state.attempts || []).map((a) => {
      if (a.id !== attemptId) return a;
      const { ptyCleanupPendingAt: _pending, ptyCleanupSession: _session, ...rest } = a;
      if (a.capacitySlotAcquiredAt && !a.capacitySlotReleasedAt) {
        released += 1;
        return { ...rest, capacitySlotReleasedAt: now.toISOString(), updatedAt: now.toISOString() };
      }
      return rest;
    });
    return { ...run, runnerV2: { ...state, attempts } };
  });
  return released;
}

/** A reused name belongs to the newer attempt even if it has already completed. */
export function newerPtyOwner(attempts: AgentAttemptRecord[], attempt: AgentAttemptRecord, session: string,
  socketFor: (a: AgentAttemptRecord) => string): boolean {
  const index = attempts.findIndex((a) => a.id === attempt.id);
  const socket = socketFor(attempt);
  return attempts.slice(index + 1).some((a) => a.runId === attempt.runId
    && (a.leaseId === session || a.processEvidence?.ptySessionId === session || a.ptyCleanupSession === session)
    && socketFor(a) === socket);
}

/** Reconcile one exact attempt under the same claim as stop, resume and bootstrap. */
export async function reconcileAttemptPtyCleanup(input: {
  path: string; attemptId: string; namespaceId: string; orgId: string;
  quiescent: (pid: number) => boolean; now: Date;
  transport?: { list(): Promise<Array<{ name: string; alive: boolean; childPid?: number | null; ownerToken?: string | null }>>; remove(name: string): Promise<void> };
}): Promise<number> {
  // Completion holds this claim while applying its accepted handoff. Avoid
  // cleaning its PTY until that transaction has settled or the process exits.
  let releaseCompletion: () => void;
  try {
    releaseCompletion = acquireExclusiveFileClaim(join(dirname(input.path), ".completion-route-claim"), { waitTimeoutMs: 0 });
  } catch (error) {
    if (error instanceof ExclusiveFileClaimBusyError) return 0;
    throw error;
  }
  let release: () => void;
  try {
    release = acquireExclusiveFileClaim(join(dirname(input.path), ".resume-claim"), { waitTimeoutMs: 0 });
  } catch (error) {
    releaseCompletion();
    if (error instanceof ExclusiveFileClaimBusyError) return 0;
    throw error;
  }
  try {
    const run = readRunJson(input.path);
    const attempts = readRunnerV2AttemptState(input.path).attempts;
    const attempt = attempts.find((a) => a.id === input.attemptId && a.runId === run.id);
    if (!attempt) return 0;
    const socketFor = (a: AgentAttemptRecord) => attemptPtySocket(input.namespaceId, input.orgId, run, a);
    const socket = socketFor(attempt);
    const session = attempt.ptyCleanupSession || attempt.processEvidence?.ptySessionId || attempt.leaseId;
    const list = () => input.transport ? input.transport.list() : listPtySocket(socket);
    const sessions = await list();
    const confirmed = confirmPtyProcessEvidence(input.path, attempt, session || "", sessions.find((s) => s.name === session),
      Boolean(session && !newerPtyOwner(attempts, attempt, session, socketFor)));
    if (attempt.ptyCleanupPendingAt && session && !newerPtyOwner(attempts, attempt, session, socketFor)) {
      const monitorName = `monitor-${session}`;
      const monitor = sessions.find((s) => s.name === monitorName) as { ownerToken?: unknown } | undefined;
      for (const name of [...(ownsPtyMonitor(attempt, monitor) ? [monitorName] : []), session]) {
        if (!sessions.some((s) => s.name === name)) continue;
        if (name === "all" || name.endsWith("*")) throw new Error("invalid PTY cleanup session");
        if (input.transport) await input.transport.remove(name);
        else {
          const removed = await sendDaemonCommand({ cmd: "remove", name }, socket);
          if (!removed.ok || !Array.isArray(removed.removed) || !removed.removed.includes(name)) {
            throw new Error(`cannot remove PTY session ${name}`);
          }
        }
      }
      const after = await list();
      if (after.some((s) => s.name === session || (s.name === monitorName && ownsPtyMonitor(attempt, s)))) return 0;
    } else if (session && !newerPtyOwner(attempts, attempt, session, socketFor)
      && sessions.some((s) => s.name === session)) return 0;
    const pid = confirmed.processEvidence?.processPid;
    if (pid !== undefined && !input.quiescent(pid)) return 0;
    return finishPtyCleanup(input.path, attempt.id, input.now);
  } finally { release(); releaseCompletion(); }
}
