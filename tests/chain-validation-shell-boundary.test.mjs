#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dirname, "..", "lib", "validate.sh"), "utf8").replace(/^\s*#.*$/gm, "");
for (const pattern of [/\bjq\b/, /JSON\.parse/, /node\s+-e/, /\bwhile\b/, /\bfor\b/, /\bsed\b/, /\bgrep\b/, /\bawk\b/]) {
  if (pattern.test(source)) throw new Error(`validate.sh still owns chain contract logic: ${pattern}`);
}
if (!source.includes("runner-chain-validation.js")) throw new Error("validate.sh must invoke the typed chain validator");
console.log("PASS: validate.sh is an invocation-only adapter");

// The validator is bundled into other runner entrypoints. Its command line part
// must stay asleep there: it once read the options of `mentiko run`, printed
// "unknown option: --workspace" and made every such launch exit 1.
const lib = join(import.meta.dirname, "..", "lib");
const root = mkdtempSync(join(tmpdir(), "mentiko-validator-embedded-"));
try {
  const chain = join(root, "chain.json");
  writeFileSync(chain, JSON.stringify({ name: "demo", agents: [{ id: "writer", name: "Writer", triggers: ["manual-start"], emits: "done", prompt: "write" }] }));
  const run = (bundle, args) => {
    const result = spawnSync(process.execPath, [join(lib, bundle), ...args], {
      encoding: "utf8", timeout: 30_000, cwd: root,
      env: { PATH: process.env.PATH, HOME: root, MENTIKO_CODE_ROOT: join(lib, ".."), MENTIKO_GLOBAL_ROOT: join(root, "data") },
    });
    return `${result.stdout}${result.stderr}`;
  };
  const embedding = readdirSync(lib).filter((name) => name.endsWith(".js") && name !== "runner-chain-validation.js"
    && readFileSync(join(lib, name), "utf8").includes("function runChainValidationCli"));
  if (!embedding.includes("runner-v2-direct-run.js")) throw new Error("expected the run command to embed the validator");
  for (const bundle of embedding) {
    // A missing chain file stops every entrypoint before it can launch anything.
    const output = run(bundle, [join(root, "missing.json"), "--workspace", root]);
    if (/unknown option: --workspace/.test(output)) throw new Error(`${bundle} runs the embedded validator command: ${output}`);
  }
  if (/validation complete/.test(run("runner-chain-graph.js", [chain]))) throw new Error("mentiko graph runs the embedded validator command");
  if (!/validation complete/.test(run("runner-chain-validation.js", [chain]))) throw new Error("the validator no longer runs on its own");
  if (!/unknown option: --strcit/.test(run("runner-chain-validation.js", [chain, "--strcit"]))) throw new Error("the validator accepts unknown options");
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("PASS: the validator command runs only as its own entrypoint");

// One bundle, one command: a module and its -cli wrapper once both carried the
// entrypoint block, so every notification and audit record was sent twice.
for (const name of readdirSync(lib).filter((file) => file.endsWith(".js"))) {
  const blocks = readFileSync(join(lib, name), "utf8").match(/^if \(require\.main === module\) \{$/gm) ?? [];
  if (blocks.length > 1) throw new Error(`${name} runs its command ${blocks.length} times`);
}
console.log("PASS: every bundle runs its command once");
