import { existsSync } from "fs";
import { join } from "path";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { getNamespaceIdFromRequest, getOrgIdFromRequest } from "@/lib/namespace-config";
import { removeRunPtySessions } from "@/lib/runner-v2/pty-scope";
import { taskMergeRunMeta } from "@/lib/tasks/task-store";
import { writeLog } from "@/lib/system/system-logger";
import { checkRunAccess } from "@/lib/auth/run-acl";
import { NotFound, BadRequest, Unauthorized, Conflict } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";
import { resolveLinkRunsDir } from "@/lib/links/link-run-runtime";
import { isNonExecutionRun } from "@/lib/runs/run-provenance";
import { terminateRunProcess } from "@/lib/runs/run-process";
import { updateRunJson } from "@/lib/runner-v2/run-state";
import { fenceRunAttempts } from "@/lib/runner-v2/agent-attempt";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError } from "@/lib/runner-v2/file-claim";

export const dynamic = "force-dynamic";

// runId format is "run-<digits>" — enforce to prevent any downstream abuse.
const RUN_ID_RE = /^run-[A-Za-z0-9_-]+$/;

export const POST = withErrorHandling(async (
  req: Request,
  context: { params: Promise<{ id: string }> }
) => {
  const perm = await requirePermission(req as Parameters<typeof requirePermission>[0], "manage_chains");
  if (perm) return perm;

  const { id: runId } = await context.params;

  if (!RUN_ID_RE.test(runId)) {
    throw new BadRequest("Invalid run id", { field: "id" });
  }

  // workspace ACL: user must have access to the run's workspace
  const namespaceId = await getNamespaceIdFromRequest(req);
  const orgId = await getOrgIdFromRequest(req);
  const runsDir = resolveLinkRunsDir(namespaceId, orgId);
  const acl = await checkRunAccess(req, runId, runsDir);
  if (!acl.ok) {
    if (acl.reason === "run-not-found") throw new NotFound("Run", runId);
    throw new Unauthorized();
  }

  const runDir = join(runsDir, runId);
  const runJsonPath = join(runDir, "run.json");

  if (!existsSync(runJsonPath)) {
    throw new NotFound("Run", runId);
  }

  let releaseClaim: () => void;
  try {
    releaseClaim = acquireExclusiveFileClaim(join(runDir, ".resume-claim"), { waitTimeoutMs: 250, retryDelayMs: 20 });
  } catch (error) {
    if (error instanceof ExclusiveFileClaimBusyError) throw new Conflict("A stop or resume is already in progress for this run");
    throw error;
  }
  try {
    // Fence launch workers and record the stop before removing sessions.
    let changed = false;
    const run = updateRunJson(runJsonPath, (current) => {
      if (!current) throw new NotFound("Run", runId);
      const nextStatus = current.status === "running" || current.status === "pending" || current.status === "blocked"
        ? "stopped"
        : current.status;
      const agents = (current.agents || []).map((agent) => {
        if (agent.status === "running" || agent.status === "blocked") {
          changed = true;
          return { ...agent, status: "stopped" as const, statusReason: { actor: "user" as const, reason: "run stopped via run stop API" } };
        }
        if (agent.status === "pending") {
          changed = true;
          return { ...agent, status: "cancelled" as const, statusReason: { actor: "user" as const, reason: "run stopped via run stop API" } };
        }
        return agent;
      });
      if (nextStatus !== current.status) changed = true;
      const stopped = {
        ...current,
        status: nextStatus,
        ...(nextStatus === "stopped" && current.status !== "stopped"
          ? { completed: current.completed || new Date().toISOString() }
          : {}),
        ...(nextStatus === "stopped" && current.status !== "stopped"
          ? { statusReason: { actor: "user" as const, reason: "stopped via run stop API" } }
          : {}),
        agents,
      };
      return fenceRunAttempts(stopped, new Set(agents.filter((a) => a.status !== "complete").map((a) => a.id)), new Date().toISOString(), { cause: "stop", releaseCapacity: false });
    });

    await terminateRunProcess(runId);
    let ptyCleanupPending = false;
    try {
      await removeRunPtySessions(namespaceId, orgId, run);
      updateRunJson(runJsonPath, (current) => {
        if (!current) throw new NotFound("Run", runId);
        if (current.status === "running") return current;
        return fenceRunAttempts(current, new Set(run.agents.filter((a) => a.status !== "complete").map((a) => a.id)), new Date().toISOString(), { cause: "stop", releaseCapacity: true });
      });
    } catch {
      ptyCleanupPending = true;
    }

    if (changed) {
      const agentSummary = (run.agents || []).map((a: { id: string; status: string }) => `${a.id}:${a.status}`).join(", ");
      writeLog(namespaceId, orgId || "default", "warn", "stop-api",
        `run ${runId} stopped by user`, `agents: ${agentSummary}`);
    }

    // propagate status to linked task metadata
    if (run.taskId && !isNonExecutionRun(run)) {
      try {
        const agentSummary = (run.agents || [])
          .map((a: { id: string; status: string }) => `${a.id}|${a.status}`)
          .join(",");
        taskMergeRunMeta(orgId, run.taskId, runId, {
          last_run_status: run.status,
          last_run_id: runId,
          last_run_completed: run.completed || new Date().toISOString(),
          last_run_agents: agentSummary,
        }, "run-stop", namespaceId);
      } catch {
        // non-fatal: task update failure shouldn't break stop
      }
    }

    return apiSuccess({ success: true, runId, status: run.status, cleaned: changed, ...(ptyCleanupPending ? { ptyCleanupPending } : {}) });
  } finally {
    releaseClaim();
  }
});
