/**
 * Regression tests for the search route: the workspace path went into a `cd "..." && grep ...` shell
 * string. grep now runs with an argument vector and is stopped at the result cap.
 *
 * Runs the real handler with the real grep on temp folders. Auth and path validation are mocked.
 *
 * @jest-environment node
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/system/path-validation", () => ({
  // Accept the requested workspace as given; containment is not what this test covers.
  resolveAndValidate: (rawPath: string) => rawPath,
  getAllowedRoots: jest.fn().mockResolvedValue([]),
}));

type Routes = typeof import("@/app/api/fs/search/route");

let routes: Routes;
let dataRoot: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "fs-search-test-"));
  routes = await import("@/app/api/fs/search/route");
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function searchReq(workspace: string, query: string, regex = false): NextRequest {
  const url = new URL("http://localhost/api/fs/search");
  url.searchParams.set("workspace", workspace);
  url.searchParams.set("query", query);
  if (regex) url.searchParams.set("regex", "true");
  // The route only reads nextUrl; the setup file's Request mock has no nextUrl.
  return { nextUrl: url } as unknown as NextRequest;
}

function workspace(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

describe("GET /api/fs/search", () => {
  it("searches a workspace whose path holds shell syntax, and runs none of it", async () => {
    const marker = join(dataRoot, "shell-ran-here");
    const ws = workspace(join(dataRoot, `ws it's "q" $(touch ${marker})`));
    writeFileSync(join(ws, "a.txt"), "needle in a haystack\n");

    const res = await routes.GET(searchReq(ws, "needle"));

    expect(existsSync(marker)).toBe(false);
    const { data } = await res.json();
    expect(data.results).toEqual([
      expect.objectContaining({ path: "./a.txt", name: "a.txt", line: 1, text: "needle in a haystack" }),
    ]);
  });

  it("returns matches with ./ relative paths and skips excluded folders and binary types", async () => {
    const ws = workspace(join(dataRoot, "plain"));
    mkdirSync(join(ws, "src"));
    mkdirSync(join(ws, "node_modules"));
    writeFileSync(join(ws, "src", "app.ts"), "const x = 1;\nneedle here\n");
    writeFileSync(join(ws, "node_modules", "dep.js"), "needle\n");
    writeFileSync(join(ws, "logo.png"), "needle\n");

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toEqual([
      expect.objectContaining({ path: "./src/app.ts", name: "app.ts", line: 2, text: "needle here" }),
    ]);
  });

  it("returns an empty list when nothing matches", async () => {
    const ws = workspace(join(dataRoot, "empty"));
    writeFileSync(join(ws, "a.txt"), "nothing here\n");

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toEqual([]);
  });

  it("searches regex metacharacters literally when regex mode is off", async () => {
    const ws = workspace(join(dataRoot, "punctuation"));
    const query = "needle (";
    writeFileSync(join(ws, "punctuation.txt"), `${query}\n`);

    const res = await routes.GET(searchReq(ws, query));

    const { data } = await res.json();
    expect(data.results).toEqual([
      expect.objectContaining({ path: "./punctuation.txt", name: "punctuation.txt", line: 1, text: query }),
    ]);
  });

  it("caps results at 500 and still returns them when the matching output is over 10 MB", async () => {
    const ws = workspace(join(dataRoot, "big"));
    const line = `needle ${"x".repeat(25_000)}`;
    writeFileSync(join(ws, "big.txt"), `${Array.from({ length: 600 }, () => line).join("\n")}\n`);

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toHaveLength(500);
    expect(data.results[0]).toMatchObject({ path: "./big.txt", line: 1 });
  });

  it("returns a single match line over 1 MB", async () => {
    const ws = workspace(join(dataRoot, "minified"));
    const line = `needle${"x".repeat(3 * 1024 * 1024)}`;
    writeFileSync(join(ws, "bundle.min.js"), `${line}\n`);

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toHaveLength(1);
    expect(data.results[0]).toMatchObject({ path: "./bundle.min.js", line: 1 });
    const preview = `${line.slice(0, 1024 * 1024 - "./bundle.min.js:1:".length)}…`;
    expect(data.results[0]?.text.length).toBe(preview.length);
    expect(data.results[0]?.text).toBe(preview);
  });

  it("keeps a late match visible in a long line preview", async () => {
    const ws = workspace(join(dataRoot, "late-match"));
    const line = `${"x".repeat(1024 * 1024 + 64)}needle`;
    writeFileSync(join(ws, "large.txt"), `${line}\n`);

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toHaveLength(1);
    expect(data.results[0]?.text).toContain("needle");
  });

  it("keeps a late regex match visible in a long line preview", async () => {
    const ws = workspace(join(dataRoot, "regex-late-match"));
    const line = `${"x".repeat(1024 * 1024 + 64)}needle`;
    writeFileSync(join(ws, "large.txt"), `${line}\n`);

    const res = await routes.GET(searchReq(ws, "needle$", true));

    const { data } = await res.json();
    expect(data.results).toHaveLength(1);
    expect(data.results[0]?.text).toContain("needle");
  });

  it("does not count the file name as a visible match in a long line preview", async () => {
    const ws = workspace(join(dataRoot, "late-match-in-path"));
    const line = `${"x".repeat(1024 * 1024 + 64)}needle`;
    writeFileSync(join(ws, "needle-large.txt"), `${line}\n`);

    const res = await routes.GET(searchReq(ws, "needle"));

    const { data } = await res.json();
    expect(data.results).toHaveLength(1);
    expect(data.results[0]?.text).toContain("needle");
  });
});
