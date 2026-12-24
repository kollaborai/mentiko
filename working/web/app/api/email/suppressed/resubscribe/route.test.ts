jest.mock("next/server", () => ({
  NextRequest: class {
    url: string;
    method: string;
    headers: Headers;
    private body: unknown;
    constructor(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
      this.url = url;
      this.method = init.method ?? "POST";
      this.headers = new Headers(init.headers);
      this.body = init.body;
    }
    async json() { return this.body; }
  },
  NextResponse: {
    json(body: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, headers: new Headers(), json: async () => body };
    },
  },
}));

jest.mock("@/lib/auth/rbac-auth", () => ({ requirePermission: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceIdFromRequest: jest.fn(), getOrgIdFromRequest: jest.fn() }));
jest.mock("@/lib/email/email-suppression", () => ({ unsuppress: jest.fn() }));

import { POST } from "./route";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { getNamespaceIdFromRequest, getOrgIdFromRequest } from "@/lib/namespace-config";
import { unsuppress } from "@/lib/email/email-suppression";

const mockRequirePermission = requirePermission as jest.Mock;
const mockNamespace = getNamespaceIdFromRequest as jest.Mock;
const mockOrg = getOrgIdFromRequest as jest.Mock;
const mockUnsuppress = unsuppress as jest.Mock;

function request(body: unknown) {
  return { url: "http://test/api/email/suppressed/resubscribe", method: "POST", headers: new Headers(), json: async () => body } as never;
}

describe("POST /api/email/suppressed/resubscribe", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequirePermission.mockResolvedValue(null);
    mockNamespace.mockResolvedValue("ns-a");
    mockOrg.mockResolvedValue("org-a");
  });

  it("removes only unsubscribe and soft-bounce suppressions after authorization", async () => {
    mockUnsuppress.mockReturnValue(true);

    const response = await POST(request({ email: "person@example.com" }));

    expect(response.status).toBe(200);
    expect(mockRequirePermission).toHaveBeenCalledWith(expect.anything(), "view_chains");
    expect(mockUnsuppress).toHaveBeenCalledWith("ns-a", "org-a", "person@example.com", ["soft_bounce", "unsubscribe"]);
  });

  it("does not modify state when authorization is denied", async () => {
    mockRequirePermission.mockResolvedValue({ status: 403, headers: new Headers() });

    const response = await POST(request({ email: "person@example.com" }));

    expect(response.status).toBe(403);
    expect(mockUnsuppress).not.toHaveBeenCalled();
  });
});
