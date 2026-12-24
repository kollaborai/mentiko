import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const mentiko = join(root, "bin", "mentiko");

function runSummary(rootDir, since) {
  return spawnSync(mentiko, ["audit", "summary", since], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, MENTIKO_GLOBAL_ROOT: rootDir },
  });
}

function createRoot(t) {
  const rootDir = mkdtempSync(join(tmpdir(), "mentiko-audit-summary-since-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  return rootDir;
}

test("audit summary applies and validates the positional since date", (t) => {
  const rootDir = createRoot(t);
  const result = runSummary(rootDir, "2099-01-01T00:00:00.000Z");
  assert.equal(result.status, 0, JSON.stringify({ signal: result.signal, error: result.error?.message, stderr: result.stderr, stdout: result.stdout }));
  const summary = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(summary.total, 0);

  const invalidResult = runSummary(rootDir, "not-a-date");
  const output = `${invalidResult.stdout}\n${invalidResult.stderr}`;
  assert.notEqual(invalidResult.status, 0, output);
  assert.match(output, /Invalid audit since timestamp/);
});
