/**
 * @jest-environment node
 */

import { EventEmitter } from "events";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawn, spawnSync, type ChildProcess } from "child_process";

// Jest inherits the developer shell's WEB_PORT/PORT (e.g. :3200); pin the
// internal web origin so MENTIKO_WEB_URL resolves deterministically to :3000.
process.env.WEB_PORT = "3000";
process.env.PORT = "3000";

import { isRunnerV2Enabled } from "@/lib/runner-v2/flags";
import { startRunnerV2Launch } from "@/lib/runner-v2/controller";
import { execAuditLog } from "@/lib/api/audit-exec";
import { getSessionUser } from "@/lib/auth/auth-bridge";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: jest.fn(() => {
    const child = new EventEmitter() as EventEmitter & { unref: jest.Mock };
    child.unref = jest.fn();
    return child;
  }),
  spawnSync: jest.fn(),
}));

jest.mock("@/lib/config", () => ({
  __esModule: true,
  config: {
    root: "/repo",
    globalRoot: "/tmp/mentiko-global",
  },
  default: {
    binDir: "/repo/bin",
    codeRoot: "/repo",
    globalRoot: "/tmp/mentiko-global",
    get eventsDir() {
      return globalThis.__MENTIKO_CHAIN_RUN_EVENTS_DIR__;
    },
  },
  nsPath: jest.fn((namespaceId: string) => `/tmp/ns/${namespaceId}`),
  orgPath: jest.fn((namespaceId: string, orgId: string) => `/tmp/ns/${namespaceId}/orgs/${orgId}`),
}));

jest.mock("@/lib/api/audit-exec", () => ({
  execAuditLog: jest.fn(() => Promise.resolve()),
  shellEscape: (value: string) => value,
}));

jest.mock("@/lib/auth/auth-bridge", () => ({
  getSessionUser: jest.fn(() => Promise.resolve({
    id: "session-user-1",
    sessionId: "session-1",
    role: "admin",
    namespaceId: "default",
    orgId: "default",
  })),
}));

jest.mock("@/lib/agents/agent-loader", () => ({
  resolveChainAgents: jest.fn((agents) => agents),
}));

jest.mock("@/lib/agents/agent-profile-storage", () => ({
  getProfile: jest.fn(() => null),
  listProfiles: jest.fn(() => []),
}));

jest.mock("@/lib/secrets/secrets-store", () => ({
  getSecretsEnvVars: jest.fn(() => ({})),
  resolveProfileEnvVars: jest.fn(() => ({})),
}));

jest.mock("@/lib/workspaces/workspace-storage", () => ({
  getWorkspace: jest.fn(() => null),
  listWorkspaces: jest.fn(() => []),
}));

jest.mock("@/lib/webhooks/webhook-utils", () => ({
  fireWebhooks: jest.fn(() => Promise.resolve()),
}));

jest.mock("@/lib/system/system-settings", () => ({
  resolveMaxConcurrentChains: jest.fn(() => 0),
}));

jest.mock("@/lib/tasks/task-store", () => ({
  taskMergeMeta: jest.fn(),
  taskUpdate: jest.fn(),
}));

jest.mock("@/lib/notifications/notification-server", () => ({
  createNotification: jest.fn(),
}));

jest.mock("@/lib/runs/child-env", () => ({
  buildChildEnv: jest.fn((env) => env),
}));

jest.mock("@/lib/ai-gateway/local-proxy-env", () => ({
  buildLocalAiGatewayProxyEnv: jest.fn(() => ({})),
}));

jest.mock("@/lib/runner-v2/flags", () => ({
  isRunnerV2Enabled: jest.fn(),
}));

jest.mock("@/lib/runner-v2/controller", () => ({
  startRunnerV2Launch: jest.fn(),
}));

jest.mock("@/lib/runner-v2/run-state", () => {
  const actual = jest.requireActual("@/lib/runner-v2/run-state");
  return {
    ...actual,
    updateRunJson: jest.fn(actual.updateRunJson),
  };
});

jest.mock("@/lib/auth/workspace-auth", () => ({
  resolveAuthorizedWorkspacePath: jest.fn(() => undefined),
}));

jest.mock("@/lib/links/link-run-runtime", () => ({
  resolveLinkRunsDir: jest.fn(),
}));

jest.mock("@/lib/auth/internal-api-auth", () => ({
  resolveInternalAuthSecret: jest.fn((scope: string) => `secret-${scope}`),
}));

