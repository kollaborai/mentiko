/** @jest-environment node */

import * as fs from "fs";
import { dispatchScheduleTarget } from "./schedule-dispatcher";
import { scanFileTriggerDirectory } from "./schedule-file-triggers";
import { startScheduler, stopScheduler } from "./scheduler-service";
import type { Schedule } from "../types";

jest.mock("fs", () => {
  const actual = jest.requireActual<typeof import("fs")>("fs");
  return {
    ...actual,
    existsSync: jest.fn(),
    readFileSync: jest.fn(),
    writeFileSync: jest.fn(),
    mkdirSync: jest.fn(),
  };
});

jest.mock("./schedule-file-triggers", () => {
  const actual = jest.requireActual("./schedule-file-triggers");
  return { ...actual, scanFileTriggerDirectory: jest.fn() };
});

jest.mock("./schedule-dispatcher", () => ({ dispatchScheduleTarget: jest.fn() }));
jest.mock("../auth/session-token", () => ({ mintSessionToken: jest.fn() }));
jest.mock("../system/system-logger", () => ({ writeLog: jest.fn() }));

const schedule: Schedule = {
  id: "modified-only",
  name: "Modified only",
  chainId: "modified-only",
  chainName: "Modified only",
  cron: "",
  timezone: "UTC",
  enabled: true,
  status: "enabled",
  retryCount: 0,
  runCount: 0,
  lastRun: null,
  nextRun: null,
  trigger: {
    type: "file",
    directory: "/drop",
    glob: "*.csv",
    events: ["modified"],
    stableForMs: 0,
  },
  target: { type: "chain_run", chainId: "modified-only" },
};

const existsSyncMock = fs.existsSync as jest.Mock;
const readFileSyncMock = fs.readFileSync as jest.Mock;
const writeFileSyncMock = fs.writeFileSync as jest.Mock;
const mkdirSyncMock = fs.mkdirSync as jest.Mock;
const scanFileTriggerDirectoryMock = scanFileTriggerDirectory as jest.Mock;
const dispatchScheduleTargetMock = dispatchScheduleTarget as jest.Mock;

describe("scheduler file-trigger persistence", () => {
  let persistedState: string | null;
  let scanCount: number;

  beforeEach(() => {
    stopScheduler();
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    jest.clearAllMocks();
    persistedState = null;
    scanCount = 0;

    existsSyncMock.mockImplementation((file: string) => {
      if (file.endsWith("schedules.json")) return true;
      if (file.endsWith("file-trigger-state.json")) return persistedState !== null;
      return false;
    });
    readFileSyncMock.mockImplementation((file: string) => {
      if (file.endsWith("schedules.json")) return JSON.stringify([schedule]);
      if (file.endsWith("file-trigger-state.json")) return persistedState ?? "{}";
      throw new Error(`Unexpected read: ${file}`);
    });
    writeFileSyncMock.mockImplementation((file: string, contents: string) => {
      if (file.endsWith("file-trigger-state.json")) persistedState = contents;
    });
    mkdirSyncMock.mockImplementation(() => undefined);
    scanFileTriggerDirectoryMock.mockImplementation(() => {
      scanCount += 1;
      return [
        {
          path: "/drop/orders.csv",
          mtimeMs: scanCount === 1 ? 100 : 101,
          size: scanCount === 1 ? 2 : 3,
        },
      ];
    });
    dispatchScheduleTargetMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    stopScheduler();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("persists filtered creations so the next modification dispatches", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});

    startScheduler();

    expect(persistedState).not.toBeNull();
    expect(
      JSON.parse(persistedState ?? "{}")[schedule.id]["/drop/orders.csv"].lastProcessedSignature,
    ).toBe("100:2");

    await jest.advanceTimersByTimeAsync(60_000);

    expect(dispatchScheduleTargetMock).toHaveBeenCalledTimes(1);
    expect(dispatchScheduleTargetMock.mock.calls[0][0].payload.file.path).toBe("/drop/orders.csv");

    log.mockRestore();
  });
});
