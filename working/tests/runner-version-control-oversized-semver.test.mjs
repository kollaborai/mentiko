import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const cli = join(root, "lib/runner-version-control.js");

test("parse-semver rejects components outside JavaScript's safe integer range", () => {
  const result = spawnSync(process.execPath, [cli, "parse-semver", "9007199254740993.0.0"], {
    encoding: "utf8",
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /invalid version component: 9007199254740993/);
});
