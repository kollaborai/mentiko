import { dirname } from "node:path";
import { canTransition, transitionAttemptRecord, type AgentAttemptRecord, type AgentAttemptTerminalReason } from "@/lib/runner-v2/agent-attempt";
import { persistedEnvironment, upsertRoutedLaunchJobRecord } from "@/lib/runner-v2/launch-job";
import { routingState } from "@/lib/runner-v2/routing-state";
import { createFanGroupIfAbsent } from "@/lib/runner-v2/fan-group-store";
import type { TypedExecutorPlan } from "@/lib/runner-v2/executor";
import type { CompletionRunnerDecision } from "@/lib/runner-v2/completion-runner";
import type { RunnerEventRecord } from "@/lib/runner-v2/events";
import type { RoutingDecision } from "@/lib/runner-v2/routing";
import { decideNextRoute, type RoutingChain } from "@/lib/runner-v2/routing";
import { completeFanGroupMember } from "@/lib/runner-v2/fan-group";
import { completeFanGroupMemberLocked, readFanGroup } from "@/lib/runner-v2/fan-group-store";
import { currentGitRunIntegrationCommitFromRunDir } from "@/lib/runner-v2/workspace-isolation";
import { assertRunAgentAttemptCurrent, readRunJson, updateRunJson, StaleRunAgentAttemptError, type RunRecord, type RunAgentAttemptGuard, type RunMutationObserver } from "@/lib/runner-v2/run-state";
import { agentRelaunchAuthorizations, relaunchAuthorizationAdmits } from "@/lib/runner-v2/relaunch-authorization";

