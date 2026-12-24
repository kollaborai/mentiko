/**
 * api-auth unit tests.
 * verifies withAuth, checkAuth, checkPermission, requirePermission
 * work correctly with the auth-bridge layer.
 */

// mock next/server to avoid Request polyfill issues in jsdom
jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));

// mock auth-bridge
jest.mock("../auth/auth-bridge", () => ({
  checkAuthCompat: jest.fn(),
  getSessionUser: jest.fn(),
}));

import { NextRequest } from "next/server";
import { checkAuthCompat, getSessionUser } from "../auth/auth-bridge";
import { withAuth, checkAuth, checkPermission, requirePermission } from "../auth/api-auth";

const mockCheckAuth = checkAuthCompat as jest.Mock;
const mockGetSessionUser = getSessionUser as jest.Mock;

const permissionCases = [
  { role: "owner", action: "manage_org", expected: true },
  { role: "admin", action: "manage_members", expected: true },
  { role: "admin", action: "manage_org", expected: false },
  { role: "member", action: "manage_chains", expected: true },
  { role: "member", action: "manage_members", expected: false },
  { role: "guest", action: "view_chains", expected: true },
  { role: "guest", action: "manage_chains", expected: false },
  { role: "guest", action: "manage_org", expected: false },
] as const;

/** minimal Request-like object for testing */
function makeRequest(headers: Record<string, string> = {}) {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    h.set(k, v);
  }
  return { headers: h } as unknown as NextRequest;
}

describe("api-auth", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("withAuth", () => {
    it("calls handler when authenticated", async () => {
      mockCheckAuth.mockResolvedValue(true);
      const handler = jest.fn().mockResolvedValue({ status: 200 });

      const wrapped = withAuth(handler);
      const req = makeRequest();
      const res = await wrapped(req);

      expect(handler).toHaveBeenCalledWith(req);
      expect(res.status).toBe(200);
    });

    it("returns 401 when not authenticated", async () => {
      mockCheckAuth.mockResolvedValue(false);
      const handler = jest.fn();

      const wrapped = withAuth(handler);
      const res = await wrapped(makeRequest());

      expect(handler).not.toHaveBeenCalled();
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("Unauthorized");
    });
  });

  describe("checkAuth", () => {
    it("delegates to checkAuthCompat", async () => {
      mockCheckAuth.mockResolvedValue(true);
      const result = await checkAuth(makeRequest());
      expect(result).toBe(true);
      expect(mockCheckAuth).toHaveBeenCalled();
    });
  });

  describe("checkPermission", () => {
    it("returns false when not authenticated", async () => {
      mockCheckAuth.mockResolvedValue(false);
      const result = await checkPermission(makeRequest(), "view_chains");
      expect(result).toBe(false);
    });

    it.each(permissionCases)("checks $role permission for $action", async ({ role, action, expected }) => {
      mockCheckAuth.mockResolvedValue(true);
      mockGetSessionUser.mockResolvedValue({
        id: "user-1",
        role,
        namespaceId: "default",
      });

      const result = await checkPermission(makeRequest(), action);
      expect(result).toBe(expected);
    });
  });

  describe("requirePermission", () => {
    it.each(permissionCases)("enforces $role permission for $action", async ({ role, action, expected }) => {
      mockCheckAuth.mockResolvedValue(true);
      mockGetSessionUser.mockResolvedValue({
        id: "user-1",
        role,
        namespaceId: "default",
      });

      const handler = jest.fn().mockResolvedValue({ status: 200 });
      const wrapped = requirePermission(action)(handler);
      const res = await wrapped(makeRequest());

      expect(handler).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(res.status).toBe(expected ? 200 : 403);
    });

    it("returns 401 when not authenticated", async () => {
      mockCheckAuth.mockResolvedValue(false);
      const handler = jest.fn();

      const wrapped = requirePermission("view_chains")(handler);
      const res = await wrapped(makeRequest());

      expect(handler).not.toHaveBeenCalled();
      expect(res.status).toBe(401);
    });

  });
});
