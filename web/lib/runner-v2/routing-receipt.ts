import { dirname } from "node:path";
import type { AgentAttemptRecord } from "@/lib/runner-v2/agent-attempt";
import { upsertRoutedLaunchJobRecord } from "@/lib/runner-v2/launch-job";
import { routingState } from "@/lib/runner-v2/routing-state";
import { createFanGroupIfAbsent } from "@/lib/runner-v2/fan-group-store";
import type { TypedExecutorPlan } from "@/lib/runner-v2/executor";
import type { CompletionRunnerDecision } from "@/lib/runner-v2/completion-runner";
import type { RunnerEventRecord } from "@/lib/runner-v2/events";
import type { RoutingDecision } from "@/lib/runner-v2/routing";
import { completeFanGroupMember } from "@/lib/runner-v2/fan-group";
import { readFanGroup } from "@/lib/runner-v2/fan-group-store";
import { assertRunAgentAttemptCurrent, updateRunJson, type RunRecord, type RunAgentAttemptGuard } from "@/lib/runner-v2/run-state";
import { agentRelaunchAuthorizations, relaunchAuthorizationAdmits } from "@/lib/runner-v2/relaunch-authorization";

export interface RoutingReceipt {
  runId: string;
  agentId: string;
  attemptId: string;
  occurrenceId: string;
  event: string;
  timestamp: string;
  targetAgentIds: string[];
  decision?: { action: "route" | "fan-group-member"; route?: RoutingDecision; fanGroupId?: string };
  eventRecord?: RunnerEventRecord;
}

/** Only a receipt written after the completion gates can satisfy a prerequisite. */
export function acceptedRoutingReceipts(run: RunRecord): RoutingReceipt[] {
  const state = routingState(run);
  const attempts = new Map((state.attempts || []).map((attempt) => [attempt.id, attempt]));
  return Object.values(state.routingReceipts || {}).filter((receipt) => {
    const attempt = attempts.get(receipt.attemptId);
    return receipt.runId === run.id && attempt?.runId === run.id && attempt.agentId === receipt.agentId
      && Boolean(receipt.occurrenceId && receipt.event) && acceptedAttempt(attempt);
  });
}

function acceptedAttempt(attempt: AgentAttemptRecord): boolean {
  const reasons = new Set(["completed_from_event", "completed_from_declared_event", "completed_from_durable_marker",
    "completed_from_cross_run_event", "completed_from_handoff_artifact"]);
  return (attempt.phase === "completed" || attempt.phase === "released") && reasons.has(attempt.terminalReason || "");
}

/** Commit the accepted outcome and its direct launch intent together. A worker
 * can reclaim the queued job if the completion process exits before dispatch. */
export function persistAcceptedRouting(input: {
  runJsonPath: string;
  guard: RunAgentAttemptGuard;
  plan: TypedExecutorPlan;
  decision: CompletionRunnerDecision;
  chainPath: string;
  stateDir: string;
}): void {
  const { plan, guard } = input;
  const decision = input.decision;
  if (!("event" in decision)) return;
  if (!plan.occurrenceId || !["route", "fan-group-member"].includes(plan.action)) return;
  for (const effect of plan.effects) {
    if (effect.type === "fan-group-create") createFanGroupIfAbsent(input.stateDir, effect.group);
  }
  updateRunJson(input.runJsonPath, (current) => {
    if (!current) throw new Error("missing run for routing receipt");
    assertRunAgentAttemptCurrent(current, guard);
    const state = routingState(current);
    const attempt = state.attempts?.find((a) => a.id === guard.attemptId);
    if (!attempt || !acceptedAttempt(attempt)) throw new Error("routing requires accepted completion evidence");
    const prior = state.routingReceipts?.[guard.attemptId];
    if (prior) {
      if (prior.occurrenceId !== plan.occurrenceId || prior.event !== decision.event.event) {
        throw new Error("conflicting routing receipt for attempt");
      }
      return current;
    }
    let next = current;
    const targets: string[] = [];
    if (plan.action === "route") for (const launch of plan.launches) {
      if (!launch.agentIds?.length) continue;
      const result = upsertRoutedLaunchJobRecord(next, {
        occurrenceId: plan.occurrenceId!, runId: guard.runId, runDir: dirname(input.runJsonPath),
        chainPath: input.chainPath, targetAgentIds: launch.agentIds, environment: launch.env,
      });
      next = result.run;
      targets.push(...launch.agentIds);
    }
    const receipt: RoutingReceipt = {
      runId: guard.runId, agentId: guard.agentId, attemptId: guard.attemptId,
      occurrenceId: plan.occurrenceId!, event: decision.event.event, timestamp: decision.event.timestamp,
      targetAgentIds: [...new Set(targets)],
      ...((decision.action === "route" || decision.action === "fan-group-member") ? {
        decision: { action: decision.action, ...(decision.action === "route" ? { route: decision.route } : {}),
          ...(decision.fanGroup ? { fanGroupId: decision.fanGroup.group.id } : {}) },
        eventRecord: decision.event,
      } : {}),
    };
    return { ...next, runnerV2: { ...routingState(next),
      routingReceipts: { ...state.routingReceipts, [guard.attemptId]: receipt } } };
  });
}

