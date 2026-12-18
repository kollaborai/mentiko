import config, { orgPath } from "@/lib/config";

/** Resolve the same data roots used by a web launch for this scope. */
export function resolveScopedRunDirectories(namespaceId: string, orgId: string) {
  const configured = namespaceId === config.namespaceId && orgId === config.orgId;
  return {
    orgRoot: configured ? config.orgRoot : orgPath(namespaceId, orgId),
    runsDir: configured ? config.runsDir : orgPath(namespaceId, orgId, "runs"),
    eventsDir: configured ? config.eventsDir : orgPath(namespaceId, orgId, "events"),
    stateDir: configured ? config.stateDir : orgPath(namespaceId, orgId, "state"),
    agentProfilesDir: configured ? config.agentProfilesDir : orgPath(namespaceId, orgId, "agent-profiles"),
  };
}

export interface RunRuntimeRoots {
  namespaceId: string;
  orgId: string;
  eventsDir: string;
  stateDir: string;
  agentProfilesDir: string;
  orgRoot?: string;
}

/** Direct launches have no routed job from which to recover their roots. */
export function resolveRunRuntimeRoots(namespaceId: string, orgId: string, run: unknown) {
  const defaults = resolveScopedRunDirectories(namespaceId, orgId);
  const roots = (run as { runnerV2?: { runtimeRoots?: RunRuntimeRoots } } | undefined)?.runnerV2?.runtimeRoots;
  if (!roots || roots.namespaceId !== namespaceId || roots.orgId !== orgId) return defaults;
  return {
    ...defaults,
    orgRoot: roots.orgRoot || defaults.orgRoot,
    eventsDir: roots.eventsDir || defaults.eventsDir,
    stateDir: roots.stateDir || defaults.stateDir,
    agentProfilesDir: roots.agentProfilesDir || defaults.agentProfilesDir,
  };
}

/** Include explicitly persisted event roots used by this run's launch jobs. */
export function resolveRunEventDirs(namespaceId: string, orgId: string, run: unknown, fallback: string): string[] {
  const record = run && typeof run === "object" ? run as {
    id?: string; runnerV2?: { launchJobs?: Record<string, { runId?: string; environment?: Record<string, string> }> };
  } : {};
  const dirs = new Set([fallback, resolveRunRuntimeRoots(namespaceId, orgId, run).eventsDir]);
  for (const job of Object.values(record.runnerV2?.launchJobs || {})) {
    const env = job?.environment;
    if (!record.id || job?.runId !== record.id || !env?.EVENTS_DIR) continue;
    if ((env.NAMESPACE_ID && env.NAMESPACE_ID !== namespaceId)
      || (env.ORG_ID && env.ORG_ID !== orgId)
      || (env.MENTIKO_GLOBAL_ROOT && env.MENTIKO_GLOBAL_ROOT !== config.globalRoot)) continue;
    dirs.add(env.EVENTS_DIR);
  }
  return [...dirs];
}
