import { NextResponse } from "next/server";
import { verifySessionToken } from "../auth/session-token";
import { requireOpsAuth, requireOpsPermission, type OpsContext } from "./mentiko-mcp-ops-auth";

jest.mock("../auth/session-token", () => ({
  verifySessionToken: jest.fn(),
}));

const verifyToken = verifySessionToken as jest.MockedFunction<typeof verifySessionToken>;

describe("MCP ops authentication gate", () => {
  beforeEach(() => verifyToken.mockReset());

  it.each([
    ["missing authorization", undefined],
    ["wrong authorization scheme", "Basic abc"],
    ["wrong bearer casing", "bearer token"],
  ])("rejects %s with 401", async (_case, authorization) => {
    const headers = new Headers();
    if (authorization) headers.set("authorization", authorization);
    const response = await requireOpsAuth(new Request("https://example.test/api/ops/tasks", { headers }));

    expect(response).toBeInstanceOf(NextResponse);
    expect((response as NextResponse).status).toBe(401);
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("rejects invalid and expired tokens with 401", async () => {
    verifyToken.mockRejectedValue(new Error("expired"));
    const response = await requireOpsAuth(new Request("https://example.test/api/ops/tasks", {
      headers: { authorization: "Bearer invalid" },
    }));

    expect(response).toBeInstanceOf(NextResponse);
    expect((response as NextResponse).status).toBe(401);
  });

  it("returns claims only after verifying the bearer token", async () => {
    verifyToken.mockResolvedValue({
      sub: "user-1", jti: "session-1", ns: "space-1", org: "org-1", role: "member", scopes: ["tasks:write"],
    });
    const response = await requireOpsAuth(new Request("https://example.test/api/ops/tasks", {
      method: "POST",
      headers: { authorization: "Bearer signed-session" },
    }));

    expect(verifyToken).toHaveBeenCalledWith("signed-session");
    expect(response).toMatchObject({
      userId: "user-1", sessionId: "session-1", namespaceId: "space-1", orgId: "org-1",
      role: "member", scopes: ["tasks:write"],
    });
    expect(response).not.toBeInstanceOf(NextResponse);
  });

  it("does not accept the inbox key as an ops bearer token", async () => {
    verifyToken.mockRejectedValue(new Error("not a session token"));
    const response = await requireOpsAuth(new Request("https://example.test/api/ops/tasks", {
      headers: { authorization: "Bearer inbox-secret" },
    }));

    expect(response).toBeInstanceOf(NextResponse);
    expect((response as NextResponse).status).toBe(401);
  });
});

describe("MCP ops permission gate", () => {
  const context = (overrides: Partial<OpsContext> = {}): OpsContext => ({
    userId: "user-1", sessionId: "session-1", namespaceId: "space-1", orgId: "org-1", scopes: [], ...overrides,
  });

  it("allows an explicit scope or wildcard scope", () => {
    expect(requireOpsPermission(context({ scopes: ["tasks:write"] }), "manage_tasks", "tasks:write")).toBeNull();
    expect(requireOpsPermission(context({ scopes: ["ops:*"] }), "manage_org", "secrets:write")).toBeNull();
  });

  it("allows roles with sufficient authority", () => {
    expect(requireOpsPermission(context({ role: "admin" }), "manage_tasks")).toBeNull();
    expect(requireOpsPermission(context({ role: "guest" }), "view_tasks")).toBeNull();
  });

  it("denies missing scope and insufficient role with a 403 response", async () => {
    const denied = requireOpsPermission(context({ role: "member" }), "manage_org", "secrets:write");
    expect(denied).toBeInstanceOf(NextResponse);
    expect(denied?.status).toBe(403);
    await expect(denied?.json()).resolves.toMatchObject({
      error: "Forbidden", action: "manage_org", requiredScopes: ["secrets:write"], role: "member",
    });
  });
});
