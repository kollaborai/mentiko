import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "fs";
import { join } from "path";
import { spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import config from "@/lib/config";
import { hasLivePendingHandoff, processIsAlive } from "@/lib/runner-v2/handoff-liveness";
import { emitRunnerEvent } from "@/lib/runner-v2/event-emitter";
import { scanRunnerEventFiles } from "@/lib/runner-v2/event-lifecycle";
import type { SessionInfo } from "@/lib/pty/pty-client";
import { sendDaemonCommand } from "@/lib/pty/daemon-command";
import { attemptPtySocket, listPtySocket, runPtySessionBindings } from "@/lib/runner-v2/pty-scope";
import { reconcileAttemptPtyCleanup } from "@/lib/runner-v2/run-pty-cleanup";
import { readRunJson, updateRunJson, type RunAgentRecord, type RunRecord } from "@/lib/runner-v2/run-state";
import type { AdapterOperation } from "@/lib/runner-v2/adapters";
import { enqueueExternalEffectsOnce } from "@/lib/runner-v2/external-effects";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError, withExclusiveFileClaim } from "@/lib/runner-v2/file-claim";
import { dirname } from "node:path";
import { shouldRecordTaskExecutionMetadata } from "@/lib/runs/run-provenance";
import { attemptMayOwnWork, hasPendingRelaunchAuthorizations, hasReconcilerProtectedWork } from "@/lib/runs/reconciler-protected-work";
import {
  isTerminalAgentAttemptPhase,
  fenceRunAttempts,
  readRunnerV2AttemptState,
} from "@/lib/runner-v2/agent-attempt";
import { processSessionIsQuiescent } from "@/lib/runner-v2/process-session";

const RESUME_GRACE_MS = 120_000;
const MISSING_SESSION_STARTUP_GRACE_MS = 10_000;
const SESSION_EXIT_HANDOFF_GRACE_MS = 300_000;
const SESSIONLESS_AGENT_GRACE_MS = 120_000;
const PENDING_RUN_GRACE_MS = 120_000;
const RECENT_COMPLETION_HANDOFF_GRACE_MS = 300_000;
const HOOK_TIMEOUT_MS = 30_000;

const TERMINAL_RUN_STATUSES = new Set(["completed", "complete", "failed", "cancelled", "stopped"]);
const ACTIVE_AGENT_STATUSES = new Set(["running", "idle", "waiting"]);
const PROTECTED_SESSION_PREFIXES = [
  "mentiko-watchdog",
  "mentiko-chain-watcher",
  "term-",
  "gh-auth-",
  "cli-auth-",
  "link-",
  "peer-",
  "complete-",
];

export type WatchdogSession = Pick<SessionInfo, "name" | "alive"> & { childPid?: number | null };

export interface WatchdogTransport {
  list(): Promise<WatchdogSession[]>;
  remove(name: string): Promise<void>;
}

export interface WatchdogHookInput {
  event: "run-stalled";
  runId: string;
  idempotencyKey: string;
  details: Record<string, string>;
  hooksDir: string;
  stateDir: string;
  /** Test/embedding override; production uses the bounded defaults. */
  timeoutMs?: number;
  /** Test/embedding override; production uses the bounded defaults. */
  killGraceMs?: number;
}

export interface WatchdogDependencies {
  transport: WatchdogTransport;
  processAlive: (pid: number) => boolean;
  processSessionQuiescent: (sessionId: number) => boolean;
  dispatchHooks: (input: WatchdogHookInput) => void | Promise<void>;
}

export interface TypedWatchdogScanOptions {
  runsDir?: string;
  eventsDir?: string;
  stateDir?: string;
  hooksDir?: string;
  namespaceId?: string;
  orgId?: string;
  now?: Date;
  reapOrphans?: boolean;
  dependencies?: Partial<WatchdogDependencies>;
}

export interface WatchdogStallDetails {
  runId: string;
  lastAgent: string;
  lastAgentStatus: string;
  pendingAgents: string[];
  reason: string;
}

export interface WatchdogRunMarker extends WatchdogStallDetails {
  status: "stalled";
  detectedAt: string;
  eventEmittedAt?: string;
  externalEffectsQueuedAt?: string;
  hooksDispatchedAt?: string;
}

export type WatchdogRunAssessment =
  | { outcome: "skip"; reason: "not-running" | "no-active-agents" }
  | { outcome: "alive"; reason: string }
  | ({ outcome: "stalled" } & WatchdogStallDetails);

export interface TypedWatchdogScanResult {
  transportAvailable: boolean;
  scanned: number;
  stalled: string[];
  events: string[];
  sessionsRemoved: string[];
  sessionRemovalFailures: string[];
  orphanSessionsRemoved: string[];
  capacitySlotsReleased: number;
  externalEffectsQueued: number;
  hookDispatches: number;
  errors: string[];
}

interface ScopedRun {
  runJsonPath: string;
  run: RunRecord;
}

interface TerminalizeResult {
  terminalized: boolean;
  run: RunRecord;
  previousRun?: RunRecord;
  assessment?: Extract<WatchdogRunAssessment, { outcome: "stalled" }>;
}

const defaultDependencies: WatchdogDependencies = {
  transport: {
    list: async () => { throw new Error("unscoped PTY transport"); },
    remove: async () => { throw new Error("unscoped PTY transport"); },
  },
  processAlive: processIsAlive,
  processSessionQuiescent: processSessionIsQuiescent,
  dispatchHooks: dispatchExecutableWatchdogHooks,
};

function socketTransport(socket: string): WatchdogTransport {
  return {
    list: () => listPtySocket(socket),
    remove: async (name) => {
      if (name === "all" || name.endsWith("*")) throw new Error("invalid PTY session name");
      const response = await sendDaemonCommand({ cmd: "remove", name }, socket);
      if (!response.ok || !Array.isArray(response.removed) || !response.removed.includes(name)) {
        throw new Error(`cannot remove PTY session ${name}`);
      }
    },
  };
}

function watchdogRunTransport(run: RunRecord, namespaceId: string, orgId: string,
  injected?: WatchdogTransport): WatchdogTransport {
  const attempts = readAttempts(run);
  const state = run.runnerV2 as { launchJobs?: Record<string, { environment?: Record<string, string> }> } | undefined;
  const explicit = attempts.some((a) => a.ptySocketPath || (a.launchJobId
    && (state?.launchJobs?.[a.launchJobId]?.environment?.PTY_SOCKET_PATH || state?.launchJobs?.[a.launchJobId]?.environment?.PTY_DAEMON)));
  if (injected && !explicit) return injected;
  const fallback = [...runPtySessionBindings(namespaceId, orgId).keys()][0];
  const latest = new Map(attempts.filter((a) => a.runId === run.id).map((a) => [a.agentId, a]));
  const names = new Map<string, Set<string>>();
  const add = (socket: string, name?: string) => {
    if (!name) return;
    const set = names.get(socket) || new Set<string>();
    set.add(name);
    names.set(socket, set);
  };
  for (const agent of run.agents) {
    const attempt = latest.get(agent.id);
    const socket = attempt ? attemptPtySocket(namespaceId, orgId, run, attempt) : fallback;
    const session = attempt?.processEvidence?.ptySessionId || attempt?.leaseId || agent.session;
    add(socket, session);
    if (session) add(socket, `monitor-${session}`);
    add(socket, `monitor-${run.id}-${agent.id}`);
  }
  if (!names.size) return socketTransport(fallback);
  const owners = new Map<string, string>();
  return {
    list: async () => {
      owners.clear();
      const result: WatchdogSession[] = [];
      for (const [socket, known] of names) {
        for (const session of await listPtySocket(socket)) {
          if (!known.has(session.name) && ![...known].some((name) => isCompletionSessionForAgent(session.name, name))) continue;
          if (owners.has(session.name) && owners.get(session.name) !== socket) throw new Error("ambiguous PTY session ownership");
          owners.set(session.name, socket);
          result.push(session);
        }
      }
      return result;
    },
    remove: async (name) => {
      const socket = owners.get(name);
      if (!socket) throw new Error("PTY session has no bound socket");
      await socketTransport(socket).remove(name);
    },
  };
}

