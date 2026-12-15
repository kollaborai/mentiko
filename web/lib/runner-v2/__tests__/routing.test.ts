import { decideNextRoute, normalizeRouteEvent, hasCompletedTrigger, routingContextForEvents, type RoutingChain } from "@/lib/runner-v2/routing";
import { runnerEventFixture } from "@/lib/runner-v2/test-support/runner-event-fixture";

describe("runner-v2 routing decision", () => {
  it("uses branches before trigger lookup", () => {
    expect(decideNextRoute({
      branches: { done: "branch-target" },
      agents: [
        { id: "branch-target", triggers: [] },
        { id: "trigger-target", triggers: ["done"] },
      ],
    }, "done")).toEqual({
      action: "launch",
      agentIds: ["branch-target"],
      reason: "branch match",
    });
  });

  it("supports explicit stop branch", () => {
    expect(decideNextRoute({
      branches: { done: "stop" },
      agents: [],
    }, "done")).toEqual({
      action: "stop",
      reason: "explicit stop branch",
    });
  });

  it("supports array and fan_out branch targets", () => {
    const agents = [{ id: "a" }, { id: "b" }, { id: "c", status: "running" }];

    expect(decideNextRoute({ branches: { done: ["a", "b", "c"] }, agents }, "done")).toEqual({
      action: "launch",
      agentIds: ["a", "b"],
      reason: "branch fan-out",
    });

    expect(decideNextRoute({
      branches: { done: { fan_out: ["a", "b"], fan_in: "merge", wait_for: "all", quorum: 2, on_error: "recover" } },
      agents,
    }, "done")).toEqual({
      action: "launch",
      agentIds: ["a", "b"],
      reason: "branch fan-out",
      fanIn: "merge",
      waitFor: "all",
      quorum: 2,
      onError: "recover",
    });
  });

  it("normalizes a self-referential fan-in into one ordinary launch", () => {
    expect(decideNextRoute({
      branches: { done: { fan_out: ["verifier"], fan_in: "verifier", wait_for: "all" } },
      agents: [{ id: "verifier" }],
    }, "done")).toEqual({
      action: "launch",
      agentIds: ["verifier"],
      reason: "branch fan-out",
    });
  });

  it("falls back to trigger lookup when no branch exists", () => {
    expect(decideNextRoute({
      agents: [
        { id: "next-a", triggers: ["done"] },
        { id: "next-b", triggers: ["other"] },
      ],
    }, "done")).toEqual({
      action: "launch",
      agentIds: ["next-a"],
      reason: "trigger match",
    });
  });

  it("does not relaunch running or completed agents", () => {
    expect(decideNextRoute({
      agents: [
        { id: "next-a", triggers: ["done"], status: "running" },
        { id: "next-b", triggers: ["done"], status: "complete" },
      ],
    }, "done")).toEqual({
      action: "wait",
      reason: "targets already active or complete",
      pending: true,
    });
  });

  it("relaunches a completed loop target only for an event newer than its latest attempt", () => {
    const chain = {
      agents: [{
        id: "writer",
        triggers: ["revision-ready"],
        status: "complete",
        lastAttemptCreatedAt: "2026-07-15T12:00:00.000Z",
      }],
    };

    expect(decideNextRoute(chain, "revision-ready", "2026-07-15T12:01:00.000Z")).toMatchObject({
      action: "launch",
      agentIds: ["writer"],
    });
    expect(decideNextRoute(chain, "revision-ready", "2026-07-15T11:59:00.000Z")).toMatchObject({
      action: "wait",
      pending: true,
    });
  });

  it("does not hang forever when a branch target names an agent id that doesn't exist", () => {
    expect(decideNextRoute({
      branches: { done: "ghost-agent" },
      agents: [{ id: "writer" }],
    }, "done")).toEqual({
      action: "wait",
      reason: "targets reference unknown agents",
      pending: false,
    });
  });

  it("keeps pending=true when a known target is still running, even alongside an unknown target", () => {
    expect(decideNextRoute({
      branches: { done: ["reviewer", "ghost-agent"] },
      agents: [{ id: "reviewer", status: "running" }],
    }, "done")).toEqual({
      action: "wait",
      reason: "targets already active or complete",
      pending: true,
    });
  });

  it("keeps no-downstream waits non-pending so completion can finalize the run", () => {
    expect(decideNextRoute({
      agents: [
        { id: "writer", emits: "done" },
      ],
    }, "done")).toEqual({
      action: "wait",
      reason: "no downstream target",
    });
  });

  it("normalizes route events for branch and trigger lookup", () => {
    expect(normalizeRouteEvent("Draft Ready Round 2")).toBe("draft-ready");
    expect(decideNextRoute({
      branches: { "draft-ready": "reviewer" },
      agents: [{ id: "reviewer" }],
    }, "Draft Ready Round 2")).toEqual({
      action: "launch",
      agentIds: ["reviewer"],
      reason: "branch match",
    });
    expect(decideNextRoute({
      agents: [{ id: "reviewer", triggers: ["draft-ready"] }],
    }, "Draft Ready Round 2")).toEqual({
      action: "launch",
      agentIds: ["reviewer"],
      reason: "trigger match",
    });
  });

  it("supports conditional branch objects", () => {
    expect(decideNextRoute({
      branches: {
        done: {
          conditions: [{ if: "done", then: "reviewer" }],
          default: "fallback",
        },
      },
      agents: [{ id: "reviewer" }, { id: "fallback" }],
    }, "done")).toEqual({
      action: "launch",
      agentIds: ["reviewer"],
      reason: "branch condition",
    });
  });

  it("hasCompletedTrigger identifies the resume frontier, not array order", () => {
    // Regression: run-1783832264355-7d9c3cce diamond mid-run. Resume must restart
    // fix-verifier (its trigger dead-source-removed was produced by a completed
    // emitter), never source-repointer (trigger never produced) even though it
    // comes first in array order. Caller hydrates status from run.json.
    const agents = [
      { id: "dead-source-remover", triggers: ["claude-todos-confirmed-redundant"], emits: "dead-source-removed", status: "complete" },
      { id: "source-repointer", triggers: ["claude-todos-real-path-found"], emits: "source-repointed", status: "pending" },
      { id: "fix-verifier", triggers: ["dead-source-removed", "source-repointed"], emits: "todo-source-fix-verified", status: "pending" },
    ];
    expect(hasCompletedTrigger(agents[1], agents)).toBe(false); // source-repointer
    expect(hasCompletedTrigger(agents[2], agents)).toBe(false); // legacy joins wait for both
  });

  it("uses the same prerequisites as normal routing when resuming a join", () => {
    const agents = [
      { id: "a", emits: "a-done", status: "complete" },
      { id: "b", emits: "b-done", status: "stopped" },
      { id: "join", triggers: ["a-done", "b-done"], status: "pending" },
    ];
    expect(hasCompletedTrigger(agents[2], agents, { firedEvents: ["a-done"] })).toBe(false);
    expect(hasCompletedTrigger(agents[2], agents, { firedEvents: ["a-done", "b-done"] })).toBe(true);
    const any = { ...agents[2], wait_for_events: { events: ["a-done", "b-done"], wait_for: "any" as const } };
    expect(hasCompletedTrigger(any, agents, { firedEvents: ["a-done"] })).toBe(true);
  });

  it("launches an explicit any-of diamond from the actually fired event", () => {
    const chain = {
      agents: [
        { id: "dead-source-remover", emits: "dead-source-removed", status: "complete" },
        { id: "source-repointer", emits: "source-repointed", status: "pending" },
        {
          id: "fix-verifier",
          triggers: ["dead-source-removed", "source-repointed"],
          wait_for_events: {
            events: ["dead-source-removed", "source-repointed"],
            wait_for: "any" as const,
          },
        },
      ],
    };

    expect(decideNextRoute(chain, "dead-source-removed", undefined, {
      firedEvents: ["dead-source-removed"],
    })).toEqual({
      action: "launch",
      agentIds: ["fix-verifier"],
      reason: "trigger match",
    });
  });

  it("uses actual fired events for explicit all and quorum fan-in", () => {
    const allChain = {
      agents: [{
        id: "publisher",
        wait_for_events: { events: ["research-ready", "draft-ready"], wait_for: "all" as const },
      }],
    };
    expect(decideNextRoute(allChain, "draft-ready", undefined, {
      firedEvents: ["draft-ready"],
    })).toMatchObject({ action: "wait", pending: true });
    expect(decideNextRoute(allChain, "draft-ready", undefined, {
      firedEvents: ["research-ready", "draft-ready"],
    })).toMatchObject({ action: "launch", agentIds: ["publisher"] });

    const quorumChain = {
      agents: [{
        id: "aggregator",
        wait_for_events: {
          events: ["a-done", "b-done", "c-done"],
          wait_for: "quorum" as const,
          quorum: 2,
        },
      }],
    };
    expect(decideNextRoute(quorumChain, "a-done", undefined, {
      firedEvents: ["a-done"],
    })).toMatchObject({ action: "wait", pending: true });
    expect(decideNextRoute(quorumChain, "b-done", undefined, {
      firedEvents: ["a-done", "b-done"],
    })).toMatchObject({ action: "launch", agentIds: ["aggregator"] });
  });

  it("waits for multi-trigger prerequisites when emitters are incomplete", () => {
    const chain = {
      agents: [
        { id: "researcher", emits: "research-ready", status: "complete" },
        { id: "writer", emits: "draft-ready", status: "running" },
        { id: "publisher", triggers: ["research-ready", "draft-ready"] },
      ],
    };

    expect(decideNextRoute(chain, "draft-ready")).toEqual({
      action: "wait",
      reason: "targets already active or complete",
      pending: true,
    });

    expect(decideNextRoute({
      agents: [
        { id: "researcher", emits: "research-ready", status: "complete" },
        { id: "writer", emits: "draft-ready", status: "complete" },
        { id: "publisher", triggers: ["research-ready", "draft-ready"] },
      ],
    }, "draft-ready")).toEqual({
      action: "launch",
      agentIds: ["publisher"],
      reason: "trigger match",
    });
  });

  it("counts same-run archived events toward AND-join prerequisites", () => {
    const runId = "run-123";
    const chain = {
      agents: [
        { id: "agent-a", emits: "a-done" },
        { id: "agent-b", emits: "b-done" },
        {
          id: "merge",
          wait_for_events: { events: ["a-done", "b-done"], wait_for: "all" as const },
        },
      ],
    };
    // "a-done" is the live completing event; "b-done" fired earlier in this run
    // and only survives as an already-processed archived record.
    const activeEvent = runnerEventFixture({ event: "a-done", source: "agent-a", runId });
    const sameRunArchived = runnerEventFixture({
      event: "b-done",
      source: "agent-b",
      runId,
      processed: true,
    });

    const context = routingContextForEvents([activeEvent, sameRunArchived], runId, "a-done");
    expect(context.firedEvents).toEqual(["a-done", "b-done"]);
    expect(decideNextRoute(chain, "a-done", undefined, context)).toEqual({
      action: "launch",
      agentIds: ["merge"],
      reason: "trigger match",
    });

    // Negative control: archived evidence from a DIFFERENT run must not count
    // toward the join — routingContextForEvents filters on event.runId.
    const crossRunArchived = runnerEventFixture({
      event: "b-done",
      source: "agent-b",
      runId: "run-999",
      processed: true,
    });
    const crossRunContext = routingContextForEvents([activeEvent, crossRunArchived], runId, "a-done");
    expect(crossRunContext.firedEvents).toEqual(["a-done"]);
    expect(decideNextRoute(chain, "a-done", undefined, crossRunContext)).toEqual({
      action: "wait",
      reason: "targets already active or complete",
      pending: true,
    });
  });
});

