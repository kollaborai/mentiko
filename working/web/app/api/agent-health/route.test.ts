/**
 * Regression tests for the agent health route: #330 (session name reaches a shell).
 *
 * Runs the real handler. The pty manager is a fake `p` in a temp BIN_DIR that
 * records its argv one argument per line, so the exact argument vector can be
 * checked. Auth is mocked.
 *
 * @jest-environment node
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));

// Records argv one argument per line. `list` prints one session line in the pty manager's output format.
function fakeP(argvLog: string): string {
  return `#!/bin/sh
for arg; do printf '%s\\n' "$arg"; done > '${argvLog}'
if [ "$1" = "list" ]; then echo "mentiko-chain-agent-run-7 pid=999999 80x50 alive node"; fi
`;
}

const BASE = "http://localhost/api/agent-health";

type Routes = typeof import("@/app/api/agent-health/route");
let routes: Routes;
let dataRoot: string;
let argvLog: string;
let marker: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "agent-health-test-"));
  const binDir = join(dataRoot, "bin");
  mkdirSync(binDir);
  argvLog = join(dataRoot, "argv.txt");
  writeFileSync(join(binDir, "p"), fakeP(argvLog));
  chmodSync(join(binDir, "p"), 0o755);
  process.env.BIN_DIR = binDir;
  process.env.MENTIKO_GLOBAL_ROOT = join(dataRoot, "global");
  routes = await import("@/app/api/agent-health/route");
});

beforeEach(() => {
  marker = join(dataRoot, "marker");
  rmSync(argvLog, { force: true });
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function req(method: string, query = ""): NextRequest {
  return new Request(`${BASE}${query}`, { method }) as unknown as NextRequest;
}

function recordedArgv(): string[] {
  return readFileSync(argvLog, "utf8").split("\n").filter((line) => line !== "");
}

describe("DELETE /api/agent-health", () => {
  it("passes the session name to the pty manager as a literal argument (#330)", async () => {
    const session = `$(touch ${marker})`;

    const res = await routes.DELETE(req("DELETE", `?session=${encodeURIComponent(session)}`));

    expect(res.status).toBe(200);
    expect(existsSync(marker)).toBe(false);
    expect(recordedArgv()).toEqual(["kill", session]);
  });

  it("rejects a session name the pty manager could read as an option (#330)", async () => {
    const res = await routes.DELETE(req("DELETE", `?session=${encodeURIComponent("--all")}`));

    expect(res.status).toBe(400);
    expect(existsSync(argvLog)).toBe(false);
  });
});

describe("GET /api/agent-health", () => {
  it("runs the pty manager list command and parses its output", async () => {
    const res = await routes.GET(req("GET"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.sessions).toEqual([
      expect.objectContaining({ name: "mentiko-chain-agent-run-7", runId: "7", status: "alive" }),
    ]);
    expect(recordedArgv()).toEqual(["list"]);
  });
});
