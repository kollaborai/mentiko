import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("due command rejects an unknown embedded schedule timezone", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-schedule-timezone-"));
  const chainDir = join(root, "chains");
  const schedulesDir = join(root, "schedules");
  const chainPath = join(chainDir, "demo", "chain.json");
  mkdirSync(join(chainDir, "demo"), { recursive: true });
  writeFileSync(chainPath, JSON.stringify({ name: "demo", config: { schedule: { cron: "0 9 * * *", timezone: "America/Nowhere" } } }));

  try {
    for (const args of [
      ["state-init", "--schedules-dir", schedulesDir],
      ["state-set", "--schedules-dir", schedulesDir, "--schedule-id", "demo_chain.json", "--timestamp", "1797440400"],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } });
      assert.equal(result.status, 0, result.stderr);
    }

    const result = spawnSync(process.execPath, [cli, "due", "--chain-path", chainPath, "--chain-dir", chainDir, "--schedules-dir", schedulesDir, "--now", "1797530400"], {
      encoding: "utf8",
      env: { ...process.env, TZ: "UTC" },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid timezone/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
