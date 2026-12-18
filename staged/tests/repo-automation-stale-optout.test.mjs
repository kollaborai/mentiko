#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;

test("stale opt-out removes a stale label already applied by the sweeper", () => {
  const script = String.raw`
import sys
from datetime import datetime, timezone
sys.path.insert(0, ".github/scripts")
import stale_pr_sweeper
now = datetime(2026, 12, 7, tzinfo=timezone.utc)
pr = {"createdAt": "2026-11-01T00:00:00Z", "commits": [], "reviews": [], "labels": [{"name": "status/no-stale"}, {"name": "status/stale"}]}
assert stale_pr_sweeper.stale_label_action(pr, now, 5) == "unflag"
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-c", script], { cwd: root, stdio: "pipe" }));
});
