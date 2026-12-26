import { headersForCookieSession, requestForCookieSession } from "../auth/session-cookie-headers";

describe("session cookie authorization headers", () => {
  it.each([
    "better-auth.session_token=abc",
    "__Secure-better-auth.session_token=abc",
    "better-auth-session_token=abc",
    "__Secure-better-auth-session_token=abc",
  ])("strips bearer auth when cookie session %s is present", (cookie) => {
    const headers = headersForCookieSession(new Headers({ authorization: "Bearer unrelated", cookie }));
    expect(headers.has("authorization")).toBe(false);
  });

  it("preserves authorization for unrelated cookies and reuses the request when unchanged", () => {
    const request = new Request("http://test", { headers: { authorization: "Bearer token", cookie: "theme=dark" } });
    expect(headersForCookieSession(request.headers).get("authorization")).toBe("Bearer token");
    expect(requestForCookieSession(request)).toBe(request);
  });

  it("returns a cloned request without authorization for a cookie session", () => {
    const request = new Request("http://test", {
      headers: { authorization: "Bearer stale", cookie: "better-auth.session_token=abc" },
    });
    const cleaned = requestForCookieSession(request);
    expect(cleaned).not.toBe(request);
    expect(cleaned.headers.has("authorization")).toBe(false);
  });
});
