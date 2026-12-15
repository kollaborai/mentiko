/** @jest-environment node */

const mockCommand = jest.fn();
jest.mock("@/lib/pty/daemon-command", () => ({
  ...jest.requireActual("@/lib/pty/daemon-command"),
  sendDaemonCommand: (...args: unknown[]) => mockCommand(...args),
}));
jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: {
    globalRoot: "/data", namespaceId: "default", orgId: "default",
    ptyDaemonName: "configured-daemon", ptyManagerDir: "/pty",
  },
  derivePtyDaemonName: (root: string, ns: string, org: string) => `derived:${root}:${ns}:${org}`,
}));

import { getScopedLiveSessions, runnerV2PtyEnv } from "@/lib/runner-v2/pty-scope";

it("honors the configured daemon for its own scope and isolates other scopes", async () => {
  expect(runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: "/data", NAMESPACE_ID: "default", ORG_ID: "default" }).PTY_DAEMON)
    .toBe("configured-daemon");
  expect(runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: "/data", NAMESPACE_ID: "team", ORG_ID: "org" }).PTY_DAEMON)
    .toBe("derived:/data:team:org");
  const explicit = runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: "/data", NAMESPACE_ID: "team", ORG_ID: "org", PTY_DAEMON: "custom-team", PTY_SOCKET_PATH: "/custom/team.sock" }, { explicitRunSettings: true });
  expect(explicit).toMatchObject({ PTY_DAEMON: "custom-team", PTY_SOCKET_PATH: "/custom/team.sock" });
  expect(runnerV2PtyEnv(explicit)).toMatchObject({ PTY_DAEMON: "custom-team", PTY_SOCKET_PATH: "/custom/team.sock" });
  expect(runnerV2PtyEnv({ ...explicit, ORG_ID: "other" }).PTY_DAEMON).toBe("derived:/data:team:other");
  mockCommand.mockResolvedValue({ ok: true, sessions: [{ name: "live", alive: true }, { name: "dead", alive: false }] });
  await expect(getScopedLiveSessions("team", "org")).resolves.toEqual(new Set(["live"]));
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/pty/derived:/data:team:org.sock");
  await expect(getScopedLiveSessions("team", "org", { runnerV2: { launchJobs: {
    job: { environment: { NAMESPACE_ID: "team", ORG_ID: "org", PTY_DAEMON: "custom", PTY_SOCKET_PATH: "/custom/team.sock" } },
  } } })).resolves.toEqual(new Set(["live"]));
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/custom/team.sock");
  await expect(getScopedLiveSessions("team", "org", { runnerV2: { launchJobs: {
    job: { environment: { NAMESPACE_ID: "other", ORG_ID: "org", PTY_DAEMON: "other" } },
  } } })).rejects.toThrow("scope does not match");
  mockCommand.mockRejectedValueOnce(new Error("daemon unavailable"));
  await expect(getScopedLiveSessions("team", "org")).rejects.toThrow("daemon unavailable");
});
