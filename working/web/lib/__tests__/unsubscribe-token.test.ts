import { generateUnsubscribeToken, peekEmail, validateUnsubscribeToken } from "../auth/unsubscribe-token";

describe("unsubscribe token", () => {
  const originalSecret = process.env.BETTER_AUTH_SECRET;
  beforeEach(() => { process.env.BETTER_AUTH_SECRET = "unsubscribe-token-test-secret"; });
  afterEach(() => {
    if (originalSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalSecret;
  });

  it("normalizes the email and verifies scoped message claims", () => {
    const token = generateUnsubscribeToken("  Person@Example.COM ", "namespace-a", "org-a", "outbound-1");
    expect(validateUnsubscribeToken(token)).toMatchObject({
      valid: true,
      email: "person@example.com",
      namespaceId: "namespace-a",
      orgId: "org-a",
      outboundId: "outbound-1",
    });
    expect(peekEmail(token)).toBe("person@example.com");
  });

  it("rejects a modified signature and malformed tokens", () => {
    const token = generateUnsubscribeToken("person@example.com", "ns", "org");
    const [payload, signature] = token.split(".");
    expect(validateUnsubscribeToken(`${payload}.${signature.slice(0, -1)}x`)).toEqual({ valid: false, reason: "bad_signature" });
    expect(validateUnsubscribeToken("not-a-token")).toEqual({ valid: false, reason: "invalid" });
    expect(peekEmail("not-a-token")).toBeNull();
  });

  it("rejects a correctly signed expired token", () => {
    const { createHmac } = require("crypto") as typeof import("crypto");
    const payload = Buffer.from(JSON.stringify({
      email: "person@example.com",
      namespaceId: "ns",
      orgId: "org",
      expiresAt: "2000-01-01T00:00:00.000Z",
    })).toString("base64url");
    const signature = createHmac("sha256", process.env.BETTER_AUTH_SECRET!).update(payload).digest("base64url");
    expect(validateUnsubscribeToken(`${payload}.${signature}`)).toEqual({ valid: false, reason: "expired" });
  });
});
