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
    if (result.error || result.signal) throw new Error(`${bundle} did not finish: ${result.error?.message ?? result.signal}`);
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const embedding = readdirSync(lib).filter((name) => name.endsWith(".js") && name !== "runner-chain-validation.js"
    && readFileSync(join(lib, name), "utf8").includes("function runChainValidationCli"));
  if (!embedding.includes("runner-v2-direct-run.js")) throw new Error("expected the run command to embed the validator");
  // A missing chain file stops every entrypoint before it can launch anything.
  // Each must answer with its own message, so a crash cannot pass for silence.
  const rejection = {
    "runner-batch-runner.js": /^Usage: batch-runner run/,
    "runner-chain-graph.js": /^usage: mentiko graph/,
    "runner-v2-direct-run.js": /^mentiko typed direct run failed: file not found/,
    "runner-v2-existing-run.js": /^typed existing-run launch failed: unsupported/,
    "runner-v2-next-chain.js": /^typed next-chain launch failed: unsupported/,
  };
  for (const bundle of embedding) {
    const { status, output } = run(bundle, [join(root, "missing.json"), "--workspace", root]);
    if (!rejection[bundle]) throw new Error(`${bundle} embeds the validator: add its own rejection message here`);
    if (status !== 1 || !rejection[bundle].test(output.trim())) throw new Error(`${bundle} answered with status ${status}: ${output}`);
  }
  const expectOutput = (bundle, args, status, wanted, unwanted) => {
    const result = run(bundle, args);
    if (result.status !== status || !wanted.test(result.output) || unwanted?.test(result.output)) {
      throw new Error(`${bundle} ${args.slice(1).join(" ")} answered with status ${result.status}: ${result.output}`);
    }
  };
  expectOutput("runner-chain-graph.js", [chain], 0, /\[writer\] Writer/, /validation complete/);
  expectOutput("runner-chain-validation.js", [chain], 0, /validation complete/);
  expectOutput("runner-chain-validation.js", [chain, "--strcit"], 1, /unknown option: --strcit/);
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
