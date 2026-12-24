import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = new URL("..", import.meta.url).pathname;
const web = join(root, "web");
const pairs = [
  ["integration-contract-cli", "runner-integration-contract"], ["legacy-metrics-cli", "runner-legacy-metrics"],
  ["routing-contract-cli", "runner-routing-contract"], ["schedule-contract-cli", "runner-schedule-contract"],
  ["concurrency-admission-cli", "runner-concurrency-admission"], ["retry-circuit-cli", "runner-retry-circuit"],
  ["monitor-completion-cli", "runner-monitor-completion"], ["readiness-cli", "runner-readiness"],
  ["chain-validation-cli", "runner-chain-validation"], ["chain-generation-cli", "runner-chain-generation"],
  ["chain-graph-cli", "runner-chain-graph"],
  ["activity-capture-cli", "runner-activity-capture"],
  ["approval-gate-cli", "runner-approval-gate"], ["error-handling-cli", "runner-error-handling"],
  ["teammux-bridge-cli", "runner-teammux-bridge"], ["version-control-cli", "runner-version-control"],
  ["task-context-cli", "runner-task-context"],
  ["git-integration-cli", "runner-git-integration"],
  ["audit-ship-cli", "runner-audit-ship"],
  ["notification-dispatcher-cli", "runner-notification-dispatcher"],
  ["complete-cli", "runner-v2-complete"],
  ["run-record-cli", "runner-run-record"],
  ["kollabor-mcp-settings-cli", "runner-kollabor-mcp-settings"],
  ["agent-transcript-cli", "runner-agent-transcript"],
  ["agent-profile-cli", "runner-agent-profile"],
  ["direct-run-cli", "runner-v2-direct-run"],
  ["batch-runner-cli", "runner-batch-runner"],
  ["next-chain-launch-cli", "runner-v2-next-chain"],
  ["existing-run-launch-cli", "runner-v2-existing-run"],
  ["launch-agent-cli", "runner-v2-launch-agent"],
  ["monitor-cli", "monitor-v2"],
  ["manual-monitor-cli", "runner-manual-monitor"],
  ["standalone-monitor-cli", "runner-v2-standalone-monitor"],
  ["standalone-agent-launch-cli", "runner-v2-standalone-agent-launch"],
  ["lib/system/audit-cli.ts", "runner-audit"],
  ["lib/system/native-plugin-handler-cli.ts", "runner-native-plugin"],
  ["lib/links/peer-link-controller-cli.ts", "runner-peer-link-controller"],
  ["agent-state-cli", "runner-agent-state"],
  ["breakpoint-cli", "runner-breakpoint"],
  ["chain-contract-cli", "runner-chain-contract"],
  ["debug-state-cli", "runner-debug-state"],
  ["event-emitter-cli", "runner-event-emitter"],
  ["event-lifecycle-cli", "runner-event-lifecycle"],
  ["runspace-manifest-cli", "runner-runspace-manifest"],
  ["runtime-metrics-cli", "runner-runtime-metrics"],
  ["runtime-paths-cli", "runner-runtime-paths"],
  ["completion-launch-cli", "runner-v2-completion-launch"],
  ["lib/generation/payload-import-cli.ts", "runner-generation-payload-import"],
  ["lib/system/plugin-dispatch-cli.ts", "runner-plugin-dispatch"],
  ["lib/runs/session-log-resolver-cli.ts", "runner-session-log-resolver"],
  ["lib/system/system-log-cli.ts", "runner-system-log"],
];
const standaloneBundles = [
  ["lib/runner-v2/job-worker.ts", "runner-job-worker"],
  ["lib/pty/pty-transport-cli.ts", "runner-pty-transport"],
];
const shellLaunchBundles = new Set([
  "runner-v2-direct-run",
  "runner-batch-runner",
  "runner-v2-existing-run",
  "runner-v2-launch-agent",
  "runner-v2-next-chain",
  "runner-peer-link-controller",
]);
const workspaceAttributionBundles = new Set([
  "runner-v2-direct-run",
  "runner-batch-runner",
  "runner-v2-existing-run",
  "runner-v2-launch-agent",
  "runner-v2-next-chain",
]);
const temp = mkdtempSync(join(tmpdir(), "mentiko-bundle-parity-"));
try {
  const profilePath = join(temp, "backslash-profile.json");
  writeFileSync(profilePath, JSON.stringify({
    id: "backslash-profile",
    name: "Backslash profile",
    cli: "claude",
    permission_flag: '--add-dir "C:\\Users\\Alice\\Agent"',
  }));
  const profileCommand = execFileSync(process.execPath, [
    join(root, "lib", "runner-agent-profile.js"), "command",
    "--profile-path", profilePath, "--interactive", "true",
    "--namespace-id", "default", "--org-id", "default",
  ], { encoding: "utf8" });
  assert.ok(profileCommand.includes("'C:\\Users\\Alice\\Agent'"), `runner-agent-profile lost backslashes in a quoted CLI path: ${profileCommand}`);

  for (const [source, bundle] of pairs) {
    const output = join(temp, `${bundle}.js`);
    const sourcePath = source.endsWith(".ts") ? source : `lib/runner-v2/${source}.ts`;
    execFileSync("npx", ["esbuild", sourcePath, "--bundle", "--platform=node", "--target=node20", `--outfile=${output}`], { cwd: web, stdio: "pipe" });
    const built = readFileSync(output, "utf8");
    const checkedIn = readFileSync(join(root, "lib", `${bundle}.js`), "utf8");
    if (workspaceAttributionBundles.has(bundle)) {
      assert.match(checkedIn, /workspace attribution as unavailable \(workspace not git-tracked\)/, `${bundle} has stale workspace attribution instructions`);
      assert.match(checkedIn, /workspace attribution as unavailable; do not infer the task delta from HEAD/, `${bundle} omits neutral unavailable attribution instructions`);
    }
    assert.equal(built, checkedIn, `${bundle} is stale`);
    if (shellLaunchBundles.has(bundle)) {
      assert.doesNotMatch(built, /\.spawn\s*\(\s*[^,]+,\s*["']zsh["']/s, `${bundle} hardcodes zsh for a PTY spawn`);
    }
  }
  for (const [source, bundle] of standaloneBundles) {
    const output = join(temp, `${bundle}.js`);
    execFileSync("npx", ["esbuild", source, "--bundle", "--platform=node", "--target=node20", `--outfile=${output}`], { cwd: web, stdio: "pipe" });
    assert.equal(readFileSync(output, "utf8"), readFileSync(join(root, "lib", `${bundle}.js`), "utf8"), `${bundle} is stale`);
  }
  const bundleCount = pairs.length + standaloneBundles.length;
  console.log(`bundle parity: ${bundleCount}/${bundleCount}`);
} finally { rmSync(temp, { recursive: true, force: true }); }
