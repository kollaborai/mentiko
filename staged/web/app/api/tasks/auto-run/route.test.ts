/**
 * @jest-environment node
 */

const mockCheckAuth = jest.fn();
jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: (...args: unknown[]) => mockCheckAuth(...args),
}));

const mockExistsSync = jest.fn();
const mockReaddirSync = jest.fn();
const mockReadFileSync = jest.fn();
const mockStatSync = jest.fn();
jest.mock("fs", () => ({
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  readdirSync: (...args: unknown[]) => mockReaddirSync(...args),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  statSync: (...args: unknown[]) => mockStatSync(...args),
}));

const mockWithRunJsonLock = jest.fn((_path: string, callback: () => unknown) => callback());
const mockWriteRunJsonAtomic = jest.fn();
jest.mock("@/lib/runs/run-json-lock", () => ({
  withRunJsonLock: (...args: unknown[]) => mockWithRunJsonLock(args[0] as string, args[1] as () => unknown),
  writeRunJsonAtomic: (...args: unknown[]) => mockWriteRunJsonAtomic(...args),
}));

const mockResolveLinkRunsDir = jest.fn();
jest.mock("@/lib/links/link-run-runtime", () => ({
  resolveLinkRunsDir: (...args: unknown[]) => mockResolveLinkRunsDir(...args),
}));

jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("default"),
  getOrgIdFromRequest: jest.fn().mockResolvedValue("default"),
  getNamespaceConfig: jest.fn().mockResolvedValue({
    namespaceId: "default",
    orgId: "default",
    chainsDir: "/tmp/mentiko-test/chains",
  }),
}));

const mockReadSystemSettings = jest.fn();
jest.mock("@/lib/system/system-settings", () => ({
  readSystemSettings: (...args: unknown[]) => mockReadSystemSettings(...args),
  resolveMaxConcurrentChains: jest.fn().mockReturnValue(10),
}));

const defaultSystemSettings = {
  auto_run_enabled: true,
  max_concurrent_runs: 10,
};

const mockIsTaskReady = jest.fn();
const mockReconcileActiveAutoRunTasks = jest.fn();
const mockReconcileTaskActiveRun = jest.fn();
const mockGetAutoRunCandidates = jest.fn();
// canAdmitAutoRun is intentionally the REAL implementation, not a hand-tuned
// mock: triggerAutoRun's whole point (funnel through the shared gate) is that
// a fixture the real invariant would reject must actually fail here, not be
// papered over by a return value we control. jest.requireActual bypasses the
// mock only for THIS module -- its internal isTaskReady/findActiveRunForTask
// calls still resolve taskGet/fs/nsPath through the mocks registered in this
// file, so the predicate runs for real against realistic fixture data.
const actualAutoRun = jest.requireActual("@/lib/runs/auto-run") as typeof import("@/lib/runs/auto-run");
const mockCanAdmitAutoRun = jest.fn(actualAutoRun.canAdmitAutoRun);
// buildRunsSnapshot / removeRunFromSnapshot stay REAL: they read fs through the
// mocks registered above, so fixtures that stage run.json dirs feed the
// snapshot exactly like they fed the old per-call scans.
const mockBuildRunsSnapshot = jest.fn(actualAutoRun.buildRunsSnapshot);
jest.mock("@/lib/runs/auto-run", () => ({
  buildRunsSnapshot: (...args: Parameters<typeof actualAutoRun.buildRunsSnapshot>) => mockBuildRunsSnapshot(...args),
  removeRunFromSnapshot: (...args: Parameters<typeof actualAutoRun.removeRunFromSnapshot>) =>
    actualAutoRun.removeRunFromSnapshot(...args),
  getAutoRunCandidates: (...args: unknown[]) => mockGetAutoRunCandidates(...args),
  isTaskReady: (...args: unknown[]) => mockIsTaskReady(...args),
  reconcileActiveAutoRunTasks: (...args: unknown[]) => mockReconcileActiveAutoRunTasks(...args),
  reconcileTaskActiveRun: (...args: unknown[]) => mockReconcileTaskActiveRun(...args),
  canAdmitAutoRun: (...args: Parameters<typeof actualAutoRun.canAdmitAutoRun>) => mockCanAdmitAutoRun(...args),
}));

const mockTaskGet = jest.fn();
const mockTaskUpdate = jest.fn();
const mockTaskClaimMetadataKeyIfUnset = jest.fn();
const mockTaskAddDep = jest.fn();
const mockTaskMutateMetadata = jest.fn();
const mockTaskUpdateIfUnchanged = jest.fn();
let mockExecuteGate: unknown;
jest.mock("@/lib/tasks/task-store", () => ({
  taskGet: (...args: unknown[]) => {
    const task = mockTaskGet(...args);
    return task ? { revision: 0, ...task, metadata: { ...task.metadata, ...(mockExecuteGate ? { auto_run_execute_directly_gate: mockExecuteGate } : {}) } } : task;
  },
  taskUpdate: (...args: unknown[]) => mockTaskUpdate(...args),
  taskClaimMetadataKeyIfUnset: (...args: unknown[]) => {
    const claimed = mockTaskClaimMetadataKeyIfUnset(...args);
    if (claimed && args[2] === "auto_run_execute_directly_gate") mockExecuteGate = (args[3] as Record<string, unknown>).auto_run_execute_directly_gate;
    if (claimed && (args[2] === "analysis_job_id" || args[2] === "generation_job_id")) {
      const task = mockTaskGet(args[0], args[1], args[4]);
      if (task) task.metadata = { ...task.metadata, ...(args[3] as Record<string, unknown>) };
    }
    return claimed;
  },
  taskAddDep: (...args: unknown[]) => mockTaskAddDep(...args),
  taskMutateMetadata: (...args: unknown[]) => mockTaskMutateMetadata(...args),
  taskUpdateIfUnchanged: (...args: unknown[]) => mockTaskUpdateIfUnchanged(...args),
}));

const mockLocateTaskRun = jest.fn();
jest.mock("@/lib/tasks/task-run-locator", () => {
  const actual = jest.requireActual("@/lib/tasks/task-run-locator");
  return {
    ...actual,
    locateTaskRun: (...args: unknown[]) => mockLocateTaskRun(...args),
  };
});

const mockTriggerAutoRunScan = jest.fn();
jest.mock("@/lib/runs/auto-run-service", () => ({
  triggerAutoRunScan: (...args: unknown[]) => mockTriggerAutoRunScan(...args),
}));

const mockCreateTaskDecision = jest.fn();
jest.mock("@/lib/tasks/task-decision-link", () => ({
  createTaskDecision: (...args: unknown[]) => mockCreateTaskDecision(...args),
}));

const mockStartDecisionResearch = jest.fn();
jest.mock("@/lib/decisions/decision-chain-dispatch", () => ({
  startDecisionResearch: (...args: unknown[]) => mockStartDecisionResearch(...args),
}));

const mockListWorkspaces = jest.fn();
const mockResolveAutoRunPolicy = jest.fn().mockReturnValue(true);
jest.mock("@/lib/workspaces/workspace-storage", () => ({
  getWorkspace: jest.fn(),
  listWorkspaces: (...args: unknown[]) => mockListWorkspaces(...args),
  resolveAutoRun: (...args: unknown[]) => mockResolveAutoRunPolicy(...args),
}));

const mockGetJob = jest.fn();
const mockListJobs = jest.fn();
jest.mock("@/lib/runs/job-store", () => ({
  getJob: (...args: unknown[]) => mockGetJob(...args),
  listJobs: (...args: unknown[]) => mockListJobs(...args),
}));

const mockListDecisions = jest.fn();
const mockUpdateDecision = jest.fn();
jest.mock("@/lib/decisions/decision-storage", () => ({
  listDecisions: (...args: unknown[]) => mockListDecisions(...args),
  updateDecision: (...args: unknown[]) => mockUpdateDecision(...args),
}));

jest.mock("@/lib/chains/chain-utils", () => ({
  getAllChains: jest.fn().mockReturnValue([]),
  buildChainSummary: jest.fn().mockReturnValue("No chains available."),
}));

jest.mock("@/lib/generation/generation-template-storage", () => ({
  getTemplate: jest.fn().mockReturnValue({ content: "{{TASK_CONTEXT}}\n{{CHAIN_CATALOG}}\n{{WORKSPACE_CONTEXT}}" }),
}));

jest.mock("@/lib/system/template-resolver", () => ({
  resolveTemplate: jest.fn().mockImplementation((_template: string, vars: Record<string, string>) =>
    [vars.TASK_CONTEXT, vars.CHAIN_CATALOG, vars.WORKSPACE_CONTEXT].filter(Boolean).join("\n"),
  ),
}));

jest.mock("@/lib/config", () => {
  const cfg = {
    cliBin: "claude",
    runsDir: "/tmp/mentiko-test/runs",
    namespaceId: "default",
    orgId: "default",
  };
  return {
    __esModule: true,
    default: cfg,
    nsPath: (_nsId: string, ...segments: string[]) => ["/tmp/mentiko-test/default", ...segments].join("/"),
    orgPath: (nsId: string, orgId: string, ...segments: string[]) => ["/tmp/mentiko-test", nsId, "orgs", orgId, ...segments].join("/"),
  };
});

jest.mock("@/lib/auth/workspace-auth", () => ({
  resolveAuthorizedWorkspacePath: jest.fn((_namespaceId, _orgId, workspacePath) => workspacePath),
}));

