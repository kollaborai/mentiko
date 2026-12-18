/** @jest-environment node */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function routeSource(route: string): string {
  return readFileSync(fileURLToPath(import.meta.url).replace(/audit-actor-routes\.test\.ts$/, route), "utf8");
}

describe("session actors are recorded by admin audit routes", () => {
  it("passes the session-bound actor to both chain save audit writers", () => {
    const source = routeSource("chains/save/route.ts");
    expect(source).toMatch(/const userId = \(await getSessionUser\(request\)\)\?\.id;/);
    expect(source).toContain("options: { ip, userId }");
    expect(source).toMatch(/execAuditLog\(eventType, description\.slice\(0, 200\), clippedMeta, \{ ip, userId \}\)/);
    expect(source.includes("}, ip, userId);")).toBe(true);
  });

  it("passes the session actor for organization invites", () => {
    expect(routeSource("orgs/[id]/invite/route.ts").includes("{ userId: sessionUser.id }")).toBe(true);
  });

  it("passes the session actor for member role changes and removal", () => {
    const source = routeSource("orgs/[id]/members/[userId]/route.ts");
    expect(source.match(/\{ userId: actorId \}/g)).toHaveLength(2);
  });

  it("passes the session actor to both semantic policy audit writers", () => {
    const source = routeSource("system/settings/route.ts");
    expect(source.includes("options: { userId: sessionUser?.id }")).toBe(true);
    expect(source).toMatch(/execAuditLog\("semantic_policy_override", description, metadata, \{ userId: sessionUser\?\.id \}\)/);
  });

  it("passes the session actor for both GDPR deletion events", () => {
    const source = routeSource("gdpr/delete/route.ts");
    expect(source.match(/source: "gdpr", userId/g)).toHaveLength(2);
  });
});
