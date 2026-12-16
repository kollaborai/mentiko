#!/usr/bin/env node
// Verify the Docker image copy list against the runtime requires in the
// process-manager bundle produced by the Dockerfile's TypeScript command.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf-8');
const webDir = join(repoRoot, 'web');
const blockMatch = dockerfile.match(/compiling process-manager\.ts[\s\S]*?rm -rf \/tmp\/pm-out;[\s\S]*?\n\s*fi/);
if (!blockMatch) {
  console.error('FAIL: could not find the process-manager compile block in Dockerfile');
  process.exit(1);
}

const copied = new Set(
  [...blockMatch[0].matchAll(/cp \/tmp\/pm-out\/([\w.-]+\.js) \/context\/lib\//g)].map((m) => m[1]),
);
if (copied.size === 0) {
  console.error('FAIL: process-manager compile block copies no .js files — copy list parse broken?');
  process.exit(1);
}

const compileMatch = blockMatch[0].match(/npx --yes tsc([\s\S]*?)&& \\/);
if (!compileMatch) {
  console.error('FAIL: could not find the TypeScript command in the Dockerfile process-manager block');
  process.exit(1);
}

const scratchDir = mkdtempSync(join(tmpdir(), 'pm-image-modules-'));
try {
  const dockerTscArgs = compileMatch[1].replace(/\\\s*\n/g, ' ').trim().split(/\s+/);
  const outDirIndex = dockerTscArgs.indexOf('/tmp/pm-out');
  if (outDirIndex < 0) {
    console.error('FAIL: Dockerfile TypeScript command does not target /tmp/pm-out');
    process.exit(1);
  }
  dockerTscArgs[outDirIndex] = scratchDir;
  try {
    execFileSync('npx', ['--yes', 'tsc', ...dockerTscArgs], { cwd: webDir, stdio: 'pipe' });
  } catch (error) {
    console.error('FAIL: Dockerfile TypeScript command did not compile process-manager.ts');
    if (error.stderr) process.stderr.write(error.stderr);
    if (error.stdout) process.stderr.write(error.stdout);
    process.exit(1);
  }

  const required = new Map();
  const queue = ['process-manager.js'];
  const seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const emittedPath = join(scratchDir, file);
    if (!existsSync(emittedPath)) {
      console.error(`FAIL: emitted module ${file} is required but was not produced by tsc`);
      process.exit(1);
    }
    if (!copied.has(basename(file))) required.set(basename(file), file);

    const emitted = readFileSync(emittedPath, 'utf-8');
    for (const match of emitted.matchAll(/require\(\s*(['"])(\.[^'"]+)\1\s*\)/g)) {
      let target = resolve(dirname(file), match[2]);
      if (!target.endsWith('.js')) target += '.js';
      const targetName = target.split('/').pop();
      if (!seen.has(targetName)) queue.push(targetName);
    }
  }

  if (required.size > 0) {
    console.error('FAIL: runtime modules reachable from process-manager.js are not copied into the image:');
    for (const [jsName, importer] of required) console.error(`  - ${jsName} (required by ${importer})`);
    console.error('\nFix: add the emitted module to the Dockerfile process-manager compile block copy list.');
    process.exit(1);
  }

  console.log(`OK: all ${seen.size} emitted runtime modules reachable from process-manager.js are copied into the tenant image`);
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}
