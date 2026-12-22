import { checkScheduleConflicts } from "./schedule-utils";
import { Schedule } from "../types";

function makeSchedule(id: string, cron: string): Schedule {
  return {
    id,
    name: id,
    chainId: `${id}-chain`,
    chainName: id,
    cron,
    timezone: "UTC",
    enabled: true,
    status: "enabled",
    retryCount: 0,
    lastRun: null,
    nextRun: null,
    runCount: 0,
  };
}

describe("checkScheduleConflicts", () => {
  it("finds shared executions for minute step schedules", () => {
    const conflicts = checkScheduleConflicts([
      makeSchedule("every-15-minutes", "*/15 * * * *"),
      makeSchedule("every-30-minutes", "*/30 * * * *"),
    ]);

    expect(conflicts).toHaveLength(2);
    expect(conflicts[0].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
    expect(conflicts[1].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
  });

  it("finds shared executions in comma-separated minute fields", () => {
    const conflicts = checkScheduleConflicts([
      makeSchedule("selected-minutes", "0,30 * * * *"),
      makeSchedule("on-the-hour", "0 * * * *"),
    ]);

    expect(conflicts).toHaveLength(2);
    expect(conflicts[0].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
    expect(conflicts[1].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
  });

  it("finds shared executions in minute ranges", () => {
    const conflicts = checkScheduleConflicts([
      makeSchedule("minute-range", "5-10 * * * *"),
      makeSchedule("minute-five", "5 * * * *"),
    ]);

    expect(conflicts).toHaveLength(2);
    expect(conflicts[0].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
    expect(conflicts[1].conflictsWith[0].overlapWindow).toBe("within 0 minutes");
  });
});
