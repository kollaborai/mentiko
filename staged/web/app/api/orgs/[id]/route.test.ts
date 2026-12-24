import type { NextRequest } from "next/server";
import { DELETE, PUT } from "./route";
import { checkAuth } from "@/lib/auth/api-auth";
import { getSessionUser } from "@/lib/auth/auth-bridge";
import { getNamespaceIdFromRequest } from "@/lib/namespace-config";
import { deleteOrg, loadOrgById, orgMatchesId, saveOrg } from "@/lib/orgs/org-storage";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/auth/auth-bridge", () => ({ getSessionUser: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceIdFromRequest: jest.fn() }));
jest.mock("@/lib/orgs/org-storage", () => ({
  deleteOrg: jest.fn(),
  loadOrgById: jest.fn(),
  orgMatchesId: jest.fn(),
  saveOrg: jest.fn(),
}));
jest.mock("@/lib/tasks/task-attachment-store", () => ({ taskAttachmentsPurgeOrg: jest.fn() }));

const mockCheckAuth = jest.mocked(checkAuth);
const mockGetSessionUser = jest.mocked(getSessionUser);
const mockGetNamespace = jest.mocked(getNamespaceIdFromRequest);
const mockLoadOrg = jest.mocked(loadOrgById);
const mockOrgMatchesId = jest.mocked(orgMatchesId);
const mockSaveOrg = jest.mocked(saveOrg);
const mockDeleteOrg = jest.mocked(deleteOrg);

function request(method: "PUT" | "DELETE") {
  return {
    method,
    url: "http://localhost/api/orgs/org-1",
    json: async () => ({ name: "Changed" }),
  } as NextRequest;
}

describe("/api/orgs/[id] mutation permissions", () => {
  const org = { id: "org-1", name: "Example", slug: "example" };
  const context = { params: Promise.resolve({ id: "org-1" }) };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckAuth.mockResolvedValue(true);
    mockGetSessionUser.mockResolvedValue({ id: "member-1", role: "member", orgId: "org-1" } as Awaited<ReturnType<typeof getSessionUser>>);
    mockGetNamespace.mockResolvedValue("default");
    mockLoadOrg.mockResolvedValue(org as Awaited<ReturnType<typeof loadOrgById>>);
    mockOrgMatchesId.mockReturnValue(true);
  });

  it("rejects a member attempting to update the organization", async () => {
    const response = await PUT(request("PUT"), context);

    expect(response.status).toBe(403);
    expect(mockSaveOrg).not.toHaveBeenCalled();
  });

  it("rejects a member attempting to delete the organization", async () => {
    const response = await DELETE(request("DELETE"), context);

    expect(response.status).toBe(403);
    expect(mockDeleteOrg).not.toHaveBeenCalled();
  });

  it.each(["PUT", "DELETE"] as const)("allows a platform admin without an active org to %s the organization", async (method) => {
    mockGetSessionUser.mockResolvedValue({
      id: "platform-admin",
      role: "member",
      isAdmin: true,
    } as Awaited<ReturnType<typeof getSessionUser>>);
    const response = method === "PUT"
      ? await PUT(request("PUT"), context)
      : await DELETE(request("DELETE"), context);

    expect(response.status).toBe(200);
    if (method === "PUT") {
      expect(mockSaveOrg).toHaveBeenCalled();
    } else {
      expect(mockDeleteOrg).toHaveBeenCalled();
    }
  });

  it.each(["PUT", "DELETE"] as const)("rejects an admin from a different org attempting %s", async (method) => {
    mockGetSessionUser.mockResolvedValue({ id: "admin-1", role: "admin", orgId: "org-1" } as Awaited<ReturnType<typeof getSessionUser>>);
    mockLoadOrg.mockResolvedValue({ id: "org-2", slug: "org-2", name: "Target" } as Awaited<ReturnType<typeof loadOrgById>>);
    const targetContext = { params: Promise.resolve({ id: "org-2" }) };
    const response = method === "PUT"
      ? await PUT(request("PUT"), targetContext)
      : await DELETE(request("DELETE"), targetContext);

    expect(response.status).toBe(403);
    expect(mockSaveOrg).not.toHaveBeenCalled();
    expect(mockDeleteOrg).not.toHaveBeenCalled();
  });
});
