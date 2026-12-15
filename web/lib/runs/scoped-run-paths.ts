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
