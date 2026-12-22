/** @jest-environment node */

import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const repoRoot = resolve(process.cwd(), "..");
const webRoot = process.cwd();
const scratchHome = "/home/almazan/pr-chain/mentiko/work/scratch-home";
const secrets = {
  development: "separate-process-development-secret",
  production: "separate-process-production-secret",
  mismatch: "separate-process-mismatched-secret",
};

type EnvCase = { name: string; cliNodeEnv?: string; verifierNodeEnv: "development" | "production" };

async function runCliAndCaptureToken(
  server: Server,
  root: string,
  envCase: EnvCase,
): Promise<string> {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test web server is not listening");
  // The child process must be able to omit NODE_ENV for the unset case.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: scratchHome,
    MENTIKO_CODE_ROOT: root,
    MENTIKO_GLOBAL_ROOT: join(root, "state"),
    MENTIKO_PROJECT_DIR: join(root, "workspace"),
    MENTIKO_WEB_URL: `http://127.0.0.1:${address.port}`,
    MENTIKO_CAP_DISABLED: "1",
  };
  if (envCase.cliNodeEnv !== undefined) env.NODE_ENV = envCase.cliNodeEnv;
  const result = await new Promise<{ code: number | null; stderr: string }>((resolveResult, rejectResult) => {
    const child = spawn("bash", [join(repoRoot, "bin/mentiko"), "run", join(root, "chain.json")], { cwd: repoRoot, env: env as NodeJS.ProcessEnv });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", rejectResult);
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolveResult({ code, stderr });
    });
  });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("rejected the CLI session token (HTTP 401)");
  const tokenFile = join(root, `token-${envCase.name}`);
  // The test server writes each bearer token to the current case file.
  const token = readFileSync(tokenFile, "utf8").trim();
  expect(token.split(".")).toHaveLength(3);
  return token;
}

function verifyInServerProcess(
  root: string,
  token: string,
  nodeEnv: EnvCase["verifierNodeEnv"],
  expected: "accept" | "reject",
  secretOverride?: string,
): void {
  const result = spawnSync(join(webRoot, "node_modules/.bin/tsx"), [join(root, "verify-token.ts"), token], {
    cwd: webRoot,
    env: {
      PATH: process.env.PATH,
      HOME: scratchHome,
      NODE_ENV: nodeEnv,
      EXPECT_REJECT: expected === "reject" ? "1" : "0",
      ...(secretOverride ? { TEST_SECRET_OVERRIDE: secretOverride } : {}),
      MENTIKO_CODE_ROOT: root,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  if (result.status !== 0) throw new Error(result.stderr);
  expect(result.status).toBe(0);
}

describe("CLI run tokens across real process boundaries", () => {
  let root: string;
  let server: Server;
  let nextTokenPath: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "mentiko-cli-session-process-"));
    for (const dir of ["bin", "lib", "web/node_modules"]) mkdirSync(join(root, dir), { recursive: true });
    rmSync(join(root, "bin"), { recursive: true, force: true });
    rmSync(join(root, "lib"), { recursive: true, force: true });
    rmSync(join(root, "web/node_modules"), { recursive: true, force: true });
    symlinkSync(join(repoRoot, "bin"), join(root, "bin"));
    symlinkSync(join(repoRoot, "lib"), join(root, "lib"));
    symlinkSync(join(webRoot, "node_modules"), join(root, "web/node_modules"));
    mkdirSync(join(root, "workspace"), { recursive: true });
    writeFileSync(join(root, "web/.env.development.local"), `BETTER_AUTH_SECRET=${secrets.development}\n`);
    writeFileSync(join(root, "web/.env.production.local"), `BETTER_AUTH_SECRET=${secrets.production}\n`);
    writeFileSync(join(root, "verify-token.ts"), [
      `import { loadEnvConfig } from ${JSON.stringify(require.resolve("@next/env"))};`,
      `import { verifySessionToken } from ${JSON.stringify(join(webRoot, "lib/auth/session-token"))};`,
      `loadEnvConfig(${JSON.stringify(join(root, "web"))}, process.env.NODE_ENV !== "production", { info() {}, warn() {}, error() {} });`,
      `if (process.env.TEST_SECRET_OVERRIDE) process.env.BETTER_AUTH_SECRET = process.env.TEST_SECRET_OVERRIDE;`,
      `async function main() {`,
      `  try { await verifySessionToken(process.argv[2]); if (process.env.EXPECT_REJECT === "1") process.exitCode = 2; }`,
      `  catch (error) { if (process.env.EXPECT_REJECT !== "1") { console.error(error); process.exitCode = 1; } }`,
      `}`,
      `void main();`,
    ].join("\n"));
    writeFileSync(join(root, "chain.json"), JSON.stringify({
      id: "process-token-proof",
      name: "Process token proof",
      config: { workspace: { type: "local" } },
      agents: [{ id: "first", name: "First", triggers: ["manual-start"], emits: "first-done", prompt: "unused" }],
    }));

    nextTokenPath = "";
    server = createServer((req, res) => {
      const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
      writeFileSync(nextTokenPath, token);
      res.writeHead(401).end("invalid for the CLI gate; verification runs in the test process");
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test web server failed to bind");
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(root, { recursive: true, force: true });
  });

  it("uses the matching development secret and rejects a mismatched secret with real jose", async () => {
    nextTokenPath = join(root, "token-development");
    const token = await runCliAndCaptureToken(server, root, {
      name: "development", cliNodeEnv: "development", verifierNodeEnv: "development",
    });
    verifyInServerProcess(root, token, "development", "accept");
    verifyInServerProcess(root, token, "development", "reject", secrets.mismatch);
  });

  it("uses the production env file when NODE_ENV is production or unset", async () => {
    for (const testCase of [
      { name: "production", cliNodeEnv: "production" },
      { name: "production-unset", cliNodeEnv: undefined },
    ]) {
      if (testCase.name === "production-unset") rmSync(join(root, "web/.env.development.local"));
      nextTokenPath = join(root, `token-${testCase.name}`);
      const token = await runCliAndCaptureToken(server, root, {
        name: testCase.name,
        cliNodeEnv: testCase.cliNodeEnv,
        verifierNodeEnv: "production",
      });
      verifyInServerProcess(root, token, "production", "accept");
    }
  });
});
