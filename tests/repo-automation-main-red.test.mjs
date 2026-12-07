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

test("main-red refreshes an existing issue with the latest failed run", () => {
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
    if "/jobs?" in path:
        return json.dumps({"jobs": [{"name": "test-suite", "conclusion": "failure"}]})
    if "/pulls?" in path:
        return "[]"
    if "/issues?" in path:
        return json.dumps([{"number": 7, "state": "open", "html_url": "https://example.test/issues/7", "body": f"<!-- main-red:{sha} -->\nold run"}])
    return "{}"
main_red_issue.open_main_red_issue("org/repo", "42", gh=gh)
patches = [call for call in calls if "--method" in call and "PATCH" in call]
assert any("body=## Main branch CI failure" in " ".join(call) and "https://example.test/run/42" in " ".join(call) and "test-suite" in " ".join(call) for call in patches), calls
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-c", script], { cwd: root, stdio: "pipe" }));
});
