#!/usr/bin/env node
import { readFileSync } from "node:fs";

const testSource = readFileSync(new URL("./secrets-rotate.test.mjs", import.meta.url), "utf8");
const runRotate = testSource.match(/function runRotate\([\s\S]*?\n\}/)?.[0];
const timeout = runRotate?.match(/timeout:\s*(\d+)/)?.[1];
const timeoutMs = Number(timeout);

if (!Number.isFinite(timeoutMs) || timeoutMs < 30_000) {
  console.error(`FAIL secrets-rotate subprocess deadline: expected at least 30000ms, got ${timeoutMs}ms`);
  process.exitCode = 1;
} else {
  console.log(`PASS secrets-rotate subprocess deadline: ${timeoutMs}ms`);
}
