/** @jest-environment node */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockRunsDir = mkdtempSync(join(tmpdir(), "run-lifecycle-api-"));
const mockStateDir = join(mockRunsDir, "state");
const mockTerminateRunProcess = jest.fn().mockResolvedValue(undefined);

jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("default"),
  getOrgIdFromRequest: jest.fn().mockResolvedValue("default"),
  getNamespaceConfig: jest.fn().mockImplementation(() => Promise.resolve({ stateDir: mockStateDir })),
}));
jest.mock("@/lib/links/link-run-runtime", () => ({
  resolveLinkRunsDir: jest.fn(() => mockRunsDir),
}));
jest.mock("@/lib/auth/run-acl", () => ({
  checkRunAccess: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock("@/lib/auth/rbac-auth", () => ({
  requirePermission: jest.fn().mockResolvedValue(null),
}));
jest.mock("@/lib/auth/session-token", () => ({
  mintSessionToken: jest.fn().mockResolvedValue("test-session-token"),
}));
jest.mock("@/lib/pty/pty-client", () => ({ pty: { remove: jest.fn().mockResolvedValue(undefined) } }));
jest.mock("@/lib/runs/run-process", () => ({
  terminateRunProcess: (...args: unknown[]) => mockTerminateRunProcess(...args),
}));
jest.mock("@/lib/tasks/task-store", () => ({ taskMergeRunMeta: jest.fn() }));
jest.mock("@/lib/system/system-logger", () => ({ writeLog: jest.fn() }));

import { POST as stopRun } from "./[id]/stop/route";
import { POST as approveRun } from "./[id]/approve/route";
import { GET as getRunStatus } from "./[id]/status/route";
import { POST as resumeRun } from "./[id]/resume/route";

const runId = "run-130";
const runFile = () => join(mockRunsDir, runId, "run.json");
const context = { params: Promise.resolve({ id: runId }) };

function seedRun(status: "running" | "blocked" = "running") {
  const runDir = join(mockRunsDir, runId);
  mkdirSync(runDir, { recursive: true });
  mkdirSync(mockStateDir, { recursive: true });
  writeFileSync(runFile(), JSON.stringify({
    id: runId,
    chain: "regression",
    chainId: "chain-130",
    goal: "Exercise a run lifecycle API",
    started: "2026-12-15T00:00:00.000Z",
    status,
    agents: [{ id: "worker", name: "Worker", session: "session-130", status: "running" }],
  }));
}

describe("run lifecycle API routes", () => {
  afterAll(() => rmSync(mockRunsDir, { recursive: true, force: true }));

  beforeEach(() => {
    rmSync(mockRunsDir, { recursive: true, force: true });
    seedRun();
    mockTerminateRunProcess.mockClear();
  });

  it("stops active runs and persists terminal agent state", async () => {
    const response = await stopRun(new Request("http://localhost/api/runs/run-130/stop", { method: "POST" }) as never, context);
    const persisted = JSON.parse(readFileSync(runFile(), "utf8"));

    expect(response.status).toBe(200);
    expect(persisted.status).toBe("stopped");
    expect(persisted.agents[0].status).toBe("stopped");
    expect(mockTerminateRunProcess).toHaveBeenCalledWith(runId);
  });

  it("records approval and returns the run to running", async () => {
    seedRun("blocked");
    const response = await approveRun(new Request("http://localhost/api/runs/run-130/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    }) as never, context);
    const run = JSON.parse(readFileSync(runFile(), "utf8"));
    const approval = JSON.parse(readFileSync(join(mockRunsDir, runId, "approval.json"), "utf8"));

    expect(response.status).toBe(200);
    expect(run.status).toBe("running");
    expect(approval.status).toBe("approved");
    expect(approval.at).toEqual(expect.any(String));
  });

  it("reports the persisted run and agent statuses", async () => {
    const response = await getRunStatus(new Request("http://localhost/api/runs/run-130/status") as never, context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      id: runId,
      status: "running",
      agents: [{ id: "worker", status: "running" }],
    });
  });

  it("rejects resuming a run that is already active", async () => {
    const response = await resumeRun(new Request("http://localhost/api/runs/run-130/resume", { method: "POST" }) as never, context);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.message).toBe("Run is already running");
    expect(mockTerminateRunProcess).not.toHaveBeenCalled();
  });
});
