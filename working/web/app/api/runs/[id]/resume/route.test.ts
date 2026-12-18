/**
 * @jest-environment node
 */

const mockSpawn = jest.fn((..._args: unknown[]) => ({
  pid: 4242,
  unref: jest.fn(),
  on: jest.fn(),
}));
jest.mock("child_process", () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: {
    codeRoot: "/tmp/mentiko-resume-route-142-test",
    eventsDir: `/tmp/mentiko-resume-route-142-test/events`,
    stateDir: `/tmp/mentiko-resume-route-142-test/state`,
    agentProfilesDir: `/tmp/mentiko-resume-route-142-test/agent-profiles`,
    namespaceId: "default",
    orgId: "default",
    ptyDaemonName: "test-daemon",
    ptyManagerDir: "/tmp/mentiko-resume-route-142-test/pty",
    globalRoot: "/tmp/mentiko-resume-route-142-test",
    runsDir: `/tmp/mentiko-resume-route-142-test/runs`,
  },
  nsPath: (nsId: string) => `/tmp/mentiko-resume-route-142-test/namespaces/${nsId}`,
  derivePtyDaemonName: (root: string, ns: string, org: string) => `scoped:${root}:${ns}:${org}`,
  orgPath: (nsId: string, orgId: string, ...rest: string[]) =>
    `/tmp/mentiko-resume-route-142-test/namespaces/${nsId}/orgs/${orgId}${rest.length ? `/${rest.join("/")}` : ""}`,
}));

jest.mock("@/lib/auth/rbac-auth", () => ({
  requirePermission: async () => null,
}));

const mockPtyRemove = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("@/lib/runner-v2/pty-scope", () => ({
  ...jest.requireActual("@/lib/runner-v2/pty-scope"),
  removeRunPtySessions: (...args: unknown[]) => mockPtyRemove(...args),
}));

jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: async () => "default",
  getOrgIdFromRequest: async () => "default",
}));

jest.mock("@/lib/runs/child-env", () => ({
  buildChildEnv: (env: Record<string, string>) => jest.requireActual("@/lib/runs/child-env").buildChildEnv(env),
}));

jest.mock("@/lib/ai-gateway/local-proxy-env", () => ({
  buildLocalAiGatewayProxyEnv: () => ({}),
}));

jest.mock("@/lib/secrets/secrets-store", () => ({
  getSecretsEnvVars: () => ({}),
  resolveProfileEnvVars: () => ({}),
}));

jest.mock("@/lib/agents/agent-profile-storage", () => ({
  getProfile: () => null,
}));

jest.mock("@/lib/auth/run-acl", () => ({
  checkRunAccess: async () => ({ ok: true }),
}));

jest.mock("@/lib/links/link-run-runtime", () => ({
  resolveLinkRunsDir: () => `/tmp/mentiko-resume-route-142-test/runs`,
}));

jest.mock("@/lib/auth/internal-api-auth", () => ({
  resolveInternalAuthSecret: () => "test-secret",
}));

jest.mock("@/lib/auth/auth-bridge", () => ({
  getSessionUser: async () => null,
}));

let mockMintSessionToken: (input: unknown) => Promise<string> = async () => "test-session-token";
jest.mock("@/lib/auth/session-token", () => ({
  mintSessionToken: (input: unknown) => mockMintSessionToken(input),
}));

const mockTerminateRunProcess = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("@/lib/runs/run-process", () => ({
  terminateRunProcess: (...args: unknown[]) => mockTerminateRunProcess(...args),
}));

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { POST } from "./route";
import { createAgentAttempt, transitionAgentAttempt } from "@/lib/runner-v2/agent-attempt";
import { claimRoutedLaunchJob, persistRoutedLaunchJob } from "@/lib/runner-v2/launch-job";
import { updateRunJson } from "@/lib/runner-v2/run-state";
import { routingState } from "@/lib/runner-v2/routing-state";

function seedAcceptedRoute(dir: string, agentId: string, event: string, target: string) {
  const path = join(dir, "run.json");
  const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-resume-1", agentId });
  for (const to of ["lease_acquired", "pty_allocated", "process_spawned", "ready_for_instructions",
    "instructions_submitted", "completed"] as const) {
    transitionAgentAttempt({ runJsonPath: path, attemptId: attempt.id, to,
      ...(to === "completed" ? { reason: "completed_from_event" as const } : {}) });
  }
  const occurrenceId = `accepted:${attempt.id}`;
  persistRoutedLaunchJob({ runJsonPath: path, runId: "run-resume-1", runDir: dir,
    chainPath: join(dir, "chain.json"), occurrenceId, targetAgentIds: [target] });
  updateRunJson(path, (run) => ({ ...run!, runnerV2: { ...routingState(run!), routingReceipts: {
    [attempt.id]: { runId: "run-resume-1", agentId, attemptId: attempt.id, occurrenceId, event,
      timestamp: "2026-11-15T20:00:00.000Z", targetAgentIds: [target] },
  } } }));
}

