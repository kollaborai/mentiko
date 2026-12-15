import {
  getDecision,
  updateDecision,
  withDecisionResolutionLock,
} from "@/lib/decisions/decision-storage";
import { TaskDependencyCycleError, selectFollowUpTaskIds, taskAddDep, taskCreate, taskGet, taskUpdateIfUnchanged } from "@/lib/tasks/task-store";
import { isTaskWorkMode } from "@/lib/tasks/work-mode";
import { applyLifecycleEvent, type LifecycleEffectDeps } from "@/lib/orchestration/task-lifecycle-service";
import { hydrateLifecycleState } from "@/lib/orchestration/task-lifecycle-hydrate";
import type { TaskLifecycleState } from "@/lib/orchestration/task-lifecycle-types";
import type { TaskRecord } from "@/lib/tasks/task-store-types";
import type {
  Decision,
  DecisionActorIdentity,
  DecisionResolutionChannel,
  ExecutionPlan,
  Option,
  TailoredOption,
} from "@/lib/decisions/decision-types";
import { BadRequest, NotFound } from "@/lib/api-errors";
import { triggerAutoRunScan } from "@/lib/runs/auto-run-service";
import {
  validateExecutionPlan,
  type VerifiableExecutionPlan,
} from "@/lib/decisions/decision-plan-contract";
import { releaseDecisionGateMetadata } from "@/lib/tasks/decision-gate-release";

type ResolvedDecisionOption = Pick<
  Option | TailoredOption,
  "id" | "letter" | "name" | "description" | "effort" | "risk"
> & {
  pros?: string[];
  cons?: string[];
};

export interface ResolveDecisionToTasksInput {
  namespaceId: string;
  orgId: string;
  decisionId: string;
  selectedOptionId: string;
  notes?: string;
  workspaceId?: string;
  workspacePath?: string;
  actor: DecisionActorIdentity;
  channel: DecisionResolutionChannel;
}

export interface ResolveDecisionToTasksResult {
  decision: Decision;
  taskId: string;
  taskIds: string[];
}

function priorityToNumber(priority?: string): number {
  if (!priority) return 2;
  const match = priority.match(/p(\d)/i);
  return match ? parseInt(match[1], 10) : 2;
}

function findDecisionOption(
  decision: Decision,
  selectedOptionId: string,
): ResolvedDecisionOption | undefined {
  return (
    decision.options.find((option) => option.id === selectedOptionId) ??
    decision.guidedFlow?.round2.tailoredOptions.find(
      (option) => option.id === selectedOptionId,
    )
  );
}

function buildDescriptionParts(
  decision: Decision,
  option: ResolvedDecisionOption,
): string[] {
  const descriptionParts: string[] = [];
  if (decision.context) {
    descriptionParts.push(`Problem: ${decision.context.problem}`);
    if (decision.context.whyProblem) {
      descriptionParts.push(`Impact: ${decision.context.whyProblem}`);
    }
  }
  descriptionParts.push(`\nApproach: ${option.name}`);
  descriptionParts.push(option.description);
  return descriptionParts;
}

function buildNotesParts(
  decision: Decision,
  selectedOptionId: string,
): string[] {
  const notesParts: string[] = [];
  if (decision.context) {
    if (decision.context.currentState) {
      notesParts.push(`Current state: ${decision.context.currentState}`);
    }
    if (decision.context.affectedAreas?.length) {
      notesParts.push(
        `\nAffected areas:\n${decision.context.affectedAreas.map((area) => `- ${area}`).join("\n")}`,
      );
    }
    if (decision.context.constraints?.length) {
      notesParts.push(
        `\nConstraints:\n${decision.context.constraints.map((constraint) => `- ${constraint}`).join("\n")}`,
      );
    }
    if (decision.context.references?.length) {
      notesParts.push(
        `\nReferences:\n${decision.context.references.map((ref) => `- ${ref}`).join("\n")}`,
      );
    }
  }

  const otherOptions = decision.options.filter((option) => option.id !== selectedOptionId);
  if (otherOptions.length) {
    notesParts.push(
      `\nAlternatives considered:\n${otherOptions.map((option) => `- ${option.letter}. ${option.name}: ${option.description}`).join("\n")}`,
    );
  }
  if (decision.recommendation) {
    notesParts.push(
      `\nAI recommendation: ${decision.recommendation.rationale} (confidence: ${decision.recommendation.confidence})`,
    );
  }

  return notesParts;
}

