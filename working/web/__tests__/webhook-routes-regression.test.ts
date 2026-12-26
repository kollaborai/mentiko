import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createHmac, webcrypto } from "crypto";
import { TextEncoder } from "util";

const root = mkdtempSync(path.join(tmpdir(), "mentiko-issue-124-"));
process.env.MENTIKO_GLOBAL_ROOT = root;
process.env.BETTER_AUTH_SECRET = "issue-124-test-secret";

const mockAuthState = { authenticated: false, role: "guest" };
const mockOutboundDelivery = jest.fn();
jest.mock("@/lib/auth/auth-bridge", () => ({
  checkAuthCompat: jest.fn(async () => mockAuthState.authenticated),
  getSessionUser: jest.fn(async () => mockAuthState.authenticated ? { id: "test-user", role: mockAuthState.role } : null),
}));
jest.mock("@/lib/webhooks/outbound-webhook-delivery", () => ({ postOutboundWebhook: (...args: unknown[]) => mockOutboundDelivery(...args) }));
jest.mock("@/lib/generation/generation-chain-dispatch", () => ({ startGenerationChainRun: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn(async () => "issue-124"),
  getOrgIdFromRequest: jest.fn(async () => "org"),
}));

function request(url: string, method = "GET", body?: unknown, headers?: Record<string, string>) {
  const req = new Request(url, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as Request & { nextUrl: URL };
  req.nextUrl = new URL(url);
  return req as never;
}

let integrationTest: typeof import("@/app/api/integrations/test/route");
let githubTest: typeof import("@/app/api/integrations/github/test/route");
let connection: typeof import("@/app/api/integrations/github/connection/route");
let branches: typeof import("@/app/api/integrations/github/repositories/branches/route");
let connect: typeof import("@/app/api/integrations/github/connect/route");
let saveIntegration: typeof import("@/app/api/integrations/save/route");
let webhooks: typeof import("@/app/api/webhooks/route");
let outboundConfig: typeof import("@/app/api/webhooks/config/route");
let outboundItem: typeof import("@/app/api/webhooks/config/[id]/route");
let outboundTest: typeof import("@/app/api/webhooks/config/[id]/test/route");
let status: typeof import("@/app/api/webhooks/status/route");
let logs: typeof import("@/app/api/webhooks/logs/route");
let githubWebhook: typeof import("@/app/api/webhooks/github/route");
let inboundConfig: typeof import("@/app/api/webhooks/inbound/config/route");
let inboundItem: typeof import("@/app/api/webhooks/inbound/config/[id]/route");
let generate: typeof import("@/app/api/webhooks/generate/route");
let webhookItem: typeof import("@/app/api/webhooks/[id]/route");

beforeAll(async () => {
  integrationTest = await import("@/app/api/integrations/test/route");
  githubTest = await import("@/app/api/integrations/github/test/route");
  connection = await import("@/app/api/integrations/github/connection/route");
  branches = await import("@/app/api/integrations/github/repositories/branches/route");
  connect = await import("@/app/api/integrations/github/connect/route");
  saveIntegration = await import("@/app/api/integrations/save/route");
  webhooks = await import("@/app/api/webhooks/route");
  outboundConfig = await import("@/app/api/webhooks/config/route");
  outboundItem = await import("@/app/api/webhooks/config/[id]/route");
  outboundTest = await import("@/app/api/webhooks/config/[id]/test/route");
  status = await import("@/app/api/webhooks/status/route");
  logs = await import("@/app/api/webhooks/logs/route");
  githubWebhook = await import("@/app/api/webhooks/github/route");
  inboundConfig = await import("@/app/api/webhooks/inbound/config/route");
  inboundItem = await import("@/app/api/webhooks/inbound/config/[id]/route");
  generate = await import("@/app/api/webhooks/generate/route");
  webhookItem = await import("@/app/api/webhooks/[id]/route");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("issue 124 integration and webhook route regressions", () => {
  beforeEach(() => {
    mockAuthState.authenticated = false;
    mockAuthState.role = "guest";
    mockOutboundDelivery.mockReset();
    mockOutboundDelivery.mockResolvedValue({ statusCode: 202 });
  });

  it.each([
    ["integrations/test", () => integrationTest.POST(request("http://localhost/api/integrations/test", "POST", {}))],
    ["integrations/github/test", () => githubTest.POST(request("http://localhost/api/integrations/github/test", "POST", {}))],
    ["integrations/github/connection", () => connection.GET(request("http://localhost/api/integrations/github/connection"))],
    ["integrations/github/repositories/branches", () => branches.GET(request("http://localhost/api/integrations/github/repositories/branches"))],
    ["integrations/github/connect", () => connect.POST(request("http://localhost/api/integrations/github/connect", "POST", {}))],
    ["integrations/save", () => saveIntegration.POST(request("http://localhost/api/integrations/save", "POST", {}))],
    ["webhooks", () => webhooks.POST(request("http://localhost/api/webhooks", "POST", {}))],
    ["webhooks/config", () => outboundConfig.POST(request("http://localhost/api/webhooks/config", "POST", {}))],
    ["webhooks/config/[id]", () => outboundItem.DELETE(request("http://localhost/api/webhooks/config/x", "DELETE"), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/config/[id]/test", () => outboundTest.POST(request("http://localhost/api/webhooks/config/x/test", "POST", {}), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/status", () => status.GET(request("http://localhost/api/webhooks/status"))],
    ["webhooks/logs", () => logs.GET(request("http://localhost/api/webhooks/logs"))],
    ["webhooks/inbound/config", () => inboundConfig.POST(request("http://localhost/api/webhooks/inbound/config", "POST", {}))],
    ["webhooks/inbound/config/[id]", () => inboundItem.PATCH(request("http://localhost/api/webhooks/inbound/config/x", "PATCH", {}), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/generate", () => generate.POST(request("http://localhost/api/webhooks/generate", "POST", {}))],
    ["webhooks/[id]", () => webhookItem.DELETE(request("http://localhost/api/webhooks/x", "DELETE"), { params: Promise.resolve({ id: "x" }) })],
  ])("given no session, %s returns 401", async (_name, invoke) => {
    const response = await invoke();
    expect(response.status).toBe(401);
  });

  it.each([
    ["webhooks", () => webhooks.POST(request("http://localhost/api/webhooks", "POST", {}))],
    ["webhooks/config", () => outboundConfig.POST(request("http://localhost/api/webhooks/config", "POST", {}))],
    ["webhooks/config/[id]", () => outboundItem.DELETE(request("http://localhost/api/webhooks/config/x", "DELETE"), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/config/[id]/test", () => outboundTest.POST(request("http://localhost/api/webhooks/config/x/test", "POST", {}), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/inbound/config", () => inboundConfig.POST(request("http://localhost/api/webhooks/inbound/config", "POST", {}))],
    ["webhooks/inbound/config/[id]", () => inboundItem.PATCH(request("http://localhost/api/webhooks/inbound/config/x", "PATCH", {}), { params: Promise.resolve({ id: "x" }) })],
    ["webhooks/[id]", () => webhookItem.DELETE(request("http://localhost/api/webhooks/x", "DELETE"), { params: Promise.resolve({ id: "x" }) })],
  ])("given a user with the guest role, %s returns 403", async (_name, invoke) => {
    mockAuthState.authenticated = true;
    const response = await invoke();
    expect(response.status).toBe(403);
  });

  it("allows a guest to view webhook logs", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "guest";
    const response = await logs.GET(request("http://localhost/api/webhooks/logs"));
    expect(response.status).toBe(200);
  });

  it("creates and lists a webhook using real isolated storage without returning its secret in the list", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const createdResponse = await webhooks.POST(request("http://localhost/api/webhooks", "POST", {
      chainId: "deploy", eventFilter: { sources: ["github"], types: ["push"] }, secret: "signing-secret",
    }));
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json();
    expect(created.data.webhook.secret).toBe("signing-secret");

    const listResponse = await webhooks.GET(request("http://localhost/api/webhooks?chainId=deploy"));
    expect(listResponse.status).toBe(200);
    const listed = await listResponse.json();
    expect(listed.data.webhooks).toHaveLength(1);
    expect(listed.data.webhooks[0].hasSecret).toBe(true);
    expect(listed.data.webhooks[0]).not.toHaveProperty("secret");
  });

  it("sends the outbound test delivery and persists its HTTP status", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const createdResponse = await outboundConfig.POST(request("http://localhost/api/webhooks/config", "POST", {
      name: "Ops", url: "https://example.com/hook", events: ["started"], secret: "outbound-secret", active: true,
    }));
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json();
    const id = created.data.webhook.id;

    const response = await outboundTest.POST(request(`http://localhost/api/webhooks/config/${id}/test`, "POST", {}), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ ok: true, httpCode: 202, message: "Delivered" });
    expect(mockOutboundDelivery).toHaveBeenCalledWith("https://example.com/hook", expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "X-Webhook-Signature": expect.stringMatching(/^sha256=/) }),
    }));
    const storage = await import("@/lib/webhooks/outbound-webhook-storage");
    expect(storage.listOutboundDeliveries("issue-124", "org", id)[0]).toEqual(expect.objectContaining({ status: "delivered", httpCode: 202 }));
  });

  it("runs authorized outbound item operations against real storage", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const createdResponse = await outboundConfig.POST(request("http://localhost/api/webhooks/config", "POST", {
      name: "Item route", url: "https://example.com/item-hook", events: ["started"], secret: "item-route-secret", active: true,
    }));
    expect(createdResponse.status).toBe(201);
    const id = (await createdResponse.json()).data.webhook.id;

    const getResponse = await outboundItem.GET(request(`http://localhost/api/webhooks/config/${id}`), { params: Promise.resolve({ id }) });
    expect(getResponse.status).toBe(200);
    expect((await getResponse.json()).data.webhook).toEqual(expect.objectContaining({ id, name: "Item route", hasSecret: true }));

    const testResponse = await outboundItem.POST(request(`http://localhost/api/webhooks/config/${id}`, "POST", {}), { params: Promise.resolve({ id }) });
    expect(testResponse.status).toBe(200);
    expect((await testResponse.json()).data).toEqual({ ok: true, httpCode: 202, message: "Delivered" });
    const outboundStorage = await import("@/lib/webhooks/outbound-webhook-storage");
    expect(outboundStorage.listOutboundDeliveries("issue-124", "org", id)).toEqual([
      expect.objectContaining({ status: "delivered", httpCode: 202, event: "started" }),
    ]);

    const deleteResponse = await outboundItem.DELETE(request(`http://localhost/api/webhooks/config/${id}`, "DELETE"), { params: Promise.resolve({ id }) });
    expect(deleteResponse.status).toBe(200);
    expect((await deleteResponse.json()).data).toEqual({ success: true, deleted: id });
    expect(outboundStorage.listOutboundWebhooks("issue-124", "org").some((config) => config.id === id)).toBe(false);

    for (const invoke of [
      () => outboundItem.GET(request("http://localhost/api/webhooks/config/missing"), { params: Promise.resolve({ id: "missing" }) }),
      () => outboundItem.POST(request("http://localhost/api/webhooks/config/missing", "POST", {}), { params: Promise.resolve({ id: "missing" }) }),
      () => outboundItem.DELETE(request("http://localhost/api/webhooks/config/missing", "DELETE"), { params: Promise.resolve({ id: "missing" }) }),
    ]) {
      expect((await invoke()).status).toBe(404);
    }
  });

  it("tests and deletes authorized webhook items with persisted event effects", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const storage = await import("@/lib/webhooks/webhook-storage");
    const id = "item-route-webhook";
    const endpointId = "item-route-endpoint-webhook";
    await storage.saveWebhooks("issue-124", "org", [{
      id, chainId: "item-route-chain", eventFilter: { sources: ["custom"] }, enabled: true,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    }, {
      id: endpointId, chainId: "item-route-endpoint-chain", eventFilter: { sources: ["custom"] }, enabled: true,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      endpointUrl: "https://example.com/item-route-hook", secret: "item-route-signature-secret",
    }]);

    const testResponse = await webhookItem.POST(request(`http://localhost/api/webhooks/${id}`, "POST", {
      source: "custom", type: "custom", payload: { from: "item-route-test" },
    }), { params: Promise.resolve({ id }) });
    expect(testResponse.status).toBe(200);
    const testBody = await testResponse.json();
    expect(testBody.data).toEqual(expect.objectContaining({
      test: true,
      event: expect.objectContaining({
        source: "custom", type: "custom", payload: { from: "item-route-test" },
        processed: false, chainId: "item-route-chain",
      }),
      delivery: null,
    }));

    expect(await storage.getWebhookLogs("issue-124", "org")).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: testBody.data.event.id, source: "custom", type: "custom", chainId: "item-route-chain",
        payload: { from: "item-route-test" }, processed: false,
      }),
    ]));

    const originalFetch = global.fetch;
    const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;
    global.fetch = mockFetch;
    try {
      mockFetch.mockResolvedValueOnce({ status: 202, ok: true, statusText: "Accepted" } as Response);
      const deliveredResponse = await webhookItem.POST(request(`http://localhost/api/webhooks/${endpointId}`, "POST", {
        source: "custom", type: "custom", payload: { from: "item-route-delivery" },
      }), { params: Promise.resolve({ id: endpointId }) });
      expect(deliveredResponse.status).toBe(200);
      const deliveredBody = await deliveredResponse.json();
      expect(deliveredBody.data.delivery).toEqual({ status: 202, ok: true, statusText: "Accepted" });
      expect(mockFetch).toHaveBeenCalledWith("https://example.com/item-route-hook", expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Webhook-Signature": "item-route-signature-secret" }),
      }));
      expect(await storage.getWebhookLogs("issue-124", "org")).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: deliveredBody.data.event.id, chainId: "item-route-endpoint-chain", processed: false }),
      ]));

      mockFetch.mockRejectedValueOnce(new Error("network down"));
      const failedResponse = await webhookItem.POST(request(`http://localhost/api/webhooks/${endpointId}`, "POST", {}), { params: Promise.resolve({ id: endpointId }) });
      expect(failedResponse.status).toBe(200);
      expect((await failedResponse.json()).data.delivery).toEqual({ error: "network down" });
    } finally {
      global.fetch = originalFetch;
    }

    const deleteResponse = await webhookItem.DELETE(request(`http://localhost/api/webhooks/${id}`, "DELETE"), { params: Promise.resolve({ id }) });
    expect(deleteResponse.status).toBe(200);
    expect((await deleteResponse.json()).data).toEqual({ deleted: id });
    expect(await storage.loadWebhooks("issue-124", "org")).toEqual([
      expect.objectContaining({ id: endpointId, chainId: "item-route-endpoint-chain" }),
    ]);
    const endpointDeleteResponse = await webhookItem.DELETE(request(`http://localhost/api/webhooks/${endpointId}`, "DELETE"), { params: Promise.resolve({ id: endpointId }) });
    expect(endpointDeleteResponse.status).toBe(200);
    expect(await storage.loadWebhooks("issue-124", "org")).toEqual([]);
    expect(await storage.getWebhookLogs("issue-124", "org")).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "custom", type: "custom", chainId: "item-route-chain",
        payload: { action: "deleted", webhookId: id }, processed: true,
      }),
      expect.objectContaining({
        source: "custom", type: "custom", chainId: "item-route-endpoint-chain",
        payload: { action: "deleted", webhookId: endpointId }, processed: true,
      }),
    ]));

    expect((await webhookItem.POST(request("http://localhost/api/webhooks/missing", "POST", {}), { params: Promise.resolve({ id: "missing" }) })).status).toBe(404);
    expect((await webhookItem.DELETE(request("http://localhost/api/webhooks/missing", "DELETE"), { params: Promise.resolve({ id: "missing" }) })).status).toBe(404);
  }, 15000);

  it("validates integration and branch inputs with exact 400 status", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const missingIntegration = await integrationTest.POST(request("http://localhost/api/integrations/test", "POST", {}));
    expect(missingIntegration.status).toBe(400);
    const missingToken = await githubTest.POST(request("http://localhost/api/integrations/github/test", "POST", {}));
    expect(missingToken.status).toBe(400);
    const invalidRepo = await branches.GET(request("http://localhost/api/integrations/github/repositories/branches?repo=bad"));
    expect(invalidRepo.status).toBe(400);
    const missingKey = await connect.POST(request("http://localhost/api/integrations/github/connect", "POST", {}));
    expect(missingKey.status).toBe(400);
    const invalidWebhook = await webhooks.POST(request("http://localhost/api/webhooks", "POST", { eventFilter: {} }));
    expect(invalidWebhook.status).toBe(400);
  });

  it("saves integration settings without persisting credentials", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const response = await saveIntegration.POST(request("http://localhost/api/integrations/save", "POST", {
      github: { enabled: true, config: { owner: "octo", repo: "deploy", labels: "release", token: "github-secret" } },
      slack: { enabled: true, config: { webhook_url: "https://hooks.slack.test/secret" } },
      teams: { enabled: true, config: { webhook_url: "https://teams.test/secret" } },
    }));
    expect(response.status).toBe(200);
    const { default: config } = await import("@/lib/config");
    const saved = JSON.parse(readFileSync(path.join(config.namespaceRoot, "integrations", "config.json"), "utf8"));
    expect(saved.github).toEqual({ enabled: true, owner: "octo", repo: "deploy", labels: "release" });
    expect(saved.slack).toEqual({ enabled: true });
    expect(saved.teams).toEqual({ enabled: true });
    expect(JSON.stringify(saved)).not.toContain("github-secret");
    expect(JSON.stringify(saved)).not.toContain("hooks.slack.test/secret");
    expect(JSON.stringify(saved)).not.toContain("teams.test/secret");
  });

  it("persists inbound config and supports update and delete through real storage", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const createResponse = await inboundConfig.POST(request("http://localhost/api/webhooks/inbound/config", "POST", {
      name: "Deploy hook", chainId: "deploy", runDefaults: { goal: "Deploy {{payload.ref}}" },
    }));
    expect(createResponse.status).toBe(201);
    const created = await createResponse.json();
    expect(created.data.token).toMatch(/^mwh_/);
    expect(JSON.stringify(created.data.webhook)).not.toContain(created.data.token);
    const id = created.data.webhook.id;

    const patchResponse = await inboundItem.PATCH(request(`http://localhost/api/webhooks/inbound/config/${id}`, "PATCH", { active: false }), { params: Promise.resolve({ id }) });
    expect(patchResponse.status).toBe(200);
    expect((await patchResponse.json()).data.webhook.active).toBe(false);
    const deleteResponse = await inboundItem.DELETE(request(`http://localhost/api/webhooks/inbound/config/${id}`, "DELETE"), { params: Promise.resolve({ id }) });
    expect(deleteResponse.status).toBe(200);
  });

  it("rejects invalid GitHub signatures and accepts a ping without configured subscriptions", async () => {
    const storage = await import("@/lib/webhooks/webhook-storage");
    await storage.saveWebhooks("issue-124", "org", [{
      id: "signed-hook", chainId: "deploy", eventFilter: { sources: ["github"] }, enabled: true,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), secret: "hmac-secret",
    }]);
    const rejected = await githubWebhook.POST(new Request("http://localhost/api/webhooks/github", {
      method: "POST", headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=invalid" }, body: "{}",
    }) as never);
    expect(rejected.status).toBe(401);
    await storage.saveWebhooks("issue-124", "org", []);
    const ping = await githubWebhook.POST(new Request("http://localhost/api/webhooks/github", {
      method: "POST", headers: { "x-github-event": "ping" }, body: "{}",
    }) as never);
    expect(ping.status).toBe(200);
  });

  it("accepts a correctly signed GitHub delivery and records the event", async () => {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
    Object.defineProperty(globalThis, "TextEncoder", { configurable: true, value: TextEncoder });
    const storage = await import("@/lib/webhooks/webhook-storage");
    const secret = "valid-hmac-secret";
    await storage.saveWebhooks("issue-124", "org", [{
      id: "valid-signature-hook", chainId: "deploy", eventFilter: { sources: ["github"], types: ["issues"] }, enabled: true,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), secret,
    }]);
    const rawPayload = JSON.stringify({
      ref: "refs/heads/main", repository: { full_name: "org/repo" }, pusher: { name: "user" }, commits: [],
    });
    const signature = `sha256=${createHmac("sha256", secret).update(rawPayload).digest("hex")}`;
    const response = await githubWebhook.POST(new Request("http://localhost/api/webhooks/github", {
      method: "POST",
      headers: { "x-github-event": "push", "x-github-delivery": "valid-signed-delivery", "x-hub-signature-256": signature },
      body: rawPayload,
    }) as never);
    const responseBody = await response.json();
    expect(response.status).toBe(200);
    expect(responseBody.data).toEqual(expect.objectContaining({
      received: true, eventId: "valid-signed-delivery", eventType: "push",
    }));
    expect(await storage.getWebhookLogs("issue-124", "org")).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "valid-signed-delivery", source: "github", type: "push" }),
    ]));
  });

  it("returns an empty webhook status from the isolated legacy event store", async () => {
    mockAuthState.authenticated = true;
    const response = await status.GET(request("http://localhost/api/webhooks/status"));
    expect(response.status).toBe(200);
    expect((await response.json()).data.deliveries).toEqual([]);
  });

  it("records and filters webhook logs from the real event store", async () => {
    mockAuthState.authenticated = true;
    mockAuthState.role = "owner";
    const storage = await import("@/lib/webhooks/webhook-storage");
    await storage.logWebhookEvent("issue-124", "org", {
      id: "event-1", source: "github", type: "push", payload: { ref: "main" },
      timestamp: "2026-01-01T00:00:00.000Z", processed: true, chainId: "deploy",
    });
    const response = await logs.GET(request("http://localhost/api/webhooks/logs?source=github&type=push&chainId=deploy"));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ events: [expect.objectContaining({ id: "event-1" })], count: 1 });
  });
});
