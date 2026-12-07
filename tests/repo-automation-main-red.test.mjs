#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;

test("main-red reopens its issue when the same SHA fails again", () => {
  const script = String.raw`
import json
import sys
sys.path.insert(0, "scripts")
import main_red_issue
sha = "a" * 40
calls = []
def gh(args):
    calls.append(args)
    path = args[1]
    if path.endswith("/actions/runs/42"):
        return json.dumps({"head_sha": sha, "html_url": "https://example.test/run/42"})
    if "/jobs?" in path or "/pulls?" in path:
        return "[]"
    if "/issues?" in path:
        return json.dumps([{"number": 7, "state": "closed", "body": f"<!-- main-red:{sha} -->"}])
    return "{}"
main_red_issue.open_main_red_issue("org/repo", "42", gh=gh)
assert any("--method" in call and "PATCH" in call and "state=open" in call for call in calls), calls
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-c", script], { cwd: root, stdio: "pipe" }));
});