describe("manual admission trigger must not gate loop revisits", () => {
  // Shape of stalled run-1793073754169-85d6b7a6: the starter agent is also the
  // loop-back target, so its triggers mix "manual-start" with a real event.
  const loopChain = (): RoutingChain => ({
    agents: [
      { id: "step-one", emits: "one-done", triggers: ["manual-start", "two-done"], status: "complete", lastAttemptCreatedAt: "2026-10-27T04:02:34.286Z" },
      { id: "step-two", emits: "two-done", triggers: ["one-done"], status: "complete", lastAttemptCreatedAt: "2026-10-27T04:03:07.040Z" },
    ],
  });

  it("re-launches the completed starter agent when the loop-back event fires (1 -> 2 -> back to 1)", () => {
    const decision = decideNextRoute(
      loopChain(),
      "two-done",
      "2026-10-27T04:03:27.911Z",
      { firedEvents: ["one-done", "two-done"] },
    );
    expect(decision).toMatchObject({ action: "launch", agentIds: ["step-one"] });
  });

  it("multi-trigger merge of real events still waits for both before launching", () => {
    const chain: RoutingChain = {
      agents: [
        { id: "a", emits: "ea", triggers: ["manual-start"], status: "complete" },
        { id: "b", emits: "eb", triggers: ["manual-start"], status: "complete" },
        { id: "merge", emits: "em", triggers: ["ea", "eb"] },
      ],
    };
    expect(decideNextRoute(chain, "ea", "2026-10-27T05:00:00.000Z", { firedEvents: ["ea"] }))
      .toMatchObject({ action: "wait", pending: true });
    expect(decideNextRoute(chain, "eb", "2026-10-27T05:01:00.000Z", { firedEvents: ["ea", "eb"] }))
      .toMatchObject({ action: "launch", agentIds: ["merge"] });
  });
});