// Ledger IO mocked in-memory (real file ledger has its own suite); envelope
// builder, hash, and fingerprint stay REAL so these tests prove the actual
// deterministic-rejection flow.
const mockFindGeneratedChainRejection = jest.fn();
const mockRecordGeneratedChainRejection = jest.fn();
jest.mock("@/lib/chains/generated-chain-rejections", () => ({
  ...jest.requireActual("@/lib/chains/generated-chain-rejections"),
  findGeneratedChainRejection: (...args: unknown[]) => mockFindGeneratedChainRejection(...args),
  recordGeneratedChainRejection: (...args: unknown[]) => mockRecordGeneratedChainRejection(...args),
}));
import {
  buildGeneratedChainRejectionEnvelope,
  generatedChainRejectionFingerprint,
} from "@/lib/chains/generated-chain-rejections";

import { POST } from "./route";

function makeRequest(body: Record<string, unknown>, headers?: Record<string, string>) {
  return new Request("http://localhost:3000/api/tasks/auto-run", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer internal-secret",
      "x-namespace-id": "default",
      "x-org-id": "default",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function taskRunResponse(init?: RequestInit) {
  const body = JSON.parse(String(init?.body || "{}"));
  return jsonResponse({ success: true, data: { runId: body.runId } });
}

describe("POST /api/tasks/auto-run", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExecuteGate = undefined;
    mockCheckAuth.mockResolvedValue(true);
    mockReadSystemSettings.mockReturnValue(defaultSystemSettings);
    mockIsTaskReady.mockReturnValue({ ready: true, deps: [], blockingDeps: [] });
    mockReconcileActiveAutoRunTasks.mockReturnValue(0);
    mockReconcileTaskActiveRun.mockReturnValue({ activeRun: null, reconciled: false });
    mockGetJob.mockReturnValue(null);
    mockListJobs.mockReturnValue([]);
    mockListDecisions.mockReturnValue([]);
    mockUpdateDecision.mockResolvedValue(undefined);
    mockStartDecisionResearch.mockResolvedValue({ runId: "run-decision-research" });
    mockGetAutoRunCandidates.mockReturnValue([]);
    mockTaskClaimMetadataKeyIfUnset.mockReturnValue(true);
    mockTaskUpdateIfUnchanged.mockImplementation((org: unknown, id: unknown, revision: number, fields: unknown, ns: unknown) => {
      mockTaskUpdate(org, id, fields, ns);
      const metadata = (fields as { metadata?: Record<string, unknown> }).metadata;
      if (metadata && "auto_run_execute_directly_gate" in metadata) mockExecuteGate = metadata.auto_run_execute_directly_gate;
      const task = mockTaskGet(org, id, ns);
      if (task && metadata) task.metadata = metadata;
      return { ok: true, version: revision + 1 };
    });
    mockTaskMutateMetadata.mockImplementation(
      (org: string, id: string, mutate: (m: Record<string, unknown>, task: { status: string }) => Record<string, unknown> | null, ns: string) => {
        const task = mockTaskGet(org, id, ns);
        if (!task) return { ok: false, reason: "not_found" };
        const metadata = mutate(task.metadata ?? {}, task);
        if (metadata) { mockTaskUpdate(org, id, { metadata }, ns); task.metadata = metadata; }
        return { ok: true, task: { ...task, metadata: metadata ?? task.metadata ?? {} }, version: 1 };
      },
    );
    mockExistsSync.mockReturnValue(false);
    mockReaddirSync.mockReturnValue([]);
    mockReadFileSync.mockReturnValue("{}");
    mockStatSync.mockReturnValue({ mtimeMs: Date.now() });
    mockResolveLinkRunsDir.mockReturnValue("/tmp/mentiko-test/default/orgs/default/runs");
    mockListWorkspaces.mockReturnValue([]);
    mockResolveAutoRunPolicy.mockReturnValue(true);
    mockFindGeneratedChainRejection.mockReturnValue(undefined);
    global.fetch = jest.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: { jobId: "job-analysis", status: "pending" },
    })) as jest.Mock;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("forwards worker bearer auth and task context when starting analysis", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Implement auto-run",
      description: "Make ready tasks analyze and run",
      status: "open",
      issue_type: "task",
      priority: 1,
      workspace_id: "/repo",
      metadata: { auto_run: true },
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);

    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(String(url)).toBe("http://localhost:3000/api/jobs");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer internal-secret",
      "x-namespace-id": "default",
      "x-org-id": "default",
    });

    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      type: "recommend",
      taskId: "TASK-1",
      input: {
        workspacePath: "/repo",
        namespaceId: "default",
        orgId: "default",
        task: {
          title: "Implement auto-run",
          description: "Make ready tasks analyze and run",
          type: "task",
          priority: 1,
        },
      },
    });
    expect(body.input.chainCatalog).toBeUndefined();
  });

  it("clears a missing analysis job so auto-run can retry", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Analyze again",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-missing",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue(null);

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "analysis_missing",
      jobId: "job-missing",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-1",
      {
        metadata: expect.objectContaining({
          analysis_job_id: undefined,
          analysis_status: "missing",
          auto_run_retries: 1,
        }),
      },
      "default",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("increments retries when an analysis job failed", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Analyze failed",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-failed",
        analysis_status: "running",
        auto_run_retries: 2,
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-failed",
      type: "recommend",
      status: "failed",
      error: "Run blocked",
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      error: "Analysis job failed: Run blocked",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-1",
      {
        status: "blocked",
        metadata: expect.objectContaining({
          analysis_job_id: undefined,
          analysis_status: "failed",
          auto_run_retries: 3,
          last_run_decision_required: true,
          auto_run_paused: true,
        }),
      },
      "default",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // Regression: CHOR-001 (2026-07-20) -- a generate job failing the delivery
  // contract validator used to just increment auto_run_retries and drop the
  // reason on the floor; the next attempt re-sent the exact same prompt with
  // no idea what had been rejected. The failure reason must now be persisted
  // so the next generate_new attempt can use it as corrective guidance (see
  // "starts generation with corrective guidance..." below).
  it("persists the failed generation job's error as corrective guidance for the next retry", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Generate again",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        generation_job_id: "job-failed-gen",
        generation_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-failed-gen",
      type: "generate",
      status: "failed",
      error: "generated chain delivery contract invalid: delivery generated chains require an agent with edit_files authority",
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.triggered).toBe(false);
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-1",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "failed",
          auto_run_retries: 1,
          generation_last_error: "generated chain delivery contract invalid: delivery generated chains require an agent with edit_files authority",
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default");
  });

  it("parks an in-progress task for human attention when its failed generation job exhausts retries", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-140",
      title: "Generate after a cap timeout",
      status: "in_progress",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        generation_job_id: "job-failed-gen",
        generation_status: "failed",
        auto_run_retries: 2,
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-failed-gen",
      type: "generate",
      status: "failed",
      error: "waited 314s for a chain slot (limit 4)",
    });

    const response = await POST(makeRequest({ taskId: "TASK-140" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-140",
      action: "decision_required",
      reason: "Generation job failed: waited 314s for a chain slot (limit 4)",
      retryCount: 3,
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-140",
      {
        status: "blocked",
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "failed",
          auto_run_retries: 3,
          last_run_decision_required: true,
          auto_run_paused: true,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).not.toHaveBeenCalled();
  });

  it("parks an in-progress task for human attention when its failed analysis job exhausts retries", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-140",
      title: "Analyze after a cap timeout",
      status: "in_progress",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-failed-analysis",
        analysis_status: "failed",
        auto_run_retries: 2,
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-failed-analysis",
      type: "recommend",
      status: "failed",
      error: "waited 314s for a chain slot (limit 4)",
    });

    const response = await POST(makeRequest({ taskId: "TASK-140" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-140",
      action: "decision_required",
      reason: "Analysis job failed: waited 314s for a chain slot (limit 4)",
      retryCount: 3,
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-140",
      {
        status: "blocked",
        metadata: expect.objectContaining({
          analysis_job_id: undefined,
          analysis_status: "failed",
          auto_run_retries: 3,
          last_run_decision_required: true,
          auto_run_paused: true,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).not.toHaveBeenCalled();
  });

  it("clears a missing generation job so auto-run can retry", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Generate again",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        generation_job_id: "job-missing",
        generation_status: "running",
      },
    });
    mockGetJob.mockReturnValue(null);

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "generation_missing",
      jobId: "job-missing",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-1",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "missing",
          generation_last_error: "Chain generation job record is missing: job-missing",
          auto_run_retries: 1,
        }),
      },
      "default",
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default");
  });

  it("prefers task.workspace_id over stale metadata workspace_path", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Implement auto-run",
      description: "Make ready tasks analyze and run",
      status: "open",
      issue_type: "task",
      priority: 1,
      workspace_id: "/repo/live",
      metadata: { auto_run: true, workspace_path: "/repo/stale" },
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);

    expect(res.status).toBe(200);
    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.input.workspacePath).toBe("/repo/live");
  });

  it("lets an explicit task opt-in run while its workspace default is disabled", async () => {
    // Product contract: workspace off means new tasks inherit off, but a person
    // may turn an individual task on. The workspace is a default, never a
    // second veto after explicit task auto_run:true.
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Blocked by workspace policy",
      status: "open",
      issue_type: "task",
      priority: 1,
      workspace_id: "/repo/acme-web",
      metadata: { auto_run: true, workspace_id: "acme-web" },
    });
    mockListWorkspaces.mockReturnValue([
      { id: "acme-web", name: "Acme Web", path: "/repo/acme-web", auto_run: "disabled" },
    ]);
    mockResolveAutoRunPolicy.mockReturnValueOnce(false);

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-1",
      action: "analysis_started",
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("uses a path-matched disabled workspace as the inherited default when task auto_run is absent", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Should be gated by path-matched workspace",
      status: "open",
      issue_type: "task",
      priority: 1,
      workspace_id: "/repo/acme-web",
      // no metadata.workspace_id -- the only way to find this workspace is a path match
      metadata: {},
    });
    mockListWorkspaces.mockReturnValue([
      { id: "acme-web", name: "Acme Web", path: "/repo/acme-web", auto_run: "disabled" },
    ]);
    mockResolveAutoRunPolicy.mockReturnValueOnce(false);

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockListWorkspaces).toHaveBeenCalledWith("default", "default");
    expect(mockResolveAutoRunPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "acme-web", path: "/repo/acme-web" }),
      true,
    );
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "auto_run_disabled",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("reconciles and skips a task that already has an active run", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Already running",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, last_run_status: "stopped" },
    });
    mockReconcileTaskActiveRun.mockReturnValue({
      activeRun: { id: "run-active", status: "running", chain: "release-review" },
      reconciled: true,
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      runId: "run-active",
      action: "active_run_exists",
      reconciled: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("skips a task whose last run requires a decision", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Needs review",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_status: "completed",
        last_run_outcome: "partial_pass",
        last_run_decision_required: true,
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "decision_required",
      reason: "last run requires review",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("skips explicit task triggers when the assigned chain already completed", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Already completed",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-complete",
        last_run_status: "completed",
        last_run_decision_required: false,
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "already_completed",
      reason: "last execution run already completed",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not restart a completed assigned chain when a stale generation job id remains", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Already completed with stale generation job",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        generation_job_id: "job-generation",
        generation_status: "complete",
        last_run_id: "run-complete",
        last_run_status: "completed",
        last_run_decision_required: false,
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "already_completed",
      reason: "last execution run already completed",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockGetJob).not.toHaveBeenCalled();
  });

  it("does not resume a stopped in-progress run until lifecycle requests retry", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Resume existing run",
      status: "in_progress",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-stopped",
        last_run_status: "stopped",
        auto_run_retries: 2,
      },
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      taskId: "TASK-1",
      chainId: "release-review",
      status: "stopped",
      agents: [
        { id: "planner", status: "complete" },
        { id: "reviewer", status: "stopped" },
      ],
    }));
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: true,
      data: { runId: "run-stopped", resumeFrom: "reviewer" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "not_runnable",
      reason: "task status 'in_progress' is not runnable",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  it("resumes a terminal run from its persisted nondefault scope without reading the request root", async () => {
    const task = {
      id: "TASK-SCOPED-RESUME",
      title: "Resume scoped run",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-scoped-resume",
        last_run_status: "stopped",
        task_run_scope: {
          version: 1,
          taskId: "TASK-SCOPED-RESUME",
          runId: "run-scoped-resume",
          namespaceId: "tenant-a",
          orgId: "engineering",
        },
      },
    };
    mockTaskGet.mockReturnValue(task);
    mockLocateTaskRun.mockReturnValue({
      runsDir: "/scoped/tenant-a/orgs/engineering/runs",
      run: {
        id: "run-scoped-resume",
        taskId: "TASK-SCOPED-RESUME",
        chain: "Release Review",
        chainId: "release-review",
        goal: "Resume the scoped task run",
        started: "2026-07-15T12:00:00.000Z",
        status: "stopped",
        agents: [{ id: "reviewer", name: "Reviewer", session: "session", status: "stopped" }],
        metadata: { taskExecution: true },
      },
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: true,
      data: { runId: "run-scoped-resume", resumeFrom: "reviewer" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-SCOPED-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-SCOPED-RESUME",
      runId: "run-scoped-resume",
      action: "chain_resume",
    });
    expect(mockLocateTaskRun).toHaveBeenCalledWith(expect.objectContaining({
      namespaceId: "tenant-a",
      orgId: "engineering",
    }));
    expect(mockReadFileSync).toHaveBeenCalledWith(expect.stringContaining("run-scoped-resume/run.json"), "utf-8");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/runs/run-scoped-resume/resume"),
      expect.any(Object),
    );
  });

  it("pauses with Retry task guidance when the resume outcome is unknown and the run stays preparing", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-RESUME-FAILED",
      title: "Resume a preparing run",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-resume-failed",
        last_run_status: "stopped",
      },
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      taskId: "TASK-RESUME-FAILED",
      chainId: "release-review",
      status: "stopped",
      agents: [{ id: "reviewer", status: "pending" }],
    }));
    (global.fetch as jest.Mock).mockImplementation(async () => {
      mockReadFileSync.mockReturnValue(JSON.stringify({
        taskId: "TASK-RESUME-FAILED",
        chainId: "release-review",
        status: "preparing",
        agents: [{ id: "reviewer", status: "pending" }],
      }));
      return jsonResponse({ error: "Run is still preparing" }, 503);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME-FAILED" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-RESUME-FAILED",
      runId: "run-resume-failed",
      action: "resume_outcome_unknown",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-RESUME-FAILED",
      expect.objectContaining({
        metadata: expect.objectContaining({
          auto_run_paused: true,
          auto_run_paused_reason: expect.stringMatching(/Retry task/i),
        }),
      }),
      "default",
    );
    expect(mockTaskUpdate).not.toHaveBeenCalledWith(
      "default",
      "TASK-RESUME-FAILED",
      expect.objectContaining({ metadata: expect.objectContaining({ auto_run_retries: expect.any(Number) }) }),
      "default",
    );
  });

  it("does not retry a task when its persisted scope is missing", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-BROKEN-SCOPE",
      title: "Broken scoped run",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-missing-scoped",
        last_run_status: "retry_requested",
        task_run_scope: {
          version: 1,
          taskId: "TASK-BROKEN-SCOPE",
          runId: "run-missing-scoped",
          namespaceId: "tenant-a",
          orgId: "engineering",
        },
      },
    });
    mockLocateTaskRun.mockImplementation(() => {
      throw new Error("missing scoped run");
    });

    const res = await POST(makeRequest({ taskId: "TASK-BROKEN-SCOPE" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-BROKEN-SCOPE",
      action: "task_run_scope_invalid",
    });
    expect(mockReadFileSync).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not replace a stale audit run while the task remains in progress", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-1",
      title: "Run recommended chain",
      status: "in_progress",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-audit",
        last_run_status: "stopped",
      },
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      taskId: "TASK-1",
      chainId: "release-review",
      status: "stopped",
      agents: [
        { id: "advisor", status: "stopped" },
      ],
      metadata: {
        generationKind: "chain_recommendation",
      },
    }));
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/runs/run-audit/resume")) {
        return Promise.resolve(jsonResponse({ error: "audit run must not resume" }, 500));
      }
      if (String(url).includes("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: {
            chain: {
              name: "Release Review",
              config: {},
              agents: [{ id: "reviewer", prompt: "Review {TASK}" }],
            },
          },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-1" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-1",
      action: "not_runnable",
      reason: "task status 'in_progress' is not runnable",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  it("persists and forwards one exact task run scope before auto dispatch", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-SCOPE",
      title: "Record task scope",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
      },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { chain: { name: "Release Review", config: {}, agents: [] } },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-SCOPE" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    const persistedMetadata = mockTaskUpdate.mock.calls[0][2].metadata;
    const scope = persistedMetadata.task_run_scope;
    const runCall = (global.fetch as jest.Mock).mock.calls.find(([url]) =>
      String(url).endsWith("/api/chains/run"),
    );
    const runBody = JSON.parse(runCall![1].body as string);
    expect(body.data).toMatchObject({ triggered: true, taskId: "TASK-SCOPE", runId: scope.runId });
    expect(scope).toMatchObject({
      version: 1,
      taskId: "TASK-SCOPE",
      namespaceId: "default",
      orgId: "default",
      runId: expect.stringMatching(/^run-\d+-[a-f0-9]{8}$/),
    });
    expect(runBody).toMatchObject({
      runId: scope.runId,
      metadata: { task_run_scope: scope },
    });
  });

  it("admits the exact nested chainBinding payload created by POST /api/tasks/create", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-CREATED",
      title: "Run the created chain",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        chainBinding: {
          chain_id: "release-review",
          chain_name: "Release Review",
          auto_run: true,
        },
      },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { chain: { name: "Release Review", config: {}, agents: [] } },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) return Promise.resolve(taskRunResponse(init));
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-CREATED" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, taskId: "TASK-CREATED" });
    expect(global.fetch).toHaveBeenCalledWith(
      "http://localhost:3000/api/chains/release-review",
      expect.any(Object),
    );
  });

  it("blocks and clears the provisional scope when chain launch is rejected", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-LAUNCH-FAIL",
      title: "Record launch failure",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, chain_id: "release-review" },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (String(url).endsWith("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { chain: { name: "Release Review", config: {}, agents: [] } },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(jsonResponse({ error: "runner unavailable" }, 503));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-LAUNCH-FAIL" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-LAUNCH-FAIL",
      action: "task_run_launch_failed",
      error: "runner unavailable",
    });
    const provisionalScope = mockTaskUpdate.mock.calls[0][2].metadata.task_run_scope;
    const failureMetadata = mockTaskUpdate.mock.calls.at(-1)[2].metadata;
    expect(failureMetadata).not.toHaveProperty("task_run_scope");
    expect(mockTaskUpdate).toHaveBeenLastCalledWith(
      "default",
      "TASK-LAUNCH-FAIL",
      expect.objectContaining({
        status: "blocked",
        metadata: expect.objectContaining({
          auto_run_paused: true,
          auto_run_paused_reason: "runner unavailable",
          task_run_launch_failure: {
            version: 1,
            attempted_scope: provisionalScope,
            message: "runner unavailable",
          },
        }),
      }),
      "default",
    );
  });

  it("preserves typed resolved-chain validation details when auto-run launch is rejected", async () => {
    const validationDetail =
      "agents[0] violates TASK_LINKED_CHAIN_RUNTIME: in-run agents execute after admission";
    mockTaskGet.mockReturnValue({
      id: "TASK-RUNTIME-CONTRACT",
      title: "Reject impossible runtime contract",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, chain_id: "generated-chain" },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (String(url).endsWith("/api/chains/generated-chain")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { chain: { name: "Generated Chain", config: {}, agents: [] } },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(jsonResponse({
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid generated chain delivery contract",
            details: { errors: [validationDetail] },
          },
        }, 422));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RUNTIME-CONTRACT" }) as never);
    const body = await res.json();
    const expectedMessage = `Invalid generated chain delivery contract: ${validationDetail}`;

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-RUNTIME-CONTRACT",
      action: "task_run_launch_failed",
      error: expectedMessage,
    });
    expect(mockTaskUpdate).toHaveBeenLastCalledWith(
      "default",
      "TASK-RUNTIME-CONTRACT",
      expect.objectContaining({
        status: "blocked",
        metadata: expect.objectContaining({
          auto_run_paused: true,
          auto_run_paused_reason: expectedMessage,
          task_run_launch_failure: expect.objectContaining({
            message: expectedMessage,
          }),
        }),
      }),
      "default",
    );
  });

  it("blocks and clears the provisional scope when chain launch confirms another id", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-RUN-MISMATCH",
      title: "Reject mismatched run id",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, chain_id: "release-review" },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (String(url).endsWith("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { chain: { name: "Release Review", config: {}, agents: [] } },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(jsonResponse({ success: true, data: { runId: "run-other" } }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RUN-MISMATCH" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-RUN-MISMATCH",
      action: "task_run_launch_failed",
      error: "Chain run did not confirm the requested task run id",
    });
    const provisionalScope = mockTaskUpdate.mock.calls[0][2].metadata.task_run_scope;
    const failureMetadata = mockTaskUpdate.mock.calls.at(-1)[2].metadata;
    expect(failureMetadata).not.toHaveProperty("task_run_scope");
    expect(mockTaskUpdate).toHaveBeenLastCalledWith(
      "default",
      "TASK-RUN-MISMATCH",
      expect.objectContaining({
        status: "blocked",
        metadata: expect.objectContaining({
          auto_run_paused: true,
          task_run_launch_failure: expect.objectContaining({
            attempted_scope: provisionalScope,
            message: "Chain run did not confirm the requested task run id",
          }),
        }),
      }),
      "default",
    );
  });

  it("saves, assigns, and starts a run when a generation job completes", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-2",
      title: "Release review",
      description: "Review the release",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        last_run_id: "run-analysis",
        last_run_status: "complete",
        last_run_outcome: "complete",
        generation_job_id: "job-generation",
        generation_status: "running",
        workspace_path: "/repo",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "complete",
      result: {
        name: "Release Review Chain",
        version: "1.0",
        description: "Review a release",
        config: {},
        agents: [
          { id: "reviewer", name: "Reviewer", prompt: "Review {TASK}" },
        ],
      },
    });

    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/chains/save")) {
        return Promise.resolve(jsonResponse({ success: true, data: { path: "/chains/release-review-chain/chain.json" } }));
      }
      if (String(url).includes("/api/chains/release-review-chain")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: {
            chain: {
              name: "Release Review Chain",
              config: {},
              agents: [{ id: "reviewer", name: "Reviewer", prompt: "Review {TASK}" }],
            },
          },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url} ${init?.method || "GET"}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-2" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-2",
      runId: expect.stringMatching(/^run-\d+-[a-f0-9]{8}$/),
      action: "chain_run",
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls.map(([url]) => String(url))).toEqual([
      "http://localhost:3000/api/chains/save",
      "http://localhost:3000/api/chains/release-review-chain",
      "http://localhost:3000/api/chains/run",
    ]);
    expect(calls[0][1].headers).toMatchObject({
      Authorization: "Bearer internal-secret",
      "x-namespace-id": "default",
      "x-org-id": "default",
    });
    expect(JSON.parse(calls[0][1].body)).toMatchObject({
      name: "release-review-chain",
      chain: {
        name: "Release Review Chain",
        version: "1.0.0",
        agents: [
          {
            id: "reviewer",
            triggers: ["chain_start"],
            emits: "reviewer_complete",
          },
        ],
      },
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-2",
      expect.objectContaining({
        metadata: expect.objectContaining({
          chain_id: "release-review-chain",
          chain_name: "Release Review Chain",
          generation_status: "accepted",
        }),
      }),
      "default",
    );
  });

  it("records exact chain-save validation errors and schedules a corrected generation attempt", async () => {
    mockTaskGet.mockReturnValue({
      id: "CHOR-001",
      title: "Restore the lint gate",
      status: "open",
      issue_type: "chore",
      priority: 3,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis",
        analysis_status: "accepted",
        generation_job_id: "job-generation",
        generation_status: "complete",
        auto_run_retries: 1,
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "complete",
      result: {
        name: "Static Analysis Gate",
        metadata: {
          generated_chain_contract: {
            version: 1,
            mode: "delivery",
            acceptance_criteria: "The declared lint command reports zero violations.",
          },
        },
        agents: [{ $ref: "lint-fix-implementer" }],
      },
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid chain",
        details: {
          errors: [
            "agents[0].emits: required and must be non-empty",
            "delivery generated chains require an agent with edit_files authority",
          ],
        },
      },
    }, 422));

    const response = await POST(makeRequest({ taskId: "CHOR-001" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "CHOR-001",
      action: "generation_save_failed",
      error: expect.stringContaining("agents[0].emits"),
      retryCount: 2,
      retryLimit: 3,
      recoveryScheduled: true,
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "CHOR-001",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "failed",
          generation_last_error: expect.stringContaining(
            "delivery generated chains require an agent with edit_files authority",
          ),
          auto_run_retries: 2,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default");
  });

  // --- A4 deterministic-rejection policy (chain-contract-plan-of-record.md) ---

  const generatedResultChain = (name: string) => ({
    name,
    metadata: {
      generated_chain_contract: {
        version: 1,
        mode: "research",
        acceptance_criteria: "evidence exists",
      },
    },
    agents: [{ id: "observer", name: "Observer", prompt: "Observe", deliverable: "report", verification: "re-read" }],
  });

  const generationTask = (metadata: Record<string, unknown>) => ({
    id: "TASK-DET",
    title: "Deterministic policy",
    status: "open",
    issue_type: "task",
    priority: 2,
    metadata: {
      auto_run: true,
      analysis_job_id: "job-analysis",
      analysis_status: "accepted",
      generation_job_id: "job-generation",
      generation_status: "complete",
      ...metadata,
    },
  });

  it("uses the guided-regeneration allowance for a typed save rejection without consuming transient retries", async () => {
    mockTaskGet.mockReturnValue(generationTask({ auto_run_retries: 0 }));
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "complete",
      result: generatedResultChain("Fresh Rejection Chain"),
    });
    const envelope = buildGeneratedChainRejectionEnvelope({
      phase: "save",
      chain: generatedResultChain("Fresh Rejection Chain"),
      errors: ["the last generated-chain agent must declare final_verifier: true"],
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid generated chain delivery contract",
        details: { errors: [envelope.message], rejection: envelope },
      },
    }, 422));

    const response = await POST(makeRequest({ taskId: "TASK-DET" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-DET",
      action: "generation_rejected_regenerating",
      recoveryScheduled: true,
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-DET",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "rejected",
          generation_last_error: envelope.message,
          generation_rejection_fingerprints: [generatedChainRejectionFingerprint(envelope)],
          // The transient budget is untouched by a deterministic rejection.
          auto_run_retries: 0,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default");
  });

  it("stops immediately when a save rejection repeats an already-seen fingerprint", async () => {
    const envelope = buildGeneratedChainRejectionEnvelope({
      phase: "save",
      chain: generatedResultChain("Repeat Rejection Chain"),
      errors: ["the last generated-chain agent must declare final_verifier: true"],
    });
    mockTaskGet.mockReturnValue(generationTask({
      generation_rejection_fingerprints: [generatedChainRejectionFingerprint(envelope)],
    }));
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "complete",
      result: generatedResultChain("Repeat Rejection Chain"),
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid generated chain delivery contract",
        details: { errors: [envelope.message], rejection: envelope, duplicate: true },
      },
    }, 422));

    const response = await POST(makeRequest({ taskId: "TASK-DET" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-DET",
      action: "generation_stopped",
      reason: "deterministic_duplicate",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-DET",
      {
        metadata: expect.objectContaining({
          generation_status: "failed",
          generation_stop_reason: "deterministic_duplicate",
        }),
      },
      "default",
    );
    // An intentional stop schedules nothing further.
    expect(mockTriggerAutoRunScan).not.toHaveBeenCalled();
  });

  it("stops a previously rejected artifact before resubmitting it to save (recovery loop killer)", async () => {
    const chain = generatedResultChain("Recovered Rejected Chain");
    const envelope = buildGeneratedChainRejectionEnvelope({
      phase: "import",
      chain,
      errors: ["the last generated-chain agent must declare final_verifier: true"],
    });
    mockTaskGet.mockReturnValue(generationTask({
      generation_rejection_fingerprints: [generatedChainRejectionFingerprint(envelope)],
    }));
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "complete",
      result: chain,
    });
    mockFindGeneratedChainRejection.mockReturnValue(envelope);

    const response = await POST(makeRequest({ taskId: "TASK-DET" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-DET",
      action: "generation_stopped",
      reason: "deterministic_duplicate",
    });
    // The known-rejected candidate never reached /api/chains/save.
    const saveCalls = (global.fetch as jest.Mock).mock.calls
      .filter(([url]) => String(url).endsWith("/api/chains/save"));
    expect(saveCalls).toHaveLength(0);
  });

  it("refuses admission entirely for a task whose generation loop is stopped", async () => {
    const chain = generatedResultChain("Import Rejected Chain");
    const envelope = buildGeneratedChainRejectionEnvelope({
      phase: "import",
      chain,
      errors: ["agents[0].deliverable must name the concrete output this agent hands off"],
    });
    mockTaskGet.mockReturnValue(generationTask({
      auto_run_retries: 0,
      generation_rejection: envelope,
      generation_rejection_job_id: "job-generation",
      generation_rejection_fingerprints: [generatedChainRejectionFingerprint(envelope)],
      generation_stop_reason: "deterministic_duplicate",
    }));
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "failed",
      error: `generated chain delivery contract invalid: ${envelope.message}`,
    });

    const response = await POST(makeRequest({ taskId: "TASK-DET" }) as never);
    const body = await response.json();

    // The single admission gate (canAdmitAutoRun) owns the stop: the failed
    // job is never even inspected, nothing is updated, nothing is scheduled.
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-DET",
      action: "generation_stopped",
      reason: expect.stringContaining("deterministic_duplicate"),
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTriggerAutoRunScan).not.toHaveBeenCalled();
  });

  it("runs the one guided regeneration for a fresh import-door rejection", async () => {
    const chain = generatedResultChain("Import Fresh Rejection");
    const envelope = buildGeneratedChainRejectionEnvelope({
      phase: "import",
      chain,
      errors: ["agents[0].deliverable must name the concrete output this agent hands off"],
    });
    mockTaskGet.mockReturnValue(generationTask({
      auto_run_retries: 0,
      generation_rejection: envelope,
      generation_rejection_job_id: "job-generation",
      generation_rejection_fingerprints: [generatedChainRejectionFingerprint(envelope)],
    }));
    mockGetJob.mockReturnValue({
      id: "job-generation",
      type: "generate",
      status: "failed",
      error: `generated chain delivery contract invalid: ${envelope.message}`,
    });

    const response = await POST(makeRequest({ taskId: "TASK-DET" }) as never);
    const body = await response.json();

    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-DET",
      action: "generation_rejected_regenerating",
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-DET",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "rejected",
          generation_last_error: envelope.message,
          auto_run_retries: 0,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default");
  });

  it("starts generation when a completed recommendation has no existing chain", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-3",
      title: "Run smoke tests",
      description: "Run local smoke tests and fix failures",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis",
      type: "recommend",
      status: "complete",
      result: {
        recommendation: {
          chain_id: null,
          confidence: "none",
          rationale: "No existing chain handles smoke testing plus code repair.",
          suggested_approach: "Execute directly in one session.",
        },
      },
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: true,
      data: { jobId: "job-generation", status: "pending" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-3" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-3",
      jobId: "job-generation",
      action: "generation_started",
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "http://localhost:3000/api/jobs",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"type":"generate"'),
      }),
    );
    expect(mockTaskClaimMetadataKeyIfUnset).toHaveBeenCalledWith(
      "default",
      "TASK-3",
      "generation_job_id",
      expect.objectContaining({
        generation_job_id: expect.stringMatching(/^claim-/),
        generation_status: "starting",
        analysis_status: "accepted",
      }),
      "default",
      { expectedRevision: 0, metadataNumberLessThan: { key: "auto_run_retries", value: 3 } },
    );
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-3",
      expect.objectContaining({
        metadata: expect.objectContaining({
          generation_job_id: "job-generation",
          generation_status: "running",
          analysis_status: "accepted",
        }),
      }),
      "default",
    );
  });

  // Regression: CHOR-001 (2026-07-20). Reuses the cached recommendation path
  // above (analysis job already complete -> generate_new), but this time the
  // task carries a generation_last_error from a previous rejected attempt.
  // The retry must fold that error into the new generation prompt as
  // corrective guidance AND clear the field so a later, unrelated retry
  // doesn't inherit stale guidance.
  it("starts generation with corrective guidance when a prior attempt was rejected, then clears it", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-3",
      title: "Close TASK-001 with completion notes",
      description: "Close TASK-001 and document the audit.",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis",
        analysis_status: "running",
        generation_last_error: "generated chain delivery contract invalid: delivery generated chains require an agent with edit_files authority",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis",
      type: "recommend",
      status: "complete",
      result: {
        recommendation: {
          chain_id: null,
          confidence: "none",
          rationale: "No existing chain handles this task.",
        },
      },
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: true,
      data: { jobId: "job-generation-2", status: "pending" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-3" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, jobId: "job-generation-2" });

    const [, init] = (global.fetch as jest.Mock).mock.calls.find(
      ([url]: [string]) => url === "http://localhost:3000/api/jobs",
    );
    const requestBody = JSON.parse(init.body);
    expect(requestBody.input.prompt).toContain("PRIOR ATTEMPT REJECTED");
    expect(requestBody.input.prompt).toContain(
      "delivery generated chains require an agent with edit_files authority",
    );

    // consumed: cleared from the claim patch so it does not leak into a
    // later, unrelated generation attempt for this task
    expect(mockTaskClaimMetadataKeyIfUnset).toHaveBeenCalledWith(
      "default",
      "TASK-3",
      "generation_job_id",
      expect.objectContaining({ generation_last_error: undefined }),
      "default",
      { expectedRevision: 0, metadataNumberLessThan: { key: "auto_run_retries", value: 3 } },
    );
  });

  it("auto-accepts a hydrated recommend job whose result is enveloped as { output: \"<json>\" } instead of re-launching analysis (TASK-097 shape)", async () => {
    // job-store.ts hydrates a completed run's generation-result.json artifact
    // as { output: "<raw json string>" } for BOTH "generate" and "recommend"
    // job types (isGenerationArtifactJob). Reading job.result.recommendation
    // directly (pre-fix) is undefined for this shape and silently re-launches
    // analysis every scan even though the recommendation already completed.
    mockTaskGet.mockReturnValue({
      id: "TASK-097",
      title: "Add SSO support",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-097",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis-097",
      type: "recommend",
      status: "complete",
      result: {
        output: JSON.stringify({
          recommendation: {
            chain_id: null,
            confidence: "high",
            rationale: "No existing chain fits this task.",
            suggested_approach: "Generate a new chain.",
          },
        }),
      },
    });
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      success: true,
      data: { jobId: "job-generation-097", status: "pending" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-097" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-097",
      jobId: "job-generation-097",
      action: "generation_started",
    });
    // Must have auto-accepted straight into generation, NOT re-launched analysis.
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      "http://localhost:3000/api/jobs",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"type":"generate"'),
      }),
    );
  });

  it("auto-accepts a hydrated recommend job whose enveloped result is a BARE recommendation object -- assigns + runs the chain, no new analysis", async () => {
    // { output: "<json>" } where the inner json is the bare recommendation
    // { action, chain_id, ... } with NO { recommendation } wrapper. This is one
    // of the two legal artifact shapes (typed generation payload importer
    // normalizes with `obj.recommendation ?? obj`).
    mockTaskGet.mockReturnValue({
      id: "TASK-097",
      title: "Cut the release",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-097",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis-097",
      type: "recommend",
      status: "complete",
      result: {
        output: JSON.stringify({
          action: "use_existing",
          chain_id: "release-review",
          chain_name: "Release Review",
        }),
      },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: {
            chain: {
              name: "Release Review",
              config: {},
              agents: [{ id: "reviewer", prompt: "Review {TASK}" }],
            },
          },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-097" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-097",
      runId: expect.stringMatching(/^run-\d+-[a-f0-9]{8}$/),
      action: "chain_run",
    });
    // Assigned + ran the existing chain -- and crucially did NOT re-launch a
    // fresh /api/jobs analysis run.
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => String(url))).toEqual([
      "http://localhost:3000/api/chains/release-review",
      "http://localhost:3000/api/chains/run",
    ]);
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-097",
      { metadata: expect.objectContaining({ chain_id: "release-review", analysis_status: "accepted" }) },
      "default",
    );
  });

  it("auto-accepts a hydrated recommend job whose enveloped result is a WRAPPED recommendation and routes to use_existing (NOT generate_new)", async () => {
    // { output: "<json>" } where the inner json wraps the recommendation as
    // { recommendation: { action, chain_id } }. Passing the wrapper straight
    // into normalizeTaskChainRecommendation would find no top-level action and
    // default to generate_new -- the inner object must be extracted first.
    mockTaskGet.mockReturnValue({
      id: "TASK-097",
      title: "Cut the release",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-097",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis-097",
      type: "recommend",
      status: "complete",
      result: {
        output: JSON.stringify({
          recommendation: { action: "use_existing", chain_id: "release-review" },
        }),
      },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: {
            chain: {
              name: "Release Review",
              config: {},
              agents: [{ id: "reviewer", prompt: "Review {TASK}" }],
            },
          },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-097" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-097",
      runId: expect.stringMatching(/^run-\d+-[a-f0-9]{8}$/),
      action: "chain_run",
    });
    const calledUrls = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
    expect(calledUrls).toEqual([
      "http://localhost:3000/api/chains/release-review",
      "http://localhost:3000/api/chains/run",
    ]);
    // Explicitly NOT a generation mis-route: no generate job was posted.
    expect(calledUrls.some((u) => u.endsWith("/api/jobs"))).toBe(false);
  });

  it("still auto-accepts the normal (already-unwrapped) { recommendation } shape into use_existing (no regression)", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-097",
      title: "Cut the release",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-097",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis-097",
      type: "recommend",
      status: "complete",
      result: {
        recommendation: {
          action: "use_existing",
          chain_id: "release-review",
          chain_name: "Release Review",
        },
      },
    });
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/chains/release-review")) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: {
            chain: {
              name: "Release Review",
              config: {},
              agents: [{ id: "reviewer", prompt: "Review {TASK}" }],
            },
          },
        }));
      }
      if (String(url).endsWith("/api/chains/run")) {
        return Promise.resolve(taskRunResponse(init));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await POST(makeRequest({ taskId: "TASK-097" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-097",
      runId: expect.stringMatching(/^run-\d+-[a-f0-9]{8}$/),
      action: "chain_run",
    });
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => String(url))).toEqual([
      "http://localhost:3000/api/chains/release-review",
      "http://localhost:3000/api/chains/run",
    ]);
  });

  it("stops auto-run (does not re-launch analysis) once the unwrapped recommendation resolves to the already-satisfied terminal action", async () => {
    // This convergence branch (autoAcceptRecommendation's no_action_needed
    // path) already existed but was unreachable for a hydrated/enveloped job
    // result until the unwrap -- it always fell through to case 4 first.
    mockTaskGet.mockReturnValue({
      id: "TASK-098",
      title: "Investigate flaky test",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-098",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis-098",
      type: "recommend",
      status: "complete",
      result: {
        output: JSON.stringify({
          recommendation: {
            action: "already_satisfied",
            reasoning: "Acceptance criteria already met by a prior run.",
          },
        }),
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-098" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-098",
      action: "no_action_needed",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-098",
      { status: "closed", metadata: expect.objectContaining({ auto_run: false, chain_recommendation_action: "no_action_needed" }) },
      "default",
    );
    // no_action_needed now CLOSES the task (nothing to do = done) and fires the
    // dependents-only nudge so the cascade continues instead of dead-ending.
    expect(mockTriggerAutoRunScan).toHaveBeenCalledWith("default", "default", "TASK-098");
  });

  it("execute_directly recommendation -> creates a decision gate, blocks the task, kicks off research", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-200",
      title: "Do the thing",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: { auto_run: true, analysis_job_id: "job-ed-200", analysis_status: "running" },
    });
    mockGetJob.mockReturnValue({
      id: "job-ed-200",
      type: "recommend",
      status: "complete",
      result: { output: JSON.stringify({ recommendation: { action: "execute_directly", reasoning: "no orchestration chain fits" } }) },
    });
    mockCreateTaskDecision.mockResolvedValue({ decision: { id: "dec-ed-1" }, task: { id: "DEC-77" } });
    mockTaskClaimMetadataKeyIfUnset.mockReturnValue(true); // atomic gate claim succeeds

    const res = await POST(makeRequest({ taskId: "TASK-200" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: false, taskId: "TASK-200", action: "execute_directly_decision" });
    // routed to a human decision gate (not dead-ended by disabling auto-run):
    expect(mockCreateTaskDecision).toHaveBeenCalledTimes(1);
    expect(mockTaskAddDep.mock.calls[0][0]).toBe("default");
    expect(mockTaskAddDep.mock.calls[0][1]).toBe("TASK-200");
    expect(mockTaskAddDep.mock.calls[0][2]).toBe("DEC-77");
    expect(mockTaskUpdate).toHaveBeenCalledWith("default", "TASK-200", expect.objectContaining({ status: "blocked" }), "default");
    // research kicked off so the gate auto-advances its deck without a live browser tab:
    expect(mockStartDecisionResearch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a non-JSON { output } envelope", { output: "not json" }],
    ["an empty { output: \"{}\" } envelope", { output: "{}" }],
    // Valid JSON, but NOT a recommendation shape. Before the shared payload
    // contract, the in-process door hydrated this as a lone { output } and (per
    // the drift) could mis-route it; it must now be rejected by the SAME
    // predicate the CLI import path uses (isPayloadCompatibleWithKind).
    ["an unrelated valid-JSON { output } envelope", { output: JSON.stringify({ report: "not a recommendation" }) }],
    ["no result object at all", undefined],
  ] as Array<[string, Record<string, unknown> | undefined]>)(
    "counts a completed-but-unreadable analysis job (%s) as a retry and does NOT start a new analysis run",
    async (_label, result) => {
      // Fix 2: a completed analysis job whose result unwraps to nothing usable
      // must bound the loop -- clear the job ref, mark analysis_status
      // "unreadable", and increment auto_run_retries -- instead of falling
      // through to case 4 and re-launching analysis every scan. This guarantees
      // MAX_AUTO_RUN_RETRIES eventually trips even if the envelope handling ever
      // regresses. Notably, an unparseable { output: "not json" } must NOT reach
      // normalizeTaskChainRecommendation (which would mis-route it to
      // generate_new).
      mockTaskGet.mockReturnValue({
        id: "TASK-099",
        title: "Ambiguous recommendation",
        status: "open",
        issue_type: "task",
        priority: 2,
        metadata: {
          auto_run: true,
          analysis_job_id: "job-analysis-099",
          analysis_status: "running",
          auto_run_retries: 1,
        },
      });
      mockGetJob.mockReturnValue({
        id: "job-analysis-099",
        type: "recommend",
        status: "complete",
        result,
      });

      const res = await POST(makeRequest({ taskId: "TASK-099" }) as never);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data).toMatchObject({
        triggered: false,
        taskId: "TASK-099",
        action: "analysis_unreadable",
        jobId: "job-analysis-099",
      });
      // No new analysis run (and no generation mis-route) was started.
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockTaskUpdate).toHaveBeenCalledWith(
        "default",
        "TASK-099",
        {
          metadata: expect.objectContaining({
            analysis_job_id: undefined,
            analysis_status: "unreadable",
            auto_run_retries: 2,
          }),
        },
        "default",
      );
    },
  );

  it("rejects further re-analysis once auto_run_retries has reached the ceiling and no job needs reconciliation", async () => {
    // Proves the unreadable-retry increment above actually terminates the loop:
    // once retries reach MAX_AUTO_RUN_RETRIES, canAdmitAutoRun's pre-existing
    // ceiling check rejects before ever reaching analysis again.
    mockTaskGet.mockReturnValue({
      id: "TASK-100",
      title: "Stuck re-analysis",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        analysis_status: "unreadable",
        auto_run_retries: 3,
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-100" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-100",
      action: "max_retries",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockGetJob).not.toHaveBeenCalled();
  });

  it("reconciles a poisoned complete generation job at the retry ceiling without counting it again", async () => {
    mockTaskGet.mockReturnValue({
      id: "FEAT-001",
      title: "Fresh project feature",
      status: "open",
      issue_type: "feature",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis-complete",
        analysis_status: "accepted",
        generation_job_id: "job-generation-empty",
        generation_status: "complete",
        auto_run_retries: 3,
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-generation-empty",
      type: "generate",
      status: "complete",
      result: undefined,
    });

    const res = await POST(makeRequest({ taskId: "FEAT-001" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "FEAT-001",
      error: expect.stringContaining("without a valid JSON chain payload"),
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "FEAT-001",
      {
        metadata: expect.objectContaining({
          generation_job_id: undefined,
          generation_status: "failed",
          generation_last_error: expect.stringContaining("without a valid JSON chain payload"),
          auto_run_retries: 3,
        }),
      },
      "default",
    );
    expect(mockTriggerAutoRunScan).not.toHaveBeenCalled();
  });

  it("does not start duplicate generation when another request already claimed it", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-3",
      title: "Run smoke tests",
      description: "Run local smoke tests and fix failures",
      status: "open",
      issue_type: "task",
      priority: 2,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-analysis",
        analysis_status: "running",
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-analysis",
      type: "recommend",
      status: "complete",
      result: {
        recommendation: {
          chain_id: null,
          confidence: "none",
          rationale: "No existing chain handles smoke testing plus code repair.",
          suggested_approach: "Execute directly in one session.",
        },
      },
    });
    mockTaskClaimMetadataKeyIfUnset.mockReturnValue(false);

    const res = await POST(makeRequest({ taskId: "TASK-3" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-3",
      action: "generation_pending",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalledWith(
      "default",
      "TASK-3",
      expect.objectContaining({
        metadata: expect.objectContaining({
          generation_status: "running",
        }),
      }),
      "default",
    );
  });

  it("rejects a paused task via the shared admission gate (auto_run_paused_reason), same gate a post-job continuation uses", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-9",
      title: "Paused via reason",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        auto_run_paused_reason: "waiting on design review",
      },
    });

    const res = await POST(makeRequest({ taskId: "TASK-9" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-9",
      action: "paused",
      reason: "auto-run is paused for this task",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects an incompatible normal { recommendation } payload through the same shared contract as envelopes", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-101",
      title: "Do not guess a new chain",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, analysis_job_id: "job-bad-normal", analysis_status: "running" },
    });
    mockGetJob.mockReturnValue({
      id: "job-bad-normal",
      type: "recommend",
      status: "complete",
      result: { recommendation: { report: "not a chain recommendation" } },
    });

    const res = await POST(makeRequest({ taskId: "TASK-101" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({ action: "analysis_unreadable", taskId: "TASK-101" });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      "default",
      "TASK-101",
      { metadata: expect.objectContaining({ analysis_status: "unreadable", analysis_job_id: undefined }) },
      "default",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("recovers an analysis job by its durable claim after the post-dispatch metadata write failed", async () => {
    const task: { metadata: Record<string, unknown> } & Record<string, unknown> = {
      id: "TASK-102",
      title: "Recover the analysis job",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true },
    };
    mockTaskGet.mockReturnValue(task);
    mockTaskUpdate.mockImplementationOnce(() => { throw new Error("sqlite busy"); });

    const first = await POST(makeRequest({ taskId: "TASK-102" }) as never);
    expect((await first.json()).data).toMatchObject({ action: "analysis_started", jobId: "job-analysis" });
    const firstInput = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    const claimId = firstInput.input.auto_run_claim_id;

    task.metadata = {
      auto_run: true,
      analysis_job_id: claimId,
      analysis_job_claimed_at: new Date().toISOString(),
    };
    mockListJobs.mockReturnValue([{ id: "job-analysis", type: "recommend", status: "running", taskId: "TASK-102", input: { auto_run_claim_id: claimId } }]);
    (global.fetch as jest.Mock).mockClear();

    const second = await POST(makeRequest({ taskId: "TASK-102" }) as never);
    expect((await second.json()).data).toMatchObject({ action: "analysis_pending", jobId: "job-analysis" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("uses one task-owned claim when concurrent execute_directly scans race", async () => {
    mockTaskGet.mockReturnValue({
      id: "TASK-103",
      title: "One decision only",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, analysis_job_id: "job-execute", analysis_status: "running" },
    });
    mockGetJob.mockReturnValue({
      id: "job-execute",
      type: "recommend",
      status: "complete",
      result: { recommendation: { action: "execute_directly", reasoning: "requires a human choice" } },
    });
    mockTaskClaimMetadataKeyIfUnset.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mockCreateTaskDecision.mockResolvedValue({ decision: { id: "dec-103" }, task: { id: "DEC-103" } });

    const first = await POST(makeRequest({ taskId: "TASK-103" }) as never);
    mockExecuteGate = undefined; // second scan deliberately uses its stale snapshot
    const staleTask = mockTaskGet("default", "TASK-103", "default");
    if (staleTask?.metadata) delete staleTask.metadata.auto_run_execute_directly_gate;
    const second = await POST(makeRequest({ taskId: "TASK-103" }) as never);

    expect((await first.json()).data).toMatchObject({ action: "execute_directly_decision" });
    expect((await second.json()).data).toMatchObject({ action: "decision_gate_pending" });
    expect(mockCreateTaskDecision).toHaveBeenCalledTimes(1);
  });

  it("recovers an already-launched decision-research run after the starting-to-started crash window", async () => {
    const fingerprint = "auto-run-execute-directly:dec-104:research";
    mockTaskGet.mockReturnValue({
      id: "TASK-104",
      title: "Recover decision research",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        analysis_job_id: "job-execute-104",
        analysis_status: "running",
        auto_run_execute_directly_gate: {
          decision_id: "dec-104",
          decision_task_id: "DEC-104",
          research_state: "starting",
          research_claimed_at: "2020-01-01T00:00:00.000Z",
          research_fingerprint: fingerprint,
        },
      },
    });
    mockGetJob.mockReturnValue({
      id: "job-execute-104",
      type: "recommend",
      status: "complete",
      result: { recommendation: { action: "execute_directly", reasoning: "recover the already-started run" } },
    });
    mockListDecisions.mockReturnValue([{ id: "dec-104", taskId: "DEC-104", status: "researching", prompt: "decision", options: [] }]);
    mockExistsSync.mockImplementation((path: string) => String(path).includes("/default/orgs/default/runs"));
    mockReaddirSync.mockReturnValue(["run-decision-research"]);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      id: "run-decision-research",
      started: "2026-07-10T00:00:00.000Z",
      status: "running",
      metadata: { decisionId: "dec-104", decisionPhase: "research" },
    }));

    const res = await POST(makeRequest({ taskId: "TASK-104" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({ action: "execute_directly_decision", taskId: "TASK-104" });
    expect(mockStartDecisionResearch).not.toHaveBeenCalled();
    expect(mockUpdateDecision).toHaveBeenCalledWith(
      "default",
      "default",
      "dec-104",
      expect.objectContaining({ researchRunId: "run-decision-research" }),
      undefined,
    );
    expect(mockWriteRunJsonAtomic).toHaveBeenCalledWith(
      expect.stringContaining("run-decision-research/run.json"),
      expect.objectContaining({ metadata: expect.objectContaining({ auto_run_decision_research_fingerprint: fingerprint }) }),
    );
  });

  it("never reopens a terminal done task while reconciling a reaped old run", async () => {
    mockExistsSync.mockImplementation((path: string) => String(path).includes("/tmp/mentiko-test/default/runs"));
    mockReaddirSync.mockReturnValue(["run-dead"]);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      id: "run-dead",
      taskId: "TASK-DONE",
      status: "running",
      started: "2020-01-01T00:00:00.000Z",
      agents: [{ id: "agent", status: "running" }],
    }));
    mockStatSync.mockReturnValue({ mtimeMs: 0 });
    mockTaskGet.mockReturnValue({
      id: "TASK-DONE",
      title: "Terminal task",
      status: "done",
      issue_type: "task",
      priority: 1,
      metadata: { auto_run: true, last_run_id: "run-dead", last_run_status: "running" },
    });

    const res = await POST(makeRequest({}) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({ reaped: 1, reapedTaskAdmissions: 0 });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  // ---- route-owned resume outcomes (issue #142) ----
  // The scanner never charges a retry itself: it calls the resume route and
  // reads the outcome the route recorded on run.json.

  function resumableTaskFixture(metadata: Record<string, unknown>) {
    return {
      id: "TASK-RESUME",
      title: "Resume outcome",
      status: "open",
      issue_type: "task",
      priority: 1,
      metadata: {
        auto_run: true,
        chain_id: "release-review",
        last_run_id: "run-outcome",
        last_run_status: "failed",
        ...metadata,
      },
    };
  }

  function resumableRunRecord(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      taskId: "TASK-RESUME",
      chainId: "release-review",
      status: "failed",
      agents: [
        { id: "planner", status: "complete" },
        { id: "reviewer", status: "failed" },
      ],
      ...overrides,
    });
  }

  it("reads the recorded failed outcome instead of charging a retry when the resume route answers non-ok", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({ auto_run_retries: 1 }));
    mockExistsSync.mockReturnValue(true);
    const recordedFailure = resumableRunRecord({
      resumeAttempt: { id: "attempt-1", series: 0, taskId: "TASK-RESUME", outcome: "failed", reason: "no chain definition found", automatic: true },
    });
    mockReadFileSync.mockReturnValue(recordedFailure);
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      error: { message: "Resume rejected" },
    }, 500));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      triggered: false,
      taskId: "TASK-RESUME",
      runId: "run-outcome",
      action: "resume_failed",
      reason: "no chain definition found",
    });
    // the scanner never debits: no metadata write touched auto_run_retries
    const retryWrites = mockTaskUpdate.mock.calls.filter(([, , patch]) =>
      typeof patch?.metadata?.auto_run_retries === "number");
    expect(retryWrites).toEqual([]);
  });

  it("a 409 conflict is progress, never a failed attempt and never a debit", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({ auto_run_retries: 1 }));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      error: { message: "A resume is already in progress for this run" },
    }, 409));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: false,
      action: "resume_conflict",
      reason: expect.stringContaining("already in progress"),
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskMutateMetadata).not.toHaveBeenCalled();
  });

  it("a lost response with a durably accepted outcome takes effect without a debit", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(async () => {
      // the route accepted and marked the run running before the response died
      mockReadFileSync.mockReturnValue(resumableRunRecord({
        status: "running",
        resumeAttempt: { id: "attempt-1", series: 0, taskId: "TASK-RESUME", outcome: "accepted", automatic: true },
      }));
      return jsonResponse({ error: { message: "response lost" } }, 502);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: true,
      taskId: "TASK-RESUME",
      runId: "run-outcome",
      action: "chain_resume",
    });
    // lifecycle metadata only; no retry charge anywhere
    const retryWrites = mockTaskUpdate.mock.calls.filter(([, , patch]) =>
      typeof patch?.metadata?.auto_run_retries === "number");
    expect(retryWrites).toEqual([]);
    expect(mockTaskMutateMetadata).not.toHaveBeenCalled();
  });

  it("transport loss while the attempt is preparing retries the same route next scan, no debit, no pause", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord({
      resumeAttempt: { id: "attempt-1", series: 0, taskId: "TASK-RESUME", outcome: "preparing", automatic: true },
    }));
    (global.fetch as jest.Mock).mockRejectedValue(new Error("ECONNREFUSED"));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: false,
      action: "resume_pending",
      reason: expect.stringContaining("next scan retries the same attempt"),
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith("default", "TASK-RESUME", {
      metadata: expect.objectContaining({ resume_pending_since: expect.any(String) }),
    }, "default");
    // The bounded unknown-pause clock starts (#142 r2 P2): one guarded write
    // records resume_pending_since — never a pause, never a debit.
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutatePending = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    const next = mutatePending({ last_run_id: "run-outcome" }, { status: "open" }) as Record<string, unknown>;
    expect(typeof next.resume_pending_since).toBe("string");
    expect(next.auto_run_paused).toBeUndefined();
  });

  it("a non-ok response leaving the attempt preparing pauses dispatch visibly without a debit", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord({
      resumeAttempt: { id: "attempt-1", series: 0, taskId: "TASK-RESUME", outcome: "preparing", automatic: true },
    }));
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({
      error: { message: "resume failure accounting is pending; retry" },
    }, 500));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: false,
      action: "resume_stuck_preparing",
    });
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown>;
    const paused = mutate({ last_run_id: "run-outcome" }, { status: "open" });
    expect(paused).toMatchObject({
      auto_run_paused: true,
      auto_run_paused_reason: expect.stringContaining("still preparing"),
    });
  });

  it("an unreadable run record pauses with an operational reason instead of charging or spinning", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(async () => {
      mockReadFileSync.mockReturnValue("{ not json");
      return jsonResponse({ error: { message: "boom" } }, 500);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: false,
      action: "resume_outcome_unknown",
      reason: expect.stringContaining("auto-run paused"),
    });
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
  });

  it("the unknown-outcome pause fences on the task series observed before the request (#142 r4 P2-1)", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({ resume_series: 5 }));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(async () => {
      mockReadFileSync.mockReturnValue("{ not json");
      return jsonResponse({ error: { message: "boom" } }, 500);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({ triggered: false, action: "resume_outcome_unknown" });
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    // the observed series (5) is still current -> the pause lands
    expect(mutate({ resume_series: 5, last_run_id: "run-outcome" }, { status: "open" }))
      .toMatchObject({ auto_run_paused: true });
    // a same-run reset that moved resume_series while the outcome was unknown
    // -> the pause never lands on the reset task
    expect(mutate({ resume_series: 6, last_run_id: "run-outcome" }, { status: "open" })).toBeNull();
  });

  it("stops resuming at the retry ceiling even with a retained accepted analysis pointer (TASK-010 shape)", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({
      analysis_job_id: "job-1794746071590-ekcfgc3",
      analysis_status: "accepted",
      auto_run_retries: 3,
    }));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({
      triggered: false,
      action: "max_retries",
      reason: "max auto-run retries reached",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // ---- fenced accepted projection (issue #142 round 2) ----
  // The scanner's accepted projection is ONE guarded write tied to the
  // accepted attempt's series, the task's run scope, and its status: a late
  // success or lost response arriving after a reset, a run replacement, or a
  // task close changes NOTHING.

  function acceptedRunRecord(series: number) {
    return resumableRunRecord({
      status: "running",
      resumeAttempt: { id: "attempt-late", series, taskId: "TASK-RESUME", outcome: "accepted", automatic: true },
    });
  }

  function lostResponseWithAcceptedOutcome(series: number, duringFlight?: () => void) {
    return async () => {
      // The route accepted durably; while the response was in flight, another
      // writer moved the task on (reset / replacement / close).
      duringFlight?.();
      mockReadFileSync.mockReturnValue(acceptedRunRecord(series));
      return jsonResponse({ error: { message: "response lost" } }, 502);
    };
  }

  it("a lost accepted response after a reset (series moved) never writes the projection", async () => {
    const taskRow = resumableTaskFixture({ resume_series: 2 });
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(lostResponseWithAcceptedOutcome(1));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, action: "chain_resume" });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateIfUnchanged).not.toHaveBeenCalled();
  });

  it("a lost accepted response after a run replacement (task re-pointed at a new run) never writes the projection", async () => {
    const taskRow = resumableTaskFixture({});
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(lostResponseWithAcceptedOutcome(0, () => {
      // chain-run-service re-pointed the task at the NEW run while this
      // response was in flight
      taskRow.metadata = { ...taskRow.metadata, last_run_id: "run-replacement", last_run_status: "running" };
    }));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, action: "chain_resume" });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateIfUnchanged).not.toHaveBeenCalled();
  });

  it("a lost accepted response on a task that closed mid-flight never reopens it", async () => {
    const taskRow = resumableTaskFixture({});
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(lostResponseWithAcceptedOutcome(0, () => {
      taskRow.status = "closed";
    }));

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, action: "chain_resume" });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateIfUnchanged).not.toHaveBeenCalled();
  });

  // ---- bounded unknown pause for repeated transport loss (issue #142 r2 P2) ----

  function preparingTransportLossFixture(metadata: Record<string, unknown>) {
    mockTaskGet.mockReturnValue(resumableTaskFixture(metadata));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord({
      resumeAttempt: { id: "attempt-1", series: 0, taskId: "TASK-RESUME", outcome: "preparing", automatic: true },
    }));
    (global.fetch as jest.Mock).mockRejectedValue(new Error("ECONNREFUSED"));
  }

  it("an unknown-outcome pause never persists the transport exception text, only its class (#142 round 5)", async () => {
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    // no resumeAttempt on the run record: the outcome is unknown
    mockReadFileSync.mockReturnValue(resumableRunRecord({}));
    (global.fetch as jest.Mock).mockRejectedValue(
      new TypeError("fetch failed for http://x/?token=SECRET_CANARY_VALUE"),
    );

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(JSON.stringify(body)).not.toContain("SECRET_CANARY_VALUE");
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    const next = mutate({ last_run_id: "run-outcome" }, { status: "open" }) as Record<string, unknown>;
    expect(next.auto_run_paused).toBe(true);
    expect(next.auto_run_paused_reason).toContain("resume request transport failed (TypeError)");
    expect(JSON.stringify(next)).not.toContain("SECRET_CANARY_VALUE");
  });

  it("the first stuck-preparing transport loss starts a bounded clock instead of pausing", async () => {
    preparingTransportLossFixture({});
    await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);

    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    const next = mutate({ last_run_id: "run-outcome" }, { status: "open" }) as Record<string, unknown>;
    expect(typeof next.resume_pending_since).toBe("string");
    expect(next.auto_run_paused).toBeUndefined();
  });

  it("transport loss stuck preparing past the bound pauses visibly, without a debit", async () => {
    preparingTransportLossFixture({
      resume_pending_since: new Date(Date.now() - 11 * 60_000).toISOString(),
    });
    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(body.data).toMatchObject({ action: "resume_pending" });
    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    const next = mutate({
      last_run_id: "run-outcome",
      resume_pending_since: new Date(Date.now() - 11 * 60_000).toISOString(),
    }, { status: "open" }) as Record<string, unknown>;
    expect(next.auto_run_paused).toBe(true);
    expect(next.auto_run_paused_reason).toContain("stayed preparing");
    expect(next.auto_run_paused_reason).toContain("without consuming a retry");
    expect(next.resume_pending_since).toBeNull();
  });

  it("a late unknown never pauses a task whose series moved on (reset fence)", async () => {
    preparingTransportLossFixture({
      resume_series: 2,
      resume_pending_since: new Date(Date.now() - 11 * 60_000).toISOString(),
    });
    await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);

    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    expect(mutate({ last_run_id: "run-outcome", resume_series: 2 }, { status: "open" })).toBeNull();
  });

  it("a late unknown never pauses a task whose AUTHORITATIVE scope points elsewhere (stale last_run_id no longer admits it)", async () => {
    // the UNKNOWN-outcome pause path (unreadable record), not the bounded one
    mockTaskGet.mockReturnValue(resumableTaskFixture({}));
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(async () => {
      mockReadFileSync.mockReturnValue("{ not json");
      return jsonResponse({ error: { message: "boom" } }, 500);
    });
    await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);

    expect(mockTaskMutateMetadata).toHaveBeenCalledTimes(1);
    const mutate = mockTaskMutateMetadata.mock.calls[0][2] as (
      metadata: Record<string, unknown>, task: { status: string }
    ) => Record<string, unknown> | null;
    // last_run_id still names this run, but the persisted task_run_scope — the
    // authoritative claim — points at the replacement run
    expect(mutate({
      last_run_id: "run-outcome",
      task_run_scope: { taskId: "TASK-RESUME", runId: "run-replacement" },
    }, { status: "open" })).toBeNull();
  });

  it("an out-of-order accepted response for an OLDER attempt on the same run and series changes nothing", async () => {
    // The response belongs to attempt-1; by the time the projection runs, the
    // durable run record holds a LATER accepted attempt (same run, same
    // series) — a delayed response for the superseded attempt must not
    // project over it.
    const taskRow = { ...resumableTaskFixture({}), revision: 7 };
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    (global.fetch as jest.Mock).mockImplementation(async () => {
      // while the response was in flight, a LATER attempt on the same run and
      // series became the durable accepted one
      mockReadFileSync.mockReturnValue(resumableRunRecord({
        status: "running",
        resumeAttempt: { id: "attempt-2-newer", series: 0, taskId: "TASK-RESUME", outcome: "accepted", automatic: true },
      }));
      return jsonResponse({
        data: { success: true, runId: "run-outcome", resumeAttemptId: "attempt-1-older", resumeSeries: 0, resumeOutcome: "accepted" },
      }, 200);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, action: "chain_resume" });
    expect(mockTaskUpdateIfUnchanged).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  it("an unfenced accepted projection lands as ONE guarded status-and-metadata write", async () => {
    const taskRow = { ...resumableTaskFixture({}), revision: 7 };
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    mockTaskUpdateIfUnchanged.mockImplementation((_org, _id, expectedRevision, fields) => {
      if (taskRow.revision !== expectedRevision) return { ok: false, reason: "conflict" };
      Object.assign(taskRow, fields);
      taskRow.revision += 1;
      return { ok: true, version: taskRow.revision };
    });
    (global.fetch as jest.Mock).mockImplementation(async () => {
      // the route accepted durably before answering
      mockReadFileSync.mockReturnValue(acceptedRunRecord(0));
      return jsonResponse({
        data: { success: true, runId: "run-outcome", resumeAttemptId: "attempt-late", resumeSeries: 0, resumeOutcome: "accepted" },
      }, 200);
    });

    const res = await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ triggered: true, action: "chain_resume" });
    expect(mockTaskUpdateIfUnchanged).toHaveBeenCalledTimes(1);
    expect(taskRow.status).toBe("in_progress");
    const written = (taskRow.metadata as Record<string, unknown>);
    expect(written.last_run_id).toBe("run-outcome");
    expect(written.last_run_status).toBe("running");
  });

  it("retries an accepted resume projection after a typed revision conflict", async () => {
    const taskRow = { ...resumableTaskFixture({}), revision: 7 };
    mockTaskGet.mockReturnValue(taskRow);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(resumableRunRecord());
    mockTaskUpdateIfUnchanged.mockReturnValueOnce({ ok: false, reason: "conflict" });
    (global.fetch as jest.Mock).mockImplementation(async () => {
      mockReadFileSync.mockReturnValue(acceptedRunRecord(0));
      return jsonResponse({ data: { runId: "run-outcome", resumeAttemptId: "attempt-late", resumeSeries: 0 } });
    });
    await POST(makeRequest({ taskId: "TASK-RESUME" }) as never);
    expect(mockTaskUpdateIfUnchanged).toHaveBeenCalledTimes(2);
  });
});
