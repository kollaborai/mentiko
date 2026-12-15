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

import { getScopedLiveSessions, removeRunPtySessions, runnerV2PtyEnv, runAgentSessionIsLive } from "@/lib/runner-v2/pty-scope";

it("leaves a reused monitor belonging to another attempt untouched", async () => {
  mockCommand.mockReset();
  mockCommand.mockResolvedValue({ ok: true, sessions: [{ name: "monitor-same", alive: true, ownerToken: "monitor:another" }] });
  const run = { id: "run", agents: [{ id: "writer", session: "same" }], runnerV2: {
    attempts: [{ id: "attempt", runId: "run", agentId: "writer", leaseId: "same", ptySpawnToken: "spawn" }],
  } };
  await expect(removeRunPtySessions("team", "org", run)).resolves.toBeUndefined();
  expect(mockCommand.mock.calls.some(([command]) => command.cmd === "remove")).toBe(false);
  mockCommand.mockReset();
});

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
  const run = { id: "run", agents: [{ id: "writer", session: "live" }], runnerV2: { launchJobs: {
    job: { runId: "run", environment: { NAMESPACE_ID: "team", ORG_ID: "org", PTY_DAEMON: "custom", PTY_SOCKET_PATH: "/custom/team.sock" } },
  }, attempts: [{ runId: "run", agentId: "writer", launchJobId: "job", leaseId: "live" }] } };
  await expect(getScopedLiveSessions("team", "org", run)).resolves.toEqual(new Set(["live"]));
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/custom/team.sock");
  await expect(getScopedLiveSessions("team", "org", { ...run, runnerV2: { ...run.runnerV2, launchJobs: {
    job: { runId: "run", environment: { NAMESPACE_ID: "other", ORG_ID: "org", PTY_DAEMON: "other" } },
  } } })).rejects.toThrow("scope does not match");
  mockCommand.mockRejectedValueOnce(new Error("daemon unavailable"));
  await expect(getScopedLiveSessions("team", "org")).rejects.toThrow("daemon unavailable");
});

it("checks the current attempt's daemon and cleans historical sessions at their own sockets", async () => {
  const run = { id: "run", agents: [{ id: "writer", session: "same" }], runnerV2: {
    launchJobs: {
      old: { runId: "run", environment: { NAMESPACE_ID: "team", ORG_ID: "org", PTY_SOCKET_PATH: "/old.sock" } },
      next: { runId: "run", environment: { NAMESPACE_ID: "team", ORG_ID: "org", PTY_SOCKET_PATH: "/next.sock" } },
    },
    attempts: [
      { runId: "run", agentId: "writer", launchJobId: "old", leaseId: "same" },
      { runId: "run", agentId: "writer", launchJobId: "next", leaseId: "same" },
    ],
  } };
  mockCommand.mockReset();
  const removedSockets = new Set<string>();
  mockCommand.mockImplementation(async (command, socket) => {
    if (command.cmd === "remove") {
      removedSockets.add(socket);
      return { ok: true, removed: [command.name] };
    }
    return { ok: true, sessions: removedSockets.has(socket) ? [] : [{ name: "same", alive: socket === "/old.sock" }] };
  });
  const live = await getScopedLiveSessions("team", "org", run);
  expect(live.size).toBe(0);
  expect(mockCommand).toHaveBeenCalledTimes(1);
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/next.sock");
  expect(runAgentSessionIsLive(run, run.agents[0], live)).toBe(false);
  await removeRunPtySessions("team", "org", run);
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "remove", name: "same" }, "/old.sock");
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "remove", name: "same" }, "/next.sock");
  mockCommand.mockReset();
});

it("uses the recorded socket for a direct attempt without a routed job", async () => {
  mockCommand.mockReset();
  mockCommand.mockResolvedValue({ ok: true, sessions: [{ name: "direct", alive: true }] });
  const run = { id: "run", agents: [{ id: "writer", session: "direct" }], runnerV2: {
    attempts: [{ runId: "run", agentId: "writer", leaseId: "direct", ptySocketPath: "/direct.sock" }],
  } };
  await expect(getScopedLiveSessions("team", "org", run)).resolves.toEqual(new Set(["direct"]));
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/direct.sock");
  mockCommand.mockReset();
});

it("does not query a completed agent's historical daemon for an active run", async () => {
  mockCommand.mockReset();
  mockCommand.mockImplementation(async (_command, socket) => {
    if (socket === "/old.sock") throw new Error("historical daemon unavailable");
    return { ok: true, sessions: [{ name: "active", alive: true }] };
  });
  const run = { id: "run", agents: [{ id: "old", status: "complete", session: "old" }, { id: "writer", status: "running", session: "active" }], runnerV2: {
    attempts: [
      { runId: "run", agentId: "old", leaseId: "old", ptySocketPath: "/old.sock" },
      { runId: "run", agentId: "writer", leaseId: "active", ptySocketPath: "/active.sock" },
    ],
  } };
  await expect(getScopedLiveSessions("team", "org", run)).resolves.toEqual(new Set(["active"]));
  expect(mockCommand).toHaveBeenCalledTimes(1);
  expect(mockCommand).toHaveBeenCalledWith({ cmd: "list" }, "/active.sock");
  mockCommand.mockReset();
});
