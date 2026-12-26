jest.mock("@/lib/auth/auth-bridge", () => ({
  checkAuthCompat: jest.fn(),
  getSessionUser: jest.fn(),
}));

jest.mock("@/lib/workspaces/workspace-storage", () => ({
  listWorkspaces: jest.fn(),
  checkWorkspaceAccess: jest.fn(),
}));

import { checkAuthCompat, getSessionUser } from "@/lib/auth/auth-bridge";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { resolveAuthorizedWorkspacePath } from "@/lib/auth/workspace-auth";
import { checkWorkspaceAccess, listWorkspaces } from "@/lib/workspaces/workspace-storage";
import type { OrgRole } from "@/lib/orgs/org-types";

const mockCheckAuth = checkAuthCompat as jest.MockedFunction<typeof checkAuthCompat>;
const mockGetSessionUser = getSessionUser as jest.MockedFunction<typeof getSessionUser>;
const mockListWorkspaces = listWorkspaces as jest.MockedFunction<typeof listWorkspaces>;
const mockCheckWorkspaceAccess = checkWorkspaceAccess as jest.MockedFunction<typeof checkWorkspaceAccess>;

describe("authorization boundaries", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["owner", true],
    ["admin", true],
    ["member", false],
    ["guest", false],
  ] as const)("requires manage_members for %s: allowed=%s", async (role, allowed) => {
    mockCheckAuth.mockResolvedValue(true);
    mockGetSessionUser.mockResolvedValue({ id: "user-1", role } as Awaited<ReturnType<typeof getSessionUser>>);

    const result = await requirePermission(new Request("http://test"), "manage_members");

    if (allowed) {
      expect(result).toBeNull();
    } else {
      expect(result?.status).toBe(403);
      await expect(result?.json()).resolves.toMatchObject({ error: "Forbidden" });
    }
  });

  it("returns 401 before role lookup for an unauthenticated request", async () => {
    mockCheckAuth.mockResolvedValue(false);

    const result = await requirePermission(new Request("http://test"), "view_chains");

    expect(result?.status).toBe(401);
    expect(mockGetSessionUser).not.toHaveBeenCalled();
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["member", true],
    ["guest", false],
  ] as const)("resolves a workspace only when %s is a member: allowed=%s", (role: OrgRole, allowed: boolean) => {
    const workspace = { id: "ws-1", path: "/projects/alpha", members: ["owner-1", "member-1"] };
    mockListWorkspaces.mockReturnValue([workspace] as ReturnType<typeof listWorkspaces>);
    mockCheckWorkspaceAccess.mockImplementation((_workspace, userId) =>
      userId === "owner-1" || (userId === "member-1" && role === "member") || (userId === "admin-1" && role === "admin"),
    );
    const userId = role === "owner" ? "owner-1" : role === "member" ? "member-1" : role === "admin" ? "admin-1" : "guest-1";

    expect(resolveAuthorizedWorkspacePath("ns", "org", "ws-1", userId)).toBe(allowed ? "/projects/alpha" : undefined);
  });

  it.each(["", "../outside", "ws-1/../../outside", null, 42])("rejects unsafe or non-string workspace references: %p", (ref) => {
    expect(resolveAuthorizedWorkspacePath("ns", "org", ref, "user-1")).toBeUndefined();
    expect(mockListWorkspaces).not.toHaveBeenCalled();
  });
});
