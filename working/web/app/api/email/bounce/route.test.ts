jest.mock("next/server", () => ({
  NextRequest: class {
    url: string;
    method: string;
    headers: Headers;
    private body: unknown;
    constructor(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
      this.url = url;
      this.method = init.method ?? "GET";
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

jest.mock("@/lib/email/email-bounce", () => ({
  processBounce: jest.fn(),
  emitBounceEvent: jest.fn(),
  deriveBounceSecret: jest.fn(() => "scoped-signature"),
}));

import { POST } from "./route";
import { processBounce, emitBounceEvent } from "@/lib/email/email-bounce";

const mockProcessBounce = processBounce as jest.Mock;
const mockEmitBounceEvent = emitBounceEvent as jest.Mock;

function request(token: string, body: unknown) {
  return {
    url: "http://test/api/email/bounce",
    method: "POST",
    headers: new Headers({ authorization: `Bearer ${token}` }),
    json: async () => body,
  } as never;
}

describe("POST /api/email/bounce", () => {
  beforeEach(() => jest.clearAllMocks());

  it("authenticates the namespace-scoped webhook before processing and emitting", async () => {
    const payload = { outboundId: "out-1", recipient: "person@example.com", bounceType: "hard", action: "failed" };
    mockProcessBounce.mockResolvedValue({ processed: true, duplicate: false, unmatched: false, autoReplyDiscarded: false, suppressionWritten: true, recordId: "bounce-1" });
    mockEmitBounceEvent.mockResolvedValue(undefined);

    const response = await POST(request("bounce:v1:ns-a:scoped-signature", payload));

    expect(response.status).toBe(201);
    expect(mockProcessBounce).toHaveBeenCalledWith("ns-a", payload);
    expect(mockEmitBounceEvent).toHaveBeenCalledWith("ns-a", payload, expect.objectContaining({ suppressionWritten: true }));
  });

  it("rejects invalid credentials and malformed events before side effects", async () => {
    const response = await POST(request("bounce:v1:ns-a:wrong", { outboundId: "out-1" }));

    expect(response.status).toBe(401);
    expect(mockProcessBounce).not.toHaveBeenCalled();
    expect(mockEmitBounceEvent).not.toHaveBeenCalled();
  });
});
