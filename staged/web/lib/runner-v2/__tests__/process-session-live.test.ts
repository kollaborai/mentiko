import { spawn } from "node:child_process";
import { once } from "node:events";
import { processSessionIsQuiescent } from "@/lib/runner-v2/process-session";

it("detects a real detached process session until it exits", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    expect(child.pid).toBeDefined();
    expect(processSessionIsQuiescent(child.pid!)).toBe(false);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  expect(processSessionIsQuiescent(child.pid!)).toBe(true);
});
