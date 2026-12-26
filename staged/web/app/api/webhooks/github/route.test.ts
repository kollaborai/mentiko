/**
 * Regression tests for the GitHub webhook route: triggerChainForWebhook ran a
 * `"<mentiko>" run "<chainPath>"` shell string built from the subscription's chain id.
 *
 * Runs the real handler. The chain binary is a fake in a temp folder that records its argv one
 * argument per line. Auth, rate limiting, namespace and subscription storage are mocked. The chain
 * run is not awaited by the route, so each test polls until the fake (or the refusal) shows up.
 *
 * @jest-environment node
 */
import { createHmac } from "crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";
import { loadWebhooks } from "@/lib/webhooks/webhook-storage";

const SECRET = "test-secret";

// The jest.mock factories below read these at call time; beforeAll sets them before the route loads.
let mockBinDir = "";
let mockRoot = "";
let mockOrgRoot = "";

jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: {
    get binDir() {
      return mockBinDir;
    },
    get root() {
      return mockRoot;
    },
  },
  orgPath: (nsId: string, oId: string, ...segments: string[]) =>
    jest.requireActual<typeof import("path")>("path").join(mockOrgRoot, nsId, oId, ...segments),
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("ns-test"),
  getOrgIdFromRequest: jest.fn().mockResolvedValue("default"),
}));
jest.mock("@/lib/webhooks/webhook-storage", () => ({
  loadWebhooks: jest.fn().mockResolvedValue([]),
  logWebhookEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/auth/security", () => ({
  rateLimiters: { webhook: {} },
  withRateLimit: () => (handler: unknown) => handler,
}));

type Routes = typeof import("@/app/api/webhooks/github/route");

let routes: Routes;
let dataRoot: string;
let argvLog: string;

// Writes the log to a temp name and renames it, so the log file appears only once it is complete.
function fakeChain(log: string): string {
  return `#!/bin/sh
for arg; do printf '%s\\n' "$arg"; done > '${log}.tmp' && mv '${log}.tmp' '${log}'
`;
}

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "github-webhook-test-"));
  mockBinDir = join(dataRoot, "bin");
  mkdirSync(mockBinDir);
  argvLog = join(dataRoot, "argv.txt");
  writeFileSync(join(mockBinDir, "mentiko"), fakeChain(argvLog));
  chmodSync(join(mockBinDir, "mentiko"), 0o755);
  mockRoot = dataRoot;
  routes = await import("@/app/api/webhooks/github/route");
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
  mockOrgRoot = dataRoot;
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function subscribeTo(chainId: string): void {
  jest.mocked(loadWebhooks).mockResolvedValue([
    { id: "hook-1", chainId, enabled: true, secret: SECRET, eventFilter: {} } as never,
  ]);
}

function pushReq(): NextRequest {
  const body = JSON.stringify({
    ref: "refs/heads/main",
    repository: { name: "repo", full_name: "owner/repo" },
    pusher: { name: "someone" },
    commits: [],
  });
  const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return new Request("http://localhost/api/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": signature,
    },
    body,
  }) as unknown as NextRequest;
}

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the chain run");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function recordedArgv(): string[] {
  return readFileSync(argvLog, "utf8").split("\n").filter((line) => line !== "");
}

describe("POST /api/webhooks/github", () => {
  it("runs the chain binary with run and the chain path", async () => {
    subscribeTo("deploy-chain");

    const res = await routes.POST(pushReq());

    expect(res.status).toBe(200);
    await waitFor(() => existsSync(argvLog));
    expect(recordedArgv()).toEqual([
      "run",
      join(dataRoot, "ns-test", "default", "chains", "deploy-chain", "chain.json"),
    ]);
  });

  it("runs a stored chain id containing a dot", async () => {
    subscribeTo("release.v1");
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const res = await routes.POST(pushReq());

      expect(res.status).toBe(200);
      await waitFor(() => existsSync(argvLog) || errorSpy.mock.calls.length > 0);
      expect(existsSync(argvLog)).toBe(true);
      expect(recordedArgv()).toEqual([
        "run",
        join(dataRoot, "ns-test", "default", "chains", "release.v1", "chain.json"),
      ]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("passes the chain path as one argument, even when it holds quotes, spaces and shell syntax", async () => {
    const marker = join(dataRoot, "shell-ran-here");
    mockOrgRoot = join(dataRoot, `data "dir" it's $(touch ${marker})`);
    subscribeTo("deploy-chain");

    await routes.POST(pushReq());

    await waitFor(() => existsSync(argvLog));
    expect(existsSync(marker)).toBe(false);
    expect(recordedArgv()).toEqual([
      "run",
      join(mockOrgRoot, "ns-test", "default", "chains", "deploy-chain", "chain.json"),
    ]);
  });

  it("does not run a chain whose id is not a safe id", async () => {
    const marker = join(dataRoot, "shell-ran-here");
    subscribeTo(`$(touch ${marker})`);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await routes.POST(pushReq());
      await waitFor(() => errorSpy.mock.calls.length > 0 || existsSync(argvLog));
    } finally {
      errorSpy.mockRestore();
    }

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(argvLog)).toBe(false);
  });
});
