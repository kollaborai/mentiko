import { defaultPrefs, isInQuietHours } from "./notification-prefs";

const originalTimeZone = process.env.TZ;

describe("notification quiet hours", () => {
  beforeEach(() => {
    process.env.TZ = "UTC";
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-01-15T10:00:00.000Z"));
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalTimeZone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTimeZone;
    }
  });

  it("checks the current time in the saved timezone", () => {
    const prefs = defaultPrefs("user-1");
    prefs.quietHours = {
      enabled: true,
      start: "02:59",
      end: "03:01",
      timezone: "America/Phoenix",
    };

    expect(isInQuietHours(prefs)).toBe(true);
  });
});
