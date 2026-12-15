/**
 * POST /api/runs/[id]/resume
 *
 * resumes a crashed/stopped run from where it left off, INSIDE the same run.
 * - skips completed agents
 * - resets running/stopped agents to pending
 * - finds the resume frontier (interrupted > trigger-eligible > first pending)
 * - kills any stale PTY sessions before restarting
 * - relaunches the frontier agent through the typed routed-launch path under
 *   the original run ID and directory: no child run, no second run directory
 */

import { readFileSync, existsSync, openSync, closeSync, readdirSync } from "fs";
import { join } from "path";
import { spawn } from "child_process";
import config, { nsPath, orgPath } from "@/lib/config";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { getNamespaceIdFromRequest, getOrgIdFromRequest } from "@/lib/namespace-config";
import { buildChildEnv } from "@/lib/runs/child-env";
import { removeRunPtySessions, resumeRunPtyEnv } from "@/lib/runner-v2/pty-scope";
import { fenceRunAttempts } from "@/lib/runner-v2/agent-attempt";
import { buildLocalAiGatewayProxyEnv } from "@/lib/ai-gateway/local-proxy-env";
import { getSecretsEnvVars, resolveProfileEnvVars } from "@/lib/secrets/secrets-store";
import { getProfile } from "@/lib/agents/agent-profile-storage";
import { checkRunAccess } from "@/lib/auth/run-acl";
import { resolveLinkRunsDir } from "@/lib/links/link-run-runtime";
import { resolveRunEventDirs, resolveRunRuntimeRoots, resolveScopedRunDirectories } from "@/lib/runs/scoped-run-paths";
import { resolveInternalAuthSecret } from "@/lib/auth/internal-api-auth";
import { getSessionUser } from "@/lib/auth/auth-bridge";
import { mintSessionToken } from "@/lib/auth/session-token";
import type { OrgRole } from "@/lib/orgs/org-types";
import { resolveInternalWebOrigin } from "@/lib/auth/internal-web-origin";
import { decideNextRoute, routingContextForEvents, type RoutingAgent, type RoutingChain } from "@/lib/runner-v2/routing";
import { parseRunnerEvent, type RunnerEventRecord } from "@/lib/runner-v2/events";
import { NotFound, Conflict, Unauthorized } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";
import { resolveResumeChainPath } from "@/lib/runs/resume-chain-path";
import { terminateRunProcess } from "@/lib/runs/run-process";
import { updateRunJson, type RunRecord } from "@/lib/runner-v2/run-state";
import {
  acquireExclusiveFileClaim,
  ExclusiveFileClaimBusyError,
} from "@/lib/runner-v2/file-claim";
import { upsertRoutedLaunchJobRecord, type RoutedLaunchJob } from "@/lib/runner-v2/launch-job";

export const dynamic = "force-dynamic";

interface RunAgent {
  id: string;
  name: string;
  status: string;
  session?: string;
  started?: string;
  completed?: string;
  blockedReason?: string;
  lastMessage?: string;
}

interface RunJson {
  id: string;
  chain: string;
  chainId?: string;
  goal?: string;
  started: string;
  status: string;
  completed?: string;
  agents: RunAgent[];
  sessions?: string[];
  taskId?: string;
  workspacePath?: string;
  debug?: boolean;
  [key: string]: unknown;
}

function readRoutingEvents(eventsDir: string, runId: string): RunnerEventRecord[] {
  const events: RunnerEventRecord[] = [];
  for (const directory of [eventsDir, join(eventsDir, "archive")]) {
    let files: string[];
    try {
      files = readdirSync(directory);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".event")) continue;
      try {
        const event = parseRunnerEvent(readFileSync(join(directory, file), "utf8"));
        if (event.runId === runId) events.push({ ...event, path: join(directory, file) });
      } catch {
        // Invalid physical files cannot prove a resume frontier.
      }
    }
  }
  return events;
}

/**
 * Mint the ops session the resumed agent needs for its first ops call (same
 * convention the web Run button path uses, chain-run-service
 * buildChainSessionEnv: jti `chain-<runId>`, ops:* scope). The requesting web
 * user is the identity when the request carries a session; internal callers
 * (the auto-run scan) get the headless "cli" identity direct-run uses.
 */
