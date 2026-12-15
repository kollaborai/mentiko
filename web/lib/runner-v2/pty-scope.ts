import { resolve } from "node:path";
import config, { derivePtyDaemonName } from "@/lib/config";
import { resolvePtySocketPath, sendDaemonCommand } from "@/lib/pty/daemon-command";
import type { AgentAttemptRecord } from "@/lib/runner-v2/agent-attempt";
import type { RoutedLaunchJob } from "@/lib/runner-v2/launch-job";

export type RunnerV2Environment = NodeJS.ProcessEnv | Record<string, string | undefined>;

/** Pin runner-v2 PTY operations to the run's data-root/namespace/org daemon. */
export function runnerV2PtyEnv(
  env: RunnerV2Environment = process.env,
  options: { explicitRunSettings?: boolean } = {},
): NodeJS.ProcessEnv {
  const globalRoot = env.MENTIKO_GLOBAL_ROOT || config.globalRoot;
  const namespaceId = env.NAMESPACE_ID || config.namespaceId;
  const orgId = env.ORG_ID || config.orgId;
  const configuredScope = globalRoot === config.globalRoot
    && namespaceId === config.namespaceId && orgId === config.orgId;
  // A daemon override travels only with the scope to which it was bound.
  // Unscoped process settings must never redirect another run's PTY operations.
  const scope = JSON.stringify([globalRoot, namespaceId, orgId]);
  const useRunSettings = options.explicitRunSettings || env.MENTIKO_PTY_SCOPE === scope;
  const scoped: NodeJS.ProcessEnv = {
    ...process.env,
    ...env,
    MENTIKO_GLOBAL_ROOT: globalRoot,
    NAMESPACE_ID: namespaceId,
    ORG_ID: orgId,
    MENTIKO_PTY_SCOPE: scope,
    PTY_DAEMON: (useRunSettings && env.PTY_DAEMON) || (configuredScope && config.ptyDaemonName)
      || derivePtyDaemonName(globalRoot, namespaceId, orgId),
  };
  // An explicit run setting is authoritative. Process-wide socket settings
  // belong only to the configured scope.
  if (useRunSettings && (env.PTY_DAEMON || env.PTY_SOCKET_PATH)) {
    if (env.PTY_SOCKET_PATH) scoped.PTY_SOCKET_PATH = env.PTY_SOCKET_PATH;
    else delete scoped.PTY_SOCKET_PATH;
  } else if (configuredScope && (config.ptySocketPath || process.env.PTY_SOCKET_PATH)) {
    scoped.PTY_SOCKET_PATH = config.ptySocketPath || process.env.PTY_SOCKET_PATH;
  }
  else delete scoped.PTY_SOCKET_PATH;
  if (!scoped.PTY_MANAGER_DIR && config.ptyManagerDir) scoped.PTY_MANAGER_DIR = config.ptyManagerDir;
  return scoped;
}

/** Restore the socket used by the current attempts when resuming a run.
 * One routed job has one PTY environment. Refuse ambiguous scopes or sockets
 * before stopping processes or removing sessions. */