jest.mock("@/lib/auth/session-token", () => ({
  mintSessionToken: jest.fn(() => Promise.resolve("session-token")),
  verifySessionToken: jest.fn(),
}));

jest.mock("@/lib/agents/run-agent-profile", () => ({
  resolveRunAgentProfile: jest.fn(() => undefined),
}));

jest.mock("@/lib/runs/run-provenance", () => ({
  shouldRecordTaskExecutionMetadata: jest.fn(() => true),
}));

jest.mock("@/lib/pty/pty-client", () => ({
  pty: { remove: jest.fn(() => Promise.resolve()) },
}));

const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;
const mockSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;
const mockIsRunnerV2Enabled = isRunnerV2Enabled as jest.MockedFunction<typeof isRunnerV2Enabled>;
const mockStartRunnerV2Launch = startRunnerV2Launch as jest.MockedFunction<typeof startRunnerV2Launch>;
const mockExecAuditLog = execAuditLog as jest.MockedFunction<typeof execAuditLog>;
const mockGetSessionUser = getSessionUser as jest.MockedFunction<typeof getSessionUser>;
let currentRunsDir = "";

declare global {
  var __MENTIKO_CHAIN_RUN_EVENTS_DIR__: string;
}

async function startMinimalRun(
  runId: string,
  metadata?: Record<string, unknown>,
  requestUrl = "http://localhost:3000/api/chains/run",
) {
  const { startChainRun } = await import("@/lib/runs/chain-run-service");
  return startChainRun({
    request: new Request(requestUrl),
    namespaceId: "default",
    orgId: "default",
    body: {
      runId,
      chain: {
        id: "test-chain",
        name: "Test Chain",
        description: "test chain",
        version: "1.0.0",
        config: { cli: "codex", monitor: true },
        agents: [{ id: "agent-a", name: "Agent A", prompt: "do it", emits: "done", triggers: ["manual-start"] }],
      },
      userPrompt: "ship it",
      ...(metadata ? { metadata } : {}),
    },
  });
}

