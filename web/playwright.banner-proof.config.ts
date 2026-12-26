import { cpSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const sourceProject = __dirname;
const proofRoot = mkdtempSync(join(tmpdir(), "mentiko-banner-proof-"));
const proofProject = join(proofRoot, "web");
const dataRoot = join(proofRoot, "runtime");
const baseURL = "http://127.0.0.1:3100";
process.env.E2E_GLOBAL_ROOT = dataRoot;
process.env.MENTIKO_E2E_API_SIGNUP = "true";
const excludedDirectories = new Set([
  ".git",
  ".next",
  ".turbo",
  "coverage",
  "node_modules",
  "playwright-report",
  "test-results",
]);

cpSync(sourceProject, proofProject, {
  recursive: true,
  filter: (source) => {
    const pathFromProject = relative(sourceProject, source);
    if (!pathFromProject) return true;
    const parts = pathFromProject.split(sep);
    return !parts.some((part) => excludedDirectories.has(part) || part.startsWith(".env"));
  },
});
symlinkSync(join(sourceProject, "node_modules"), join(proofProject, "node_modules"), "dir");

export default defineConfig({
  testDir: "./e2e/tests",
  testMatch: "operations-timeline.spec.ts",
  grep: /failed quality gate follow-up banner is legible in the light theme/,
  fullyParallel: false,
  reporter: "line",
  outputDir: join(proofRoot, "playwright-results"),
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: "npm run dev:next -- --webpack --hostname 127.0.0.1 --port 3100",
    cwd: proofProject,
    url: `${baseURL}/api/auth/get-session`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      BETTER_AUTH_URL: baseURL,
      DATABASE_URL: `file:${join(dataRoot, "data", "auth.db")}`,
      E2E_GLOBAL_ROOT: dataRoot,
      MENTIKO_GLOBAL_ROOT: dataRoot,
      MENTIKO_DISABLE_PUBLIC_SIGNUP: "false",
      PORT: "3100",
    },
  },
});