function resolveEpicAncestor(
  orgId: string,
  parentTask: TaskRecord,
  namespaceId: string,
): string {
  // Walk up the parent chain to the nearest ancestor whose type is "epic".
  // Returns the parent task's own id if it is already an epic or has no epic
  // ancestor (preserving prior behavior). Bounded to guard against cycles.
  let current: TaskRecord | null | undefined = parentTask;
  for (let hops = 0; current && hops < 16; hops++) {
    if (current.issue_type === "epic") return current.id;
    if (!current.parent_id) break;
    current = taskGet(orgId, current.parent_id, namespaceId);
  }
  return parentTask.id;
}

function taskMetadata(task: TaskRecord | undefined | null): Record<string, unknown> {
  return task?.metadata && typeof task.metadata === "object" && !Array.isArray(task.metadata)
    ? { ...task.metadata as Record<string, unknown> }
    : {};
}

function lifecycleMetadata(state: TaskLifecycleState, current: Record<string, unknown>): Record<string, unknown> {
  return {
    ...current,
    lifecycle_phase: state.phase,
    execution_retries: state.executionRetryCount,
    gated_run_fingerprints: state.gatedFingerprints,
    summarized_run_fingerprints: state.summarizedFingerprints,
    followup_task_ids: state.followUpTaskIds,
    decision_subtask_id: state.decisionTaskId,
    last_run_decision_required: state.phase === "followup_blocked" || state.phase === "decision_blocked",
  };
}

async function applyResolutionLifecycle(input: {
  namespaceId: string;
  orgId: string;
  parentTask: TaskRecord;
  decisionTaskId: string;
  followUpTaskIds: string[];
  workspaceId?: string;
  workspacePath?: string;
}): Promise<void> {
  const { namespaceId, orgId, parentTask, decisionTaskId, workspaceId, workspacePath } = input;
  // Issue #113: decide which follow-ups the parent can actually wait on
  // BEFORE the reducer runs. Waiting on the parent itself, or on a task that
  // already (transitively) depends on the parent, can never complete — the
  // reducer would persist those ids into followup_task_ids /
  // blocked_by_task_ids and deadlock the lifecycle. If nothing valid remains,
  // the reducer's empty-list branch resumes the parent instead.
  const validFollowUpTaskIds = selectFollowUpTaskIds({
    orgId,
    parentTaskId: parentTask.id,
    candidates: input.followUpTaskIds,
    namespaceId,
  });
  // Issue #113 P1: insert each edge FIRST and keep only the ids whose edge
  // was actually accepted. Another writer can land the reverse edge (follow-up
  // -> parent) after selection and before this insert; taskAddDep then rejects
  // ours, and persisting that id would park the parent behind a follow-up that
  // can never complete. The lifecycle state below is computed from the
  // ACCEPTED edges only, so followup_task_ids / blocked_by_task_ids always
  // match the persisted dependency graph.
  const acceptedFollowUpTaskIds: string[] = [];
  for (const followUpTaskId of validFollowUpTaskIds) {
    try {
      taskAddDep(orgId, parentTask.id, followUpTaskId, namespaceId, workspaceId);
      acceptedFollowUpTaskIds.push(followUpTaskId);
    } catch (error) {
      if (error instanceof TaskDependencyCycleError) {
        console.warn(
          `[decision-resolution] dropped follow-up ${followUpTaskId}: edge ${parentTask.id} -> ${followUpTaskId} was rejected (${error.message})`,
        );
        continue;
      }
      throw error;
    }
  }
  const deps: LifecycleEffectDeps = {
    startOutcomeSummary: async () => undefined,
    createDecisionGate: async () => undefined,
    blockOnDecision: () => undefined,
    // Edges were already inserted above; the reducer effect is informational
    // here and must not insert (and fail) a second time.
    createFollowupDependencies: () => undefined,
    resumeOriginalTask: () => undefined,
    closeTask: () => undefined,
    clearDecisionGate: () => undefined,
    // Surgical dependents-only nudge: when a decision resolves and its parent task
    // resumes (or follow-ups complete), scan ONLY the parent's direct dependents,
    // fire-and-forget. Storm-safe (terminal rule) and O(dependents).
    scanUnblockedAutoRunTasks: () => { void triggerAutoRunScan(namespaceId, orgId, parentTask.id); },
    retryExecution: async () => undefined,
  };
  const transition = await applyLifecycleEvent({
    state: hydrateLifecycleState(parentTask.id, parentTask.metadata),
    event: {
      type: "decision.resolved",
      taskId: parentTask.id,
      decisionTaskId,
      followUpTaskIds: acceptedFollowUpTaskIds,
    },
    context: {
      request: {} as Request,
      namespaceId,
      orgId,
      workspaceId,
      workspacePath,
    },
    deps,
  });
  const status = transition.state.phase === "followup_blocked" ? "blocked" : "open";
  const current = taskMetadata(parentTask);
  const resolved = lifecycleMetadata(transition.state, current);

  // W3: the task is resuming, so the finished run's bookkeeping is spent.
  // Clearing the gate flag alone is not durable — the reconciler's provenance
  // repair re-applies the audited "decision" verdict and re-raises it. Release
  // the scope, the run pointers, and the gate together, and record WHICH run's
  // gate is spent so the repair knows not to re-apply it.
  const retiredRunId = typeof current.last_run_id === "string" && current.last_run_id
    ? current.last_run_id
    : typeof current.completion_audit_run_id === "string" ? current.completion_audit_run_id : "";
  const metadata = transition.state.phase === "resuming" && retiredRunId
    ? releaseDecisionGateMetadata(resolved, { taskId: parentTask.id, sourceRunId: retiredRunId })
    : resolved;

  if (parentTask.revision === undefined) throw new Error(`decision resolution task ${parentTask.id} has no revision`);
  const write = taskUpdateIfUnchanged(orgId, parentTask.id, parentTask.revision, { status, metadata }, namespaceId);
  if (!write.ok) throw new Error(`decision resolution task ${parentTask.id} write ${write.reason}`);
}

