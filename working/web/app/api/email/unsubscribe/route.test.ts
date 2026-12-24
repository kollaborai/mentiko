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
jest.mock("@/lib/email/email-suppression", () => ({ suppressForUnsubscribe: jest.fn() }));
jest.mock("@/lib/email/email-storage", () => ({ appendAuditLog: jest.fn() }));

import { POST } from "./route";
import { validateUnsubscribeToken } from "@/lib/auth/unsubscribe-token";
import { suppressForUnsubscribe } from "@/lib/email/email-suppression";
import { appendAuditLog } from "@/lib/email/email-storage";

const mockValidate = validateUnsubscribeToken as jest.Mock;
const mockSuppress = suppressForUnsubscribe as jest.Mock;
const mockAudit = appendAuditLog as jest.Mock;

function request(body: unknown, ip: string) {
  return {
    url: "http://test/api/email/unsubscribe",
    headers: new Headers({ "x-real-ip": ip }),
    json: async () => body,
  } as never;
}

describe("POST /api/email/unsubscribe", () => {
  beforeEach(() => jest.clearAllMocks());

  it("suppresses the verified address and audits the public request", async () => {
    mockValidate.mockReturnValue({
      valid: true,
      email: "person@example.com",
      namespaceId: "ns-a",
      orgId: "org-a",
      outboundId: "out-1",
    });

    const response = await POST(request({ token: "valid-token" }, "198.51.100.11"));

    expect(response.status).toBe(200);
    expect(mockSuppress).toHaveBeenCalledWith("ns-a", "org-a", "person@example.com");
    expect(mockAudit).toHaveBeenCalledWith("ns-a", "org-a", expect.objectContaining({
      event: "email_unsubscribed",
      details: expect.objectContaining({ email: "person@example.com", outboundId: "out-1", ip: "198.51.100.11" }),
    }));
  });

  it("rejects an invalid token without changing suppression state", async () => {
    mockValidate.mockReturnValue({ valid: false, reason: "bad_signature" });

    const response = await POST(request({ token: "tampered" }, "198.51.100.12"));

    expect(response.status).toBe(400);
    expect(mockSuppress).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
