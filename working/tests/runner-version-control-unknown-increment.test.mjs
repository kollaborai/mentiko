#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const cli = join(root, "lib/runner-version-control.js");

test("bump-version rejects an unsupported increment", () => {
  const result = spawnSync(process.execPath, [cli, "bump-version", "1.2.3", "minro"], {
    encoding: "utf8",
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /invalid version increment: minro/);
});

test("next-version rejects an unsupported increment before the first chain version", () => {
  const result = spawnSync(process.execPath, [cli, "next-version", join(root, "missing-chain-for-unknown-increment"), "minro"], {
    encoding: "utf8",
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /invalid version increment: minro/);
});