export interface RoutingReceipt {
  runId: string;
  agentId: string;
  attemptId: string;
  occurrenceId: string;
  event: string;
  timestamp: string;
  targetAgentIds: string[];
  decision?: { action: "route" | "fan-group-member" | "loop-complete" | "max-rounds-stop"; route?: RoutingDecision; fanGroupId?: string;
    loopGuard?: Extract<CompletionRunnerDecision, { action: "route" | "loop-complete" | "max-rounds-stop" }>["loopGuard"] };
  eventRecord?: RunnerEventRecord;
  loopVisit?: { visitKey: string; round: number };
  fanGroupOutbox?: { stateDir: string; chainPath: string; environment: Record<string, string>; joinJobId?: string; appliedAt?: string };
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
  sessionName: string;
  onMutation?: RunMutationObserver;
  now?: Date;
  environment?: Record<string, string | undefined>;
}): void {
  const { plan, guard } = input;
  const decision = input.decision;
  if (!("event" in decision)) return;
  if (!plan.occurrenceId) throw new Error("accepted completion requires an occurrence");
  for (const effect of plan.effects) {
    if (effect.type === "fan-group-create") createFanGroupIfAbsent(input.stateDir, effect.group);
  }
  updateRunJson(input.runJsonPath, (current) => {
    if (!current) throw new Error("missing run for routing receipt");
    assertRunAgentAttemptCurrent(current, guard);
    const state = routingState(current);
    const attempt = state.attempts?.find((a) => a.id === guard.attemptId);
    if (!attempt) throw new Error("routing requires an owned attempt");
    const prior = state.routingReceipts?.[guard.attemptId];
    if (prior) {
      if (prior.occurrenceId !== plan.occurrenceId || prior.event !== decision.event.event) {
        throw new Error("conflicting routing receipt for attempt");
      }
      return current;
    }
    const at = (input.now || new Date()).toISOString();
    const evidence = decision.acceptedEvidence || "declared-event";
    const reasons: Record<string, AgentAttemptTerminalReason> = {
      "declared-event": "completed_from_declared_event", "durable-marker": "completed_from_durable_marker",
      "accepted-cross-run-event": "completed_from_cross_run_event", "handoff-artifact": "completed_from_handoff_artifact",
    };
    const reason = reasons[evidence];
    const detail = `completion event '${decision.event.event}' accepted (${evidence})`;
    const completed = attempt.phase === "completed" ? attempt
      : canTransition(attempt.phase, "completed") ? transitionAttemptRecord(attempt, {
        to: "completed", reason, detail: `matched declared completion event ${decision.event.event}`, now: input.now,
      }) : undefined;
    if (!completed || completed.terminalReason !== reason) throw new Error("cannot accept completion for this attempt");
    const cleanup = { ...completed, ptyCleanupPendingAt: completed.ptyCleanupPendingAt || at,
      ptyCleanupSession: completed.ptyCleanupSession || input.sessionName };
    let next: RunRecord = { ...current,
      agents: current.agents.map((agent) => agent.id === guard.agentId
        ? { ...agent, status: "complete", lastMessage: undefined, completed: agent.completed || at,
          statusReason: { actor: "system", reason: detail } } : agent),
      runnerV2: { ...state, attempts: state.attempts.map((a) => a.id === attempt.id ? cleanup : a) },
    };
    if (decision.action === "loop-complete") {
      next = { ...next, status: "completed", completed: at, status_message: undefined,
        statusReason: { actor: "system", reason: `loop guard completed the chain: ${decision.loopGuard.reason} (${decision.loopGuard.visitKey})` } };
    } else if (decision.action === "max-rounds-stop") {
      const message = `max rounds exceeded (${decision.loopGuard.maxRounds})`;
      next = { ...next, status: "stopped", completed: at, status_message: message,
        statusReason: { actor: "system", reason: message } };
    }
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
    const loopVisit = decision.action === "route" && decision.loopGuard?.action === "continue"
      ? { visitKey: decision.loopGuard.visitKey, round: decision.loopGuard.round }
      : decision.action === "max-rounds-stop" ? { visitKey: decision.loopGuard.visitKey, round: decision.loopGuard.round } : undefined;
    const receipt: RoutingReceipt = {
      runId: guard.runId, agentId: guard.agentId, attemptId: guard.attemptId,
      occurrenceId: plan.occurrenceId!, event: decision.event.event, timestamp: decision.event.timestamp,
      targetAgentIds: [...new Set(targets)],
      ...(loopVisit ? { loopVisit } : {}),
      ...((decision.action === "route" || decision.action === "fan-group-member" || decision.action === "loop-complete" || decision.action === "max-rounds-stop") ? {
        decision: { action: decision.action, ...(decision.action === "route" ? { route: decision.route, loopGuard: decision.loopGuard } : {}),
          ...((decision.action === "loop-complete" || decision.action === "max-rounds-stop") ? { loopGuard: decision.loopGuard } : {}),
          ...(("fanGroup" in decision && decision.fanGroup) ? { fanGroupId: decision.fanGroup.group.id } : {}) },
        eventRecord: decision.event,
      } : {}),
      ...(decision.action === "fan-group-member" ? { fanGroupOutbox: {
        stateDir: input.stateDir, chainPath: input.chainPath, environment: persistedEnvironment(input.environment || {}),
      } } : {}),
    };
    return { ...next, runnerV2: { ...routingState(next),
      routingReceipts: { ...state.routingReceipts, [guard.attemptId]: receipt } } };
  }, undefined, input.onMutation);
}

/** The receipt is the outbox. A join job is committed before the group claim
 * is settled, so either side of a crash can safely replay the same occurrence. */