function readAttempts(run: RunRecord) {
  const state = run.runnerV2 as { attempts?: ReturnType<typeof readRunnerV2AttemptState>["attempts"] } | undefined;
  return Array.isArray(state?.attempts) ? state.attempts : [];
}

/**
 * One background-worker watchdog pass. PTY transport failure skips mutation:
 * an empty session list is evidence only when the typed daemon answered.
 */
export async function runTypedWatchdogScan(
  options: TypedWatchdogScanOptions = {},
): Promise<TypedWatchdogScanResult> {
  const runsDir = options.runsDir || config.runsDir;
  const eventsDir = options.eventsDir || config.eventsDir;
  const stateDir = options.stateDir || config.stateDir;
  const hooksDir = options.hooksDir || config.watchdogHooksDir;
  const namespaceId = options.namespaceId || config.namespaceId;
  const orgId = options.orgId || config.orgId;
  const now = options.now || new Date();
  const dependencies: WatchdogDependencies = {
    ...defaultDependencies,
    ...options.dependencies,
  };
  const result: TypedWatchdogScanResult = {
    transportAvailable: true,
    scanned: 0,
    stalled: [],
    events: [],
    sessionsRemoved: [],
    sessionRemovalFailures: [],
    orphanSessionsRemoved: [],
    capacitySlotsReleased: 0,
    externalEffectsQueued: 0,
    hookDispatches: 0,
    errors: [],
  };

  const finalizedRunIds = new Set<string>();
  const deferredRunIds = new Set<string>();
  const unavailableRunIds = new Set<string>();
  for (const scopedRun of readScopedRuns(runsDir, result.errors)) {
    let initialSessions: WatchdogSession[];
    let runTransport: WatchdogTransport;
    try {
      runTransport = watchdogRunTransport(scopedRun.run, namespaceId, orgId, options.dependencies?.transport);
      initialSessions = await runTransport.list();
    } catch (error) {
      result.transportAvailable = false;
      unavailableRunIds.add(scopedRun.run.id);
      result.errors.push(`skipped ${scopedRun.run.id}: PTY transport unavailable: ${errorMessage(error)}`);
      continue;
    }
    const initialSessionMap = sessionMap(initialSessions);
    const runDependencies = { ...dependencies, transport: runTransport };
    if (scopedRun.run.status !== "running") {
      const marker = idleMarker(scopedRun.run);
      if (marker.status === "open" && typeof marker.id === "string") clearIdleIncident(scopedRun.runJsonPath, now, "run is no longer running", marker.id);
      continue;
    }
    result.scanned += 1;
    const firstAssessment = assessRunForWatchdog(
      scopedRun.run,
      initialSessionMap,
      now,
      runDependencies.processAlive,
    );
    if ((firstAssessment.outcome === "alive" && firstAssessment.reason === "live-session-or-grace")
      || (firstAssessment.outcome === "skip" && firstAssessment.reason === "no-active-agents")
      || (firstAssessment.outcome === "stalled" && hasProtectedWork(scopedRun.run, initialSessionMap))) {
      try {
        await reconcileIdleIncident(scopedRun.runJsonPath, initialSessionMap, {
          ...options, eventsDir, stateDir, namespaceId, orgId, now, dependencies: runDependencies, result,
        });
      } catch (error) {
        result.errors.push(`idle stall check failed for ${scopedRun.run.id}: ${errorMessage(error)}`);
      }
      continue;
    }
    const marker = idleMarker(scopedRun.run);
    if (marker.status === "open" && typeof marker.id === "string") clearIdleIncident(scopedRun.runJsonPath, now, "activity or grace observed", marker.id);
    if (firstAssessment.outcome !== "stalled") continue;

    // A launch or completion handoff can race the scan. Query the daemon again
    // and re-read run.json under the shared run lock before terminal mutation.
    let releaseCompletion: () => void;
    try {
      releaseCompletion = acquireExclusiveFileClaim(join(dirname(scopedRun.runJsonPath), ".completion-route-claim"), { waitTimeoutMs: 0 });
    } catch (error) {
      if (!(error instanceof ExclusiveFileClaimBusyError)) throw error;
      deferredRunIds.add(scopedRun.run.id);
      continue;
    }
    let releaseClaim: () => void;
    try {
      releaseClaim = acquireExclusiveFileClaim(join(dirname(scopedRun.runJsonPath), ".resume-claim"), { waitTimeoutMs: 0 });
    } catch (error) {
      releaseCompletion();
      if (!(error instanceof ExclusiveFileClaimBusyError)) throw error;
      deferredRunIds.add(scopedRun.run.id);
      continue;
    }
    try {
    let currentSessions: WatchdogSession[];
    try {
      currentSessions = await runTransport.list();
    } catch (error) {
      result.errors.push(`skipped ${scopedRun.run.id}: PTY recheck failed: ${errorMessage(error)}`);
      continue;
    }
    const currentSessionMap = sessionMap(currentSessions);
    const terminalized = terminalizeIfStillStalled(
      scopedRun.runJsonPath,
      currentSessionMap,
      now,
      runDependencies.processAlive,
    );
    if (!terminalized.terminalized || !terminalized.assessment) continue;

    // The write above is provisional. A session can register immediately after
    // the pre-write read, so observe the daemon once more before cleanup or any
    // irreversible event/outbox/hook effect. Roll back only the watchdog-owned
    // fields while preserving any concurrent session-registration mutation.
    let postMutationSessions: WatchdogSession[];
    try {
      postMutationSessions = await runTransport.list();
    } catch (error) {
      deferredRunIds.add(terminalized.run.id);
      const rolledBack = rollbackWatchdogTerminalization(scopedRun.runJsonPath, terminalized);
      result.errors.push(
        `skipped ${terminalized.run.id}: PTY post-mutation recheck failed: ${errorMessage(error)}`
        + (rolledBack ? "" : "; watchdog transition changed before rollback"),
      );
      continue;
    }
    const postMutationRun = readRunJson(scopedRun.runJsonPath);
    if (hasLiveRunSession(postMutationRun, postMutationSessions)
      || hasProtectedWork(postMutationRun, sessionMap(postMutationSessions))) {
      deferredRunIds.add(terminalized.run.id);
      if (!rollbackWatchdogTerminalization(scopedRun.runJsonPath, terminalized, true)) {
        result.errors.push(
          `skipped ${terminalized.run.id}: activity appeared and watchdog transition changed before rollback`,
        );
      }
      continue;
    }

    const fencedRun = updateRunJson(scopedRun.runJsonPath, (current) => {
      if (!current || current.status !== "stopped"
        || JSON.stringify(watchdogMarker(current)) !== JSON.stringify(watchdogMarker(terminalized.run))) {
        throw new Error("watchdog stop ownership changed");
      }
      return fenceRunAttempts(current, now.toISOString(), { cause: "watchdog", releaseCapacity: false });
    });
    result.stalled.push(terminalized.run.id);
    const cleanup = await removeRunSessions(
      fencedRun,
      sessionMap(postMutationSessions),
      runTransport,
    );
    result.sessionsRemoved.push(...cleanup.removed);
    result.sessionRemovalFailures.push(...cleanup.failed);
    await finalizeWatchdogTerminalization({
      scopedRun: { runJsonPath: scopedRun.runJsonPath, run: terminalized.run },
      eventsDir,
      stateDir,
      hooksDir,
      namespaceId,
      orgId,
      now,
      dependencies: runDependencies,
      result,
    });
    finalizedRunIds.add(terminalized.run.id);
    } finally { releaseClaim(); releaseCompletion(); }
  }

  // Terminal status and its durable marker are committed together. If the
  // worker crashed after that atomic write but before an event/outbox/hook,
  // later passes finish the missing steps instead of losing the diagnosis.
  for (const scopedRun of readScopedRuns(runsDir, result.errors)) {
    if (
      finalizedRunIds.has(scopedRun.run.id)
      || unavailableRunIds.has(scopedRun.run.id)
      || deferredRunIds.has(scopedRun.run.id)
      || !TERMINAL_RUN_STATUSES.has(String(scopedRun.run.status))
      || !watchdogMarker(scopedRun.run)
    ) continue;
    await finalizeWatchdogTerminalization({
      scopedRun,
      eventsDir,
      stateDir,
      hooksDir,
      namespaceId,
      orgId,
      now,
      dependencies,
      result,
    });
  }

  if (options.reapOrphans !== false) {
    try {
      const fallbackSocket = [...runPtySessionBindings(namespaceId, orgId).keys()][0];
      const transport = options.dependencies?.transport || socketTransport(fallbackSocket);
      // Only the default daemon's references may authorize its orphan removal.
      const defaultRuns = () => {
        const runs = readScopedRuns(runsDir, result.errors);
        // An incomplete inventory cannot establish that a session is orphaned.
        if (runs.some(({ run }) => readAttempts(run).some((a) =>
          attemptPtySocket(namespaceId, orgId, run, a) !== fallbackSocket))) {
          throw new Error("multiple PTY sockets prevent default orphan reconciliation");
        }
        return runs;
      };
      const orphanCleanup = await reapProvableScopedOrphans(defaultRuns(), await transport.list(), transport, defaultRuns);
      result.orphanSessionsRemoved.push(...orphanCleanup.removed);
      result.sessionRemovalFailures.push(...orphanCleanup.failed);
    } catch (error) {
      result.errors.push(`orphan cleanup skipped: ${errorMessage(error)}`);
    }
  }

  // Each attempt is reconciled under the stop/resume claim against its own
  // socket. A missing daemon or a surviving process leaves capacity held.
  for (const scopedRun of readScopedRuns(runsDir, result.errors)) {
    if (unavailableRunIds.has(scopedRun.run.id)) continue;
    for (const attempt of readAttempts(scopedRun.run)) {
      // A stuck attempt can still own a live process. Diagnose it without
      // trying to clean it up until a stop or resume records cleanup intent.
      if (attempt.phase === "stuck" && !attempt.ptyCleanupPendingAt
        && !TERMINAL_RUN_STATUSES.has(String(scopedRun.run.status))) continue;
      if (!attempt.ptyCleanupPendingAt && (!attempt.capacitySlotAcquiredAt || attempt.capacitySlotReleasedAt
        || (!TERMINAL_RUN_STATUSES.has(String(scopedRun.run.status)) && scopedRun.run.status !== "blocked"
          && !isTerminalAgentAttemptPhase(attempt.phase)))) continue;
      try {
        const state = scopedRun.run.runnerV2 as { launchJobs?: Record<string, { environment?: Record<string, string> }> } | undefined;
        const jobEnv = attempt.launchJobId ? state?.launchJobs?.[attempt.launchJobId]?.environment : undefined;
        const bound = Boolean(attempt.ptySocketPath || jobEnv?.PTY_SOCKET_PATH || jobEnv?.PTY_DAEMON);
        result.capacitySlotsReleased += await reconcileAttemptPtyCleanup({
          path: scopedRun.runJsonPath, attemptId: attempt.id, namespaceId, orgId, now,
          quiescent: dependencies.processSessionQuiescent,
          ...(!bound && options.dependencies?.transport ? { transport: options.dependencies.transport } : {}),
        });
      } catch (error) {
        result.errors.push(`PTY cleanup deferred for ${attempt.id}: ${errorMessage(error)}`);
      }
    }
  }

  return result;
}

