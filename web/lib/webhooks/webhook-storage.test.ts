import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const root = mkdtempSync(path.join(tmpdir(), "mentiko-webhook-store-"));
process.env.MENTIKO_GLOBAL_ROOT = root;
process.env.BETTER_AUTH_SECRET = "webhook-storage-regression-key";

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("webhook storage", () => {
  it("encrypts secrets, isolates namespace and org data, and returns newest events first", async () => {
    const { orgPath } = await import("@/lib/config");
    const storage = await import("./webhook-storage");
    const subscription = {
      id: "hook-1", chainId: "deploy", eventFilter: { sources: ["github" as const] }, enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", secret: "signing-secret",
    };
    await storage.saveWebhooks("tenant-a", "org-a", [subscription]);
    await storage.saveWebhooks("tenant-b", "org-a", []);

    const disk = readFileSync(orgPath("tenant-a", "org-a", "webhooks", "subscriptions.json"), "utf8");
    expect(disk).not.toContain("signing-secret");
    expect((await storage.loadWebhooks("tenant-a", "org-a"))[0]?.secret).toBe("signing-secret");
    expect(await storage.loadWebhooks("tenant-b", "org-a")).toEqual([]);

    for (const id of ["first", "second"]) {
      await storage.logWebhookEvent("tenant-a", "org-a", {
        id, source: "github", type: "push", payload: {}, timestamp: id,
      });
    }
    expect((await storage.getWebhookLogs("tenant-a", "org-a")).map((event) => event.id)).toEqual(["second", "first"]);
    expect(await storage.getWebhookLogs("tenant-a", "other-org")).toEqual([]);
  });
});
