import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

function status(socket) {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    let data = "";
    connection.setTimeout(1000, () => connection.destroy(new Error("status timeout")));
    connection.on("error", reject);
    connection.on("connect", () => connection.write('{"cmd":"status"}\n'));
    connection.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) {
        connection.end();
        try { resolve(JSON.parse(data.split("\n")[0])); } catch (error) { reject(error); }
      }
    });
    connection.on("close", () => { if (!data.includes("\n")) reject(new Error("closed")); });
  });
}

test("daemon binds the explicit custom socket", async () => {
  const root = mkdtempSync("/tmp/mentiko-sock-");
  const socket = join(root, "custom", "daemon.sock");
  const entry = fileURLToPath(new URL("../lib/pty-manager.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry, "daemon"], {
    env: { PATH: process.env.PATH, HOME: root, __PTY_DAEMON_CHILD: "1", PTY_MANAGER_DIR: join(root, "default"), PTY_SOCKET_PATH: socket },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "exit");
  try {
    let response;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      try { response = await status(socket); break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    assert.ok(response?.ok, `daemon did not bind ${socket}: ${stderr}`);
    assert.equal(response.status.socket, socket);
    assert.equal(response.status.pid, child.pid);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});