export async function resolveDecisionToTasks(input: ResolveDecisionToTasksInput): Promise<ResolveDecisionToTasksResult> {
  return withDecisionResolutionLock(
    input.namespaceId,
    input.orgId,
    input.decisionId,
    input.workspacePath,
    () => resolveDecisionToTasksUnlocked(input),
  );
}

async function resolveDecisionToTasksUnlocked({
  namespaceId,
  orgId,
  decisionId,
  selectedOptionId,
  notes,
  workspaceId,
  workspacePath,
  actor,
  channel,
}: ResolveDecisionToTasksInput): Promise<ResolveDecisionToTasksResult> {
  if (!actor.user_id.trim()) {
    throw new BadRequest("Session user required to resolve decision");
  }

  const decision = getDecision(namespaceId, orgId, decisionId, workspacePath);
  const resolvedWorkspacePath = workspacePath ?? decision?.workspacePath;
  const taskWorkspaceId = workspaceId ?? resolvedWorkspacePath;

  if (!decision) {
    throw new NotFound("Decision", decisionId);
  }

  // A browser can retry after a successful approval (for example when the
  // plan-import response and the click response cross in flight). Return the
  // persisted resolution instead of creating a second task tree.
  if (decision.status === "approved" || decision.status === "in_progress" || decision.status === "done") {
    const resolution = decision.resolution;
    if (resolution?.selectedOptionId === selectedOptionId && resolution.taskId) {
      return {
        decision,
        taskId: resolution.taskId,
        taskIds: resolution.taskIds?.length ? resolution.taskIds : [resolution.taskId],
      };
    }
    throw new BadRequest(`Cannot resolve decision in status: ${decision.status}`);
  }

  if (decision.status !== "pending" && decision.status !== "briefed") {
    throw new BadRequest(`Cannot resolve decision in status: ${decision.status}`);
  }

  const option = findDecisionOption(decision, selectedOptionId);
  if (!option) {
    throw new NotFound("Option", selectedOptionId);
  }

  const descriptionParts = buildDescriptionParts(decision, option);
  const notesParts = buildNotesParts(decision, selectedOptionId);
  const storedPlan = decision.guidedFlow?.round3?.plan as ExecutionPlan | undefined;
  let plan: VerifiableExecutionPlan | undefined;
  if (storedPlan) {
    const planValidation = validateExecutionPlan(storedPlan);
    if (!planValidation.valid) throw new BadRequest(planValidation.error);
    plan = planValidation.plan;
  }
  const decisionTaskId = decision.taskId;
  const existingParentTaskId = decision.parentTaskId;
  const parentTask = existingParentTaskId
    ? taskGet(orgId, existingParentTaskId, namespaceId)
    : undefined;
  if (existingParentTaskId) {
    if (!parentTask) {
      throw new BadRequest("Decision parent task not found", {
        decisionId,
        parentTaskId: existingParentTaskId,
      });
    }
    if (taskWorkspaceId && parentTask.workspace_id !== taskWorkspaceId) {
      throw new BadRequest("Decision parent task belongs to another workspace", {
        decisionId,
        parentTaskId: existingParentTaskId,
        parentWorkspaceId: parentTask.workspace_id,
        decisionWorkspaceId: taskWorkspaceId,
      });
    }
  }

  // The decision sits under whatever triggered it (often a feature), but the
  // implementation tasks it generates should land under that trigger's EPIC,
  // not nested under a leaf. Walk up to the nearest epic ancestor; if the parent
  // is already an epic — or has no epic ancestor — this resolves to itself.
  const resolutionParentId = parentTask
    ? resolveEpicAncestor(orgId, parentTask, namespaceId)
    : existingParentTaskId;

  let epicId: string;
  const allTaskIds: string[] = [];
  const followUpTaskIds: string[] = [];
  if (decisionTaskId) {
    allTaskIds.push(decisionTaskId);
  }

  if (plan && existingParentTaskId) {
    epicId = resolutionParentId as string;
    const taskIdMap: Record<string, string> = {};
    for (const [index, planTask] of plan.tasks.entries()) {
      const subtask = taskCreate(
        orgId,
        {
          workspace_id: taskWorkspaceId,
          created_by: actor.user_id,
          title: planTask.title,
          description: [
            planTask.description,
            planTask.subtasks?.length
              ? `\nSubtasks:\n${planTask.subtasks.map((subtaskText) => `- ${subtaskText}`).join("\n")}`
              : "",
          ].filter(Boolean).join("\n"),
          issue_type: "task",
          priority: planTask.priority ?? priorityToNumber(decision.priority),
          acceptance_criteria: planTask.acceptance_criteria,
          parent_id: epicId,
          metadata: {
            decision_id: decisionId,
            decision_task_id: decisionTaskId,
            decision_parent_task_id: existingParentTaskId,
            decision_selected_option_id: selectedOptionId,
            decision_plan_task_id: planTask.id,
            decision_plan_order: index,
            decision_plan_phase: planTask.phase,
            decision_plan_deliverable: planTask.deliverable,
            decision_plan_verification: planTask.verification,
            // Authoritative work_mode so the delivery gate reads intent on these
            // decision-spawned follow-up tasks too (the re-entry path).
            ...(isTaskWorkMode(planTask.work_mode) ? { work_mode: planTask.work_mode } : {}),
          },
        },
        namespaceId,
      );
      taskIdMap[planTask.id] = subtask.id;
      allTaskIds.push(subtask.id);
      followUpTaskIds.push(subtask.id);
    }

    if (plan.dependencies?.length) {
      for (const dep of plan.dependencies) {
        const fromId = taskIdMap[dep.from];
        const toId = taskIdMap[dep.to];
        if (fromId && toId) {
          try {
            taskAddDep(orgId, toId, fromId, namespaceId, taskWorkspaceId);
          } catch (error) {
            console.warn(`Failed to add dep ${toId} -> ${fromId}:`, error);
          }
        }
      }
    }
  } else if (plan) {
    const epic = taskCreate(
      orgId,
      {
        workspace_id: taskWorkspaceId,
        created_by: actor.user_id,
        title: `${decision.title || decision.prompt}: ${option.name}`,
        description: [
          ...descriptionParts,
          plan.summary ? `\nPlan: ${plan.summary}` : "",
        ].filter(Boolean).join("\n"),
        issue_type: "epic",
        priority: priorityToNumber(decision.priority),
        notes: notesParts.length > 0 ? notesParts.join("\n") : undefined,
        metadata: {
          decision_id: decisionId,
          decision_selected_option_id: selectedOptionId,
        },
      },
      namespaceId,
    );
    epicId = epic.id;
    allTaskIds.push(epicId);

    const taskIdMap: Record<string, string> = {};
    for (const [index, planTask] of plan.tasks.entries()) {
      const subtask = taskCreate(
        orgId,
        {
          workspace_id: taskWorkspaceId,
          created_by: actor.user_id,
          title: planTask.title,
          description: [
            planTask.description,
            planTask.subtasks?.length
              ? `\nSubtasks:\n${planTask.subtasks.map((subtaskText) => `- ${subtaskText}`).join("\n")}`
              : "",
          ].filter(Boolean).join("\n"),
          issue_type: "task",
          priority: planTask.priority ?? priorityToNumber(decision.priority),
          acceptance_criteria: planTask.acceptance_criteria,
          parent_id: epicId,
          metadata: {
            decision_id: decisionId,
            decision_selected_option_id: selectedOptionId,
            decision_plan_task_id: planTask.id,
            decision_plan_order: index,
            decision_plan_phase: planTask.phase,
            decision_plan_deliverable: planTask.deliverable,
            decision_plan_verification: planTask.verification,
            ...(isTaskWorkMode(planTask.work_mode) ? { work_mode: planTask.work_mode } : {}),
          },
        },
        namespaceId,
      );
      taskIdMap[planTask.id] = subtask.id;
      allTaskIds.push(subtask.id);
      if (existingParentTaskId) {
        followUpTaskIds.push(subtask.id);
      }
    }

    if (plan.dependencies?.length) {
      for (const dep of plan.dependencies) {
        const fromId = taskIdMap[dep.from];
        const toId = taskIdMap[dep.to];
        if (fromId && toId) {
          try {
            taskAddDep(orgId, toId, fromId, namespaceId, taskWorkspaceId);
          } catch (error) {
            console.warn(`Failed to add dep ${toId} -> ${fromId}:`, error);
          }
        }
      }
    }
  } else if (existingParentTaskId && decision.source === "completion-audit") {
    epicId = resolutionParentId ?? existingParentTaskId;
  } else {
    const task = taskCreate(
      orgId,
      {
        workspace_id: taskWorkspaceId,
        created_by: actor.user_id,
        title: `${decision.title || decision.prompt}: ${option.name}`,
        description: descriptionParts.join("\n"),
        issue_type: "task",
        priority: priorityToNumber(decision.priority),
        parent_id: resolutionParentId,
        notes: notesParts.length > 0 ? notesParts.join("\n") : undefined,
        metadata: {
          decision_id: decisionId,
          decision_task_id: decisionTaskId,
          decision_parent_task_id: existingParentTaskId,
          decision_selected_option_id: selectedOptionId,
        },
      },
      namespaceId,
    );
    epicId = resolutionParentId ?? task.id;
    allTaskIds.push(task.id);
    if (existingParentTaskId) {
      followUpTaskIds.push(task.id);
    }
  }

  if (decisionTaskId) {
    const decisionTask = taskGet(orgId, decisionTaskId, namespaceId);
    if (!decisionTask || decisionTask.revision === undefined) throw new Error(`decision task ${decisionTaskId} missing or has no revision`);
    const write = taskUpdateIfUnchanged(
      orgId,
      decisionTaskId,
      decisionTask.revision,
      {
        status: "closed",
        metadata: {
          ...taskMetadata(decisionTask),
          decision_id: decisionId,
          decision_status: "approved",
          decision_selected_option_id: selectedOptionId,
          ...(existingParentTaskId ? { decision_parent_task_id: existingParentTaskId } : {}),
        },
      },
      namespaceId,
    );
    if (!write.ok) throw new Error(`decision task ${decisionTaskId} write ${write.reason}`);
  }

  // Close the guided flow in the SAME updateDecision write that approves the
  // decision: round1 is stamped complete (+ completedAt), any round whose work
  // is done is closed, and guidedFlow.completedAt lands together with
  // status+resolution. The resolution lock above guarantees the decision read
  // and this write are one lane, so an approved decision can never still
  // advertise an open guided round (no half-states).
  const resolvedAt = new Date().toISOString();
  const gf = decision.guidedFlow;
  const guidedFlow = gf
    ? {
        ...gf,
        round1: {
          ...gf.round1,
          status: gf.round1.status === "complete" || gf.round1.status === "skipped"
            ? gf.round1.status
            : "complete",
          completedAt: gf.round1.completedAt ?? resolvedAt,
        },
        round2: gf.round2.status === "pending" || gf.round2.status === "generating"
          ? gf.round2
          : { ...gf.round2, status: "complete" as const },
        round3: gf.round3.status === "pending" || gf.round3.status === "generating"
          ? gf.round3
          : { ...gf.round3, status: "complete" as const },
        completedAt: gf.completedAt ?? resolvedAt,
      }
    : undefined;

  const updated = await updateDecision(
    namespaceId,
    orgId,
    decisionId,
    {
      status: "approved",
      resolution: {
        selectedOptionId,
        selectedBy: actor.user_id,
        selectedAt: resolvedAt,
        actor,
        channel,
        notes,
        taskId: epicId,
        ...(allTaskIds.length > 1 ? { taskIds: allTaskIds } : {}),
      },
      ...(guidedFlow ? { guidedFlow } : {}),
    },
    resolvedWorkspacePath,
  );

  if (parentTask && decisionTaskId) {
    await applyResolutionLifecycle({
      namespaceId,
      orgId,
      parentTask,
      decisionTaskId,
      followUpTaskIds,
      workspaceId,
      workspacePath: resolvedWorkspacePath,
    });
  }

  return { decision: updated, taskId: epicId, taskIds: allTaskIds };
}
