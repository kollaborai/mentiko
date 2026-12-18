import type { RunnerV2AttemptState } from "@/lib/runner-v2/agent-attempt";
import type { RoutedLaunchJob } from "@/lib/runner-v2/launch-job";
import type { RunRecord } from "@/lib/runner-v2/run-state";
import type { RoutingReceipt } from "@/lib/runner-v2/routing-receipt";

export interface InitialAdmission {
  agentId: string;
  occurrenceId: string;
}

export type RoutingState = RunnerV2AttemptState & {
  initialAdmission?: InitialAdmission;
  routingReceipts?: Record<string, RoutingReceipt>;
  launchJobs?: Record<string, RoutedLaunchJob>;
};

export function routingState(run: RunRecord): RoutingState {
  return (run.runnerV2 || {}) as RoutingState;
}

export function withInitialAdmission(run: RunRecord, agentId: string): RunRecord {
  return { ...run, runnerV2: { ...routingState(run), initialAdmission: { agentId, occurrenceId: `initial:${run.id}` } } };
}
