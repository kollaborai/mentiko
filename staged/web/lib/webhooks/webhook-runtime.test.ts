import { buildInboundRunBody, normalizeWebhookHeaders, readWebhookPayloadValue, renderWebhookTemplate } from "./webhook-runtime";

describe("inbound webhook runtime helpers", () => {
  it("reads dotted scalar values and does not serialize compound or missing leaves", () => {
    const payload = { delivery: { id: 42, nested: { secret: "hidden" } }, list: [1] };
    expect(readWebhookPayloadValue(payload, "delivery.id")).toBe("42");
    expect(readWebhookPayloadValue(payload, "delivery.nested")).toBeUndefined();
    expect(readWebhookPayloadValue(payload, "missing.value")).toBeUndefined();
    expect(readWebhookPayloadValue(payload, "list.0")).toBeUndefined();
  });

  it("renders nested template values and strips credential headers", () => {
    expect(renderWebhookTemplate("Deploy {{payload.ref}} {{headers.x-request-id}}", { ref: "main" }, { "x-request-id": "d-1" })).toBe("Deploy main d-1");
    const headers = normalizeWebhookHeaders(new Headers({ Authorization: "Bearer token", Cookie: "session=private", "X-Trace": "trace" }));
    expect(headers).toEqual({ "x-trace": "trace" });
  });

  it("applies only explicitly allowed inbound overrides", () => {
    const result = buildInboundRunBody({
      hook: {
        id: "hook-1", name: "deploy", tokenHash: "x", tokenPreview: "mwh_x", active: true,
        createdAt: "now", useCount: 0, chainId: "deploy",
        runDefaults: { goal: "Deploy {{payload.ref}}", executor: "default" },
        allowedOverrides: { goal: true, executor: false },
      },
      chain: { id: "deploy", name: "Deploy" } as never,
      payload: { ref: "main" }, headers: {}, triggerId: "trigger-1",
      overrides: { goal: "  Override  ", executor: "attacker" },
    });
    expect(result.userPrompt).toBe("Override");
    expect(result.executor).toBe("default");
    expect(result.metadata.inboundPayload).toEqual({ ref: "main" });
  });
});
