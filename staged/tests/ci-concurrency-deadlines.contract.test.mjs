#!/usr/bin/env node
import { readFileSync } from "node:fs";

const completionTests = readFileSync(
  new URL("../web/lib/runner-v2/__tests__/completion-late-event.test.ts", import.meta.url),
  "utf8",
);
const workerTests = readFileSync(
  new URL("../web/lib/system/background-worker-control.test.ts", import.meta.url),
  "utf8",
);

function timeoutFor(source, name) {
  const start = source.indexOf(`  it(${JSON.stringify(name)},`);
  if (start < 0) return undefined;
  const nextTest = source.indexOf("\n  it(", start + 1);
  const block = source.slice(start, nextTest < 0 ? source.length : nextTest);
  const explicitTimeout = block.match(/\},\s*([\d_]+)\s*\);\s*$/);
  return explicitTimeout ? Number(explicitTimeout[1].replaceAll("_", "")) : 5_000;
}

const deadlines = [
  ...[
    "serializes two concurrent recovery processes so only one mutates run.json",
    "lets only one of two processes apply and acknowledge the same pending route",
    "breaks a crashed pre-commit holder and recovers because the event stayed unprocessed",
    "converges an unprocessed event after a post-commit crash without mutating run.json twice",
  ].map((name) => [completionTests, name]),
  [workerTests, "keeps a successor tracked and running when it registers during stale cleanup"],
];

let failed = false;
for (const [source, name] of deadlines) {
  const timeoutMs = timeoutFor(source, name);
  if (timeoutMs === undefined || timeoutMs < 30_000) {
    console.error(`FAIL ${name}: expected at least 30000ms, got ${timeoutMs ?? "no matching test"}`);
    failed = true;
  } else {
    console.log(`PASS ${name}: ${timeoutMs}ms`);
  }
}

if (failed) process.exitCode = 1;
