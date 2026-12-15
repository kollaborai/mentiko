import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { reconcileOrphanedRuns } from "../runs/run-reconciler";
import { getLiveSessions } from "../pty/pty-client";
import { taskGet, taskMergeRunMeta, taskUpdate } from "../tasks/task-store";

let mockBeforeReconcileWrite: ((path: string) => void) | undefined;
jest.mock("../runner-v2/run-state", () => {
  const actual = jest.requireActual("../runner-v2/run-state");
  return { ...actual, updateRunJsonRecord: (path: string, update: unknown) => {
    mockBeforeReconcileWrite?.(path);
    return actual.updateRunJsonRecord(path, update);
  } };
});

let mockRunsDir = "";
let mockEventsDir = "";

jest.mock("../config", () => ({
  __esModule: true,
  default: {
    namespaceId: "default",
    orgId: "default",
    get runsDir() {
      return mockRunsDir;
    },
    get eventsDir() {
      return mockEventsDir;
    },
  },
  orgPath: (ns: string, org: string, ...parts: string[]) => join(mockRunsDir, "..", "scoped", ns, org, ...parts),
}));

jest.mock("../pty/pty-client", () => ({
  getLiveSessions: jest.fn(),
}));
jest.mock("../runner-v2/pty-scope", () => ({
  ...jest.requireActual("../runner-v2/pty-scope"),
  getScopedLiveSessions: (...args: unknown[]) => jest.requireMock("../pty/pty-client").getLiveSessions(...args),
}));

jest.mock("../system/system-logger", () => ({
  writeLog: jest.fn(),
}));

jest.mock("../tasks/task-store", () => ({
  taskGet: jest.fn(() => ({ metadata: {} })),
  taskMergeRunMeta: jest.fn(),
  taskUpdate: jest.fn(),
  taskUpdateIfUnchanged: (org: unknown, id: unknown, revision: number, fields: unknown, ns: unknown) => {
    (taskUpdate as jest.Mock)(org, id, fields, ns);
    return { ok: true, version: revision + 1 };
  },
}));