export function assessRunForWatchdog(
  run: RunRecord,
  sessions: ReadonlyMap<string, WatchdogSession>,
  now: Date,
  isProcessAlive: (pid: number) => boolean = processIsAlive,
): WatchdogRunAssessment {
  if (run.status !== "running") return { outcome: "skip", reason: "not-running" };
  const agents = Array.isArray(run.agents) ? run.agents : [];
  const nowMs = now.getTime();

  const resumedAt = timestampMs(run.resumedAt);
  if (resumedAt !== undefined && nowMs - resumedAt < RESUME_GRACE_MS) {
    return { outcome: "alive", reason: "resume-grace" };
  }
  if (hasLivePendingHandoff(run, isProcessAlive, nowMs)) {
    return { outcome: "alive", reason: "typed-handoff" };
  }

  const runMonitor = sessions.get(`monitor-${run.id}`);
  if (runMonitor?.alive) return { outcome: "alive", reason: "live-run-monitor" };

  const runAgeMs = ageMs(nowMs, runStartedMs(run));
  const latestCompletionMs = latestAgentCompletionMs(agents);
  const pendingAgents: string[] = [];
  let anyActive = false;
  let anyAlive = false;
  let lastAgent = "";
  let lastAgentStatus = "";

  for (const agent of agents) {
    const agentId = stringValue(agent.id);
    const status = stringValue(agent.status);
    const sessionName = stringValue(agent.session);

    // PTY state is authoritative regardless of the persisted agent status.
    if (sessionName && sessions.get(sessionName)?.alive) {
      anyAlive = true;
    }
    if (sessionName && sessions.get(`monitor-${sessionName}`)?.alive) {
      anyAlive = true;
    }
    if (agentId && sessions.get(`monitor-${run.id}-${agentId}`)?.alive) {
      anyAlive = true;
    }
    if (sessionName && hasLiveCompletionHandler(sessions, sessionName)) {
      anyAlive = true;
    }
    if (anyAlive && status !== "pending") {
      lastAgent = agentId;
      lastAgentStatus = status;
    }

    if (ACTIVE_AGENT_STATUSES.has(status)) {
      anyActive = true;
      const heartbeat = timestampMs(agent.lastHeartbeat);
      if (heartbeat !== undefined && nowMs - heartbeat < SESSIONLESS_AGENT_GRACE_MS) anyAlive = true;
      const agentAgeMs = ageMs(nowMs, timestampMs(agent.started) ?? runStartedMs(run));
      if (sessionName) {
        const knownSession = sessions.get(sessionName);
        if (knownSession && !knownSession.alive && agentAgeMs !== undefined && agentAgeMs < SESSION_EXIT_HANDOFF_GRACE_MS) {
          anyAlive = true;
        } else if (!knownSession && agentAgeMs !== undefined && agentAgeMs < MISSING_SESSION_STARTUP_GRACE_MS) {
          anyAlive = true;
        }
      } else {
        const startedAt = timestampMs(agent.started);
        // A missing/unparseable transition timestamp is not proof of a stall.
        if (startedAt === undefined || nowMs - startedAt < SESSIONLESS_AGENT_GRACE_MS) {
          anyAlive = true;
        }
      }
    } else if (status === "pending") {
      anyActive = true;
      if (agentId) pendingAgents.push(agentId);
      if (runAgeMs !== undefined && runAgeMs < PENDING_RUN_GRACE_MS) {
        anyAlive = true;
      }
      if (latestCompletionMs !== undefined && nowMs - latestCompletionMs < RECENT_COMPLETION_HANDOFF_GRACE_MS) {
        anyAlive = true;
      }
    }

    if (status !== "pending") {
      lastAgent = agentId;
      lastAgentStatus = status;
    }
  }

  if (anyAlive) return { outcome: "alive", reason: "live-session-or-grace" };
  if (!anyActive) return { outcome: "skip", reason: "no-active-agents" };
  return {
    outcome: "stalled",
    runId: run.id,
    lastAgent: lastAgent || "unknown",
    lastAgentStatus: lastAgentStatus || "unknown",
    pendingAgents,
    reason: "no live agent or monitor session after watchdog grace windows",
  };
}

