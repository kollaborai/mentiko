// Runner contract, rule 3: no dead ends.
//
// Every task lifecycle phase is either RESTING (a named owner outside the
// reducer moves it on) or WORKING (it waits for one piece of work to report).
// A WORKING phase must have an exit for "that work failed or never answered":
// the reducer must answer with an effect or move to a RESTING phase. A WORKING
// phase with no failure exit freezes the task and every task that depends on it.
//
// Live evidence this guards against: TASK-008 sat in `summarizing` from
// 2026-10-30 because its outcome-summary run was escalated by the monitor and
// the lifecycle had no summary-failure exit; its dependents never started.

import { reduceTaskLifecycle } from "../task-lifecycle-reducer";
import type {
  TaskLifecycleEvent,
  TaskLifecyclePhase,
  TaskLifecycleState,
  TaskLifecycleTransition,
} from "../task-lifecycle-types";

type PhaseClassification = { kind: "resting" | "external" | "working"; owner: string };

// Resting phases have a named owner; external phases have an operational retry
// owner; working phases must have a reducer failure event below.
const PHASE_CLASSIFICATION: Record<TaskLifecyclePhase, PhaseClassification> = {
  idle: { kind: "resting", owner: "auto-run admission" },
  // Admission is reducer-external; the auto-run route owns transient
  // recommendation and generation failures and retries them within its budget.
  analyzing: { kind: "external", owner: "auto-run recommendation/generation retry policy" },
  chain_ready: { kind: "resting", owner: "auto-run admission" },
  decision_blocked: { kind: "resting", owner: "a human decision" },
  followup_blocked: { kind: "resting", owner: "the follow-up tasks" },
  // Retry scheduling persists retry_requested; reconcile repairs a missed
  // launch and the auto-run poller owns the next admission.
  retrying: { kind: "external", owner: "retry_requested reconciliation and auto-run admission" },
  // Releasing a decision gate nudges auto-run; its poller is the fallback owner.
  resuming: { kind: "external", owner: "auto-run admission after decision release" },
  // Completion audit records pending_close when the close did not persist, so
  // reconcile can retry the close on a later pass.
  closing: { kind: "external", owner: "pending_close completion-audit reconciliation" },
  executing: { kind: "working", owner: "execution.failed reducer event" },
  summarizing: { kind: "working", owner: "summary.failed reducer event" },
  closed: { kind: "resting", owner: "nobody: terminal" },
};

function state(overrides: Partial<TaskLifecycleState> = {}): TaskLifecycleState {
  return {
    phase: "summarizing",
    taskId: "TASK-008",
    currentRunId: "run-src",
    currentRunStatus: "completed",
    executionRetryCount: 0,
    retryBudget: 2,
    summarizedFingerprints: ["run-src::completed:t1"],
    gatedFingerprints: [],
    followUpTaskIds: [],
    blockedByTaskIds: [],
    ...overrides,
  };
}

function hasNextStep(transition: TaskLifecycleTransition): boolean {
  return transition.effects.length > 0 || PHASE_CLASSIFICATION[transition.state.phase].kind === "resting";
}

function summaryFailed(exhausted: boolean): TaskLifecycleEvent {
  return {
    type: "summary.failed",
    taskId: "TASK-008",
    sourceRunId: "run-src",
    fingerprint: "completed:t1",
    reason: "monitor: no real progress after 5 nudges",
    exhausted,
  };
}

describe("rule 3: a failed outcome summary always has a next step", () => {
  test("first failure starts the summary again for the same source run", () => {
    const result = reduceTaskLifecycle(state(), summaryFailed(false));
    expect(result.state.phase).toBe("summarizing");
    expect(result.state.lastError).toBe("monitor: no real progress after 5 nudges");
    expect(result.effects).toEqual([
      { type: "start_outcome_summary", taskId: "TASK-008", sourceRunId: "run-src", fingerprint: "completed:t1" },
    ]);
  });

  test("exhausted failures hand the task to a human decision, never close it", () => {
    const result = reduceTaskLifecycle(state(), summaryFailed(true));
    expect(result.state.phase).toBe("decision_blocked");
    expect(result.state.lastError).toBe("monitor: no real progress after 5 nudges");
    expect(result.effects).toEqual([
      { type: "create_decision_gate", taskId: "TASK-008", sourceRunId: "run-src", fingerprint: "completed:t1" },
    ]);
  });

  test("a repeated exhausted failure does not create a second decision gate", () => {
    const first = reduceTaskLifecycle(state(), summaryFailed(true));
    const second = reduceTaskLifecycle(first.state, summaryFailed(true));
    expect(second.state.phase).toBe("decision_blocked");
    expect(second.effects).toEqual([]);
  });
});

describe("rule 3: every lifecycle phase has failure ownership or an exit", () => {
  // One row per WORKING phase: the event that means "the work this phase waits
  // on failed". Adding a phase to TaskLifecyclePhase without classification
  // fails to compile; every working phase also needs a row here.
  const FAILURE_EXIT: Partial<Record<TaskLifecyclePhase, TaskLifecycleEvent>> = {
    executing: { type: "execution.failed", taskId: "TASK-008", runId: "run-2", fingerprint: "failed:t2", reason: "agent session lost" },
    summarizing: summaryFailed(false),
  };
  // These phases wait on owners outside the reducer. Keep one reducer event for
  // each phase so the contract proves that the owner's handoff has an exit.
  const EXTERNAL_EXIT_EVENT: Partial<Record<TaskLifecyclePhase, TaskLifecycleEvent>> = {
    analyzing: { type: "analysis.completed", taskId: "TASK-008", recommendationRunId: "recommendation-1", requiresGeneration: false },
    retrying: { type: "execution.started", taskId: "TASK-008", runId: "retry-1" },
    resuming: { type: "execution.started", taskId: "TASK-008", runId: "resume-1" },
    closing: { type: "task.closed", taskId: "TASK-008" },
  };
  // Keep this list tied to the exhaustive map so a new lifecycle phase cannot
  // silently escape the completeness assertion.
  const ALL_PHASES = Object.keys(PHASE_CLASSIFICATION) as TaskLifecyclePhase[];

  test("every phase has an owner or a reducer failure exit", () => {
    for (const phase of ALL_PHASES) {
      const classification = PHASE_CLASSIFICATION[phase];
      const hasFailureExit = phase in FAILURE_EXIT;
      expect({
        phase,
        hasOwnerOrFailureExit: classification.kind !== "working" || hasFailureExit,
      }).toEqual({
        phase,
        hasOwnerOrFailureExit: true,
      });
    }
  });

  test.each(Object.entries(FAILURE_EXIT))("%s: failure of its work produces a next step", (phase, event) => {
    const result = reduceTaskLifecycle(state({ phase: phase as TaskLifecyclePhase, summarizedFingerprints: [] }), event);
    expect(hasNextStep(result)).toBe(true);
  });

  test("every externally owned phase has a reducer exit event", () => {
    const externallyOwned = Object.entries(PHASE_CLASSIFICATION)
      .filter(([, classification]) => classification.kind === "external")
      .map(([phase]) => phase)
      .sort();
    expect(Object.keys(EXTERNAL_EXIT_EVENT).sort()).toEqual(externallyOwned);
  });

  test.each(Object.entries(EXTERNAL_EXIT_EVENT))("%s: its owner handoff leaves the phase", (phase, event) => {
    const result = reduceTaskLifecycle(state({ phase: phase as TaskLifecyclePhase }), event);
    expect(result.state.phase).not.toBe(phase);
  });

});
