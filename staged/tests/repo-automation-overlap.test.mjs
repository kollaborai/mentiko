#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;

test("overlap detector reports two PRs changing one shared file", () => {
  const script = String.raw`
import sys
sys.path.insert(0, ".github/scripts")
import pr_overlap_detector as detector
current = {"number": 1, "body": "", "files": [{"filename": "src/a.py", "patch": "@@ -10,2 +10,2 @@\\n-a\\n+b"}]}
candidate = {"number": 2, "body": "", "files": [{"filename": "src/a.py", "patch": "@@ -80,2 +80,2 @@\\n-c\\n+d"}]}
assert [match.number for match in detector.find_overlaps(current, [candidate])] == [2]
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-c", script], { cwd: root, stdio: "pipe" }));
});
