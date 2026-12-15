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
export async function getScopedLiveSessions(namespaceId: string, orgId: string): Promise<Set<string>> {
  const env = runnerV2PtyEnv({
    MENTIKO_GLOBAL_ROOT: config.globalRoot, NAMESPACE_ID: namespaceId, ORG_ID: orgId,
  });
  const socketPath = resolvePtySocketPath(env, config.ptyManagerDir, config.ptyDaemonName);
  const response = await sendDaemonCommand({ cmd: "list" }, socketPath);
  if (!response.ok) throw new Error(response.error || "daemon list failed");
  if (!Array.isArray(response.sessions) || response.sessions.some((session) =>
    !session || typeof session.name !== "string" || typeof session.alive !== "boolean")) {
    throw new Error("invalid daemon session list");
  }
  return new Set(response.sessions.filter((session) => session.alive).map((session) => session.name as string));
}
