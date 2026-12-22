import type { NextRequest } from "next/server";
import { POST as publishToMarketplace } from "./marketplace/route";
import { POST as shareChain, DELETE as unshareChain } from "./shared/chains/route";
import { POST as shareProfile, DELETE as unshareProfile } from "./shared/profiles/route";
import { POST as saveSecret, DELETE as deleteSecret } from "./shared/secrets/route";
import { checkAuth } from "@/lib/auth/api-auth";
import { getSessionUser } from "@/lib/auth/auth-bridge";
import { getNamespaceIdFromRequest } from "@/lib/namespace-config";
import { loadOrg, orgMatchesId } from "@/lib/orgs/org-storage";
import {
  deleteSharedChain,
  deleteSharedProfile,
  deleteSharedSecret,
  saveSharedChain,
  saveSharedProfile,
  saveSharedSecret,
} from "@/lib/system/shared-resources";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/auth/auth-bridge", () => ({ getSessionUser: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceIdFromRequest: jest.fn() }));
jest.mock("@/lib/orgs/org-storage", () => ({ loadOrg: jest.fn(), orgMatchesId: jest.fn() }));
jest.mock("@/lib/system/shared-resources", () => ({
  deleteSharedChain: jest.fn(),
  deleteSharedProfile: jest.fn(),
  deleteSharedSecret: jest.fn(),
  saveSharedChain: jest.fn(),
  saveSharedProfile: jest.fn(),
  saveSharedSecret: jest.fn(),
}));

const mockCheckAuth = jest.mocked(checkAuth);
const mockGetSessionUser = jest.mocked(getSessionUser);
const mockGetNamespace = jest.mocked(getNamespaceIdFromRequest);
const mockLoadOrg = jest.mocked(loadOrg);
const mockOrgMatchesId = jest.mocked(orgMatchesId);

function request(method: string, body?: unknown, query = "") {
  return {
    method,
    url: `http://localhost/api/orgs/org-2${query}`,
    json: async () => body,
  } as NextRequest;
}

describe("shared org mutations are scoped to the active org", () => {
  const context = { params: Promise.resolve({ id: "org-2" }) };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckAuth.mockResolvedValue(true);
    mockGetSessionUser.mockResolvedValue({ id: "admin-1", role: "admin", orgId: "org-1", email: "admin@example.com" } as Awaited<ReturnType<typeof getSessionUser>>);
    mockGetNamespace.mockResolvedValue("namespace-1");
    mockLoadOrg.mockResolvedValue({ id: "org-2", slug: "org-2" } as Awaited<ReturnType<typeof loadOrg>>);
    mockOrgMatchesId.mockReturnValue(true);
    jest.mocked(deleteSharedChain).mockReturnValue(true);
    jest.mocked(deleteSharedProfile).mockReturnValue(true);
    jest.mocked(deleteSharedSecret).mockReturnValue(true);
  });

  it.each([
    ["shares a chain", () => shareChain(request("POST", { name: "demo", chainData: {} }), context), saveSharedChain],
    ["unshares a chain", () => unshareChain(request("DELETE", undefined, "?name=demo"), context), deleteSharedChain],
    ["shares a profile", () => shareProfile(request("POST", { type: "agent", name: "demo", profileData: {} }), context), saveSharedProfile],
    ["unshares a profile", () => unshareProfile(request("DELETE", undefined, "?type=agent&name=demo"), context), deleteSharedProfile],
    ["creates a secret", () => saveSecret(request("POST", { name: "token", value: "secret" }), context), saveSharedSecret],
    ["deletes a secret", () => deleteSecret(request("DELETE", undefined, "?name=token"), context), deleteSharedSecret],
    ["publishes to the org marketplace", () => publishToMarketplace(request("POST", { type: "chain", name: "demo", data: {} }), context), saveSharedChain],
  ])("rejects an admin from another org who %s", async (_description, invoke, sideEffect) => {
    const response = await invoke();

    expect(response.status).toBe(403);
    expect(sideEffect).not.toHaveBeenCalled();
  });
});