/** Report old quiescent or unresolved work without changing its lifecycle. */
function assessCompletedIdleRun(
  run: RunRecord,
  sessions: ReadonlyMap<string, WatchdogSession>,
  now: Date,
  isProcessAlive: (pid: number) => boolean,
): { assessment: Extract<WatchdogRunAssessment, { outcome: "stalled" }>; completionMs: number } | undefined {
  const agents = Array.isArray(run.agents) ? run.agents : [];
  const terminalStatuses = new Set(["complete", "failed", "stopped", "cancelled", "error", "blocked"]);
  // Only an old terminal agent's own PTY is ignored for this warning.
  // Ambiguous ownership, monitors and completion handlers stay protected.
  const ignorableSessions = new Set<string>();
  for (const agent of agents) {
    const name = stringValue(agent.session);
    const completed = timestampMs(agent.completed) ?? runStartedMs(run);
    if (!name || name.startsWith("monitor-") || name.startsWith("complete-")
      || !terminalStatuses.has(agent.status) || completed === undefined
      || now.getTime() - completed < RECENT_COMPLETION_HANDOFF_GRACE_MS) continue;
    if (agents.some((other) => {
      if (other === agent || other.session !== name) return false;
      const otherCompleted = timestampMs(other.completed);
      return !terminalStatuses.has(other.status) || otherCompleted === undefined
        || now.getTime() - otherCompleted < RECENT_COMPLETION_HANDOFF_GRACE_MS;
    })) continue;
    ignorableSessions.add(name);
  }
  const warningSessions = new Map(sessions);
  for (const name of ignorableSessions) warningSessions.delete(name);
  const state = objectValue(run.runnerV2);
  if ([...ignorableSessions].some((name) => sessions.get(name)?.alive)
    && (hasReconcilerProtectedWork(run as unknown as Record<string, unknown>)
      || Object.values(objectValue(state.launchJobs)).some((job) => objectValue(job).status !== "completed"))) return undefined;
  const base = assessRunForWatchdog(run, warningSessions, now, isProcessAlive);
  if (base.outcome === "alive" || (base.outcome === "skip" && base.reason !== "no-active-agents")) return undefined;
  if (base.outcome === "stalled" && !hasProtectedWork(run, sessions)) return undefined;
  // Session registration and relaunch authorization can precede an agent's
  // status change. Do not diagnose quiescence while either may own work.
  if (Array.isArray(run.sessions) && run.sessions.some((name) => (
    typeof name !== "string" || (!ignorableSessions.has(name) && sessions.get(name)?.alive)
    || sessions.get(`monitor-${name}`)?.alive
    || hasLiveCompletionHandler(sessions, name)
  ))) return undefined;
  if (base.outcome === "skip" && agents.some((agent) => !terminalStatuses.has(agent.status))) return undefined;
  // Missing completion times are themselves useful idle evidence. Fall back to
  // the newest known completion, then the run start, so old records with an
  // incomplete timestamp set can still pass the grace window conservatively.
  const completionMs = base.outcome === "stalled"
    ? runStartedMs(run)
    : agents.length
      ? latestAgentCompletionMs(agents) ?? runStartedMs(run)
      : runStartedMs(run);
  if (completionMs === undefined) return undefined;
  if (now.getTime() - completionMs < RECENT_COMPLETION_HANDOFF_GRACE_MS) return undefined;
  const missingAgentCompletion = agents.some((agent) => (
    terminalStatuses.has(agent.status) && timestampMs(agent.completed) === undefined
  ));
  const oldEnough = (value: unknown) => {
    const timestamp = timestampMs(value) ?? completionMs;
    return now.getTime() - timestamp >= RECENT_COMPLETION_HANDOFF_GRACE_MS;
  };
  let recoveryProblem = "";
  if (run.relaunchAuthorization && hasPendingRelaunchAuthorizations({ ...run, relaunchAuthorizations: undefined })) {
    if (!oldEnough(objectValue(run.relaunchAuthorization).authorizedAt)) return undefined;
    recoveryProblem = "relaunch authorization may be pending or historical; owner is unknown";
  }
  const authorizations = (run as unknown as Record<string, unknown>).relaunchAuthorizations;
  if (hasPendingRelaunchAuthorizations(run as unknown as Record<string, unknown>)
    && authorizations && typeof authorizations === "object" && !Array.isArray(authorizations)) {
    for (const value of Object.values(authorizations)) {
      if (!oldEnough(objectValue(value).authorizedAt)) return undefined;
      recoveryProblem = "per-agent relaunch authorization may be pending or historical; owner is unknown";
    }
  }
  if (Array.isArray(state.pendingHandoffs)) for (const value of state.pendingHandoffs) {
    const handoff = objectValue(value);
    if (!oldEnough(handoff.heartbeatAt || handoff.startedAt)) return undefined;
    const pid = Number(handoff.pid);
    recoveryProblem = `pending handoff is stale; owner ${Number.isInteger(pid) && pid > 0 ? (isProcessAlive(pid) ? "process is alive" : "process is absent") : "is unknown"}`;
  }
  const jobs = objectValue(state.launchJobs);
  for (const value of Object.values(jobs)) {
    const job = objectValue(value);
    if (job.status === "completed") continue;
    const updatedAt = timestampMs(job.updatedAt);
    const createdAt = timestampMs(job.createdAt);
    const changed = updatedAt ?? createdAt ?? completionMs;
    if (now.getTime() - changed < RECENT_COMPLETION_HANDOFF_GRACE_MS) return undefined;
    const missingUpdateTimestamp = updatedAt === undefined;
    const missingTimestampPrefix = missingUpdateTimestamp ? "a launch job update timestamp is missing; " : "";
    if (job.status === "blocked") recoveryProblem = `${missingTimestampPrefix}a launch job is blocked`;
    else if (job.status === "queued") recoveryProblem = `${missingTimestampPrefix}a launch job remains queued beyond the grace window`;
    else if (job.status === "leased") {
      const lease = objectValue(job.lease);
      const expires = timestampMs(lease.expiresAt);
      if (expires !== undefined && now.getTime() - expires < RECENT_COMPLETION_HANDOFF_GRACE_MS) return undefined;
      const expiry = expires === undefined ? "lease expiry timestamp is missing; " : "lease expired; ";
      recoveryProblem = `${missingTimestampPrefix}a launch job ${expiry}owner ${Number.isInteger(lease.pid) && Number(lease.pid) > 0 ? (isProcessAlive(Number(lease.pid)) ? "process is alive" : "process is absent") : "is unknown"}`;
    } else return undefined;
  }
  if (Array.isArray(state.attempts)) for (const value of state.attempts) {
    const attempt = objectValue(value);
    const phase = attempt.phase;
    if (!attemptMayOwnWork(phase)) continue;
    if (!oldEnough(attempt.updatedAt || attempt.createdAt)) return undefined;
    const pid = Number(objectValue(attempt.processEvidence).processPid);
    recoveryProblem = `an attempt remains unresolved; owner ${Number.isInteger(pid) && pid > 0 ? (isProcessAlive(pid) ? "process is alive" : "process is absent") : "is unknown"}`;
  }
  return {
    completionMs,
    assessment: {
      outcome: "stalled", runId: run.id, lastAgent: agents[agents.length - 1]?.id || "unknown",
      lastAgentStatus: agents[agents.length - 1]?.status || "unknown", pendingAgents: [],
      reason: recoveryProblem
        || (missingAgentCompletion ? "an agent completion timestamp is missing; run age was used as the grace fallback" : "no active agents or pending handoffs after completion grace"),
    },
  };
}