describe("chain-run-service runner-v2 guard", () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockIsRunnerV2Enabled.mockImplementation((env) => env?.MENTIKO_RUNNER_V2 === "1");
    currentRunsDir = mkdtempSync(join(tmpdir(), "mentiko-runner-v2-runs-"));
    globalThis.__MENTIKO_CHAIN_RUN_EVENTS_DIR__ = join(currentRunsDir, "events");
    const { resolveLinkRunsDir } = await import("@/lib/links/link-run-runtime");
    (resolveLinkRunsDir as jest.MockedFunction<typeof resolveLinkRunsDir>).mockReturnValue(currentRunsDir);
    mockSpawnSync.mockImplementation((_command, args, options) => {
      const runDir = options?.env?.MENTIKO_RUN_DIR;
      const agentId = Array.isArray(args) ? args.at(-1) : undefined;
      if (runDir && agentId) {
        const runJsonPath = join(runDir, "run.json");
        const current = JSON.parse(readFileSync(runJsonPath, "utf8"));
        const session = `probe-${agentId}`;
        const now = new Date().toISOString();
        current.agents = [...(current.agents || []).filter((agent: { id?: string }) => agent.id !== agentId), {
          id: agentId,
          name: agentId,
          session,
          status: "running",
        }];
        current.sessions = [...new Set([...(current.sessions || []), session])];
        current.runnerV2 = {
          ...(current.runnerV2 || {}),
          attempts: [...(current.runnerV2?.attempts || []), {
            id: `attempt-${agentId}`,
            runId: options?.env?.MENTIKO_RUN_ID || current.id,
            agentId,
            phase: "instructions_submitted",
            leaseId: session,
            processEvidence: { processPid: 4321, processSpawnedAt: now, ptySessionId: session },
            instructionLedger: [],
            recoveryDecisionCount: 0,
            createdAt: now,
            updatedAt: now,
            transitions: [],
          }],
        };
        writeFileSync(runJsonPath, JSON.stringify(current));
      }
      return { status: 0, pid: 4321, stdout: "", stderr: "" } as ReturnType<typeof spawnSync>;
    });
    mockStartRunnerV2Launch.mockResolvedValue({ support: "supported", mode: "typed-plan" });
  });

  it("uses the typed launch path even when the retired flag is off", async () => {
    mockIsRunnerV2Enabled.mockReturnValue(false);

    await startMinimalRun("run-flag-off");

    expect(mockStartRunnerV2Launch).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-flag-off",
      cwd: "/repo",
      env: expect.objectContaining({ MENTIKO_RUN_ID: "run-flag-off" }),
    }));
    expect(mockIsRunnerV2Enabled).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("records the session actor on both lifecycle events and the run record", async () => {
    await startMinimalRun("run-session-actor");

    const run = JSON.parse(readFileSync(join(currentRunsDir, "run-session-actor", "run.json"), "utf8"));
    expect(run).toMatchObject({
      user_id: "session-user-1",
      session_id: "session-1",
      org_role: "admin",
    });
    expect(mockExecAuditLog).toHaveBeenNthCalledWith(
      1,
      "chain_start",
      expect.any(String),
      expect.objectContaining({
        user_id: "session-user-1",
        session_id: "session-1",
        org_role: "admin",
      }),
      expect.objectContaining({ userId: "session-user-1" }),
    );
    expect(mockExecAuditLog).toHaveBeenNthCalledWith(
      2,
      "chain_complete",
      expect.any(String),
      expect.objectContaining({
        user_id: "session-user-1",
        session_id: "session-1",
        org_role: "admin",
      }),
      expect.objectContaining({ userId: "session-user-1" }),
    );
  });

  it("refuses to start and writes no start event when no session actor resolves", async () => {
    mockGetSessionUser.mockResolvedValueOnce(null);

    await expect(startMinimalRun("run-without-actor")).rejects.toThrow("Session user required");

    expect(mockExecAuditLog).not.toHaveBeenCalled();
    expect(() => readFileSync(join(currentRunsDir, "run-without-actor", "run.json"), "utf8")).toThrow();
  });

  it("uses the internal HTTP origin for a run started through the public tenant URL", async () => {
    await startMinimalRun(
      "run-public-origin",
      undefined,
      "https://0.0.0.0:3000/api/chains/run",
    );

    expect(mockStartRunnerV2Launch).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({
        MENTIKO_WEB_URL: "http://127.0.0.1:3000",
      }),
    }));
  });

  it("fails closed when runner-v2 reports unsupported before any typed side effects", async () => {
    mockStartRunnerV2Launch.mockResolvedValue({
      support: "unsupported",
      reason: "runner-v2 contract must define invariants",
    });

    await expect(startMinimalRun("run-v2-unsupported")).rejects.toThrow("runner-v2 contract must define invariants");

    expect(mockStartRunnerV2Launch).toHaveBeenCalledWith(expect.objectContaining({
      chainName: "Test Chain",
      runId: "run-v2-unsupported",
      cwd: "/repo",
      env: expect.objectContaining({
        MENTIKO_RUN_ID: "run-v2-unsupported",
      }),
    }));
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("uses runner-v2 and avoids fallback shell spawn when the flag is on and supported", async () => {
    const child = new EventEmitter() as EventEmitter & { unref: jest.Mock };
    child.unref = jest.fn();
    mockStartRunnerV2Launch.mockResolvedValue({
      support: "supported",
      mode: "typed-plan",
      child: child as unknown as ChildProcess,
    });

    await startMinimalRun("run-v2-supported");

    expect(mockStartRunnerV2Launch).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-v2-supported",
      chainName: "Test Chain",
      env: expect.objectContaining({
        MENTIKO_RUN_ID: "run-v2-supported",
      }),
    }));
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("does not fallback to shell when typed bootstrap fails", async () => {
    mockStartRunnerV2Launch.mockResolvedValue({
      support: "unsupported",
      reason: "runner-v2 typed bootstrap timed out waiting for agent CLI readiness",
      fallbackAllowed: false,
    });

    await expect(startMinimalRun("run-v2-partial-failure")).rejects.toThrow("runner-v2 typed bootstrap timed out");

    expect(mockStartRunnerV2Launch).toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("persists a bounded category when the generic typed launcher rejects", async () => {
    const error = new Error("private launch path /srv/private/credential");
    error.name = "PrivateVendorError";
    mockStartRunnerV2Launch.mockRejectedValue(error);

    await expect(startMinimalRun("run-v2-launch-error-category")).rejects.toBe(error);

    const run = JSON.parse(readFileSync(
      join(currentRunsDir, "run-v2-launch-error-category", "run.json"),
      "utf8",
    ));
    expect(run).toMatchObject({
      status: "failed",
      error: "chain_launch_failed:Error",
      status_message: "chain launch failed: chain_launch_failed:Error",
      statusReason: { reason: "chain launch failed: chain_launch_failed:Error" },
    });
    expect(JSON.stringify(run)).not.toContain("/srv/private/credential");
  });

  it("stops PTY sessions recorded by a replacement run when launch failure is recorded", async () => {
    const child = new EventEmitter() as EventEmitter & { unref: jest.Mock; kill: jest.Mock };
    child.unref = jest.fn();
    child.kill = jest.fn();
    mockStartRunnerV2Launch.mockResolvedValue({ support: "supported", mode: "typed-plan", child: child as unknown as ChildProcess });

    await startMinimalRun("run-replacement-fail");
    const runJsonPath = join(currentRunsDir, "run-replacement-fail", "run.json");
    const runJson = JSON.parse(readFileSync(runJsonPath, "utf8"));
    runJson.sessions = ["replacement-pty"];
    writeFileSync(runJsonPath, JSON.stringify(runJson));

    const { updateRunJson } = await import("@/lib/runner-v2/run-state");
    jest.mocked(updateRunJson).mockClear();
    child.emit("error", new Error("task run re-point failed"));

    expect(updateRunJson).toHaveBeenCalledWith(runJsonPath, expect.any(Function));

    const { pty } = await import("@/lib/pty/pty-client");
    expect(pty.remove).toHaveBeenCalledWith("replacement-pty");
    expect(child.kill).toHaveBeenCalled();
    expect(JSON.parse(readFileSync(runJsonPath, "utf8"))).toMatchObject({
      status: "failed",
      sessions: ["replacement-pty"],
      error: "chain_launch_failed:Error",
      status_message: "chain launch failed: chain_launch_failed:Error",
      statusReason: { reason: "chain launch failed: chain_launch_failed:Error" },
    });
  });

  describe("decision phase launches (FIX 6: no blocking on slot admission)", () => {
    it("resolves before the runner-v2 launch (admission/bootstrap) completes", async () => {
      let resolveLaunch: ((result: Awaited<ReturnType<typeof startRunnerV2Launch>>) => void) | undefined;
      mockStartRunnerV2Launch.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve; }));

      const resultPromise = startMinimalRun("run-decision-deferred", {
        decisionId: "dec-1",
        decisionPhase: "options",
      });

      // The launch (which in production can block on acquireChainAdmission's
      // up-to-300s poll loop) is deliberately never resolved here. If the route
      // still awaited it synchronously, this race would time out instead of
      // returning the durable run pointer.
      const winner = await Promise.race([
        resultPromise.then(() => "resolved" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 50)),
      ]);

      expect(winner).toBe("resolved");
      await expect(resultPromise).resolves.toMatchObject({
        runId: "run-decision-deferred",
        status: "started",
      });
      expect(mockStartRunnerV2Launch).toHaveBeenCalledTimes(1);

      // run.json must already be the durable pointer even though the launch
      // itself is still in flight in the background.
      const runJson = JSON.parse(readFileSync(join(currentRunsDir, "run-decision-deferred", "run.json"), "utf8"));
      expect(runJson.status).toBe("running");

      // Resolve the deferred launch so it doesn't leak an unhandled rejection
      // or a dangling timer into a later test.
      resolveLaunch?.({ support: "supported", mode: "typed-plan" });
      await new Promise((resolve) => setImmediate(resolve));
    });

    it("still blocks on the launch for non-decision runs (unchanged behavior)", async () => {
      let resolveLaunch: ((result: Awaited<ReturnType<typeof startRunnerV2Launch>>) => void) | undefined;
      mockStartRunnerV2Launch.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve; }));

      const resultPromise = startMinimalRun("run-task-not-deferred");

      const winner = await Promise.race([
        resultPromise.then(() => "resolved" as const),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 50)),
      ]);
      expect(winner).toBe("timeout");

      resolveLaunch?.({ support: "supported", mode: "typed-plan" });
      await expect(resultPromise).resolves.toMatchObject({
        runId: "run-task-not-deferred",
        status: "started",
      });
    });

    it("marks the run failed in the background when the deferred launch is unsupported", async () => {
      let resolveLaunch: ((result: Awaited<ReturnType<typeof startRunnerV2Launch>>) => void) | undefined;
      mockStartRunnerV2Launch.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve; }));

      const result = await startMinimalRun("run-decision-deferred-fail", {
        decisionId: "dec-2",
        decisionPhase: "questions",
      });
      expect(result).toMatchObject({ runId: "run-decision-deferred-fail", status: "started" });

      resolveLaunch?.({ support: "unsupported", reason: "runner-v2 contract missing" });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const runJson = JSON.parse(readFileSync(join(currentRunsDir, "run-decision-deferred-fail", "run.json"), "utf8"));
      expect(runJson.status).toBe("failed");
      expect(runJson.error).toBe("runner-v2 contract missing");
    });
  });

  it("runs the typed dry-run probe through the service when explicitly requested", async () => {
    const { buildChildEnv } = await import("@/lib/runs/child-env");
    (buildChildEnv as jest.MockedFunction<typeof buildChildEnv>).mockImplementation((env) => ({ ...env, NODE_ENV: "test", MENTIKO_RUNNER_V2: "1" } as ReturnType<typeof buildChildEnv>));
    await startMinimalRun("run-v2-probe", { runnerV2Probe: true });

    expect(mockStartRunnerV2Launch).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();

    const { readFileSync, existsSync } = await import("fs");
    const probePath = join(currentRunsDir, "run-v2-probe", "runner-v2-probe.json");
    expect(existsSync(probePath)).toBe(true);
    expect(JSON.parse(readFileSync(probePath, "utf8"))).toMatchObject({
      status: "ok",
      plan: {
        action: "route",
        launches: [{ kind: "single" }],
      },
      adapter: {
        effectsApplied: ["event-side-effects"],
      },
    });
    expect(JSON.parse(readFileSync(join(currentRunsDir, "run-v2-probe", "run.json"), "utf8"))).toMatchObject({
      status: "completed",
      status_message: "runner-v2 typed dry-run probe completed",
    });
  });

  it("runs the typed live probe through the service only with explicit live metadata", async () => {
    const { buildChildEnv } = await import("@/lib/runs/child-env");
    (buildChildEnv as jest.MockedFunction<typeof buildChildEnv>).mockImplementation((env) => ({ ...env, NODE_ENV: "test", MENTIKO_RUNNER_V2: "1" } as ReturnType<typeof buildChildEnv>));
    await startMinimalRun("run-v2-live-probe", {
      runnerV2Probe: true,
      runnerV2ProbeMode: "live",
    });

    expect(mockStartRunnerV2Launch).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockSpawnSync).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/runner-v2-launch-agent/), expect.any(String), "reviewer"],
      expect.objectContaining({ env: expect.objectContaining({ MENTIKO_RUNNER_V2: "1" }) }),
    );

    const { readFileSync } = await import("fs");
    const probePath = join(currentRunsDir, "run-v2-live-probe", "runner-v2-probe.json");
    expect(JSON.parse(readFileSync(probePath, "utf8"))).toMatchObject({
      status: "ok",
      mode: "live",
      adapter: {
        launchesStarted: [{ command: expect.stringMatching(/runner-v2-launch-agent.*reviewer/) }],
      },
    });
    expect(readFileSync(
      join(globalThis.__MENTIKO_CHAIN_RUN_EVENTS_DIR__, "archive", "run-probe-writer-draft-ready.event"),
      "utf8",
    )).toContain("processed: true");
    expect(JSON.parse(readFileSync(join(currentRunsDir, "run-v2-live-probe", "run.json"), "utf8"))).toMatchObject({
      status: "completed",
      status_message: "runner-v2 typed live probe completed",
    });
  });

  it("runs the typed live probe with external-effects dispatch only when explicitly requested", async () => {
    const { buildChildEnv } = await import("@/lib/runs/child-env");
    (buildChildEnv as jest.MockedFunction<typeof buildChildEnv>).mockImplementation((env) => ({ ...env, NODE_ENV: "test", MENTIKO_RUNNER_V2: "1" } as ReturnType<typeof buildChildEnv>));
    await startMinimalRun("run-v2-live-dispatch-probe", {
      runnerV2Probe: true,
      runnerV2ProbeMode: "live",
      runnerV2DispatchExternalEffects: true,
    });

    const { readFileSync, existsSync } = await import("fs");
    const probeDir = join(currentRunsDir, "run-v2-live-dispatch-probe", "runner-v2-probe");
    const probePath = join(currentRunsDir, "run-v2-live-dispatch-probe", "runner-v2-probe.json");
    expect(JSON.parse(readFileSync(probePath, "utf8"))).toMatchObject({
      status: "ok",
      mode: "live",
      externalDispatch: {
        dispatched: 3,
        failed: 0,
      },
    });
    expect(existsSync(join(probeDir, "external-effects.jsonl"))).toBe(true);
    expect(readFileSync(join(probeDir, "external-effects.dispatch.jsonl"), "utf8")).toContain("\"status\":\"dispatched\"");
  });
});
