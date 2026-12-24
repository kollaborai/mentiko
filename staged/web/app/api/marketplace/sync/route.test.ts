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

function request(body: unknown) {
  return {
    method: "POST",
    json: async () => body,
  } as NextRequest;
}

describe("/api/marketplace/sync input", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequirePermission.mockResolvedValue(null);
  });

  it.each([
    { url: "https://github.com/org/repo;touch /tmp/marketplace-sync-marker" },
    { url: "https://github.com/org/repo\";touch /tmp/marketplace-sync-marker;\"" },
    { url: "https://github.com.evil.example/org/repo" },
    { url: 42 },
    { force: "true" },
    null,
  ])("rejects unsafe sync input %p before syncing", async (body) => {
    const response = await POST(request(body));

    expect(response.status).toBe(400);
    expect(mockSyncMarketplace).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON before syncing the default marketplace", async () => {
    const malformedRequest = {
      method: "POST",
      json: async () => { throw new SyntaxError("invalid JSON"); },
    } as unknown as NextRequest;

    const response = await POST(malformedRequest);

    expect(response.status).toBe(400);
    expect(mockSyncMarketplace).not.toHaveBeenCalled();
  });
});
