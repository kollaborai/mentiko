import type { WebhookEvent, WebhookEventFilter, WebhookSubscription } from "./webhook-types";

describe("webhook type contracts", () => {
  it("accepts supported subscription filters and event records", () => {
    const eventFilter: WebhookEventFilter = { sources: ["github"], types: ["push", "pull_request"], branches: ["main"] };
    const subscription: WebhookSubscription = {
      id: "hook-1", chainId: "deploy", eventFilter, enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", secret: "signing-secret",
    };
    const event: WebhookEvent = {
      id: "delivery-1", source: "github", type: "push", payload: { ref: "refs/heads/main" },
      timestamp: "2026-01-01T00:00:00.000Z", processed: true, chainId: "deploy",
    };
    expect(subscription.eventFilter.types).toContain(event.type);
    expect(event.payload.ref).toBe("refs/heads/main");
  });
});
