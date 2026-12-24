import { existsSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  captureRunnerEventAcceptedTrigger,
  consumeRunnerEvents,
  eventIsStrictlyOwned,
  scanRunnerEventFiles,
} from "@/lib/runner-v2/event-lifecycle";

/**
 * Agent summaries and completion events are keyed by agent, not by attempt. An
 * attempt the quality gate rejected leaves both behind, and the next attempt's
 * monitor would complete it with that old event and fail it on that old
 * verdict before the agent did any work.
 *
 * Called while a new attempt starts, before its session exists: everything
 * older than the attempt is moved aside. Summaries are renamed (kept as
 * evidence, out of the `*-summary.json` listing) and events are archived.
 */
export function retirePriorAttemptHandoff(input: {
  artifactsDir: string;
  eventsDir: string;
  runId: string;
  agentId: string;
  attemptId: string;
  attemptCreatedAt: string;
  sessionName?: string;
  allAgentIds?: string[];
}): void {
  const startedMs = Date.parse(input.attemptCreatedAt);
  if (!Number.isFinite(startedMs)) return;

  const label = input.attemptId.replace(/[^A-Za-z0-9._-]+/g, "-");
  for (const extension of ["json", "md"]) {
    const path = join(input.artifactsDir, `${input.agentId}-summary.${extension}`);
    if (existsSync(path) && statSync(path).mtimeMs < startedMs) {
      renameSync(path, join(input.artifactsDir, `${input.agentId}-summary.before-${label}.${extension}`));
    }
  }

  const owner = {
    runId: input.runId,
    source: input.agentId,
    sessionName: input.sessionName,
    allAgentIds: input.allAgentIds,
  };
  const leftover = scanRunnerEventFiles(input.eventsDir).valid.find(({ event }) => (
    !event.processed
    && eventIsStrictlyOwned(event, owner)
    && Date.parse(event.timestamp) < startedMs
  ));
  if (!leftover) return;
  // archives this agent's other leftovers in the same transaction
  consumeRunnerEvents({
    eventsDir: input.eventsDir,
    ...owner,
    triggered: leftover.path,
    acceptedTrigger: captureRunnerEventAcceptedTrigger({ eventsDir: input.eventsDir, file: leftover.path }),
  });
}
