#!/usr/bin/env node

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webLibDir = join(repoRoot, 'web', 'lib');
const sourcePath = join(webLibDir, 'process-manager.ts');
const nestedDirectoryName = `.pm-image-modules-regression-${process.pid}`;
const nestedDir = join(webLibDir, nestedDirectoryName);
const original = readFileSync(sourcePath, 'utf8');

try {
  assert.equal(existsSync(nestedDir), false, 'regression fixture directory already exists');
  mkdirSync(nestedDir);
  writeFileSync(join(nestedDir, 'pm-types.ts'), 'export const nestedRuntimeValue = 1;\n');
  writeFileSync(sourcePath, `import './${nestedDirectoryName}/pm-types';\n${original}`);

  const result = spawnSync(process.execPath, ['tests/pm-image-modules.test.mjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.notEqual(result.status, 0, `checker accepted a missing nested image copy:\n${output}`);
  assert.match(output, new RegExp(`${nestedDirectoryName}/pm-types\\.js`));
  console.log('OK: checker rejects a nested emitted module omitted from the image copy list');
} finally {
  writeFileSync(sourcePath, original);
  rmSync(nestedDir, { recursive: true, force: true });
}
