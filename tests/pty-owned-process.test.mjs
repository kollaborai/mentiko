import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("PTY spawn returns the actual OS session leader, including at first allocation", async () => {
  const root = mkdtempSync("/tmp/mentiko-owned-pty-");
  const socket = join(root, "daemon.sock");
  const daemon = spawn(process.execPath, [fileURLToPath(new URL("../lib/pty-manager.mjs", import.meta.url)), "daemon"], {
    env: { PATH: process.env.PATH, HOME: root, __PTY_DAEMON_CHILD: "1", PTY_MANAGER_DIR: root, PTY_SOCKET_PATH: socket },
    stdio: "ignore",
  });
  const exited = once(daemon, "exit");
  const command = (request) => new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    let data = "";
    connection.setTimeout(5000, () => connection.destroy(new Error("daemon timeout")));
    connection.on("error", reject);
    connection.on("connect", () => connection.write(JSON.stringify(request) + "\n"));
    connection.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) {
        connection.end();
        try { resolve(JSON.parse(data.split("\n")[0])); } catch (error) { reject(error); }
      }
    });
  });
  try {
    let ready = false;
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) {
      try { ready = (await command({ cmd: "status" })).ok; break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    assert.ok(ready, "isolated daemon started");
    const spawned = await command({ cmd: "spawn", name: "owned", args: { cmd: "/bin/sleep", args: ["30"], ownerToken: "attempt-one" } });
    assert.ok(spawned.ok);
    const info = (await command({ cmd: "info", name: "owned" })).info;
    assert.equal(spawned.pid, info.childPid);
    assert.equal(info.ownerToken, "attempt-one");
    const sid = Number(execFileSync("python3", ["-c", "import os,sys;print(os.getsid(int(sys.argv[1])))", String(spawned.pid)], { encoding: "utf8" }));
    assert.equal(sid, spawned.pid);
    assert.ok((await command({ cmd: "remove", name: "owned" })).ok);
    assert.ok((await command({ cmd: "spawn", name: "owned", args: { cmd: "/bin/sleep", args: ["30"], ownerToken: "attempt-two" } })).ok);
    assert.equal((await command({ cmd: "info", name: "owned" })).info.ownerToken, "attempt-two");
    assert.ok((await command({ cmd: "remove", name: "owned" })).ok);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGTERM");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});
