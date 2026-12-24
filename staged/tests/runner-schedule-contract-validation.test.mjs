import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, "lib/runner-schedule-contract.js");

test("cron validation rejects out-of-range fields", () => {
  const result = spawnSync(process.execPath, [cli, "validate-cron", "--cron", "99 99 99 99 99"], {
    encoding: "utf8",
    env: { ...process.env, TZ: "UTC" },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /^invalid:/);
});