function idleMarker(run: RunRecord): Record<string, unknown> {
  return objectValue(objectValue(run.runnerV2).idleIncident);
}

function clearIdleIncident(path: string, now: Date, reason: string, expectedId?: string): void {
  updateRunJson(path, (run) => {
    if (!run) throw new Error(`run.json not found: ${path}`);
    const marker = idleMarker(run);
    if (marker.status !== "open" || (expectedId && marker.id !== expectedId)) return run;
    return { ...run, runnerV2: { ...objectValue(run.runnerV2), idleIncident: {
      ...marker, status: "cleared", clearedAt: now.toISOString(), clearReason: reason,
    } } };
  });
}

async function reconcileIdleIncident(path: string, initial: ReadonlyMap<string, WatchdogSession>, input: {
  eventsDir: string; stateDir: string; namespaceId: string; orgId: string; now: Date;
  dependencies: WatchdogDependencies; result: TypedWatchdogScanResult;
}): Promise<void> {
  let occurrence = "";
  updateRunJson(path, (run) => {
    if (!run) throw new Error(`run.json not found: ${path}`);
    const assessment = assessCompletedIdleRun(run, initial, input.now, input.dependencies.processAlive);
    const marker = idleMarker(run);
    if (!assessment) {
      if (marker.status !== "open") return run;
      return { ...run, runnerV2: { ...objectValue(run.runnerV2), idleIncident: {
        ...marker, status: "cleared", clearedAt: input.now.toISOString(), clearReason: "idle evidence no longer sufficient",
      } } };
    }
    if (marker.status === "open" && typeof marker.id === "string") {
      occurrence = marker.id;
      return run;
    }
    occurrence = randomUUID();
    return { ...run, runnerV2: { ...objectValue(run.runnerV2), idleIncident: {
      id: occurrence, status: "open", detectedAt: input.now.toISOString(), reason: assessment.assessment.reason,
    } } };
  });
  if (!occurrence) return;
  let sessions: WatchdogSession[];
  try {
    sessions = await input.dependencies.transport.list();
  } catch (error) {
    clearIdleIncident(path, input.now, "PTY recheck unavailable", occurrence);
    throw error;
  }
  updateRunJson(path, (run) => {
    if (!run) throw new Error(`run.json not found: ${path}`);
    const marker = idleMarker(run);
    if (marker.status !== "open" || marker.id !== occurrence) return run;
    const idle = assessCompletedIdleRun(run, sessionMap(sessions), input.now, input.dependencies.processAlive);
    if (!idle) return { ...run, runnerV2: { ...objectValue(run.runnerV2), idleIncident: {
      ...marker, status: "cleared", clearedAt: input.now.toISOString(), clearReason: "activity observed on recheck",
    } } };
    input.result.stalled.push(run.id);
    if (marker.alertQueuedAt) return run;
    const key = `watchdog:${run.id}:idle:${occurrence}:v1`;
    input.result.externalEffectsQueued += enqueueExternalEffectsOnce(join(input.stateDir, "external-effects.jsonl"), [{
      idempotencyKey: `${key}:notification`, namespaceId: input.namespaceId, orgId: input.orgId,
      operation: { type: "notification", event: "run-idle-incident", chainName: run.chain || "unknown", runId: run.id,
        reason: idle.assessment.reason, incidentRunPath: path, incidentId: occurrence },
      timestamp: input.now.toISOString(), reason: "watchdog idle incident",
    }]);
    return { ...run, runnerV2: { ...objectValue(run.runnerV2), idleIncident: {
      ...marker, alertQueuedAt: input.now.toISOString(), reason: idle.assessment.reason,
    } } };
  });
}

function hasProtectedWork(run: RunRecord, sessions: ReadonlyMap<string, WatchdogSession>): boolean {
  return Boolean(hasReconcilerProtectedWork(run as unknown as Record<string, unknown>)
    || (Array.isArray(run.sessions) && run.sessions.some((name) => (
      typeof name !== "string" || sessions.get(name)?.alive || sessions.get(`monitor-${name}`)?.alive
      || hasLiveCompletionHandler(sessions, name)
    ))));
}

function terminalizeIfStillStalled(
  runJsonPath: string,
  sessions: ReadonlyMap<string, WatchdogSession>,
  now: Date,
  isProcessAlive: (pid: number) => boolean,
): TerminalizeResult {
  let terminalized = false;
  let previousRun: RunRecord | undefined;
  let assessment: Extract<WatchdogRunAssessment, { outcome: "stalled" }> | undefined;
  const completedAt = now.toISOString();
  const run = updateRunJson(runJsonPath, (current) => {
    if (!current) throw new Error(`run.json not found: ${runJsonPath}`);
    if (hasProtectedWork(current, sessions)) return current;
    const currentAssessment = assessRunForWatchdog(current, sessions, now, isProcessAlive);
    if (currentAssessment.outcome !== "stalled") return current;
    terminalized = true;
    previousRun = current;
    assessment = currentAssessment;
    return {
      ...current,
      status: "stopped",
      completed: current.completed || completedAt,
      status_message: `watchdog: ${currentAssessment.reason}`,
      statusReason: { actor: "reaper", reason: currentAssessment.reason },
      agents: current.agents.map((agent) => terminalAgentRecord(agent, completedAt, currentAssessment.reason)),
      runnerV2: {
        ...objectValue(current.runnerV2),
        watchdog: {
          status: "stalled",
          detectedAt: completedAt,
          runId: currentAssessment.runId,
          lastAgent: currentAssessment.lastAgent,
          lastAgentStatus: currentAssessment.lastAgentStatus,
          pendingAgents: currentAssessment.pendingAgents,
          reason: currentAssessment.reason,
        } satisfies WatchdogRunMarker,
      },
    };
  });
  return { terminalized, run, previousRun, assessment };
}

