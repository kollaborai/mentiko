/**
 * Regression test for grep spawn failures in the filesystem search route.
 *
 * @jest-environment node
 */
import { EventEmitter } from "events";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn().mockResolvedValue(true) }));
jest.mock("@/lib/system/path-validation", () => ({
  resolveAndValidate: (rawPath: string) => rawPath,
  getAllowedRoots: jest.fn().mockResolvedValue([]),
}));

it("logs a failed grep spawn instead of silently returning no matches", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "missing-grep-"));
  writeFileSync(join(workspace, "match.txt"), "needle here\n");
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: jest.Mock };
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: jest.fn() });
  const spawnMock = jest.fn(() => {
    process.nextTick(() => child.emit("error", new Error("spawn grep ENOENT")));
    return child as unknown as ReturnType<typeof import("child_process").spawn>;
  });
  jest.doMock("child_process", () => ({
    ...jest.requireActual<typeof import("child_process")>("child_process"),
    spawn: spawnMock,
  }));

  try {
    const routes = await import("@/app/api/fs/search/route");
    const url = new URL("http://localhost/api/fs/search");
    url.searchParams.set("workspace", workspace);
    url.searchParams.set("query", "needle");
    const response = await routes.GET({ nextUrl: url } as unknown as NextRequest);

    expect(spawnMock).toHaveBeenCalledWith("grep", expect.any(Array), expect.any(Object));
    expect(response.status).toBe(200);
    expect((await response.json()).data.results).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
  } finally {
    jest.dontMock("child_process");
    errorSpy.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  }
});
