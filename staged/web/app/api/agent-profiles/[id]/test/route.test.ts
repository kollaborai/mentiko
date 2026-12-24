/**
 * Regression tests for the agent profile test route: profile.cli went into a `${cli} --version` shell
 * string. The CLI is now split into argv and run without a shell.
 *
 * Runs the real handler against a fake CLI in a temp folder that records its argv one argument per
 * line. Auth, namespace and profile storage are mocked.
 *
 * @jest-environment node
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os, { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("ns-test"),
  getOrgIdFromRequest: jest.fn().mockResolvedValue("default"),
}));
let mockProfile: Record<string, unknown> = {};
jest.mock("@/lib/agents/agent-profile-storage", () => ({
  getProfile: () => mockProfile,
}));

// Records each argument on its own line, then prints one version line.
function fakeCli(argvLog: string): string {
  return `#!/bin/sh
for arg; do printf '%s\\n' "$arg"; done > '${argvLog}'
echo "fake-claude 9.9.9"
`;
}

type Routes = typeof import("@/app/api/agent-profiles/[id]/test/route");

let routes: Routes;
let dataRoot: string;
let binDir: string;
let argvLog: string;
let fakeBin: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "agent-profile-test-"));
  binDir = join(dataRoot, "bin");
  mkdirSync(binDir);
  argvLog = join(dataRoot, "argv.txt");
  fakeBin = join(binDir, "fake-claude");
  writeFileSync(fakeBin, fakeCli(argvLog));
  chmodSync(fakeBin, 0o755);
  routes = await import("@/app/api/agent-profiles/[id]/test/route");
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function runTest(cli: string, env: Record<string, string> = {}): Promise<Response> {
  mockProfile = { id: "p1", name: "Test", cli, env };
  const req = new Request("http://localhost/api/agent-profiles/p1/test", { method: "POST" }) as unknown as NextRequest;
  return routes.POST(req, { params: Promise.resolve({ id: "p1" }) });
}

function recordedArgv(): string[] {
  return readFileSync(argvLog, "utf8").split("\n").filter((line) => line !== "");
}

describe("POST /api/agent-profiles/[id]/test", () => {
  it("runs the CLI at an absolute path with --version", async () => {
    const res = await runTest(fakeBin);

    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["--version"]);
    const { data } = await res.json();
    expect(data).toMatchObject({ ok: true });
    expect(data.message).toContain("fake-claude 9.9.9");
  });

  it("finds a bare CLI name on the profile's PATH", async () => {
    const res = await runTest("fake-claude", { PATH: `${binDir}:${process.env.PATH ?? ""}` });

    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["--version"]);
  });

  it("keeps quoted words together when the CLI name has arguments", async () => {
    const res = await runTest(`${fakeBin} --model "opus 4"`);

    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["--model", "opus 4", "--version"]);
  });

  it("preserves a literal backslash in a quoted CLI path", async () => {
    const pathWithBackslash = join(binDir, "fake\\cli");
    writeFileSync(pathWithBackslash, fakeCli(argvLog));
    chmodSync(pathWithBackslash, 0o755);
    try {
      const res = await runTest(`"${pathWithBackslash}"`);

      expect(res.status).toBe(200);
      expect(recordedArgv()).toEqual(["--version"]);
    } finally {
      rmSync(pathWithBackslash, { force: true });
    }
  });

  it("passes $(), backticks, spaces and quotes in the CLI name to the CLI as plain text", async () => {
    const marker = join(dataRoot, "shell-ran-here");

    const res = await runTest(`${fakeBin} "a \`touch ${marker}\` b" $(touch ${marker}) "it's"`);

    expect(existsSync(marker)).toBe(false);
    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual([`a \`touch ${marker}\` b`, "$(touch", `${marker})`, "it's", "--version"]);
  });

  it("expands a leading ~/ in the CLI name to the home folder", async () => {
    const homeSpy = jest.spyOn(os, "homedir").mockReturnValue(dataRoot);
    try {
      const res = await runTest("~/bin/fake-claude", { HOME: dataRoot });

      expect(res.status).toBe(200);
      expect(recordedArgv()).toEqual(["--version"]);
    } finally {
      homeSpy.mockRestore();
    }
  });

  it("uses the profile HOME when expanding a leading ~/ in the CLI name", async () => {
    const res = await runTest("~/bin/fake-claude", { HOME: dataRoot });

    expect(res.status).toBe(200);
    expect(recordedArgv()).toEqual(["--version"]);
  });

  it("reports a CLI that is not installed by name", async () => {
    const res = await runTest("no-such-cli-for-test");

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("CLI not found: no-such-cli-for-test");
  });

  it("rejects a CLI name with an unterminated quote as a bad request", async () => {
    const res = await runTest(`${fakeBin} "oops`);

    expect(res.status).toBe(400);
  });
});