describe("run reconciler", () => {
  it.each(["old-attempt", undefined, "legacy"])("does not recover a new attempt from an earlier event (%s)", async (owner) => {
    const runId = "run-retry-evidence";
    const dir = join(mockRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    const started = new Date();
    const old = new Date(started.getTime() - 5_000);
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "writer", emits: "written" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ id: runId, status: "running", started: old.toISOString(),
      resumedAt: started.toISOString(), agents: [{ id: "writer", status: "running", session: "writer-session", started: started.toISOString() }],
      ...(owner === "legacy" ? {} : { runnerV2: { attempts: [{ id: "old-attempt", runId, agentId: "writer", createdAt: old.toISOString() },
        { id: "new-attempt", runId, agentId: "writer", createdAt: started.toISOString() }] } }) }));
    const event = join(mockEventsDir, "written.event");
    writeFileSync(event, `event: written\nsource: writer\nrun_id: ${runId}\ntimestamp: ${old.toISOString()}\nprocessed: false\ndata: complete\n${owner && owner !== "legacy" ? `agent_attempt_id: ${owner}\n` : ""}`);
    utimesSync(event, old, old);
    await reconcileOrphanedRuns();
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).agents[0].status).toBe("running");
  });
  it("checks the requested tenant's PTY scope before stopping a resumed run", async () => {
    const runId = "run-scoped-live";
    const dir = join(mockRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({
      id: runId, status: "running", started: new Date(Date.now() - 600_000).toISOString(),
      resumedAt: new Date(Date.now() - 300_000).toISOString(),
      agents: [{ id: "writer", name: "Writer", status: "running", session: "tenant-writer" }],
    }));
    (getLiveSessions as jest.Mock).mockResolvedValue(new Set(["tenant-writer"]));
    const result = await reconcileOrphanedRuns({ namespaceId: "team", orgId: "org", runsDir: mockRunsDir });
    expect(getLiveSessions).toHaveBeenCalledWith("team", "org", expect.objectContaining({ id: runId }));
    expect(result.orphaned).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).status).toBe("running");
  });

  it("repairs terminal runs while leaving live-session decisions unchanged when PTY is unavailable", async () => {
    const stopped = join(mockRunsDir, "run-stopped-pty");
    const active = join(mockRunsDir, "run-active-pty");
    mkdirSync(stopped, { recursive: true });
    mkdirSync(active, { recursive: true });
    writeFileSync(join(stopped, "run.json"), JSON.stringify({ id: "run-stopped-pty", status: "stopped", agents: [{ id: "pending", status: "pending" }] }));
    writeFileSync(join(active, "run.json"), JSON.stringify({ id: "run-active-pty", status: "running", started: "2020-01-01T00:00:00Z", agents: [{ id: "writer", status: "running", session: "custom" }] }));
    (getLiveSessions as jest.Mock).mockRejectedValue(new Error("daemon unavailable"));
    await reconcileOrphanedRuns();
    expect(JSON.parse(readFileSync(join(stopped, "run.json"), "utf8")).agents[0].status).toBe("cancelled");
    expect(JSON.parse(readFileSync(join(active, "run.json"), "utf8")).status).toBe("running");
  });

  it("recovers events from the requested organization when the daemon is unavailable", async () => {
    const runId = "run-scoped-event";
    const dir = join(mockRunsDir, runId);
    const events = join(mockRunsDir, "..", "scoped", "team", "org", "events");
    mkdirSync(dir, { recursive: true });
    mkdirSync(events, { recursive: true });
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "writer", emits: "written" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ id: runId, status: "stopped", agents: [{ id: "writer", status: "stopped", session: "writer-session" }] }));
    writeFileSync(join(events, "written.event"), `event: written\nsource: writer\nrun_id: ${runId}\ntimestamp: ${new Date().toISOString()}\nprocessed: false\ndata: complete\n`);
    (getLiveSessions as jest.Mock).mockRejectedValue(new Error("daemon unavailable"));
    await reconcileOrphanedRuns({ namespaceId: "team", orgId: "org", runsDir: mockRunsDir });
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).agents[0].status).toBe("complete");
  });

  it("recovers an event from the run's explicit launch root", async () => {
    const runId = "run-explicit-event";
    const dir = join(mockRunsDir, runId);
    const events = join(mockRunsDir, "..", "explicit-events");
    mkdirSync(dir, { recursive: true });
    mkdirSync(events, { recursive: true });
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "writer", emits: "written" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({
      id: runId, status: "stopped", agents: [{ id: "writer", status: "stopped", session: "writer-session" }],
      runnerV2: { launchJobs: { job: { runId, environment: { NAMESPACE_ID: "team", ORG_ID: "org", EVENTS_DIR: events } } } },
    }));
    writeFileSync(join(events, "written.event"), `event: written\nsource: writer\nrun_id: ${runId}\ntimestamp: ${new Date().toISOString()}\nprocessed: false\ndata: complete\n`);
    (getLiveSessions as jest.Mock).mockRejectedValue(new Error("daemon unavailable"));
    await reconcileOrphanedRuns({ namespaceId: "team", orgId: "org", runsDir: mockRunsDir });
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).agents[0].status).toBe("complete");
  });

  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mentiko-run-reconciler-"));
    mockRunsDir = join(root, "runs");
    mockEventsDir = join(root, "events");
    mkdirSync(mockRunsDir, { recursive: true });
    mkdirSync(mockEventsDir, { recursive: true });
    (getLiveSessions as jest.Mock).mockResolvedValue(new Set());
    (taskGet as jest.Mock).mockReturnValue({ metadata: {} });
    (taskMergeRunMeta as jest.Mock).mockClear();
    (taskUpdate as jest.Mock).mockClear();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  it("does not overwrite a resume published after the reconciler snapshot", async () => {
    const id = `run-${Date.now()}-race`;
    const dir = join(mockRunsDir, id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "run.json");
    const old = { id, status: "running", started: new Date(Date.now() - 900_000).toISOString(),
      agents: [{ id: "reviewer", status: "running", session: "dead" }] };
    writeFileSync(path, JSON.stringify(old));
    const newer = { ...old, resumedAt: new Date().toISOString(), runnerV2: { launchJobs: { newer: { status: "leased" } } } };
    mockBeforeReconcileWrite = (file) => {
      mockBeforeReconcileWrite = undefined;
      writeFileSync(file, JSON.stringify(newer));
    };
    try {
      const result = await reconcileOrphanedRuns();
      expect(result.orphaned).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(newer);
    } finally {
      mockBeforeReconcileWrite = undefined;
    }
  });

  it("uses run.started for the startup grace window on randomized run ids", async () => {
    const runId = `run-${Date.now()}-randomized`;
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "running",
      started: new Date(Date.now() - 10_000).toISOString(),
      agents: [{ id: "writer", name: "Writer", status: "pending", session: "" }],
    }));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

    expect(result.orphaned).toBe(0);
    expect(result.cleaned).not.toContain(runId);
    expect(run.status).toBe("running");
    expect(run.agents[0].status).toBe("pending");
  });

  it("recovers a completed current agent from its emitted event without accepting downstream out-of-scope events", async () => {
    const runDir = join(mockRunsDir, "run-1777862548347");
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "chain.json"),
      JSON.stringify({
        agents: [
          { id: "middleware-architect", emits: "architecture-designed" },
          { id: "rbac-guest-enforcer", emits: "guest-enforcement-implemented" },
        ],
      })
    );

    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: "run-1777862548347",
        status: "stopped",
        taskId: "TASK-032",
        completed: "2026-05-04T02:53:33.838Z",
        agents: [
          {
            id: "middleware-architect",
            name: "Middleware Architect",
            status: "stopped",
            session: "mentiko-uam-middleware-architect-run-1777862548347",
            started: "2026-05-04T02:42:31.000Z",
          },
          {
            id: "rbac-guest-enforcer",
            name: "RBAC Guest Enforcer",
            status: "cancelled",
            session: "",
          },
        ],
      })
    );

    const middlewareEvent = join(mockEventsDir, "uam-middleware-architect-architecture-designed.event");
    writeFileSync(
      middlewareEvent,
      [
        "event: architecture-designed",
        "source: uam-middleware-architect",
        "run_id: run-1777862548347",
        "timestamp: 2026-05-03T10:30:00.000Z",
        "processed: false",
        "data: architecture complete",
      ].join("\n")
    );
    utimesSync(middlewareEvent, new Date("2026-05-04T02:45:44.687Z"), new Date("2026-05-04T02:45:44.687Z"));

    writeFileSync(
      join(mockEventsDir, "uam-rbac-guest-enforcer-guest-enforcement-implemented.event"),
      [
        "event: guest-enforcement-implemented",
        "source: uam-rbac-guest-enforcer",
        "run_id: run-1777862548347",
        "timestamp: 2026-05-03T10:45:00.000Z",
        "processed: false",
        "data: enforcement complete",
      ].join("\n")
    );

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(result.cleaned).toContain("run-1777862548347");
    expect(run.agents[0].status).toBe("complete");
    expect(run.agents[0].completed).toBeTruthy();
    expect(run.agents[1].status).toBe("cancelled");
    expect(taskMergeRunMeta).toHaveBeenCalledWith(
      "default",
      "TASK-032",
      "run-1777862548347",
      expect.objectContaining({
        last_run_agents: "middleware-architect|complete,rbac-guest-enforcer|cancelled",
      }),
      "run-reconciler",
      "default"
    );
  });

  it("does not recover an agent from another run's matching event", async () => {
    const runId = "run-1777862548347";
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({
      agents: [{ id: "middleware-architect", emits: "architecture-designed" }],
    }));
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "stopped",
      completed: "2026-05-04T02:53:33.838Z",
      agents: [{
        id: "middleware-architect",
        name: "Middleware Architect",
        status: "stopped",
        session: `middleware-architect-${runId}`,
        started: "2026-05-04T02:42:31.000Z",
      }],
    }));

    const eventPath = join(mockEventsDir, "architecture-designed-other-run.event");
    writeFileSync(eventPath, [
      "event: architecture-designed",
      "source: middleware-architect",
      "run_id: run-1777862549999",
      "timestamp: 2026-05-04T02:45:44.687Z",
      "processed: false",
      "data: architecture complete",
    ].join("\n"));
    utimesSync(eventPath, new Date("2026-05-04T02:45:44.687Z"), new Date("2026-05-04T02:45:44.687Z"));

    const result = await reconcileOrphanedRuns();
    const stored = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

    expect(result.cleaned).not.toContain(runId);
    expect(stored.agents[0]).toMatchObject({ status: "stopped" });
    expect(stored.agents[0].completed).toBeUndefined();
  });

  it("keeps a run alive while its detached handoff process is starting the next agent", async () => {
    const runDir = join(mockRunsDir, "run-1777000000000");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({
      agents: [{ id: "diagnostician" }, { id: "fixer" }],
    }));
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: "run-1777000000000",
      status: "running",
      started: "2026-01-01T00:00:00.000Z",
      agents: [
        { id: "diagnostician", status: "complete", completed: "2026-01-01T00:01:00.000Z" },
        { id: "fixer", status: "pending" },
      ],
      runnerV2: {
        pendingHandoffs: [{ pid: process.pid, targetAgentIds: ["fixer"], startedAt: new Date().toISOString() }],
      },
    }));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

    expect(result.orphaned).toBe(0);
    expect(run.status).toBe("running");
    expect(run.agents[1].status).toBe("pending");
  });

  it("repairs misclassified recommendation runs using shared task metadata cleanup", async () => {
    const runId = "run-1777862548347";
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: runId,
        status: "completed",
        taskId: "TASK-044",
        chainId: "chain-recommendation",
        metadata: {
          generationKind: "chain_recommendation",
        },
        agents: [],
      })
    );
    (taskGet as jest.Mock).mockReturnValue({
      revision: 0,
      metadata: {
        auto_run: true,
        last_run_id: runId,
        last_run_status: "running",
        last_run_chain: "Chain Recommendation",
      },
    });

    const result = await reconcileOrphanedRuns();

    expect(result.cleaned).toContain(runId);
    expect(taskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-044",
      {
        metadata: {
          auto_run: true,
          recommendation_run_id: runId,
          recommendation_chain_id: "chain-recommendation",
        },
      },
      "default"
    );
    expect(taskMergeRunMeta).not.toHaveBeenCalled();
  });

  it("does not recover an agent from an event written after that run already stopped", async () => {
    const runDir = join(mockRunsDir, "run-1777857759654");
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "chain.json"),
      JSON.stringify({
        agents: [
          { id: "middleware-architect", emits: "architecture-designed" },
        ],
      })
    );

    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: "run-1777857759654",
        status: "stopped",
        taskId: "TASK-032",
        completed: "2026-05-04T01:31:10.309Z",
        agents: [
          {
            id: "middleware-architect",
            name: "Middleware Architect",
            status: "stopped",
            session: "mentiko-uam-middleware-architect-run-1777857759654",
            started: "2026-05-04T01:22:42.000Z",
          },
        ],
      })
    );

    const eventPath = join(mockEventsDir, "uam-middleware-architect-architecture-designed.event");
    writeFileSync(
      eventPath,
      [
        "event: architecture-designed",
        "source: uam-middleware-architect",
        "run_id: run-1777857759654",
        "timestamp: 2026-05-03T10:30:00.000Z",
        "processed: false",
        "data: architecture complete",
      ].join("\n")
    );
    utimesSync(eventPath, new Date("2026-05-04T02:45:44.687Z"), new Date("2026-05-04T02:45:44.687Z"));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(result.cleaned).not.toContain("run-1777857759654");
    expect(run.agents[0].status).toBe("stopped");
  });

  it("repairs an impossible recovered completion timestamp on a stopped run", async () => {
    const runDir = join(mockRunsDir, "run-1777857759654");
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "chain.json"),
      JSON.stringify({
        agents: [
          { id: "middleware-architect", emits: "architecture-designed" },
        ],
      })
    );

    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: "run-1777857759654",
        status: "stopped",
        taskId: "TASK-032",
        completed: "2026-05-04T01:31:10.309Z",
        agents: [
          {
            id: "middleware-architect",
            name: "Middleware Architect",
            status: "complete",
            session: "mentiko-uam-middleware-architect-run-1777857759654",
            started: "2026-05-04T01:22:42.000Z",
            completed: "2026-05-04T02:45:44.687Z",
          },
        ],
      })
    );

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(result.cleaned).toContain("run-1777857759654");
    expect(run.agents[0].status).toBe("stopped");
    expect(run.agents[0].completed).toBeUndefined();
  });

  it("marks a running run completed when every declared chain agent is complete", async () => {
    const runDir = join(mockRunsDir, "run-1777857759654");
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "chain.json"),
      JSON.stringify({
        agents: [
          { id: "task-generator", emits: "task-generation-complete" },
        ],
      })
    );

    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: "run-1777857759654",
        status: "running",
        agents: [
          {
            id: "task-generator",
            name: "Task Generator",
            status: "complete",
            session: "mentiko-task-generation-task-generator-run-1777857759654",
            started: "2026-05-04T01:22:42.000Z",
            completed: new Date(Date.now() - 360_000).toISOString(),
          },
        ],
      })
    );
    writeFileSync(join(mockEventsDir, "task-generation-complete.event"), [
      "event: task-generation-complete",
      "source: task-generator",
      "run_id: run-1777857759654",
      "timestamp: 2026-05-04T01:22:42.000Z",
      "processed: true",
      "data: generation complete",
    ].join("\n"));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(result.cleaned).toContain("run-1777857759654");
    expect(run.status).toBe("completed");
    expect(run.completed).toBeTruthy();
    expect(run.agents[0].status).toBe("complete");
  });

  it("repairs a stopped run as completed when every declared chain agent is complete", async () => {
    const runDir = join(mockRunsDir, "run-1779903236975");
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "chain.json"),
      JSON.stringify({
        agents: [
          { id: "task-generator", emits: "task-generation-complete" },
        ],
      })
    );

    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: "run-1779903236975",
        status: "stopped",
        completed: "2026-05-27T17:42:19.000Z",
        agents: [
          {
            id: "task-generator",
            name: "Task Generator",
            status: "complete",
            session: "mentiko-task-generation-task-generator-run-1779903236975",
            started: "2026-05-27T17:33:57.000Z",
            completed: "2026-05-27T17:34:56.000Z",
          },
        ],
      })
    );
    writeFileSync(join(mockEventsDir, "task-generation-complete-stopped.event"), [
      "event: task-generation-complete",
      "source: task-generator",
      "run_id: run-1779903236975",
      "timestamp: 2026-05-27T17:34:56.000Z",
      "processed: true",
      "data: generation complete",
    ].join("\n"));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(result.cleaned).toContain("run-1779903236975");
    expect(run.status).toBe("completed");
    expect(run.completed).toBeTruthy();
    expect(run.agents[0].status).toBe("complete");
  });

  it("keeps a stopped loop-back run stopped while its revisit completion event is unconsumed", async () => {
    const runId = "run-1793409877696-e601ff25";
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({
      agents: [
        { id: "step-one", emits: "step-one-done", triggers: ["manual-start", "step-two-done"] },
        { id: "step-two", emits: "step-two-done", triggers: ["step-one-done"] },
      ],
    }));
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "stopped",
      agents: [
        { id: "step-one", name: "Step One", status: "complete", completed: "2026-05-27T17:34:56.000Z" },
        { id: "step-two", name: "Step Two", status: "complete", completed: "2026-05-27T17:42:19.000Z" },
      ],
    }));
    writeFileSync(join(mockEventsDir, "step-two-loop-back.event"), [
      "event: step-two-done",
      "source: step-two",
      `run_id: ${runId}`,
      "timestamp: 2026-05-27T17:42:19.000Z",
      "processed: false",
      "data: revisit step one",
    ].join("\n"));

    await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(run.status).toBe("stopped");
    expect(run.agents.map((agent: { status: string }) => agent.status)).toEqual(["complete", "complete"]);
  });

  it("keeps a stopped run stopped when a consumed loop-back event still has a queued revisit", async () => {
    const runId = "run-1793409877696-queued-revisit";
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({
      agents: [
        { id: "step-one", emits: "step-one-done", triggers: ["manual-start", "step-two-done"] },
        { id: "step-two", emits: "step-two-done", triggers: ["step-one-done"] },
      ],
    }));
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "stopped",
      agents: [
        { id: "step-one", name: "Step One", status: "complete", completed: "2026-05-27T17:34:56.000Z" },
        { id: "step-two", name: "Step Two", status: "complete", completed: "2026-05-27T17:42:19.000Z" },
      ],
      runnerV2: {
        launchJobs: {
          revisit: {
            status: "queued",
            targets: [{ agentId: "step-one" }],
          },
        },
      },
    }));
    writeFileSync(join(mockEventsDir, "step-two-loop-back-consumed.event"), [
      "event: step-two-done",
      "source: step-two",
      `run_id: ${runId}`,
      "timestamp: 2026-05-27T17:42:19.000Z",
      "processed: true",
      "data: revisit step one",
    ].join("\n"));

    await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf-8"));

    expect(run.status).toBe("stopped");
  });

  it("repairs a completed run with a dead handoff after durable completion", async () => {
    const runId = "run-dead-handoff";
    const dir = join(mockRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "writer", emits: "written" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({
      id: runId, status: "stopped", agents: [{ id: "writer", status: "complete" }],
      runnerV2: { pendingHandoffs: [{ pid: 2147483647, targetAgentIds: ["writer"],
        startedAt: "2020-01-01T00:00:00.000Z" }] },
    }));
    writeFileSync(join(mockEventsDir, "written-dead-handoff.event"), [
      "event: written", "source: writer", `run_id: ${runId}`,
      "timestamp: 2026-05-27T17:42:19.000Z", "processed: true", "data: complete",
    ].join("\n"));
    await reconcileOrphanedRuns();
    const recovered = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    expect(recovered.status).toBe("completed");
    expect(recovered.runnerV2.pendingHandoffs).toEqual([]);
  });

  it("does not treat a fenced historical job as pending completion work", async () => {
    const runId = "run-blocked-history";
    const dir = join(mockRunsDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "writer", emits: "written" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({
      id: runId, status: "stopped", agents: [{ id: "writer", status: "complete" }],
      runnerV2: {
        launchJobs: { old: { status: "blocked", targets: [{ agentId: "writer" }] } },
        attempts: [{ runId, agentId: "writer", phase: "released", releaseReason: "released" }],
      },
    }));
    writeFileSync(join(mockEventsDir, "written-blocked-history.event"), [
      "event: written", "source: writer", `run_id: ${runId}`,
      "timestamp: 2026-05-27T17:42:19.000Z", "processed: true", "data: complete",
    ].join("\n"));
    await reconcileOrphanedRuns();
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).status).toBe("completed");
  });

  it("records actor \"reaper\" and a reason on a run and its agents when it reaps an orphaned run", async () => {
    const runId = `run-${Date.now()}-reaper-test`;
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "running",
      started: new Date(Date.now() - 10 * 60_000).toISOString(),
      agents: [
        { id: "writer", name: "Writer", status: "running", session: "dead-session" },
        { id: "reviewer", name: "Reviewer", status: "pending", session: "" },
      ],
    }));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

    expect(result.orphaned).toBe(1);
    expect(result.cleaned).toContain(runId);
    expect(run.status).toBe("stopped");
    expect(run.statusReason.actor).toBe("reaper");
    expect(typeof run.statusReason.reason).toBe("string");
    expect(run.statusReason.reason.length).toBeGreaterThan(0);

    // the same pass fixes stale agent statuses — no agent should go silent
    expect(run.agents[0]).toMatchObject({ status: "stopped", statusReason: { actor: "reaper" } });
    expect(run.agents[1]).toMatchObject({ status: "cancelled", statusReason: { actor: "reaper" } });
  });

  it("keeps a resumed run's recorded failure reason when the reaper stops it after the resume grace", async () => {
    const runId = `run-${Date.now()}-resume-reason`;
    const runDir = join(mockRunsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "chain.json"), JSON.stringify({ agents: [{ id: "planner" }, { id: "reviewer" }] }));
    const recordedReason = { actor: "quality_gate", reason: "quality gate agent summary status is partial" };
    writeFileSync(join(runDir, "run.json"), JSON.stringify({
      id: runId,
      status: "running",
      started: new Date(Date.now() - 30 * 60_000).toISOString(),
      // resumed far enough in the past that the resume grace window is over
      resumedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      statusReason: recordedReason,
      agents: [
        { id: "planner", name: "Planner", status: "complete", session: "old-1", completed: new Date(Date.now() - 20 * 60_000).toISOString() },
        { id: "reviewer", name: "Reviewer", status: "pending", session: "" },
      ],
    }));

    const result = await reconcileOrphanedRuns();
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

    expect(result.orphaned).toBe(1);
    expect(run.status).toBe("stopped");
    // the recorded failure that triggered the resume survives the reaper stop;
    // the generic no-live-session reason must not overwrite it (#142)
    expect(run.statusReason).toEqual(recordedReason);
  });
});
