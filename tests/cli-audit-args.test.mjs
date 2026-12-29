import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const SCRIPT = join(REPO_ROOT, "bin", "mentiko");

test("CLI audit records omit raw emit arguments", () => {
  const scratchRoot = mkdtempSync(join(tmpdir(), "mentiko-cli-audit-"));
  const globalRoot = join(scratchRoot, "global");
  const projectRoot = join(scratchRoot, "project");
  const privateArgument = "example-private-message";

  try {
    const result = spawnSync(
      "/bin/bash",
      [SCRIPT, "emit", "--scope", "ingress", "user-note", "operator", privateArgument],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          MENTIKO_GLOBAL_ROOT: globalRoot,
          MENTIKO_PROJECT_ROOT: projectRoot,
        },
      }
    );

    assert.equal(result.status, 0, `emit failed: ${result.stderr}`);

    const auditPath = join(globalRoot, "namespaces", "default", "audit", "audit.log");
    const auditText = readFileSync(auditPath, "utf8");
    const records = auditText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const cliRecord = records.find((record) => record.event_type === "cli_command");

    assert.ok(cliRecord, "CLI command audit record must be present");
    assert.equal(cliRecord.metadata.command, "emit");
    assert.ok(!("args" in cliRecord.metadata), "CLI command audit metadata must omit raw arguments");
    assert.ok(!auditText.includes(privateArgument), "raw emit arguments must not appear in the audit log");
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});
