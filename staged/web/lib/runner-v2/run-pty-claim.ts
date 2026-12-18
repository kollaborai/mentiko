import { dirname, join } from "node:path";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError } from "@/lib/runner-v2/file-claim";
import { isTerminalAgentAttemptPhase, readRunnerV2AttemptState } from "@/lib/runner-v2/agent-attempt";
import { readRunJson } from "@/lib/runner-v2/run-state";
import { routedLaunchJobLeaseOwned } from "@/lib/runner-v2/launch-job";

export class RunPtyOwnershipLostError extends Error {}

/** Stop and resume hold .resume-claim while fencing and removing sessions.
 * Serialize every bootstrap PTY mutation with that same claim, then recheck
 * ownership inside it. An old worker can never remove or send to a new PTY. */
type RunPtyOwner = {
  runJsonPath: string; attemptId: string; launchJobId?: string; launchOwnerId?: string;
};

async function acquireRunPtyClaim(input: RunPtyOwner): Promise<() => void> {
  const path = join(dirname(input.runJsonPath), ".resume-claim");
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      return acquireExclusiveFileClaim(path, { waitTimeoutMs: 0 });
    } catch (error) {
      if (!(error instanceof ExclusiveFileClaimBusyError) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function assertRunPtyOwner(input: RunPtyOwner): void {
  const run = readRunJson(input.runJsonPath);
  const attempts = readRunnerV2AttemptState(input.runJsonPath).attempts;
  const attempt = attempts.find((a) => a.id === input.attemptId && a.runId === run.id);
  const latest = attempt && [...attempts].reverse().find((a) => a.runId === run.id && a.agentId === attempt.agentId);
  if (!attempt || latest?.id !== attempt.id || (isTerminalAgentAttemptPhase(attempt.phase) && attempt.phase !== "stuck")
    || ["stopped", "failed", "blocked", "completed", "cancelled"].includes(run.status)
    || ((input.launchJobId || input.launchOwnerId) && (!input.launchJobId || !input.launchOwnerId
      || !routedLaunchJobLeaseOwned({ runJsonPath: input.runJsonPath, jobId: input.launchJobId, ownerId: input.launchOwnerId })))) {
    throw new RunPtyOwnershipLostError(`PTY ownership lost for ${input.attemptId}`);
  }
}

/** Share the claim within one bootstrap while an RPC remains in flight. A
 * timed-out composer probe can proceed to start its monitor, while stop and
 * resume still wait for the outstanding mutation to settle. */
export function createOwnedRunPtyMutation(input: RunPtyOwner) {
  let claim: Promise<() => void> | undefined;
  let users = 0;
  return async <T>(action: () => Promise<T>): Promise<T> => {
    users += 1;
    claim ||= acquireRunPtyClaim(input);
    try {
      await claim;
      assertRunPtyOwner(input);
      return await action();
    } finally {
      users -= 1;
      if (users === 0) {
        const held = claim;
        claim = undefined;
        if (held) await held.then((release) => release(), () => undefined);
      }
    }
  };
}

export function withOwnedRunPtyMutation<T>(input: RunPtyOwner, action: () => Promise<T>): Promise<T> {
  return createOwnedRunPtyMutation(input)(action);
}
