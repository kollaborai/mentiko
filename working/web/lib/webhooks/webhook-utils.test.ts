import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const root = mkdtempSync(path.join(tmpdir(), "mentiko-webhook-utils-"));
process.env.MENTIKO_GLOBAL_ROOT = root;


afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("chain webhook utilities", () => {
  it("reads and updates chain webhook metadata in the isolated global root", async () => {
    const { orgPath } = await import("@/lib/config");
    const { getChainWebhooks, saveChainWebhooks } = await import("./webhook-utils");
    const chainDir = orgPath("utils-test", "org", "chains", "deploy");
    mkdirSync(chainDir, { recursive: true });
    const chainPath = path.join(chainDir, "chain.json");
    writeFileSync(chainPath, JSON.stringify({ id: "deploy", metadata: { owner: "ops" } }));

    const configured = [{ id: "hook-1", name: "Ops", url: "https://hooks.example.test", events: ["completed" as const], enabled: true }];
    expect(getChainWebhooks("utils-test", "org", "deploy")).toEqual([]);
    expect(saveChainWebhooks("utils-test", "org", "deploy", configured)).toEqual({ success: true });
    expect(getChainWebhooks("utils-test", "org", "deploy")).toEqual(configured);
    expect(JSON.parse(readFileSync(chainPath, "utf8")).metadata.owner).toBe("ops");
    expect(saveChainWebhooks("utils-test", "org", "missing", configured)).toEqual({ success: false, error: "Chain not found" });
  });
});
