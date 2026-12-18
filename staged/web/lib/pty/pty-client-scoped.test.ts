/** @jest-environment node */

import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPtyClient } from "./pty-client";

it("keeps simultaneous PTY clients on their own daemon sockets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mentiko-pty-scoped-"));
  const received: string[] = [];
  const servers = ["team-a", "team-b"].map((name) => createServer((connection) => {
    connection.on("data", () => {
      received.push(name);
      connection.end('{"ok":true}\n');
    });
  }));
  await Promise.all(servers.map((server, index) => new Promise<void>((resolve) =>
    server.listen(join(dir, `team-${index === 0 ? "a" : "b"}.sock`), resolve))));
  try {
    const a = createPtyClient({ NODE_ENV: "test", PTY_MANAGER_DIR: dir, PTY_DAEMON: "team-a" });
    const b = createPtyClient({ NODE_ENV: "test", PTY_MANAGER_DIR: dir, PTY_DAEMON: "team-b" });
    await Promise.all([a.sendRaw("agent", "a"), b.sendRaw("agent", "b")]);
    expect(received.sort()).toEqual(["team-a", "team-b"]);
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
});