async function resolveResumeIdentity(req: Request, nsId: string, orgId: string) {
  let sub = "cli";
  let role: OrgRole | undefined;
  try {
    const user = await getSessionUser(req);
    if (user?.id && user.namespaceId === nsId && (!user.orgId || user.orgId === orgId)) {
      sub = user.id;
      role = user.role;
    }
  } catch {
    // Internal/service-authenticated caller: use the headless identity.
  }
  return { sub, ns: nsId, org: orgId, ...(role ? { role } : {}) };
}

async function buildResumeSessionEnv(req: Request, identity: Awaited<ReturnType<typeof resolveResumeIdentity>>, runId: string) {
  const sessionId = `chain-${runId}`;
  const sessionToken = await mintSessionToken({ ...identity, jti: sessionId, scopes: ["ops:*"] });
  return {
    MENTIKO_SESSION_ID: sessionId,
    MENTIKO_SESSION_TOKEN: sessionToken,
    MENTIKO_WEB_URL: resolveInternalWebOrigin(new URL(req.url).origin),
  };
}

export const POST = withErrorHandling(async (
  req: Request,
  context: { params: Promise<{ id: string }> }
) => {
  const perm = await requirePermission(req as Parameters<typeof requirePermission>[0], "manage_chains");
  if (perm) return perm;

  const { id: runId } = await context.params;
  const nsId = await getNamespaceIdFromRequest(req);
  const orgId = await getOrgIdFromRequest(req);
  const runsDir = resolveLinkRunsDir(nsId, orgId);
  const directories = resolveScopedRunDirectories(nsId, orgId);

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

  // Single-winner resume claim, held from the read of the terminal record
  // through stale-session cleanup, the transition to running, and the dispatch
  // of the launcher. Two concurrent resume requests for one run must never
  // both run cleanup: the loser of the claim can otherwise remove PTY sessions
  // the winner's fresh occurrence already reuses (review P1). Same primitive
  // existing-run-launch uses for single-flight bootstrap. The loser returns
  // 409 without touching processes, sessions, or the run record.
  const claimDir = join(runDir, ".resume-claim");
  let releaseResumeClaim: () => void;
  try {
    releaseResumeClaim = acquireExclusiveFileClaim(claimDir, { waitTimeoutMs: 250, retryDelayMs: 20 });
  } catch (error) {
    if (error instanceof ExclusiveFileClaimBusyError) {
      throw new Conflict("A resume is already in progress for this run");
    }
    throw error;
  }

  try {
    let run: RunJson = JSON.parse(readFileSync(runJsonPath, "utf-8"));

    // don't resume already running runs
    if (run.status === "running") {
      throw new Conflict("Run is already running");
    }

    // find the chain file: the run's own snapshot first, the chains-dir copy
    // second. A record without chainId must resolve through its own snapshot,
    // never throw on join(chainsDir, undefined) (issue #142).
    const chainsDir = orgPath(nsId, orgId, "chains");
    const chainPath = resolveResumeChainPath({ runDir, chainId: run.chainId, chainsDir });

    if (!chainPath) {
      throw new NotFound(
        "Chain",
        typeof run.chainId === "string" && run.chainId
          ? run.chainId
          : `${runId} (run has no chainId and no chain.json in its run directory)`,
      );
    }

    // analyze agent states
    if (!run.agents.some((agent) => agent.status !== "complete")) {
      throw new Conflict("All agents already completed");
    }

    // build a trigger-aware view so we resume the actual frontier — a pending agent
    // whose trigger event was already produced — rather than the first pending agent
    // by array order. That positional pick could select a sibling stranded on a
    // branch that was never taken (regression: run-1783832264355-7d9c3cce resumed
    // source-repointer after the remover had already resolved the bug, contradicting
    // itself and failing the run). Falls back to positional order if the chain can't
    // be parsed.
    let routingAgents: RoutingAgent[] = [];
    let routingBranches: RoutingChain["branches"];
    const eventDirs = resolveRunEventDirs(nsId, orgId, run, directories.eventsDir);
    const runtimeRoots = resolveRunRuntimeRoots(nsId, orgId, run);
    const routingEvents = eventDirs.flatMap((dir) => readRoutingEvents(dir, run.id));
    const routingContext = routingContextForEvents(routingEvents, run.id);
    try {
      const chainForRouting = JSON.parse(readFileSync(chainPath, "utf-8"));
      routingBranches = chainForRouting.branches;
      routingAgents = (chainForRouting.agents || []).map(
        (a: { id: string; triggers?: string[]; emits?: string; wait_for_events?: RoutingAgent["wait_for_events"] }) => ({
          id: a.id,
          triggers: a.triggers,
          emits: a.emits,
          wait_for_events: a.wait_for_events,
        }),
      );
    } catch { /* fall back to positional selection */ }

    const selectResumeAgentIds = (agents: Array<{ id: string; status: string }>): string[] => {
      const incomplete = agents.filter((agent) => agent.status !== "complete");
      const currentRoutingAgents = routingAgents.map((agent) => ({
        ...agent, status: agents.find((candidate) => candidate.id === agent.id)?.status,
      }));
      const frontierIds = new Set<string>();
      const chain: RoutingChain = { agents: currentRoutingAgents, branches: routingBranches };
      for (const event of routingEvents) {
        const decision = decideNextRoute(chain, event.event, event.timestamp, routingContext);
        if (decision.action === "launch") for (const id of decision.agentIds) frontierIds.add(id);
      }
      const selected = incomplete.filter((agent) =>
        agent.status === "running" || agent.status === "stopped" || frontierIds.has(agent.id)
      ).map((agent) => agent.id);
      if (selected.length || !incomplete.length) return selected;
      if (routingAgents.length) throw new Conflict("No interrupted or trigger-eligible agent can be resumed");
      return [incomplete[0].id];
    };
    // Reject an unprovable frontier before fencing or removing any sessions.
    selectResumeAgentIds(run.agents);

    // Resolve the owning PTY scope before any process or run-state mutation.
    let scopedPty: NodeJS.ProcessEnv;
    try {
      scopedPty = resumeRunPtyEnv(nsId, orgId, run);
    } catch (error) {
      throw new Conflict(error instanceof Error ? error.message : "cannot resolve the run's PTY scope");
    }

    // stop any leftover chain-runner process before touching PTYs or relaunching.
    await terminateRunProcess(runId);

    // Fence old workers before cleanup. Keep capacity reserved until the
    // corresponding PTYs have been removed. A failed cleanup remains retryable.
    run = updateRunJson(runJsonPath, (current) => {
      if (!current) throw new NotFound("Run", runId);
      if (current.status === "running") throw new Conflict("Run is already running");
      return fenceRunAttempts(current, new Date().toISOString(), { cause: "resume", releaseCapacity: false });
    }) as unknown as RunJson;

    // remove stale agent + typed-attempt PTY sessions from the previous attempt
    await removeRunPtySessions(nsId, orgId, run);

    // resolve agent profile for env vars
    let profileEnv: Record<string, string> = {};
    try {
      const chainJson = JSON.parse(readFileSync(chainPath, "utf-8"));
      const profileId = chainJson.default_agent_profile || chainJson.config?.default_agent_profile;
      if (profileId) {
        const profile = getProfile(nsId, orgId, profileId);
        if (profile?.env) {
          profileEnv = resolveProfileEnvVars(nsId, orgId, profile.env);
        }
      }
    } catch { /* use empty */ }

    // Producer fix (#142): resume re-enters the ORIGINAL run through the typed
    // routed-launch path — the same mechanism the completion handoff and the
    // error-handling retry dispatch (error-handling.ts dispatchChainRunner) use
    // to start the next agent of an existing run: runner-v2-launch-agent pins
    // MENTIKO_RUN_ID/MENTIKO_RUN_DIR, bootstraps the agent through
    // startRunnerV2Bootstrap under the original run id, and re-persists the
    // launch job idempotently. The resumedAt persisted below is the bootstrap
    // gate's documented resume admission (bootstrap-executor
    // assertBootstrapLaunchable), so a resume never reserves a second run
    // directory or splits run ownership across a child record.
    const compiledLauncher = join(config.codeRoot, "lib", "runner-v2-launch-agent.js");
    const launcherPath = existsSync(compiledLauncher)
      ? compiledLauncher
      : join(config.codeRoot, "web", "scripts", "runner-v2-launch-agent.cjs");
    // A fresh occurrence id per resume attempt gives the durable launch job a
    // fresh identity (same shape as the fan-group occurrence ids in adapters.ts),
    // so a retried resume never collides with the previous attempt's job.
    const occurrenceId = `resume:${runId}:${Date.now()}`;
    const webOrigin = resolveInternalWebOrigin(new URL(req.url).origin);
    // The launch base env is fixed BEFORE the state transition: the routed
    // launch job persisted inside that transition derives its identity from the
    // whitelisted subset of exactly this env, so the launcher child's idempotent
    // re-persist computes the identical job. Session-token values are not in the
    // persisted whitelist and are minted after the transition.
    const launchBaseEnv: Record<string, string> = buildChildEnv({
      ...getSecretsEnvVars(nsId, orgId),
      ...profileEnv,
      BETTER_AUTH_SECRET: resolveInternalAuthSecret("chain-resume"),
      ...buildLocalAiGatewayProxyEnv(new URL(req.url).origin),
      MENTIKO_GLOBAL_ROOT: config.globalRoot,
      MENTIKO_CODE_ROOT: config.codeRoot,
      MENTIKO_PROJECT_ROOT: orgPath(nsId, orgId),
      MENTIKO_ORG_ROOT: runtimeRoots.orgRoot || orgPath(nsId, orgId),
      MENTIKO_NAMESPACE_ROOT: nsPath(nsId),
      NAMESPACE_ID: nsId,
      ORG_ID: orgId,
      RUNS_DIR: runsDir,
      STATE_DIR: runtimeRoots.stateDir,
      EVENTS_DIR: runtimeRoots.eventsDir !== directories.eventsDir ? runtimeRoots.eventsDir : eventDirs.at(-1) || directories.eventsDir,
      AGENT_PROFILES_DIR: runtimeRoots.agentProfilesDir,
      PTY_DAEMON: scopedPty.PTY_DAEMON,
      PTY_MANAGER_DIR: scopedPty.PTY_MANAGER_DIR,
      PTY_SOCKET_PATH: scopedPty.PTY_SOCKET_PATH,
      MENTIKO_PTY_SCOPE: scopedPty.MENTIKO_PTY_SCOPE,
      MENTIKO_RUN_ID: runId,
      RUN_ID: runId,
      MENTIKO_RUN_DIR: runDir,
      MENTIKO_COMPLETION_OCCURRENCE_ID: occurrenceId,
      MENTIKO_RUNNER_V2: "1",
      MENTIKO_RUNNER_V2_COMPLETION: "1",
      MENTIKO_WEB_URL: webOrigin,
      ...(run.workspacePath ? { MENTIKO_WORKSPACE_PATH: run.workspacePath } : {}),
      ...(run.taskId ? { MENTIKO_TASK_ID: run.taskId } : {}),
      ...(run.debug ? { MENTIKO_DEBUG: "1" } : {}),
    });

    // Durable acceptance (review P1): the transition to running and the queued
    // routed launch job are ONE atomic run.json write. A 200 therefore implies
    // the launch intent is durably recorded; a crash between this write and the
    // dispatch leaves a queued job the background worker reclaims. Anything
    // that fails before the dispatch completes rolls the record back to its
    // prior state with the failure reason and surfaces a non-2xx so the
    // caller's retry accounting sees it.
    const resumeIdentity = await resolveResumeIdentity(req, nsId, orgId);
    let resumeAgentIds: string[] = [];
    let previousRun: RunRecord | undefined;
    let launchJob: RoutedLaunchJob | undefined;
    const resumedRun = updateRunJson(runJsonPath, (current) => {
      if (!current) throw new NotFound("Run", runId);
      if (current.status === "running") throw new Conflict("Run is already running");
      const currentIncomplete = current.agents.filter((agent) => agent.status !== "complete");
      if (currentIncomplete.length === 0) throw new Conflict("All agents already completed");

      resumeAgentIds = selectResumeAgentIds(current.agents);

      const agents = current.agents.map((agent) => {
        if (agent.status === "complete") return agent;
        const { started: _started, completed: _completed, blockedReason: _blockedReason, lastMessage: _lastMessage, ...rest } = agent;
        return { ...rest, status: "pending" as const, session: "" };
      });
      const resumedAt = new Date().toISOString();
      const run: typeof current = {
        ...current,
        agents,
        status: "running",
        resumedAt,
      };
      delete run.completed;
      delete run.blockedReason;
      delete run.blockedAt;
      delete run.status_message;

      previousRun = current;
      const fenced = fenceRunAttempts(run, resumedAt, { cause: "resume", releaseCapacity: true });
      const upsert = upsertRoutedLaunchJobRecord(fenced, {
        occurrenceId,
        runId,
        runDir,
        chainPath,
        targetAgentIds: resumeAgentIds,
        environment: launchBaseEnv,
        resumeIdentity,
      });
      launchJob = upsert.job;
      return upsert.run;
    });
    const completed = resumedRun.agents.filter((agent) => agent.status === "complete");
    const incomplete = resumedRun.agents.filter((agent) => agent.status !== "complete");

    // Dispatch after durable acceptance. A failure here (token mint, log open,
    // spawn) must not leave the run looking alive with nothing behind it:
    // restore the prior record (dropping the un-dispatched launch job) with
    // the failure reason, then fail the request.
    let sessionEnv: Record<string, string>;
    let logFd: number;
    let child: ReturnType<typeof spawn> | undefined;
    try {
      sessionEnv = await buildResumeSessionEnv(req, resumeIdentity, runId);
      logFd = openSync(join(runDir, "output.log"), "a");
      try {
        child = spawn(
          process.execPath,
          [launcherPath, chainPath, ...resumeAgentIds],
          {
            cwd: config.codeRoot,
            detached: true,
            stdio: ["ignore", logFd, logFd],
            env: (() => {
              const e = buildChildEnv({ ...launchBaseEnv, ...sessionEnv });
              delete e.CLAUDECODE;
              return e;
            })(),
          }
        );
      } finally {
        closeSync(logFd);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const accepted = rollbackResumeDispatch(runJsonPath, previousRun, resumedRun, launchJob?.id, `resume dispatch failed: ${message}`);
      if (!accepted) throw new Error(`resume dispatch failed: ${message}`);
      // A worker already owns the durable launch. Reporting failure here
      // would charge the caller for a resume that is still in progress.
      console.warn(`[resume] dispatch handed to recovery for ${runId}: ${message}`);
    }
    // Async spawn failures (the 'error' event) cannot fail the response, but
    // the durable queued job is the recovery path: the background worker
    // reclaims it. Never let the event crash the route process.
    child?.on?.("error", (error: Error) => {
      console.error(`[resume] launcher spawn error for ${runId} (job ${launchJob?.id}): ${error.message}`);
    });

    child?.unref();

    return apiSuccess({
      success: true,
      runId,
      resumeFrom: resumeAgentIds[0],
      completedAgents: completed.map((a) => a.id),
      resumingAgents: incomplete.map((a) => a.id),
      launchOccurrenceId: occurrenceId,
      launchJobId: launchJob?.id,
      pid: child?.pid,
    });
  } finally {
    releaseResumeClaim();
  }
});

function rollbackResumeDispatch(
  runJsonPath: string,
  previousRun: RunRecord | undefined,
  resumedRun: RunRecord,
  jobId: string | undefined,
  reason: string,
): boolean {
  let accepted = false;
  try {
    updateRunJson(runJsonPath, (current) => {
      // Restoring the pre-transition record also drops the launch job folded
      // into the transition: it was never dispatched, so nothing may reclaim it.
      // A worker may have claimed the job while session minting was pending.
      // Only undo our untouched queued transition under the shared run lock.
      const jobs = current?.runnerV2 as { launchJobs?: Record<string, RoutedLaunchJob> } | undefined;
      if (!current) throw new Error("run record disappeared");
      const job = jobId ? jobs?.launchJobs?.[jobId] : undefined;
      if (!job) return current;
      if (job.status !== "queued" || JSON.stringify(current) !== JSON.stringify(resumedRun)) {
        accepted = job.status !== "queued" || current.status === "running";
        return current;
      }
      const restore = previousRun ?? current;
      if (!restore) throw new Error(`run.json not found: ${runJsonPath}`);
      return {
        ...restore,
        statusReason: { actor: "system", reason },
      };
    });
  } catch (rollbackError) {
    console.error(
      `[resume] dispatch rollback failed for ${runJsonPath}: ${
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      } (original reason: ${reason})`,
    );
  }
  return accepted;
}
