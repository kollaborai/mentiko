import type { NextRequest } from "next/server";
import { POST as inviteByEmail } from "./invite/route";
import { POST as createInvite } from "./invites/route";
import { DELETE as cancelInvite } from "./invites/[inviteId]/route";
import { PUT as changeMemberRole, DELETE as removeMember } from "./members/[userId]/route";
import { checkAuth } from "@/lib/auth/api-auth";
import { getSessionUser } from "@/lib/auth/auth-bridge";
import { loadInvites, loadMembers, loadOrg, orgMatchesId, saveInvites, saveMembers } from "@/lib/orgs/org-storage";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/auth/auth-bridge", () => ({ getSessionUser: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceIdFromRequest: jest.fn() }));
jest.mock("@/lib/orgs/org-storage", () => ({
  loadOrg: jest.fn(),
  orgMatchesId: jest.fn(),
  loadInvites: jest.fn(),
  saveInvites: jest.fn(),
  loadMembers: jest.fn(),
  saveMembers: jest.fn(),
}));
jest.mock("@/lib/api/audit-exec", () => ({ execAuditLog: jest.fn() }));

const mockCheckAuth = jest.mocked(checkAuth);
const mockGetSessionUser = jest.mocked(getSessionUser);
const mockLoadOrg = jest.mocked(loadOrg);
const mockOrgMatchesId = jest.mocked(orgMatchesId);
const mockLoadInvites = jest.mocked(loadInvites);
const mockLoadMembers = jest.mocked(loadMembers);
const mockSaveInvites = jest.mocked(saveInvites);
const mockSaveMembers = jest.mocked(saveMembers);

function request(method: string, body?: unknown) {
  return {
    method,
    url: "http://localhost/api/orgs/org-1/invites?name=abc",
    json: async () => body,
  } as NextRequest;
}

describe("org invitation and member mutation permissions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckAuth.mockResolvedValue(true);
    mockGetSessionUser.mockResolvedValue({ id: "member-1", role: "member", orgId: "org-1" } as Awaited<ReturnType<typeof getSessionUser>>);
    mockLoadOrg.mockResolvedValue({ id: "org-1", slug: "org-1" } as Awaited<ReturnType<typeof loadOrg>>);
    mockOrgMatchesId.mockReturnValue(true);
  });

  it.each([
    ["sends an invite", () => inviteByEmail(request("POST", { email: "new@example.com" }), { params: Promise.resolve({ id: "org-1" }) })],
    ["creates an invite", () => createInvite(request("POST", { email: "new@example.com", role: "member" }), { params: Promise.resolve({ id: "org-1" }) })],
    ["cancels an invite", () => cancelInvite(request("DELETE"), { params: Promise.resolve({ id: "org-1", inviteId: "invite-1" }) })],
    ["changes a member role", () => changeMemberRole(request("PUT", { role: "admin" }), { params: Promise.resolve({ id: "org-1", userId: "user-1" }) })],
    ["removes a member", () => removeMember(request("DELETE"), { params: Promise.resolve({ id: "org-1", userId: "user-1" }) })],
  ])("denies a member who %s", async (_description, invoke) => {
    const response = await invoke();

    expect(response.status).toBe(403);
    expect(mockLoadInvites).not.toHaveBeenCalled();
    expect(mockLoadMembers).not.toHaveBeenCalled();
    expect(mockSaveInvites).not.toHaveBeenCalled();
    expect(mockSaveMembers).not.toHaveBeenCalled();
  });

  it.each([
    ["sends an invite", () => inviteByEmail(request("POST", { email: "new@example.com" }), { params: Promise.resolve({ id: "org-2" }) })],
    ["creates an invite", () => createInvite(request("POST", { email: "new@example.com", role: "member" }), { params: Promise.resolve({ id: "org-2" }) })],
    ["cancels an invite", () => cancelInvite(request("DELETE"), { params: Promise.resolve({ id: "org-2", inviteId: "invite-1" }) })],
    ["changes a member role", () => changeMemberRole(request("PUT", { role: "admin" }), { params: Promise.resolve({ id: "org-2", userId: "user-1" }) })],
    ["removes a member", () => removeMember(request("DELETE"), { params: Promise.resolve({ id: "org-2", userId: "user-1" }) })],
  ])("denies an admin from another org who %s", async (_description, invoke) => {
    mockGetSessionUser.mockResolvedValue({ id: "admin-1", role: "admin", orgId: "org-1" } as Awaited<ReturnType<typeof getSessionUser>>);
    mockLoadOrg.mockResolvedValue({ id: "org-2", slug: "org-2" } as Awaited<ReturnType<typeof loadOrg>>);

    const response = await invoke();

    expect(response.status).toBe(403);
    expect(mockLoadInvites).not.toHaveBeenCalled();
    expect(mockLoadMembers).not.toHaveBeenCalled();
    expect(mockSaveInvites).not.toHaveBeenCalled();
    expect(mockSaveMembers).not.toHaveBeenCalled();
  });
});
