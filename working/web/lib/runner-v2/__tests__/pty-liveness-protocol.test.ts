/** @jest-environment node */
import { createServer } from "node:net";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "@/lib/config";
import { getScopedLiveSessions } from "@/lib/runner-v2/pty-scope";

it("does not treat a rejected daemon list as proof that no sessions are alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mt-pty-"));
  const socketPath = join(dir, "daemon.sock");
  const previous = process.env.PTY_SOCKET_PATH;
  let listResponse: unknown = { ok: false, error: "list failed" };
  const server = createServer((socket) => {
    socket.once("data", (data) => {
      const request = JSON.parse(data.toString());
      socket.end(JSON.stringify(request.cmd === "list" ? listResponse : { ok: false }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.PTY_SOCKET_PATH = socketPath;
  try {
    await expect(getScopedLiveSessions(config.namespaceId, config.orgId)).rejects.toThrow("list failed");
    listResponse = { ok: true, sessions: [{ name: "live", alive: true }, { name: "dead", alive: false }] };
    await expect(getScopedLiveSessions(config.namespaceId, config.orgId)).resolves.toEqual(new Set(["live"]));
    listResponse = { ok: true, sessions: [{ name: "unknown" }] };
    await expect(getScopedLiveSessions(config.namespaceId, config.orgId)).rejects.toThrow("invalid daemon session list");
  } finally {
    if (previous === undefined) delete process.env.PTY_SOCKET_PATH;
    else process.env.PTY_SOCKET_PATH = previous;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmdirSync(dir);
  }
});
