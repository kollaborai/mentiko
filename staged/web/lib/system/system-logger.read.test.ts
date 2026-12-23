import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let mockLogRoot = "";

describe("readLogs limits", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "system-logger-read-"));
    mockLogRoot = root;
    jest.resetModules();
    jest.doMock("../config", () => ({
      orgPath: (_namespaceId: string, _orgId: string, ...segments: string[]) => path.join(mockLogRoot, ...segments),
    }));
  });

  afterEach(() => {
    jest.dontMock("../config");
    jest.resetModules();
    rmSync(root, { recursive: true, force: true });
  });

  it("returns no entries for zero or negative limits", async () => {
    const { readLogs, writeLog } = await import("./system-logger");
    writeLog("test", "default", "info", "test", "one");
    writeLog("test", "default", "info", "test", "two");

    expect(readLogs("test", "default", 0)).toEqual([]);
    expect(readLogs("test", "default", -1)).toEqual([]);
    expect(readLogs("test", "default", Number.NaN)).toEqual([]);
  });
});
