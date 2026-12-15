import config, { derivePtyDaemonName } from "@/lib/config";
import { resolvePtySocketPath, sendDaemonCommand } from "@/lib/pty/daemon-command";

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

/** A failed daemon query cannot establish that a scoped run is orphaned. */
export async function getScopedLiveSessions(namespaceId: string, orgId: string, run?: unknown): Promise<Set<string>> {
  const base = runnerV2PtyEnv({
    MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId,
  });
  const record = run && typeof run === "object" ? run as Record<string, unknown> : {};
  const v2 = record.runnerV2 as { launchJobs?: Record<string, { environment?: Record<string, string> }> } | undefined;
  const environments = Object.values(v2?.launchJobs || {}).map((job) => job.environment || {});
  const sockets = new Set<string>();
  for (const jobEnv of environments.length ? environments : [{}]) {
    if ((jobEnv.NAMESPACE_ID && jobEnv.NAMESPACE_ID !== namespaceId)
      || (jobEnv.ORG_ID && jobEnv.ORG_ID !== orgId)
      || (jobEnv.MENTIKO_GLOBAL_ROOT && jobEnv.MENTIKO_GLOBAL_ROOT !== config.globalRoot)) {
      throw new Error("routed launch PTY scope does not match run scope");
    }
    const env = jobEnv.NAMESPACE_ID === namespaceId && jobEnv.ORG_ID === orgId
      ? runnerV2PtyEnv({ ...jobEnv, MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId }, { explicitRunSettings: true })
      : base;
    sockets.add(resolvePtySocketPath(env, config.ptyManagerDir, config.ptyDaemonName));
  }
  const live = new Set<string>();
  for (const socketPath of sockets) {
    const response = await sendDaemonCommand({ cmd: "list" }, socketPath);
    if (!response.ok) throw new Error(response.error || "daemon list failed");
    if (!Array.isArray(response.sessions) || response.sessions.some((session) =>
      !session || typeof session.name !== "string" || typeof session.alive !== "boolean")) {
      throw new Error("invalid daemon session list");
    }
    for (const session of response.sessions) if (session.alive) live.add(session.name as string);
  }
  return live;
}