/** Reuse the committed decision after a crash. Recomputing against changed
 * agent states or loop counters could select a different occurrence. */
export function replayRoutingDecision(run: RunRecord, attemptId: string, stateDir: string,
  agent: { id: string; name?: string; emits?: string }): CompletionRunnerDecision | undefined {
  const receipt = acceptedRoutingReceipts(run).find((r) => r.attemptId === attemptId && r.agentId === agent.id);
  if (!receipt?.decision || !receipt.eventRecord) return undefined;
  const { decision, eventRecord: event } = receipt;
  const group = decision.fanGroupId ? readFanGroup(stateDir, decision.fanGroupId) : null;
  if (decision.fanGroupId && !group) throw new Error("accepted fan group is missing");
  const fanGroup = group ? completeFanGroupMember({ group, agentId: agent.id, status: "complete" }) : undefined;
  if (decision.action === "fan-group-member" && fanGroup) return { action: "fan-group-member", event, agent, fanGroup, run };
  if (decision.action === "route" && decision.route) return { action: "route", event, route: decision.route, fanGroup, run };
  throw new Error("invalid accepted routing decision");
}

/** Resume only interrupted work or work backed by a durable admission. */
export function admittedResumeAgents(run: RunRecord): string[] {
  const state = routingState(run);
  const attempts = (state.attempts || []).filter((a) => a.runId === run.id);
  const jobs = Object.values(state.launchJobs || {}).filter((job) => job.runId === run.id);
  const receipts = acceptedRoutingReceipts(run);
  return run.agents.filter((agent) => {
    if (agent.status === "complete") return false;
    if (agent.status === "running" || agent.status === "stopped") return true;
    const latest = [...attempts].reverse().find((a) => a.agentId === agent.id);
    const authorizations = Object.values(agentRelaunchAuthorizations(run, agent.id));
    if (state.initialAdmission?.agentId === agent.id
      && state.initialAdmission.occurrenceId === `initial:${run.id}`
      && (!latest || !latest.launchJobId)) return true;
    if (authorizations.some((authorization) =>
      (!authorization.launchJobId || jobs.some((job) => job.id === authorization.launchJobId
        && job.targets.some((target) => target.agentId === agent.id)))
      && relaunchAuthorizationAdmits({ run, runId: run.id, agentId: agent.id,
        launchJobId: authorization.launchJobId, attempts }))) return true;
    if (latest?.launchJobId) {
      const job = jobs.find((candidate) => candidate.id === latest.launchJobId
        && candidate.targets.some((target) => target.agentId === agent.id));
      if (job && (authorizations.some((a) => a.launchJobId === job.id)
        || receipts.some((r) => r.occurrenceId === job.occurrenceId && r.targetAgentIds.includes(agent.id)))) return true;
    }
    return receipts.some((receipt) => receipt.targetAgentIds.includes(agent.id)
      && jobs.some((job) => job.occurrenceId === receipt.occurrenceId
        && job.targets.some((target) => target.agentId === agent.id)
        && (job.status === "queued" || job.status === "leased" || job.status === "blocked")));
  }).map((agent) => agent.id);
}