export function resumeRunPtyEnv(namespaceId: string, orgId: string, run: unknown): NodeJS.ProcessEnv {
  const base = runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId });
  const record = run && typeof run === "object" ? run as {
    id?: string;
    agents?: Array<{ id: string; status?: string }>;
    runnerV2?: { attempts?: AgentAttemptRecord[]; launchJobs?: Record<string, RoutedLaunchJob> };
  } : {};
  const incomplete = new Set((record.agents || []).filter((agent) => agent.status !== "complete").map((agent) => agent.id));
  const latest = new Map<string, AgentAttemptRecord>();
  for (const attempt of record.runnerV2?.attempts || []) {
    if (attempt.runId === record.id && incomplete.has(attempt.agentId)) latest.set(attempt.agentId, attempt);
  }
  const scopedJobEnv = (job: RoutedLaunchJob): NodeJS.ProcessEnv => {
    const env = job.environment || {};
    if (job.runId !== record.id || (env.NAMESPACE_ID && env.NAMESPACE_ID !== namespaceId)
      || (env.ORG_ID && env.ORG_ID !== orgId)
      || (env.MENTIKO_GLOBAL_ROOT && env.MENTIKO_GLOBAL_ROOT !== config.globalRoot)) {
      throw new Error("routed launch PTY scope does not match run scope");
    }
    if (env.NAMESPACE_ID !== namespaceId || env.ORG_ID !== orgId) return base;
    return runnerV2PtyEnv({ ...env, MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId },
      { explicitRunSettings: true });
  };
  const candidates: NodeJS.ProcessEnv[] = [];
  for (const attempt of latest.values()) {
    const job = attempt.launchJobId ? record.runnerV2?.launchJobs?.[attempt.launchJobId] : undefined;
    if (attempt.launchJobId && !job) throw new Error("routed launch PTY job does not match run");
    const env = job ? scopedJobEnv(job) : { ...base };
    if (attempt.ptySocketPath) env.PTY_SOCKET_PATH = attempt.ptySocketPath;
    candidates.push(env);
  }
  if (!candidates.length) {
    const jobs = Object.values(record.runnerV2?.launchJobs || {}).filter((job) =>
      job.runId === record.id && job.targets.some((target) => incomplete.has(target.agentId)));
    const latestJob = jobs.at(-1);
    if (latestJob) candidates.push(scopedJobEnv(latestJob));
  }
  const socket = (env: NodeJS.ProcessEnv) => resolve(resolvePtySocketPath(env, config.ptyManagerDir, config.ptyDaemonName));
  if (new Set(candidates.map(socket)).size > 1) throw new Error("current attempts use different PTY sockets");
  return candidates[0] || base;
}

/** Bind each session to the daemon of its owning attempt. Historical jobs
 * cannot establish liveness for a newer attempt with the same session name. */
export function runPtySessionBindings(namespaceId: string, orgId: string, run?: unknown, all = false): Map<string, Set<string>> {
  const base = runnerV2PtyEnv({
    MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId,
  });
  const record = run && typeof run === "object" ? run as Record<string, unknown> : {};
  const v2 = record.runnerV2 as { launchJobs?: Record<string, RoutedLaunchJob>; attempts?: AgentAttemptRecord[] } | undefined;
  const attempts = (Array.isArray(v2?.attempts) ? v2.attempts : []).filter((a) => a && a.runId === record.id);
  const latest = new Map(attempts.map((a) => [a.agentId, a]));
  const bindings = new Map<string, Set<string>>();
  const socketFor = (jobId?: string): string => {
    const job = jobId ? v2?.launchJobs?.[jobId] : undefined;
    if (jobId && (!job || job.runId !== record.id)) throw new Error("routed launch PTY job does not match run");
    const jobEnv = job?.environment || {};
    if ((jobEnv.NAMESPACE_ID && jobEnv.NAMESPACE_ID !== namespaceId)
      || (jobEnv.ORG_ID && jobEnv.ORG_ID !== orgId)
      || (jobEnv.MENTIKO_GLOBAL_ROOT && jobEnv.MENTIKO_GLOBAL_ROOT !== config.globalRoot)) {
      throw new Error("routed launch PTY scope does not match run scope");
    }
    const env = jobEnv.NAMESPACE_ID === namespaceId && jobEnv.ORG_ID === orgId
      ? runnerV2PtyEnv({ ...jobEnv, MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId }, { explicitRunSettings: true })
      : base;
    return resolvePtySocketPath(env, config.ptyManagerDir, config.ptyDaemonName);
  };
  const add = (socket: string, name: unknown) => {
    if (typeof name !== "string" || !name.trim()) return;
    if (!all && [...bindings].some(([other, names]) => other !== socket && names.has(name))) {
      throw new Error("ambiguous current PTY session identity");
    }
    const names = bindings.get(socket) || new Set<string>();
    names.add(name);
    if (all) names.add(`monitor-${name}`);
    bindings.set(socket, names);
  };
  const known = new Set<string>();
  const agents = Array.isArray(record.agents) ? record.agents as Array<{ id?: string; session?: string; status?: string }> : [];
  const activeAgents = new Set(agents.filter((a) => !a.status || ["running", "pending", "blocked"].includes(a.status)).map((a) => a.id));
  for (const attempt of attempts) {
    const names = [attempt.leaseId, attempt.processEvidence?.ptySessionId].filter((s): s is string => Boolean(s));
    for (const name of names) known.add(name);
    if (!all && (latest.get(attempt.agentId) !== attempt || (agents.length > 0 && !activeAgents.has(attempt.agentId)))) continue;
    const socket = socketFor(attempt.launchJobId);
    for (const name of names) add(attempt.ptySocketPath || socket, name);
  }
  for (const agent of agents) {
    if (!all && agent.status && !activeAgents.has(agent.id)) continue;
    if (!agent.session || known.has(agent.session)) continue;
    const attempt = agent.id ? latest.get(agent.id) : undefined;
    if (!attempt || (!attempt.leaseId && !attempt.processEvidence?.ptySessionId)) {
      add(socketFor(attempt?.launchJobId), agent.session);
    }
  }
  if (all) for (const name of Array.isArray(record.sessions) ? record.sessions : []) {
    if (typeof name === "string" && !known.has(name) && !agents.some((a) => a.session === name)) add(socketFor(), name);
  }
  if (!bindings.size && !attempts.length) bindings.set(socketFor(), new Set());
  return bindings;
}

