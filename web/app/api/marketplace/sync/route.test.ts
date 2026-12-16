import type { NextRequest } from "next/server";
import { POST } from "./route";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { syncMarketplace } from "@/lib/marketplace/marketplace-sync";

jest.mock("@/lib/auth/rbac-auth", () => ({ requirePermission: jest.fn() }));
jest.mock("@/lib/marketplace/marketplace-sync", () => ({ syncMarketplace: jest.fn() }));
jest.mock("@/lib/config", () => ({ __esModule: true, default: { globalRoot: "/sandbox" } }));
jest.mock("fs", () => ({ existsSync: jest.fn(() => false) }));

const mockRequirePermission = jest.mocked(requirePermission);
const mockSyncMarketplace = jest.mocked(syncMarketplace);

function request(url: string) {
  return {
    method: "POST",
    json: async () => ({ url }),
  } as NextRequest;
}

describe("/api/marketplace/sync input", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequirePermission.mockResolvedValue(null);
  });

  it.each([
    "https://github.com/org/repo;touch /tmp/marketplace-sync-marker",
    "https://github.com/org/repo\";touch /tmp/marketplace-sync-marker;\"",
    "https://github.com.evil.example/org/repo",
  ])("rejects unsafe repository URL %s before syncing", async (url) => {
    const response = await POST(request(url));

    expect(response.status).toBe(400);
    expect(mockSyncMarketplace).not.toHaveBeenCalled();
  });
});
