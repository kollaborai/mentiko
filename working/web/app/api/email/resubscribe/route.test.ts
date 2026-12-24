jest.mock("next/server", () => ({
  NextRequest: class {
    url: string;
    headers: Headers;
    private body: unknown;
    constructor(url: string, init: { headers?: Record<string, string>; body?: unknown } = {}) {
      this.url = url;
      this.headers = new Headers(init.headers);
      this.body = init.body;
    }
    async json() { return this.body; }
  },
  NextResponse: class {
    status: number;
    headers: Headers;
    constructor(_body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
      this.status = init.status ?? 200;
      this.headers = new Headers(init.headers);
    }
    static json(body: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, headers: new Headers(), json: async () => body };
    }
  },
}));

jest.mock("@/lib/auth/unsubscribe-token", () => ({ validateUnsubscribeToken: jest.fn() }));
jest.mock("@/lib/email/email-suppression", () => ({ unsuppress: jest.fn() }));
jest.mock("@/lib/email/email-storage", () => ({ appendAuditLog: jest.fn() }));

import { POST } from "./route";
import { validateUnsubscribeToken } from "@/lib/auth/unsubscribe-token";
import { unsuppress } from "@/lib/email/email-suppression";
import { appendAuditLog } from "@/lib/email/email-storage";

const mockValidate = validateUnsubscribeToken as jest.Mock;
const mockUnsuppress = unsuppress as jest.Mock;
const mockAudit = appendAuditLog as jest.Mock;

function request(body: unknown, ip: string) {
  return {
    url: "http://test/api/email/resubscribe",
    headers: new Headers({ "x-real-ip": ip }),
    json: async () => body,
  } as never;
}

describe("POST /api/email/resubscribe", () => {
  beforeEach(() => jest.clearAllMocks());

  it("removes only resubscribable suppression reasons and audits success", async () => {
    mockValidate.mockReturnValue({ valid: true, email: "person@example.com", namespaceId: "ns-a", orgId: "org-a" });
    mockUnsuppress.mockReturnValue(true);

    const response = await POST(request({ token: "valid-token" }, "198.51.100.21"));

    expect(response.status).toBe(200);
    expect(mockUnsuppress).toHaveBeenCalledWith("ns-a", "org-a", "person@example.com", ["soft_bounce", "unsubscribe", "manual"]);
    expect(mockAudit).toHaveBeenCalledWith("ns-a", "org-a", expect.objectContaining({ event: "email_resubscribed" }));
  });

  it("keeps a failed resubscribe visible and rejects invalid links", async () => {
    mockValidate.mockReturnValue({ valid: false, reason: "expired" });

    const response = await POST(request({ token: "expired-token" }, "198.51.100.22"));

    expect(response.status).toBe(400);
    expect(mockUnsuppress).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
