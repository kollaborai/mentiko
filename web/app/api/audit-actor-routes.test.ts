/** @jest-environment node */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function routeSource(route: string): string {
  return readFileSync(fileURLToPath(import.meta.url).replace(/audit-actor-routes\.test\.ts$/, route), "utf8");
}

describe("session actors are recorded by admin audit routes", () => {
  it("passes the session actor to both chain save audit writers", () => {
    expect(routeSource("chains/save/route.ts").includes("options: { ip, userId }")).toBe(true);
  });

  it("passes the session actor for organization invites", () => {
    expect(routeSource("orgs/[id]/invite/route.ts").includes("{ userId: sessionUser.id }")).toBe(true);
  });

  it("passes the session actor for member role changes and removal", () => {
    expect(routeSource("orgs/[id]/members/[userId]/route.ts").includes("{ userId: sessionUser.id }")).toBe(true);
  });

  it("passes the session actor to both semantic policy audit writers", () => {
    expect(routeSource("system/settings/route.ts").includes("options: { userId: sessionUser.id }")).toBe(true);
  });

  it("passes the session actor for both GDPR deletion events", () => {
    expect(routeSource("gdpr/delete/route.ts").includes('source: "gdpr", userId')).toBe(true);
  });
});