export function reconcileAcceptedFanGroups(path: string): void {
  const run = readRunJson(path);
  for (const receipt of acceptedRoutingReceipts(run)) {
    const outbox = receipt.fanGroupOutbox;
    const groupId = receipt.decision?.fanGroupId;
    if (!outbox || outbox.appliedAt || !groupId) continue;
    const guard = { runId: run.id, agentId: receipt.agentId, attemptId: receipt.attemptId, requireActive: true };
    try { assertRunAgentAttemptCurrent(readRunJson(path), guard); }
    catch (error) { if (error instanceof StaleRunAgentAttemptError) continue; throw error; }
    try {
    completeFanGroupMemberLocked(outbox.stateDir, { groupId, agentId: receipt.agentId, status: "complete" }, (plan) => {
      if (!plan.launch) return;
      updateRunJson(path, (current) => {
        if (!current) throw new Error("missing run for fan-in");
        assertRunAgentAttemptCurrent(current, guard);
        const state = routingState(current);
        const latest = state.routingReceipts?.[receipt.attemptId];
        if (!latest?.fanGroupOutbox) throw new Error("missing fan-in receipt");
        const { run: next, job } = upsertRoutedLaunchJobRecord(current, {
          runId: run.id, runDir: dirname(path), chainPath: plan.group.chainPath || outbox.chainPath,
          occurrenceId: ["fan-group", run.id, groupId, "join"].join(":"),
          targetAgentIds: [plan.launch!.agentId], environment: { ...outbox.environment, ...plan.launch!.env,
            MENTIKO_RUN_ID: run.id, AGENT_FAN_GROUP_ID: groupId },
        });
        return { ...next, runnerV2: { ...routingState(next), routingReceipts: { ...state.routingReceipts,
          [receipt.attemptId]: { ...latest, targetAgentIds: [...new Set([...latest.targetAgentIds, ...job.targets.map((t) => t.agentId)])],
            fanGroupOutbox: { ...latest.fanGroupOutbox, joinJobId: job.id } } } } };
      });
    }, (plan) => ({ workspacePath: plan.group.workspacePath || run.workspacePath,
      workspaceBaseCommit: currentGitRunIntegrationCommitFromRunDir({ runDir: dirname(path), runId: run.id }) }));
    } catch (error) { if (error instanceof StaleRunAgentAttemptError) continue; throw error; }
    updateRunJson(path, (current) => {
      if (!current) throw new Error("missing run for fan-group outbox");
      const state = routingState(current);
      const latest = state.routingReceipts?.[receipt.attemptId];
      if (!latest?.fanGroupOutbox || latest.fanGroupOutbox.appliedAt) return current;
      return { ...current, runnerV2: { ...state, routingReceipts: { ...state.routingReceipts,
        [receipt.attemptId]: { ...latest, fanGroupOutbox: { ...latest.fanGroupOutbox, appliedAt: new Date().toISOString() } } } } };
    });
  }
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
  if (decision.action === "route" && decision.route) return { action: "route", event, route: decision.route, loopGuard: decision.loopGuard, fanGroup, run };
  if (decision.action === "loop-complete" && decision.loopGuard?.action === "complete") return { action: "loop-complete", event, loopGuard: decision.loopGuard, fanGroup, run };
  if (decision.action === "max-rounds-stop" && decision.loopGuard?.action === "stop") return { action: "max-rounds-stop", event, loopGuard: decision.loopGuard, fanGroup, run };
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
        || receipts.some((r) => (r.occurrenceId === job.occurrenceId || r.fanGroupOutbox?.joinJobId === job.id)
          && r.targetAgentIds.includes(agent.id)))) return true;
    }
    return receipts.some((receipt) => receipt.targetAgentIds.includes(agent.id)
      && jobs.some((job) => (job.occurrenceId === receipt.occurrenceId || receipt.fanGroupOutbox?.joinJobId === job.id)
        && job.targets.some((target) => target.agentId === agent.id)
        && (job.status === "queued" || job.status === "leased" || job.status === "blocked")));
  }).map((agent) => agent.id);
}

/** Recover only the reachable failed frontier of a pre-typed run. A legacy
 * completed agent is the available evidence of its declared emission. */
export function legacyFailedResumeAgents(run: RunRecord, chain: RoutingChain): string[] {
  const state = routingState(run);
  const attempts = state.attempts || [];
  const agents = chain.agents.map((a) => ({ ...a, status: run.agents.find((r) => r.id === a.id)?.status }));
  const completed = agents.filter((a) => a.status === "complete" && a.emits);
  const firedEvents = completed.map((a) => a.emits!);
  const reachable = new Set<string>();
  for (const event of firedEvents) {
    const route = decideNextRoute({ ...chain, agents }, event, undefined, { firedEvents });
    if (route.action === "launch") route.agentIds.forEach((id) => reachable.add(id));
  }
  const first = chain.agents[0];
  return run.agents.filter((a) => {
    if (a.status !== "failed" || (!a.session && !a.started) || attempts.some((t) => t.runId === run.id && t.agentId === a.id)) return false;
    const definition = agents.find((entry) => entry.id === a.id);
    if (!definition) return false;
    const initial = definition.triggers?.includes("manual-start") || (first?.id === a.id && !definition.triggers?.length);
    return initial || reachable.has(a.id);
  }).map((a) => a.id);
}