function rollbackWatchdogTerminalization(
  runJsonPath: string,
  transition: TerminalizeResult,
  acceptConcurrentReactivation = false,
): boolean {
  if (!transition.previousRun) return false;
  let rolledBack = false;
  updateRunJson(runJsonPath, (current) => {
    if (!current) throw new Error(`run.json not found: ${runJsonPath}`);
    const currentMarker = watchdogMarker(current);
    const transitionMarker = watchdogMarker(transition.run);
    if (!currentMarker || JSON.stringify(currentMarker) !== JSON.stringify(transitionMarker)) {
      // addRunSession atomically clears a still-provisional watchdog marker
      // when a live PTY wins this race. The final daemon recheck is already
      // authoritative in this call path, so that durable reactivation is the
      // successful rollback state rather than a transition conflict.
      if (
        acceptConcurrentReactivation
        && current.status === "running"
        && current.completed === undefined
        && current.status_message === undefined
      ) {
        rolledBack = true;
      }
      return current;
    }
    const previous = transition.previousRun!;
    const currentRunnerV2 = objectValue(current.runnerV2);
    const previousRunnerV2 = objectValue(previous.runnerV2);
    const nextRunnerV2 = { ...currentRunnerV2 };
    if ("watchdog" in previousRunnerV2) nextRunnerV2.watchdog = previousRunnerV2.watchdog;
    else delete nextRunnerV2.watchdog;
    rolledBack = true;
    return {
      ...current,
      status: current.status === transition.run.status ? previous.status : current.status,
      completed: current.completed === transition.run.completed ? previous.completed : current.completed,
      status_message: current.status_message === transition.run.status_message
        ? previous.status_message
        : current.status_message,
      statusReason: JSON.stringify(current.statusReason) === JSON.stringify(transition.run.statusReason)
        ? previous.statusReason
        : current.statusReason,
      agents: current.agents.map((agent) => rollbackWatchdogAgent(agent, transition, previous)),
      runnerV2: Object.keys(nextRunnerV2).length > 0 ? nextRunnerV2 : undefined,
    };
  });
  return rolledBack;
}

function rollbackWatchdogAgent(
  current: RunAgentRecord,
  transition: TerminalizeResult,
  previousRun: RunRecord,
): RunAgentRecord {
  const terminalized = transition.run.agents.find((agent) => agent.id === current.id);
  const previous = previousRun.agents.find((agent) => agent.id === current.id);
  if (!terminalized || !previous) return current;
  const next = { ...current };
  if (current.status === terminalized.status) next.status = previous.status;
  if (current.completed === terminalized.completed) {
    if (previous.completed === undefined) delete next.completed;
    else next.completed = previous.completed;
  }
  if (JSON.stringify(current.statusReason) === JSON.stringify(terminalized.statusReason)) {
    if (previous.statusReason === undefined) delete next.statusReason;
    else next.statusReason = previous.statusReason;
  }
  return next;
}

async function finalizeWatchdogTerminalization(input: {
  scopedRun: ScopedRun;
  eventsDir: string;
  stateDir: string;
  hooksDir: string;
  namespaceId: string;
  orgId: string;
  now: Date;
  dependencies: WatchdogDependencies;
  result: TypedWatchdogScanResult;
}): Promise<void> {
  let currentRun = input.scopedRun.run;
  let marker = watchdogMarker(currentRun);
  if (!marker) return;
  const assessment = markerAssessment(marker);

  if (!marker.eventEmittedAt) {
    try {
      const eventPath = writeRunStalledEvent(input.eventsDir, assessment, new Date(marker.detectedAt));
      input.result.events.push(eventPath);
      currentRun = markWatchdogStep(input.scopedRun.runJsonPath, "eventEmittedAt", input.now);
      marker = watchdogMarker(currentRun)!;
    } catch (error) {
      input.result.errors.push(`event emission failed for ${currentRun.id}: ${errorMessage(error)}`);
    }
  }

  if (!marker.externalEffectsQueuedAt) {
    try {
      input.result.externalEffectsQueued += queueStallExternalEffects({
        run: currentRun,
        stateDir: input.stateDir,
        namespaceId: input.namespaceId,
        orgId: input.orgId,
        assessment,
        now: input.now,
      });
      currentRun = markWatchdogStep(input.scopedRun.runJsonPath, "externalEffectsQueuedAt", input.now);
      marker = watchdogMarker(currentRun)!;
    } catch (error) {
      input.result.errors.push(`side-effect queue failed for ${currentRun.id}: ${errorMessage(error)}`);
    }
  }

  if (!marker.hooksDispatchedAt) {
    try {
      const idempotencyKey = watchdogHookDispatchKey(currentRun.id);
      await input.dependencies.dispatchHooks({
        event: "run-stalled",
        runId: currentRun.id,
        idempotencyKey,
        details: {
          ...hookDetails(currentRun, assessment),
          dispatch_key: idempotencyKey,
        },
        hooksDir: input.hooksDir,
        stateDir: input.stateDir,
      });
      input.result.hookDispatches += 1;
      markWatchdogStep(input.scopedRun.runJsonPath, "hooksDispatchedAt", input.now);
    } catch (error) {
      input.result.errors.push(`hook dispatch failed for ${currentRun.id}: ${errorMessage(error)}`);
    }
  }
}

function markWatchdogStep(
  runJsonPath: string,
  field: "eventEmittedAt" | "externalEffectsQueuedAt" | "hooksDispatchedAt",
  now: Date,
): RunRecord {
  return updateRunJson(runJsonPath, (current) => {
    if (!current) throw new Error(`run.json not found: ${runJsonPath}`);
    const marker = watchdogMarker(current);
    if (!marker || marker[field]) return current;
    return {
      ...current,
      runnerV2: {
        ...objectValue(current.runnerV2),
        watchdog: { ...marker, [field]: now.toISOString() },
      },
    };
  });
}

function watchdogMarker(run: RunRecord): WatchdogRunMarker | undefined {
  const value = objectValue(objectValue(run.runnerV2).watchdog);
  if (value.status !== "stalled" || typeof value.detectedAt !== "string") return undefined;
  if (!Number.isFinite(new Date(value.detectedAt).getTime())) return undefined;
  if (typeof value.runId !== "string" || typeof value.reason !== "string") return undefined;
  return {
    status: "stalled",
    detectedAt: value.detectedAt,
    runId: value.runId,
    reason: value.reason,
    lastAgent: typeof value.lastAgent === "string" ? value.lastAgent : "unknown",
    lastAgentStatus: typeof value.lastAgentStatus === "string" ? value.lastAgentStatus : "unknown",
    pendingAgents: Array.isArray(value.pendingAgents)
      ? value.pendingAgents.filter((agent): agent is string => typeof agent === "string")
      : [],
    ...(typeof value.eventEmittedAt === "string" ? { eventEmittedAt: value.eventEmittedAt } : {}),
    ...(typeof value.externalEffectsQueuedAt === "string" ? { externalEffectsQueuedAt: value.externalEffectsQueuedAt } : {}),
    ...(typeof value.hooksDispatchedAt === "string" ? { hooksDispatchedAt: value.hooksDispatchedAt } : {}),
  };
}

function markerAssessment(marker: WatchdogRunMarker): Extract<WatchdogRunAssessment, { outcome: "stalled" }> {
  return {
    outcome: "stalled",
    runId: marker.runId,
    reason: marker.reason,
    lastAgent: marker.lastAgent,
    lastAgentStatus: marker.lastAgentStatus,
    pendingAgents: marker.pendingAgents,
  };
}

function terminalAgentRecord(agent: RunAgentRecord, completedAt: string, reason: string): RunAgentRecord {
  const status = stringValue(agent.status);
  if (ACTIVE_AGENT_STATUSES.has(status)) {
    const nextStatus = stringValue(agent.session) ? "stopped" : "cancelled";
    return {
      ...agent,
      status: nextStatus,
      completed: agent.completed || completedAt,
      statusReason: { actor: "reaper", reason },
    };
  }
  if (status === "pending") {
    return {
      ...agent,
      status: "cancelled",
      completed: agent.completed || completedAt,
      statusReason: { actor: "reaper", reason },
    };
  }
  return agent;
}

