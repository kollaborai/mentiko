import { createConnection } from "node:net";
import { join } from "node:path";

export interface DaemonResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export function resolvePtySocketPath(env: NodeJS.ProcessEnv, managerDir: string, daemonName: string): string {
  return env.PTY_SOCKET_PATH || join(env.PTY_MANAGER_DIR || managerDir, `${env.PTY_DAEMON || daemonName}.sock`);
}

/** Send one command to an existing daemon. This never starts a daemon. */
export function sendDaemonCommand(req: Record<string, unknown>, socketPath: string): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath);
    let buf = "";
    const timeout = setTimeout(() => {
      conn.destroy();
      reject(new Error("daemon command timed out"));
    }, 10000);
    conn.on("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? new Error("daemon not running") : err);
    });
    conn.on("connect", () => conn.write(JSON.stringify(req) + "\n"));
    conn.on("data", (data) => {
      buf += data.toString();
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        const response = JSON.parse(buf.slice(0, nl)) as DaemonResponse;
        conn.end();
        resolve(response);
      } catch (error) {
        conn.destroy();
        reject(error);
      }
    });
    conn.on("close", () => {
      clearTimeout(timeout);
      if (!buf.includes("\n")) reject(new Error("daemon closed before responding"));
    });
  });
}
