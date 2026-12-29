import { readFileSync } from "node:fs";

describe("schedule PATCH validation", () => {
  it("validates a submitted trigger even when no cron, timezone, or target changes", () => {
    const source = readFileSync("app/api/schedules/route.ts", "utf8");
    const validation = source.match(
      /if \(([^)]*)\) \{\s*const validation = validateSchedule\(\{([\s\S]*?)\n\s*\}\);/,
    );

    expect(validation).not.toBeNull();
    expect(validation?.[1]).toContain("trigger !== undefined");
    expect(validation?.[2]).toContain("trigger !== undefined ? trigger : existing.trigger");
  });
});
