import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

type EmailStorage = typeof import("../email/email-storage");

const originalGlobalRoot = process.env.MENTIKO_GLOBAL_ROOT;
let root: string;
let storage: Pick<EmailStorage, "getSendCount" | "incrementSendCount">;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mentiko-email-send-count-"));
  process.env.MENTIKO_GLOBAL_ROOT = root;
  jest.resetModules();
  storage = await import("../email/email-storage");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  if (originalGlobalRoot === undefined) {
    delete process.env.MENTIKO_GLOBAL_ROOT;
  } else {
    process.env.MENTIKO_GLOBAL_ROOT = originalGlobalRoot;
  }
});

describe("email send count persistence", () => {
  it("preserves all successful concurrent increments", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => storage.incrementSendCount("scout", "org-a"))
    );

    expect(results).toHaveLength(20);
    await expect(storage.getSendCount("scout", "org-a")).resolves.toBe(20);
  });
});
