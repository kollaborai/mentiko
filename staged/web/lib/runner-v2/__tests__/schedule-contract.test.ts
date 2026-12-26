import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateNextRunSeconds, decodeEmbeddedSchedule, getScheduleState, setScheduleState } from "@/lib/runner-v2/schedule-contract";
import { runScheduleContractCli } from "@/lib/runner-v2/schedule-contract-cli";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mentiko-schedule-contract-"));
  const chainDir = join(root, "chains");
  const schedulesDir = join(root, "schedules");
  const chainPath = join(chainDir, "daily", "chain.json");
  mkdirSync(join(chainDir, "daily"), { recursive: true });
  mkdirSync(schedulesDir, { recursive: true });
  writeFileSync(chainPath, JSON.stringify({ name: "Daily Review", config: { schedule: { cron: "0 9 * * *", timezone: "UTC" } } }));
  return { root, chainDir, schedulesDir, chainPath };
}

describe("typed embedded schedule contract", () => {
  it("separates raw chain decoding from normalized schedule fields", () => {
    const { chainDir, chainPath } = fixture();
    expect(decodeEmbeddedSchedule(chainPath, chainDir)).toMatchObject({
      chainName: "Daily Review", scheduleId: "daily_chain.json", cron: "0 9 * * *", timezone: "UTC",
    });
    writeFileSync(chainPath, JSON.stringify({ name: "Broken", config: { schedule: { timezone: "UTC" } } }));
    expect(() => decodeEmbeddedSchedule(chainPath, chainDir)).toThrow("schedule.cron must be a non-empty string");
  });

  it("rejects chain and state symlink escapes before decoding or mutation", () => {
    const { root, chainDir, schedulesDir, chainPath } = fixture();
    const outside = join(root, "outside.json");
    writeFileSync(outside, readFileSync(chainPath));
    expect(() => decodeEmbeddedSchedule(outside, chainDir)).toThrow("escapes configured chains directory");
    const linkedChain = join(chainDir, "linked.json");
    symlinkSync(outside, linkedChain);
    expect(() => decodeEmbeddedSchedule(linkedChain, chainDir)).toThrow("non-symlink regular file");
    const linkedStateTarget = join(root, "state-target.json");
    writeFileSync(linkedStateTarget, "{}");
    symlinkSync(linkedStateTarget, join(schedulesDir, "state.json"));
    expect(() => getScheduleState(schedulesDir, "daily_chain.json")).toThrow("non-symlink regular file");
  });

  it("atomically retains normalized state entries across updates", () => {
    const { schedulesDir } = fixture();
    setScheduleState(schedulesDir, "daily_chain.json", 100);
    setScheduleState(schedulesDir, "other_chain.json", 200);
    expect(JSON.parse(readFileSync(join(schedulesDir, "state.json"), "utf8"))).toEqual({ "daily_chain.json": 100, "other_chain.json": 200 });
  });

  it("keeps CLI scalar fields and state mutation aligned with the typed contract", () => {
    const { chainDir, schedulesDir, chainPath } = fixture();
    const cron: string[] = [];
    const state: string[] = [];
    runScheduleContractCli(["field", "--chain-path", chainPath, "--chain-dir", chainDir, "--field", "cron"], (line) => cron.push(line));
    runScheduleContractCli(["state-set", "--schedules-dir", schedulesDir, "--schedule-id", "daily_chain.json", "--timestamp", "42"]);
    runScheduleContractCli(["state-get", "--schedules-dir", schedulesDir, "--schedule-id", "daily_chain.json"], (line) => state.push(line));
    expect(cron).toEqual(["0 9 * * *"]);
    expect(state).toEqual(["42"]);
  });

  it("checks embedded schedule due times in their configured timezone", () => {
    const { chainDir, schedulesDir, chainPath } = fixture();
    writeFileSync(chainPath, JSON.stringify({ name: "Daily Review", config: { schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" } } }));
    const contract = join(process.cwd(), "..", "lib", "runner-schedule-contract.js");
    const run = (...args: string[]) => execFileSync(process.execPath, [contract, ...args], {
      encoding: "utf8",
      env: { ...process.env, TZ: "UTC" },
    }).trim();
    expect(calculateNextRunSeconds("0 9 * * *", Date.parse("2026-12-16T17:00:00Z") / 1000, "America/Los_Angeles"))
      .toBe(Date.parse("2026-12-17T17:00:00Z") / 1000);
    run("state-init", "--schedules-dir", schedulesDir);
    run("state-set", "--schedules-dir", schedulesDir, "--schedule-id", "daily_chain.json", "--timestamp", "1797440400");
    expect(run("due", "--chain-path", chainPath, "--chain-dir", chainDir, "--schedules-dir", schedulesDir, "--now", "1797519600")).toBe("false");
  });

  it("keeps the daily local run time across the spring DST transition", () => {
    const { chainDir, schedulesDir, chainPath } = fixture();
    writeFileSync(chainPath, JSON.stringify({ name: "Daily Review", config: { schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" } } }));
    const contract = join(process.cwd(), "..", "lib", "runner-schedule-contract.js");
    const run = (...args: string[]) => execFileSync(process.execPath, [contract, ...args], {
      encoding: "utf8",
      env: { ...process.env, TZ: "UTC" },
    }).trim();
    run("state-init", "--schedules-dir", schedulesDir);
    run("state-set", "--schedules-dir", schedulesDir, "--schedule-id", "daily_chain.json", "--timestamp", "1772902800");
    expect(run("due", "--chain-path", chainPath, "--chain-dir", chainDir, "--schedules-dir", schedulesDir, "--now", "1772985540")).toBe("false");
  });
});
