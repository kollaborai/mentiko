#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_ROOT = path.join(ROOT, "web");
const SCENARIO = "automatic-pause-header";
const scenarioFilter = process.env.TASK_PAUSE_PROOF_SCENARIOS;
const requestedScenarios = scenarioFilter?.split(",").map((value) => value.trim()).filter(Boolean);

if (requestedScenarios?.length && !requestedScenarios.includes(SCENARIO)) {
  process.stdout.write(`Skipped ${SCENARIO}; TASK_PAUSE_PROOF_SCENARIOS selected another scenario.\n`);
  process.exit(0);
}

const requireFromWeb = createRequire(path.join(WEB_ROOT, "package.json"));
const { chromium } = requireFromWeb("@playwright/test");
const taskId = "AUTO-PAUSE-PROOF";
const taskTitle = "Resume dispatch recovery";
const pauseReason = "Resume dispatch timed out";
const taskRecord = {
  id: taskId,
  title: taskTitle,
  description: "A running task whose accepted resume could not be dispatched.",
  status: "in_progress",
  priority: 2,
  issue_type: "task",
  owner: "",
  assignee: "",
  created_at: "2026-12-10T00:00:00.000Z",
  created_by: "proof",
  updated_at: "2026-12-10T00:00:00.000Z",
  labels: [],
  dependency_count: 0,
  dependent_count: 0,
  comment_count: 0,
  workspace_auto_run_default: false,
  metadata: JSON.stringify({
    chain_id: "resume-proof-chain",
    chain_name: "Resume proof chain",
    auto_run: true,
    auto_run_retries: 0,
    auto_run_paused: true,
    auto_run_paused_reason: pauseReason,
    resume_last_error: pauseReason,
    last_run_id: "resume-proof-run",
    last_run_status: "executing",
  }),
};

function getAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a local port for the proof app."));
        return;
      }
      const { port } = address;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(child, url, logLines) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The web app exited before it was ready.\n${logLines.slice(-30).join("\n")}`);
    }
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The web app did not become ready.\n${logLines.slice(-30).join("\n")}`);
}

async function mockApi(route) {
  const { pathname } = new URL(route.request().url());
  const json = (value) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(value),
  });

  if (pathname === "/api/auth/get-session") {
    return json({
      session: {
        id: "resume-proof-session",
        userId: "resume-proof-user",
        token: "resume-proof-token",
        expiresAt: "2027-12-10T00:00:00.000Z",
      },
      user: {
        id: "resume-proof-user",
        name: "Resume proof",
        email: "resume-proof@example.test",
      },
    });
  }
  if (pathname === "/api/workspaces") return json({ data: { workspaces: [] } });
  if (pathname === "/api/tasks") return json({ data: { issues: [taskRecord] } });
  if (pathname === "/api/tasks/epics") return json({ data: { epics: [] } });
  if (pathname === "/api/tasks/graph") {
    return json({ data: { deps: [], nodes: [{ id: taskId }] } });
  }
  if (pathname === "/api/operations/timeline") {
    return json({ data: { view: null } });
  }
  if (pathname === `/api/tasks/${taskId}`) return json({ data: { issue: taskRecord } });
  if (pathname === `/api/tasks/${taskId}/deps`) {
    return json({ data: { deps: [], children: [] } });
  }
  if (pathname === `/api/tasks/${taskId}/comments`) return json({ data: { comments: [] } });
  return json({ data: {} });
}

const outputDir = path.resolve(process.argv[2] || path.join(tmpdir(), "task-auto-pause-header-proof"));
await mkdir(outputDir, { recursive: true });

let child;
let browser;
let page;
let runtimeRoot;
const pageErrors = [];
const logLines = [];
try {
  let baseUrl = process.env.TASK_PAUSE_PROOF_BASE_URL;
  if (!baseUrl) {
    const nextCli = path.join(WEB_ROOT, "node_modules", "next", "dist", "bin", "next");
    const port = await getAvailablePort();
    runtimeRoot = await mkdtemp(path.join(tmpdir(), "mentiko-task-pause-proof-"));
    await mkdir(path.join(runtimeRoot, "data"), { recursive: true });
    baseUrl = `http://127.0.0.1:${port}`;
    const hasBuild = existsSync(path.join(WEB_ROOT, ".next", "BUILD_ID"));
    const serverMode = process.env.TASK_PAUSE_PROOF_SERVER_MODE || (hasBuild ? "start" : "dev");
    child = spawn(process.execPath, [nextCli, serverMode, "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: WEB_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        MENTIKO_GLOBAL_ROOT: runtimeRoot,
        DATABASE_URL: `file:${path.join(runtimeRoot, "data", "auth.db")}`,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => logLines.push(...chunk.split(/\r?\n/).filter(Boolean)));
    }
    await waitForServer(child, baseUrl, logLines);
  }

  browser = await chromium.launch({
    headless: true,
    ...(process.env.TASK_PAUSE_PROOF_CHROMIUM_PATH
      ? { executablePath: process.env.TASK_PAUSE_PROOF_CHROMIUM_PATH }
      : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  await context.addInitScript(() => {
    localStorage.setItem("mentiko-onboarding-dismissed:anonymous", "true");
    localStorage.setItem("mentiko-onboarding-dismissed:resume-proof-user", "true");
  });
  await context.addCookies([{
    name: "better-auth.session_token",
    value: "resume-proof-token",
    url: baseUrl,
    httpOnly: true,
    sameSite: "Lax",
  }]);
  page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/api/**", mockApi);
  await page.goto(`${baseUrl}/tasks?task=${encodeURIComponent(taskId)}`, {
    waitUntil: "domcontentloaded",
    timeout: 180_000,
  });
  await page.getByRole("heading", { name: taskTitle }).waitFor({ state: "visible", timeout: 180_000 });

  const systemPause = page.getByTitle("auto-run paused automatically by the system");
  const reason = page.getByText(pauseReason, { exact: true });
  await systemPause.waitFor({ state: "visible", timeout: 15_000 });
  await reason.waitFor({ state: "visible", timeout: 15_000 });
  assert.equal(await page.getByTitle("paused by user").count(), 0, "the system pause must not be labeled as a user pause");

  const screenshotPath = path.join(outputDir, `${SCENARIO}.png`);
  const taskHeader = page.locator(".px-3.pt-2.shrink-0").filter({ has: systemPause });
  await taskHeader.screenshot({ path: screenshotPath, animations: "disabled" });
  process.stdout.write(`PASS ${SCENARIO}: automatic pause and resume reason visible; screenshot saved.\n`);
} catch (error) {
  if (page) {
    const pageText = await page.locator("body").innerText().catch(() => "<page text unavailable>");
    process.stderr.write(`Browser page text: ${pageText.slice(0, 2000)}\n`);
    process.stderr.write(`Browser page errors: ${pageErrors.join(" | ") || "none"}\n`);
    await page.screenshot({
      path: path.join(outputDir, `${SCENARIO}-failure.png`),
      animations: "disabled",
    }).catch(() => {});
  }
  if (logLines.length) process.stderr.write(`Web server log: ${logLines.slice(-30).join("\n")}\n`);
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true });
}