function writeRunStalledEvent(
  eventsDir: string,
  assessment: Extract<WatchdogRunAssessment, { outcome: "stalled" }>,
  now: Date,
): string {
  mkdirSync(eventsDir, { recursive: true });
  const idempotencyKey = watchdogEventId(assessment.runId, now.toISOString());
  const persisted = findWatchdogEventOccurrence(eventsDir, idempotencyKey);
  if (persisted) return persisted;
  return emitRunnerEvent({
    event: "run-stalled",
    source: "watchdog",
    runId: assessment.runId,
    scope: "run",
    filenameMode: "canonical",
    eventsDir,
    timestamp: now.toISOString(),
    idempotencyKey,
    data: JSON.stringify({
      reason: assessment.reason,
      last_agent: assessment.lastAgent,
      last_agent_status: assessment.lastAgentStatus,
      pending_agents: assessment.pendingAgents,
    }),
  }).path;
}

function findWatchdogEventOccurrence(eventsDir: string, idempotencyKey: string): string | undefined {
  for (const root of [eventsDir, join(eventsDir, "archive")]) {
    if (!existsSync(root)) continue;
    const match = scanRunnerEventFiles(root).valid.find(({ event }) => (
      event.event === "run-stalled"
      && event.source === "watchdog"
      && event.fields.idempotency_key === idempotencyKey
    ));
    if (match) return match.path;
  }
  return undefined;
}

function queueStallExternalEffects(input: {
  run: RunRecord;
  stateDir: string;
  namespaceId: string;
  orgId: string;
  assessment: Extract<WatchdogRunAssessment, { outcome: "stalled" }>;
  now: Date;
}): number {
  mkdirSync(input.stateDir, { recursive: true });
  const outboxPath = join(input.stateDir, "external-effects.jsonl");
  const operations: Array<{ idempotencyKey: string; operation: AdapterOperation }> = [];
  if (input.run.taskId && shouldRecordTaskExecutionMetadata(input.run.metadata)) {
    operations.push({
      idempotencyKey: watchdogExternalEffectId(input.run.id, "task-status"),
      operation: {
        type: "task-status",
        status: "stopped",
        taskId: input.run.taskId,
        runId: input.run.id,
      },
    });
  }
  operations.push({
    idempotencyKey: watchdogExternalEffectId(input.run.id, "notification"),
    operation: {
      type: "notification",
      event: "chain-stalled",
      chainName: input.run.chain || "unknown",
      runId: input.run.id,
      agentId: input.assessment.lastAgent === "unknown" ? undefined : input.assessment.lastAgent,
      reason: input.assessment.reason,
    },
  });
  return enqueueExternalEffectsOnce(outboxPath, operations.map(({ idempotencyKey, operation }) => ({
    idempotencyKey,
    operation,
    namespaceId: input.namespaceId,
    orgId: input.orgId,
    reason: "typed watchdog queued durable stall reconciliation",
    timestamp: input.now.toISOString(),
  })));
}

export function watchdogExternalEffectId(
  runId: string,
  effect: "task-status" | "notification",
): string {
  return `watchdog:${runId}:run-stalled:${effect}:v1`;
}

export function watchdogEventId(runId: string, detectedAt: string): string {
  return `watchdog:${runId}:run-stalled:event:${detectedAt}:v1`;
}

export function watchdogHookDispatchKey(runId: string): string {
  return `watchdog:${runId}:run-stalled:hooks:v1`;
}

async function removeRunSessions(
  run: RunRecord,
  sessions: ReadonlyMap<string, WatchdogSession>,
  transport: WatchdogTransport,
): Promise<{ removed: string[]; failed: string[] }> {
  const names = new Set<string>();
  // Typed attempts retain their registry until their cleanup intent is
  // reconciled under the shared claim with process identity evidence.
  const typedNames = new Set(readAttempts(run).flatMap((attempt) => {
    const session = attempt.ptyCleanupSession || attempt.processEvidence?.ptySessionId || attempt.leaseId;
    return session ? [session, `monitor-${session}`] : [];
  }));
  for (const agent of run.agents) {
    const sessionName = stringValue(agent.session);
    const agentId = stringValue(agent.id);
    if (sessionName) {
      names.add(sessionName);
      names.add(`monitor-${sessionName}`);
      for (const session of sessions.values()) {
        if (!session.alive && isCompletionSessionForAgent(session.name, sessionName)) {
          names.add(session.name);
        }
      }
    }
    if (agentId) names.add(`monitor-${run.id}-${agentId}`);
  }
  names.add(`monitor-${run.id}`);
  return removeVerifiedSessions(
    [...names].filter((name) => sessions.has(name) && !typedNames.has(name)),
    transport,
  );
}

function hasLiveRunSession(run: RunRecord, sessions: WatchdogSession[]): boolean {
  const names = new Set<string>();
  for (const agent of run.agents) {
    const sessionName = stringValue(agent.session);
    const agentId = stringValue(agent.id);
    if (sessionName) {
      names.add(sessionName);
      names.add(`monitor-${sessionName}`);
      for (const session of sessions) {
        if (isCompletionSessionForAgent(session.name, sessionName)) names.add(session.name);
      }
    }
    if (agentId) names.add(`monitor-${run.id}-${agentId}`);
  }
  names.add(`monitor-${run.id}`);
  return sessions.some((session) => session.alive && names.has(session.name));
}

async function reapProvableScopedOrphans(
  runs: ScopedRun[],
  sessions: WatchdogSession[],
  transport: WatchdogTransport,
  refreshRuns: () => ScopedRun[],
): Promise<{ removed: string[]; failed: string[] }> {
  const { activeReferences, terminalReferences, agentSessionReferences } = scopedSessionReferences(runs);
  const typedNames = new Set(runs.flatMap(({ run }) => readAttempts(run).flatMap((attempt) => {
    const session = attempt.ptyCleanupSession || attempt.processEvidence?.ptySessionId || attempt.leaseId;
    return session ? [session, `monitor-${session}`] : [];
  })));

  const existing = new Set(sessions.map((session) => session.name));
  const terminalCandidates = [...terminalReferences].filter((name) => (
    existing.has(name) && !typedNames.has(name)
    && !activeReferences.has(name)
    && !isProtectedStandaloneSession(name, terminalReferences)
  ));
  const completionCandidates = sessions
    .filter((session) => !session.alive)
    .map((session) => session.name)
    .filter((name) => (
      !activeReferences.has(name) && !typedNames.has(name)
      && [...agentSessionReferences].some((agentSession) => (
        isCompletionSessionForAgent(name, agentSession)
      ))
    ));

  // An alive process owned exclusively by a terminal run is the orphan we
  // need to stop. Re-read durable run ownership immediately before allowing
  // that destructive action so a concurrent resume or session reuse wins.
  const terminalCleanup = await removeVerifiedSessions(
    terminalCandidates,
    transport,
    (name) => {
      const fresh = scopedSessionReferences(refreshRuns());
      return fresh.terminalReferences.has(name)
        && !fresh.activeReferences.has(name)
        && !isProtectedStandaloneSession(name, fresh.terminalReferences);
    },
  );
  const completionCleanup = await removeVerifiedSessions(completionCandidates, transport);
  return {
    removed: [...terminalCleanup.removed, ...completionCleanup.removed],
    failed: [...terminalCleanup.failed, ...completionCleanup.failed],
  };
}

function scopedSessionReferences(runs: ScopedRun[]): {
  activeReferences: Set<string>;
  terminalReferences: Set<string>;
  agentSessionReferences: Set<string>;
} {
  const activeReferences = new Set<string>();
  const terminalReferences = new Set<string>();
  const agentSessionReferences = new Set<string>();
  for (const { run } of runs) {
    const target = TERMINAL_RUN_STATUSES.has(String(run.status)) ? terminalReferences : activeReferences;
    for (const agent of run.agents || []) {
      const name = stringValue(agent.session);
      if (!name) continue;
      agentSessionReferences.add(name);
      target.add(name);
      target.add(`monitor-${name}`);
      const agentId = stringValue(agent.id);
      if (agentId) target.add(`monitor-${run.id}-${agentId}`);
    }
    if (target === terminalReferences) target.add(`monitor-${run.id}`);
  }
  return { activeReferences, terminalReferences, agentSessionReferences };
}

