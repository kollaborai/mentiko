import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const docs = readFileSync(new URL("../docs/RUNNER_V2_ARCHITECTURE.md", import.meta.url), "utf8");

assert.doesNotMatch(
  docs,
  /When workspace tracking is unavailable[\s\S]{0,150}because the workspace is not Git-tracked/,
  "architecture docs must not attribute every unavailable state to a non-Git workspace",
);
assert.match(docs, /workspace is not Git-tracked/, "architecture docs should retain the non-Git case");
assert.match(docs, /prior launch or agent execution evidence/, "architecture docs should explain prior-execution cases");
assert.match(docs, /agents must not infer the task\s+delta from `HEAD`/, "architecture docs should preserve the HEAD inference rule");
