/** @jest-environment node */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function routeSource(route: string): string {
  return readFileSync(fileURLToPath(import.meta.url).replace(/audit-actor-routes\.test\.ts$/, route), "utf8");
}

describe("session actors are recorded by admin audit routes", () => {
  it("passes the session actor to both chain save audit writers", () => {
    const source = routeSource("chains/save/route.ts");
    expect(source.includes("options: { ip, userId }")).toBe(true);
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
    expect(routeSource("system/settings/route.ts").includes("options: { userId: sessionUser?.id }")).toBe(true);
  });

  it("passes the session actor for both GDPR deletion events", () => {
    const source = routeSource("gdpr/delete/route.ts");
    expect(source.match(/source: "gdpr", userId/g)).toHaveLength(2);
  });
});