async function removeVerifiedSessions(
  names: string[],
  transport: WatchdogTransport,
  allowLiveRemoval?: (name: string) => boolean,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const name of [...new Set(names)]) {
    try {
      // The assessment snapshot is not permission to kill. A monitor, handoff,
      // or agent can become live after that snapshot, so every destructive
      // removal gets a fresh transport read. Live removal is allowed only when
      // the caller has just re-proven exclusive terminal-run ownership.
      const beforeRemoval = await transport.list();
      const isLive = beforeRemoval.some((session) => session.name === name && session.alive);
      if (isLive && !allowLiveRemoval?.(name)) {
        failed.push(name);
        continue;
      }
      await transport.remove(name);
      const current = await transport.list();
      if (current.some((session) => session.name === name)) failed.push(name);
      else removed.push(name);
    } catch {
      failed.push(name);
    }
  }
  return { removed, failed };
}

function readScopedRuns(runsDir: string, errors: string[]): ScopedRun[] {
  if (!existsSync(runsDir)) return [];
  const runs: ScopedRun[] = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("run-")) continue;
    const runJsonPath = join(runsDir, entry.name, "run.json");
    if (!existsSync(runJsonPath)) continue;
    try {
      runs.push({ runJsonPath, run: readRunJson(runJsonPath) });
    } catch (error) {
      errors.push(`invalid run ${entry.name}: ${errorMessage(error)}`);
    }
  }
  return runs;
}

function sessionMap(sessions: WatchdogSession[]): Map<string, WatchdogSession> {
  return new Map(sessions.map((session) => [session.name, session]));
}

function hasLiveCompletionHandler(
  sessions: ReadonlyMap<string, WatchdogSession>,
  agentSession: string,
): boolean {
  for (const session of sessions.values()) {
    if (session.alive && isCompletionSessionForAgent(session.name, agentSession)) return true;
  }
  return false;
}

/**
 * Completion PTYs are minted as `complete-<agent session>-<epoch seconds>`.
 * Requiring the numeric generated suffix prevents a short agent session such as
 * `writer` from claiming an unrelated `complete-writer-review-...` PTY.
 */
function isCompletionSessionForAgent(name: string, agentSession: string): boolean {
  const prefix = `complete-${agentSession}-`;
  if (!name.startsWith(prefix)) return false;
  return /^\d{10,}$/.test(name.slice(prefix.length));
}

function latestAgentCompletionMs(agents: RunAgentRecord[]): number | undefined {
  const values = agents
    .map((agent) => timestampMs(agent.completed))
    .filter((value): value is number => value !== undefined);
  return values.length ? Math.max(...values) : undefined;
}

function runStartedMs(run: RunRecord): number | undefined {
  const match = /^run-(\d{10,})/.exec(run.id);
  if (match) {
    const raw = Number(match[1]);
    if (Number.isFinite(raw)) return raw < 100_000_000_000 ? raw * 1_000 : raw;
  }
  return timestampMs(run.started);
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function ageMs(nowMs: number, startedMs: number | undefined): number | undefined {
  return startedMs === undefined ? undefined : Math.max(0, nowMs - startedMs);
}

function stringValue(value: unknown): string {
  return typeof value === "string" && value !== "null" ? value : "";
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function hookDetails(
  run: RunRecord,
  assessment: Extract<WatchdogRunAssessment, { outcome: "stalled" }>,
): Record<string, string> {
  return {
    run_id: run.id,
    last_agent: assessment.lastAgent,
    last_agent_status: assessment.lastAgentStatus,
    pending_agents: assessment.pendingAgents.join(",") || "none",
    task_id: run.taskId || "",
  };
}

export async function dispatchExecutableWatchdogHooks(input: WatchdogHookInput): Promise<void> {
  mkdirSync(input.hooksDir, { recursive: true });
  const ledgerPath = join(input.hooksDir, "dispatch.jsonl");
  if (hookDispatchCompleted(ledgerPath, input.idempotencyKey)) return;
  const claimDir = join(
    input.hooksDir,
    ".dispatch-claims",
    stableFileKey(input.idempotencyKey),
  );

  await withExclusiveFileClaim(claimDir, async () => {
    if (hookDispatchCompleted(ledgerPath, input.idempotencyKey)) return;
    const hooks = readdirSync(input.hooksDir)
      .filter((name) => name.endsWith(".sh"))
      .map((name) => join(input.hooksDir, name))
      .filter((path) => {
        try {
          const stat = statSync(path);
          return stat.isFile() && (stat.mode & 0o111) !== 0;
        } catch {
          return false;
        }
      });
    appendJsonl(ledgerPath, {
      status: "claimed",
      idempotencyKey: input.idempotencyKey,
      event: input.event,
      runId: input.runId,
      hooks,
      details: input.details,
      timestamp: new Date().toISOString(),
    });

    try {
      const results = await Promise.allSettled(
        hooks.map((hook) => runWatchdogHook(hook, input)),
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    } catch (error) {
      appendJsonl(ledgerPath, {
        status: "failed",
        idempotencyKey: input.idempotencyKey,
        event: input.event,
        runId: input.runId,
        hooks,
        error: errorMessage(error),
        timestamp: new Date().toISOString(),
      });
      throw error;
    }

    appendJsonl(ledgerPath, {
      status: "completed",
      idempotencyKey: input.idempotencyKey,
      event: input.event,
      runId: input.runId,
      hooks,
      details: input.details,
      timestamp: new Date().toISOString(),
    });
  });
}

function isProtectedStandaloneSession(name: string, terminalReferences: Set<string>): boolean {
  if (name.startsWith("monitor-")) return false;
  return PROTECTED_SESSION_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))
    || !terminalReferences.has(name);
}

function hookDispatchCompleted(ledgerPath: string, idempotencyKey: string): boolean {
  return readJsonl(ledgerPath).some((record) => (
    record.status === "completed" && record.idempotencyKey === idempotencyKey
  ));
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function appendJsonl(path: string, value: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

function runWatchdogHook(hook: string, input: WatchdogHookInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutMs = input.timeoutMs ?? HOOK_TIMEOUT_MS;
    const killGraceMs = input.killGraceMs ?? 1_000;
    const child = spawn("/bin/bash", [hook, input.event, input.runId, JSON.stringify(input.details)], {
      stdio: "ignore",
      detached: true,
      env: {
        ...process.env,
        MENTIKO_WATCHDOG_DISPATCH_KEY: input.idempotencyKey,
      },
    });
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalHookProcess(child.pid, "SIGTERM", () => child.kill("SIGTERM"));
      killTimer = setTimeout(() => {
        signalHookProcess(child.pid, "SIGKILL", () => child.kill("SIGKILL"));
      }, killGraceMs);
    }, timeoutMs);
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      if (timedOut) finish(new Error(`watchdog hook timed out after ${timeoutMs}ms: ${hook}`));
      else if (code === 0) finish();
      else finish(new Error(`watchdog hook failed (${code ?? signal ?? "unknown"}): ${hook}`));
    });
  });
}

function signalHookProcess(
  pid: number | undefined,
  signal: NodeJS.Signals,
  fallback: () => boolean,
): void {
  if (pid) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // The process may not have become a group leader yet; target the child.
    }
  }
  try { fallback(); } catch {}
}

function stableFileKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
