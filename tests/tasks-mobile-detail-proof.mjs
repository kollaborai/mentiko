#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(fileURLToPath(new URL("../web/package.json", import.meta.url)));
const { chromium } = require("@playwright/test");

const baseURL = process.env.TASK_DETAIL_PROOF_BASE_URL || "http://127.0.0.1:3200";
const outputDir = process.env.TASK_DETAIL_PROOF_OUTPUT_DIR || join(tmpdir(), "mentiko-browser-proofs");
const screenshotPath = join(outputDir, "task-detail-mobile-390.png");
const task = {
  id: "task-resume-proof",
  title: "Resume proof task with a header that wraps on narrow screens",
  description: "A staged task for the 390 px mobile detail proof.",
  status: "open",
  priority: 2,
  issue_type: "task",
  owner: "browser-proof",
  assignee: "browser-proof",
  created_at: "2026-01-01T00:00:00.000Z",
  created_by: "browser-proof",
  updated_at: "2026-01-01T00:00:00.000Z",
  labels: [],
  metadata: {},
  acceptance_criteria: "",
  design: "",
  notes: "",
};
const taskURL = `${baseURL}/tasks?task=${encodeURIComponent(task.id)}`;
const mockSession = {
  session: {
    id: "task-detail-proof-session",
    token: "task-detail-proof-token",
    userId: "task-detail-proof-user",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  user: {
    id: "task-detail-proof-user",
    email: "task-detail-proof@example.test",
    emailVerified: true,
    name: "Task detail browser proof",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false,
  },
};

function apiData(pathname) {
  if (pathname === "/api/workspaces") return { workspaces: [] };
  if (pathname === "/api/tasks") return { tasks: [task], issues: [task] };
  if (pathname === "/api/tasks/epics") return { epics: [] };
  if (pathname === "/api/tasks/graph") return { deps: [], nodes: [{ id: task.id }] };
  if (pathname === "/api/operations/timeline") return { view: null };
  if (pathname === `/api/tasks/${task.id}`) return { issue: task };
  if (pathname === `/api/tasks/${task.id}/deps`) return { children: [] };
  if (pathname === `/api/tasks/${task.id}/comments`) return { comments: [] };
  if (pathname === `/api/tasks/${task.id}/attachments`) return { attachments: [] };
  if (pathname === `/api/tasks/${task.id}/activity`) return { activities: [] };
  return {};
}

async function assertFullyVisible(locator, label, viewportWidth) {
  const bounds = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    let clipLeft = 0;
    let clipRight = window.innerWidth;

    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = window.getComputedStyle(ancestor);
      if (style.overflowX === "visible") continue;
      const ancestorRect = ancestor.getBoundingClientRect();
      clipLeft = Math.max(clipLeft, ancestorRect.left);
      clipRight = Math.min(clipRight, ancestorRect.right);
    }

    const textRange = document.createRange();
    textRange.selectNodeContents(element);
    const textRect = textRange.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      width: rect.width,
      textLeft: textRect.left,
      textRight: textRect.right,
      clipLeft,
      clipRight,
    };
  });

  assert.ok(bounds.width > 0, `${label} has no visible width`);
  assert.ok(bounds.left >= -1, `${label} starts left of the viewport (${bounds.left}px)`);
  assert.ok(bounds.right <= viewportWidth + 1, `${label} ends past the viewport (${bounds.right}px)`);
  assert.ok(bounds.textLeft >= bounds.clipLeft - 1, `${label} text is clipped at the left edge`);
  assert.ok(bounds.textRight <= bounds.clipRight + 1, `${label} text is clipped at the right edge`);
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.TASK_DETAIL_PROOF_EXECUTABLE_PATH
    ? { executablePath: process.env.TASK_DETAIL_PROOF_EXECUTABLE_PATH }
    : {}),
});
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  await context.addCookies([{
    name: "better-auth.session_token",
    value: mockSession.session.token,
    url: baseURL,
    httpOnly: true,
    sameSite: "Lax",
  }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);

  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/api/auth/")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(pathname === "/api/auth/get-session" ? mockSession : {}),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: apiData(pathname) }),
    });
  });

  await page.goto(taskURL, {
    waitUntil: "domcontentloaded",
  });

  const taskId = page.getByRole("button", { name: task.id, exact: true });
  const detailHeader = taskId.locator("xpath=..");
  const backButton = detailHeader.getByRole("button", { name: "Back", exact: true });
  await backButton.waitFor({ state: "visible" });
  await taskId.waitFor({ state: "visible" });
  await assertFullyVisible(backButton, "Back control", 390);
  await assertFullyVisible(taskId, "Task ID", 390);

  const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(documentWidth <= 391, `page has horizontal overflow (${documentWidth}px at 390 px)`);

  await mkdir(outputDir, { recursive: true });
  await page.screenshot({ path: screenshotPath, animations: "disabled" });
  await context.close();
  process.stdout.write(`390 px task detail proof: PASS; screenshot saved as ${basename(screenshotPath)}\n`);
} finally {
  await browser.close();
}
