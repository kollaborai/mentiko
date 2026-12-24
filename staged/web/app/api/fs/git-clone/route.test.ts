/**
 * Regression tests for the git clone route: #329 (clone URL and branch reach a shell).
 *
 * Runs the real handler. The "git" name is pointed at a fake binary that records
 * its argv one argument per line and creates the clone target, so no network is
 * used and the exact argument vector can be checked.
 *
 * @jest-environment node
 */
import type { ExecFileSyncOptions, ExecSyncOptions } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("ns-test"),
  getOrgIdFromRequest: jest.fn().mockResolvedValue("default"),
}));
jest.mock("@/lib/system/system-logger", () => ({
  writeLog: jest.fn(),
}));
jest.mock("@/lib/system/path-validation", () => ({
  // Accept the caller's parent as given; containment is not what this test covers.
  resolveAndValidate: (rawPath: string) => rawPath,
  getAllowedRoots: jest.fn().mockResolvedValue([]),
}));
jest.mock("@/lib/secrets/secrets-store", () => ({
  getSecretByName: jest.fn(() => undefined),
  getSecretValue: jest.fn(() => undefined),
}));

// Jest's process.env is a sandbox copy that child processes never see, so PATH cannot
// reach the fake binary. This wrapper points the "git" name at it instead.
let mockFakeGit = "";
jest.mock("child_process", () => {
  const actual = jest.requireActual<typeof import("child_process")>("child_process");
  return {
    ...actual,
    execFileSync: (file: string, args: readonly string[], options?: ExecFileSyncOptions) =>
      actual.execFileSync(file === "git" ? mockFakeGit : file, args, options),
    execSync: (cmd: string, options?: ExecSyncOptions) =>
      actual.execSync(cmd.replace(/^git /, `${mockFakeGit} `), options),
  };
});

// Writes each argument on its own line, then makes the last argument (the clone target) look cloned.
function fakeGitScript(argvLog: string): string {
  return `#!/bin/sh
for arg; do printf '%s\\n' "$arg"; done > '${argvLog}'
for last; do :; done
mkdir -p "$last" && printf '# fake\\n' > "$last/README.md"
`;
}

const BASE = "http://localhost/api/fs/git-clone";

type Routes = typeof import("@/app/api/fs/git-clone/route");
let routes: Routes;
let dataRoot: string;
let root: string;
let argvLog: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "git-clone-data-"));
  process.env.MENTIKO_GLOBAL_ROOT = dataRoot;
  routes = await import("@/app/api/fs/git-clone/route");
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "git-clone-test-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  argvLog = join(root, "argv.txt");
  mockFakeGit = join(binDir, "git");
  writeFileSync(mockFakeGit, fakeGitScript(argvLog), { mode: 0o755 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function cloneReq(body: object): NextRequest {
  return new Request(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function recordedArgv(): string[] {
  return readFileSync(argvLog, "utf8").split("\n").filter((line) => line !== "");
}

describe("POST /api/fs/git-clone", () => {
  it("passes the clone URL to git as a literal argument after -- (#329)", async () => {
    const marker = join(root, "marker");
    const url = `https://$(touch ${marker})`;

    const res = await routes.POST(cloneReq({ url, parent: root, name: "repo" }));

    expect(existsSync(marker)).toBe(false);
    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["clone", "--depth", "1", "--", url, join(root, "repo")]);
  });

  it("keeps the branch flag and places the URL after --", async () => {
    const url = "https://example.invalid/acme/repo.git";

    const res = await routes.POST(cloneReq({ url, parent: root, name: "repo", branch: "main" }));

    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["clone", "--depth", "1", "-b", "main", "--", url, join(root, "repo")]);
  });
});