/** A failed daemon query cannot establish that a scoped run is orphaned. */
export async function getScopedLiveSessions(namespaceId: string, orgId: string, run?: unknown): Promise<Set<string>> {
  const bindings = runPtySessionBindings(namespaceId, orgId, run);
  const live = new Set<string>();
  for (const [socketPath, names] of bindings) {
    const response = await sendDaemonCommand({ cmd: "list" }, socketPath);
    if (!response.ok) throw new Error(response.error || "daemon list failed");
    if (!Array.isArray(response.sessions) || response.sessions.some((session) =>
      !session || typeof session.name !== "string" || typeof session.alive !== "boolean")) {
      throw new Error("invalid daemon session list");
    }
    for (const session of response.sessions) {
      if (session.alive && (!run || names.has(session.name as string))) live.add(session.name as string);
    }
  }
  return live;
}

export function runAgentSessionIsLive(run: unknown, agent: { id?: string; session?: string }, live: Set<string>): boolean {
  const record = run && typeof run === "object" ? run as { id?: string; runnerV2?: { attempts?: AgentAttemptRecord[] } } : {};
  const attempts = Array.isArray(record.runnerV2?.attempts) ? record.runnerV2.attempts : [];
  const latest = [...attempts].reverse().find((a) => a && a.runId === record.id && a.agentId === agent.id);
  const names = latest ? [latest.leaseId, latest.processEvidence?.ptySessionId] : [];
  return (names.some(Boolean) ? names : [agent.session]).some((name) => Boolean(name && live.has(name)));
}

/** Remove stale sessions only from their owning daemon before resuming.
 * A failed response leaves the run unchanged so a second process cannot start. */
export async function removeRunPtySessions(namespaceId: string, orgId: string, run: unknown): Promise<void> {
  for (const [socketPath, names] of runPtySessionBindings(namespaceId, orgId, run, true)) {
    if (!names.size) continue;
    let list;
    try {
      list = await sendDaemonCommand({ cmd: "list" }, socketPath);
    } catch (error) {
      if (error instanceof Error && error.message === "daemon not running") continue;
      throw error;
    }
    if (!list.ok || !Array.isArray(list.sessions) || list.sessions.some((s) => !s || typeof s.name !== "string")) {
      throw new Error("cannot verify stale PTY sessions");
    }
    const existing = new Set(list.sessions.map((s) => s.name as string));
    for (const name of names) {
      if (!existing.has(name)) continue;
      if (name === "all" || name.endsWith("*")) throw new Error("invalid stale PTY session identity");
      const removed = await sendDaemonCommand({ cmd: "remove", name }, socketPath);
      if (!removed.ok || !Array.isArray(removed.removed) || !removed.removed.includes(name)) {
        throw new Error(`cannot remove stale PTY session ${name}`);
      }
    }
  }
}