const TEST_ROOT = "/tmp/mentiko-resume-route-142-test";

function writeRun(record: Record<string, unknown>): string {
  const runsDir = join(TEST_ROOT, "runs", record.id as string);
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "run.json"), JSON.stringify(record, null, 2));
  return runsDir;
}

function writeChainSnapshot(runsDir: string): void {
  writeFileSync(join(runsDir, "chain.json"), JSON.stringify({
    name: "Release Review",
    agents: [
      { id: "planner", name: "Planner" },
      { id: "reviewer", name: "Reviewer" },
    ],
  }));
}

function validRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "run-resume-1",
    chain: "Release Review",
    goal: "resume the chain",
    started: "2026-11-15T20:00:00.000Z",
    status: "failed",
    agents: [
      { id: "planner", name: "Planner", status: "complete", session: "done-1" },
      { id: "reviewer", name: "Reviewer", status: "stopped", session: "dead-1" },
    ],
    ...overrides,
  };
}

function makeRequest(runId: string): Request {
  return new Request(`http://localhost:3200/api/runs/${runId}/resume`, { method: "POST" });
}

beforeEach(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
  mkdirSync(TEST_ROOT, { recursive: true });
  mockSpawn.mockClear();
  mockSpawn.mockImplementation((..._args: unknown[]) => ({
    pid: 4242,
    unref: jest.fn(),
    on: jest.fn(),
  }));
  mockPtyRemove.mockClear();
  mockTerminateRunProcess.mockClear();
  mockMintSessionToken = async () => "test-session-token";
});

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe("POST /api/runs/[id]/resume", () => {
  it("resumes a legacy failed frontier using completed predecessor evidence", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "a", name: "A", session: "a-old", status: "complete" },
      { id: "b", name: "B", session: "b-old", status: "failed" },
      { id: "c", name: "C", session: "", status: "cancelled" },
    ] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [
      { id: "a", emits: "a-done", triggers: ["manual-start"] },
      { id: "b", emits: "b-done", triggers: ["a-done"] },
      { id: "c", triggers: ["b-done"] },
    ] }));
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId)).toEqual(["b"]);
  });
  it("queues every interrupted member of a parallel frontier", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "writer", name: "Writer", status: "stopped", session: "writer-old" },
      { id: "reviewer", name: "Reviewer", status: "stopped", session: "reviewer-old" },
    ] }));
    writeChainSnapshot(dir);
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId).sort()).toEqual(["reviewer", "writer"]);
    expect((mockSpawn.mock.calls[0] as unknown[])[1]).toEqual(expect.arrayContaining(["writer", "reviewer"]));
  });
  it("resumes the interrupted predecessor without launching its unready join", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "a", name: "A", session: "a-old", status: "complete" }, { id: "b", name: "B", session: "b-old", status: "stopped" }, { id: "join", name: "Join", session: "", status: "cancelled" },
    ] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ name: "join", agents: [
      { id: "a", emits: "a-done" }, { id: "b", emits: "b-done", triggers: ["a-done"] },
      { id: "join", triggers: ["a-done", "b-done"] },
    ] }));
    mkdirSync(join(TEST_ROOT, "events"), { recursive: true });
    writeFileSync(join(TEST_ROOT, "events", "a.event"), [
      "event: a-done", "source: a", "run_id: run-resume-1",
      "timestamp: 2026-11-15T20:00:00.000Z", "processed: true", "data: done",
    ].join("\n"));
    mkdirSync(join(TEST_ROOT, "events", "archive"), { recursive: true });
    writeFileSync(join(TEST_ROOT, "events", "archive", "b.event"), [
      "event: b-done", "source: b", "run_id: run-resume-1",
      "timestamp: 2026-11-15T20:00:00.000Z", "processed: true", "data: rejected",
    ].join("\n"));
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId)).toEqual(["b"]);
  });

  it("preserves the current attempt's explicit PTY socket for the resumed launch", async () => {
    const dir = writeRun(validRun());
    writeChainSnapshot(dir);
    createAgentAttempt({ runJsonPath: join(dir, "run.json"), runId: "run-resume-1",
      agentId: "reviewer", ptySocketPath: "/tmp/mentiko-custom-pty.sock" });
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const env = (mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env;
    expect(env.PTY_SOCKET_PATH).toBe("/tmp/mentiko-custom-pty.sock");
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { environment: Record<string, string> };
    expect(job.environment.PTY_SOCKET_PATH).toBe(env.PTY_SOCKET_PATH);
  });

  it("does not advance from a rejected quality gate event", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "b", name: "B", session: "b-old", status: "failed" },
      { id: "c", name: "C", session: "", status: "cancelled" },
    ], runnerV2: { initialAdmission: { agentId: "b", occurrenceId: "initial:run-resume-1" } } }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [
      { id: "b", triggers: ["manual-start"], emits: "b-done" }, { id: "c", triggers: ["b-done"] },
    ] }));
    mkdirSync(join(TEST_ROOT, "events"), { recursive: true });
    writeFileSync(join(TEST_ROOT, "events", "b.event"), [
      "event: b-done", "source: b", "run_id: run-resume-1",
      "timestamp: 2026-11-15T20:00:00.000Z", "processed: false", "data: rejected",
    ].join("\n"));
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId)).toEqual(["b"]);
  });

  it("resumes an explicitly admitted initial agent after failure", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "first", name: "First", session: "first-old", status: "failed" },
      { id: "next", name: "Next", session: "", status: "cancelled" },
    ], runnerV2: { initialAdmission: { agentId: "first", occurrenceId: "initial:run-resume-1" } } }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [
      { id: "first", triggers: ["manual-start"], emits: "done" }, { id: "next", triggers: ["done"] },
    ] }));
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = Object.values(run.runnerV2.launchJobs)[0] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId)).toEqual(["first"]);
  });

  it("does not admit an arbitrary failed agent without an admission receipt", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "unknown", name: "Unknown", session: "", status: "failed" },
    ] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "unknown" }] }));
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(409);
    expect(mockTerminateRunProcess).not.toHaveBeenCalled();
  });

  it("does not treat an unbacked historical launch job as admission for a failed agent", async () => {
    const dir = writeRun(validRun({ agents: [{ id: "unknown", name: "Unknown", session: "", status: "failed" }] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [{ id: "unknown" }] }));
    const path = join(dir, "run.json");
    const job = persistRoutedLaunchJob({ runJsonPath: path, runId: "run-resume-1", runDir: dir,
      chainPath: join(dir, "chain.json"), occurrenceId: "unbacked", targetAgentIds: ["unknown"] });
    const attempt = createAgentAttempt({ runJsonPath: path, runId: "run-resume-1", agentId: "unknown", launchJobId: job.id });
    transitionAgentAttempt({ runJsonPath: path, attemptId: attempt.id, to: "startup_failed", reason: "readiness_no_ready_signal" });
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(409);
    expect(mockTerminateRunProcess).not.toHaveBeenCalled();
  });

  it("resumes a cancelled branch target with no declared triggers", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "a", name: "A", session: "a-old", status: "complete" },
      { id: "b", name: "B", session: "", status: "cancelled" },
    ] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [
      { id: "a", emits: "a-done" }, { id: "b" },
    ], branches: { "a-done": "b" } }));
    mkdirSync(join(TEST_ROOT, "events"), { recursive: true });
    writeFileSync(join(TEST_ROOT, "events", "a.event"), [
      "event: a-done", "source: a", "run_id: run-resume-1",
      "timestamp: 2026-11-15T20:00:00.000Z", "processed: true", "data: done",
    ].join("\n"));
    seedAcceptedRoute(dir, "a", "a-done", "b");
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({ status: 200 });
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const job = run.runnerV2.launchJobs[body.data.launchJobId] as { targets: Array<{ agentId: string }> };
    expect(job.targets.map((target) => target.agentId)).toEqual(["b"]);
  });

  it("rejects an unprovable frontier before touching the run or its sessions", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "a", name: "A", session: "", status: "complete" },
      { id: "join", name: "Join", session: "", status: "cancelled" },
    ] }));
    writeFileSync(join(dir, "chain.json"), JSON.stringify({ agents: [
      { id: "a", emits: "a-done" }, { id: "join", triggers: ["a-done", "b-done"] },
    ] }));
    const before = readFileSync(join(dir, "run.json"), "utf8");
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(409);
    expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(before);
    expect(mockTerminateRunProcess).not.toHaveBeenCalled();
    expect(mockPtyRemove).not.toHaveBeenCalled();
  });

  it("rejects multiple current PTY sockets before stopping the run", async () => {
    const dir = writeRun(validRun({ agents: [
      { id: "a", name: "A", session: "a-old", status: "stopped" },
      { id: "b", name: "B", session: "b-old", status: "stopped" },
    ] }));
    writeChainSnapshot(dir);
    createAgentAttempt({ runJsonPath: join(dir, "run.json"), runId: "run-resume-1", agentId: "a", ptySocketPath: "/tmp/a.sock" });
    createAgentAttempt({ runJsonPath: join(dir, "run.json"), runId: "run-resume-1", agentId: "b", ptySocketPath: "/tmp/b.sock" });
    const before = readFileSync(join(dir, "run.json"), "utf8");
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(409);
    expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(before);
    expect(mockTerminateRunProcess).not.toHaveBeenCalled();
    expect(mockPtyRemove).not.toHaveBeenCalled();
  });

  it("restores a scoped routed job's PTY settings on resume", async () => {
    const dir = writeRun(validRun());
    writeChainSnapshot(dir);
    const job = persistRoutedLaunchJob({
      runJsonPath: join(dir, "run.json"), occurrenceId: "original", runId: "run-resume-1",
      runDir: dir, chainPath: join(dir, "chain.json"), targetAgentIds: ["reviewer"],
      environment: { NAMESPACE_ID: "default", ORG_ID: "default", MENTIKO_GLOBAL_ROOT: TEST_ROOT,
        PTY_DAEMON: "custom-daemon", PTY_SOCKET_PATH: "/tmp/mentiko-job.sock", PTY_MANAGER_DIR: "/tmp/mentiko-manager" },
    });
    createAgentAttempt({ runJsonPath: join(dir, "run.json"), runId: "run-resume-1", agentId: "reviewer",
      launchJobId: job.id, ptySocketPath: "/tmp/mentiko-job.sock" });
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    expect((mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env).toMatchObject({
      PTY_DAEMON: "custom-daemon", PTY_SOCKET_PATH: "/tmp/mentiko-job.sock", PTY_MANAGER_DIR: "/tmp/mentiko-manager",
    });
  });

  it("preserves direct-run event, state and profile roots when resuming", async () => {
    const roots = { namespaceId: "default", orgId: "default", eventsDir: "/custom/events", stateDir: "/custom/state", agentProfilesDir: "/custom/profiles", orgRoot: "/custom/org" };
    const dir = writeRun(validRun({ runnerV2: { runtimeRoots: roots } }));
    writeChainSnapshot(dir);
    const response = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(response.status).toBe(200);
    expect((mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env).toMatchObject({
      EVENTS_DIR: roots.eventsDir, STATE_DIR: roots.stateDir, AGENT_PROFILES_DIR: roots.agentProfilesDir, MENTIKO_ORG_ROOT: roots.orgRoot,
    });
  });
  it("resumes under the original run id through the typed launch-agent CLI and creates no new run directory", async () => {
    const runsDir = writeRun(validRun({ chainId: undefined }));
    writeChainSnapshot(runsDir);

    const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ success: true, runId: "run-resume-1", resumeFrom: "reviewer" });
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [executable, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(executable).toBe(process.execPath);
    expect(args[0]).toMatch(/runner-v2-launch-agent\.(js|cjs)$/);
    expect(args[1]).toBe(join(runsDir, "chain.json"));
    expect(args[2]).toBe("reviewer");
    const env = (mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env;
    expect(env.MENTIKO_RUN_ID).toBe("run-resume-1");
    expect(env.RUN_ID).toBe("run-resume-1");
    expect(env.MENTIKO_RUN_DIR).toBe(runsDir);
    expect(env.MENTIKO_COMPLETION_OCCURRENCE_ID).toMatch(/^resume:run-resume-1:\d+$/);
    expect(env.MENTIKO_SESSION_TOKEN).toBe("test-session-token");
    expect(env).toMatchObject({
      RUNS_DIR: join(TEST_ROOT, "runs"), STATE_DIR: join(TEST_ROOT, "state"),
      EVENTS_DIR: join(TEST_ROOT, "events"), AGENT_PROFILES_DIR: join(TEST_ROOT, "agent-profiles"),
    });
    // no second run directory: the runs root still holds exactly this run
    const runDirs = readdirSync(join(TEST_ROOT, "runs"));
    expect(runDirs).toEqual(["run-resume-1"]);
  });

  it("keeps chainId, metadata, workspaceId and task scope on the resumed run record", async () => {
    const runsDir = writeRun(validRun({
      chainId: "release-review",
      metadata: { generationJobId: "job-9", task_run_scope: { runId: "run-resume-1", taskId: "TASK-010" } },
      workspaceId: "ws-1",
      taskId: "TASK-010",
      workspacePath: "/tmp/some-workspace",
    }));
    writeChainSnapshot(runsDir);

    const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);

    expect(res.status).toBe(200);
    const env = (mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env;
    expect(env.MENTIKO_TASK_ID).toBe("TASK-010");
    expect(env.MENTIKO_WORKSPACE_PATH).toBe("/tmp/some-workspace");
    const record = JSON.parse(readFileSync(join(runsDir, "run.json"), "utf8"));
    expect(record.id).toBe("run-resume-1");
    expect(record.chainId).toBe("release-review");
    expect(record.metadata).toEqual({ generationJobId: "job-9", task_run_scope: { runId: "run-resume-1", taskId: "TASK-010" } });
    expect(record.workspaceId).toBe("ws-1");
    expect(record.taskId).toBe("TASK-010");
    expect(record.status).toBe("running");
    expect(record.resumedAt).toBeTruthy();
  });

  it("returns a clean 404, not a TypeError 500, when chainId is missing and no snapshot exists", async () => {
    writeRun(validRun({ chainId: undefined, id: "run-resume-2" }));

    const res = await POST(makeRequest("run-resume-2") as never, { params: Promise.resolve({ id: "run-resume-2" }) } as never);
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error.details).toMatchObject({
      id: expect.stringContaining("no chainId and no chain.json"),
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("falls back to the chains-dir copy when the run dir has no snapshot", async () => {
    writeRun(validRun({ id: "run-resume-3", chainId: "release-review" }));
    const chainsDir = join(TEST_ROOT, "namespaces/default/orgs/default/chains/release-review");
    mkdirSync(chainsDir, { recursive: true });
    const chainsCopy = join(chainsDir, "chain.json");
    writeFileSync(chainsCopy, JSON.stringify({
      name: "Release Review",
      agents: [
        { id: "planner", name: "Planner" },
        { id: "reviewer", name: "Reviewer" },
      ],
    }));

    const res = await POST(makeRequest("run-resume-3") as never, { params: Promise.resolve({ id: "run-resume-3" }) } as never);

    expect(res.status).toBe(200);
    const args = (mockSpawn.mock.calls[0] as unknown[])[1] as string[];
    expect(args[1]).toBe(chainsCopy);
  });

  it("persists the queued routed launch job in the same atomic write that marks the run running", async () => {
    const runsDir = writeRun(validRun({ chainId: undefined }));
    writeChainSnapshot(runsDir);

    const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.launchJobId).toMatch(/^routed-launch:/);
    const record = JSON.parse(readFileSync(join(runsDir, "run.json"), "utf8"));
    expect(record.status).toBe("running");
    const jobs = Object.values(record.runnerV2?.launchJobs || {}) as Array<Record<string, unknown>>;
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job.id).toBe(body.data.launchJobId);
    expect(job.status).toBe("queued");
    expect(job.occurrenceId).toMatch(/^resume:run-resume-1:\d+$/);
    expect(job.targets).toEqual([{ agentId: "reviewer" }]);
    expect(job.chainPath).toBe(join(runsDir, "chain.json"));
    // the spawned launcher recomputes the identical job identity
    const env = (mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env;
    expect(job.occurrenceId).toBe(env.MENTIKO_COMPLETION_OCCURRENCE_ID);
  });

  it("uses the requested scope's daemon instead of an inherited daemon", async () => {
    const prior = process.env.PTY_DAEMON;
    process.env.PTY_DAEMON = "test-daemon";
    try {
      const dir = writeRun(validRun());
      writeChainSnapshot(dir);
      const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
      const body = await res.json();
      expect(res.status).toBe(200);
      const env = (mockSpawn.mock.calls[0][2] as { env: Record<string, string> }).env;
      expect(env.PTY_DAEMON).toBe("test-daemon");
      expect(env.PTY_SOCKET_PATH).toBeUndefined();
      const job = persistRoutedLaunchJob({
        runJsonPath: join(dir, "run.json"), jobId: body.data.launchJobId,
        occurrenceId: body.data.launchOccurrenceId, runId: "run-resume-1",
        runDir: dir, chainPath: join(dir, "chain.json"), targetAgentIds: ["reviewer"], environment: env,
      });
      expect(job.environment.PTY_DAEMON).toBe(env.PTY_DAEMON);
    } finally {
      if (prior === undefined) delete process.env.PTY_DAEMON;
      else process.env.PTY_DAEMON = prior;
    }
  });

  it("preserves a worker's lease when session minting fails after publication", async () => {
    const dir = writeRun(validRun());
    writeChainSnapshot(dir);
    mockMintSessionToken = async () => {
      const record = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
      const job = Object.values(record.runnerV2.launchJobs)[0] as { id: string };
      claimRoutedLaunchJob({ runJsonPath: join(dir, "run.json"), jobId: job.id, ownerId: "worker", leaseMs: 60_000 });
      throw new Error("mint failed");
    };
    const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    expect(res.status).toBe(200);
    expect((await res.json()).data.launchJobId).toBeDefined();
    const record = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    expect(record.status).toBe("running");
    expect(Object.values(record.runnerV2.launchJobs)[0]).toMatchObject({ status: "leased", lease: { ownerId: "worker" } });
  });

  it("lets exactly one of two overlapping resumes proceed; the loser 409s and never touches sessions or processes", async () => {
    const runsDir = writeRun(validRun({ chainId: undefined }));
    writeChainSnapshot(runsDir);

    // Track the run status observed at every PTY removal: a loser that removes
    // sessions after the winner's transition would read status "running".
    const removeStatuses: Array<[string, string | undefined]> = [];
    mockPtyRemove.mockImplementation(async (...args: unknown[]) => {
      removeStatuses.push([String(args[0]), readStatus(runsDir)]);
      return undefined;
    });

    // Hold the winner between its atomic transition and its dispatch by
    // deferring the session-token mint.
    let releaseMint: (token: string) => void = () => {};
    const mintGate = new Promise<string>((resolve) => { releaseMint = resolve; });
    mockMintSessionToken = () => mintGate;

    const winner = POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    for (let i = 0; i < 200 && readStatus(runsDir) !== "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(readStatus(runsDir)).toBe("running");
    expect(mockSpawn).not.toHaveBeenCalled();

    const winnerRemoveCalls = mockPtyRemove.mock.calls.length;
    const winnerTerminateCalls = mockTerminateRunProcess.mock.calls.length;

    const loser = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    const loserBody = await loser.json();

    expect(loser.status).toBe(409);
    expect(loserBody.error.message).toContain("resume is already in progress");
    // the loser did nothing: no cleanup, no transition, no launch
    expect(mockPtyRemove.mock.calls.length).toBe(winnerRemoveCalls);
    expect(mockTerminateRunProcess.mock.calls.length).toBe(winnerTerminateCalls);

    releaseMint("test-session-token");
    const winnerResponse = await winner;
    expect(winnerResponse.status).toBe(200);

    // exactly one launch; every session removal happened while the run was
    // still terminal, so the fresh occurrence's sessions were never removed
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(removeStatuses.length).toBeGreaterThan(0);
    for (const entry of removeStatuses) {
      expect(entry[1]).toBe("failed");
    }
  });

  it("rolls the run back to its prior terminal state with a reason and errors when the dispatch fails after the status write", async () => {
    const runsDir = writeRun(validRun({ chainId: undefined }));
    writeChainSnapshot(runsDir);
    mockSpawn.mockImplementation(() => {
      throw new Error("spawn exploded");
    });

    const res = await POST(makeRequest("run-resume-1") as never, { params: Promise.resolve({ id: "run-resume-1" }) } as never);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error.message).toContain("resume dispatch failed");
    expect(body.error.message).toContain("spawn exploded");
    const record = JSON.parse(readFileSync(join(runsDir, "run.json"), "utf8"));
    expect(record.status).toBe("failed");
    expect(record.statusReason).toMatchObject({ actor: "system" });
    expect(record.statusReason.reason).toContain("resume dispatch failed");
    // prior agent evidence restored, not left pending
    expect(record.agents).toEqual([
      { id: "planner", name: "Planner", status: "complete", session: "done-1" },
      { id: "reviewer", name: "Reviewer", status: "stopped", session: "dead-1" },
    ]);
    // the never-dispatched launch job is gone; nothing may reclaim it
    expect(Object.values(record.runnerV2?.launchJobs || {})).toEqual([]);
  });
});

function readStatus(runsDir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(runsDir, "run.json"), "utf8")) as { status?: string }).status;
  } catch {
    return undefined;
  }
}
