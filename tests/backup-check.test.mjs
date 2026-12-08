import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backupCheck = path.join(repoRoot, "scripts", "backup-check.sh");

test("empty backup directory reports missing backups and exits 1", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "mentiko-backup-check-"));
  const backupDir = path.join(tempDir, "empty-backups");
  mkdirSync(backupDir);

  try {
    const result = spawnSync("bash", [backupCheck], {
      env: { ...process.env, BACKUP_DIR: backupDir, BACKUP_NOTIFY_EMAIL: "" },
      encoding: "utf8",
    });

    assert.equal(result.status, 1, `expected exit 1, got ${result.status}: ${result.stderr}`);
    assert.match(result.stdout, /ALERT: no backup files found/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
