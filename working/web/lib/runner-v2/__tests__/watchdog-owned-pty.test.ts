import { createServer, type Server } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentAttempt, type AgentAttemptRecord } from "@/lib/runner-v2/agent-attempt";
import { updateRunJson } from "@/lib/runner-v2/run-state";
import { acquireExclusiveFileClaim } from "@/lib/runner-v2/file-claim";
import { runTypedWatchdogScan } from "@/lib/runner-v2/watchdog";

const roots: string[] = [];
const servers: Server[] = [];
const now = new Date("2026-12-15T12:00:00Z");

async function daemon(root: string, name: string, sessions: string[], childPid = 12345) {
  const socket = join(root, name);
  const removed: string[] = [];
  let failRemove = false;
  const server = createServer((connection) => {
    let data = "";
    connection.on("data", (chunk) => {
      data += chunk.toString();
      if (!data.includes("\n")) return;
      const request = JSON.parse(data) as { cmd: string; name?: string };
      if (request.cmd === "list") {
        connection.end(JSON.stringify({ ok: true, sessions: sessions.map((s) => ({ name: s, alive: true, childPid })) }) + "\n");
      } else if (request.cmd === "remove" && request.name && !failRemove) {
        removed.push(request.name);
        const index = sessions.indexOf(request.name);
        if (index >= 0) sessions.splice(index, 1);
        connection.end(JSON.stringify({ ok: true, removed: [request.name] }) + "\n");
      } else {
        connection.end(JSON.stringify({ ok: false, error: "remove failed" }) + "\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { socket, removed, failRemove: (value: boolean) => { failRemove = value; } };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mw-"));
  roots.push(root);
  return root;
}

function seed(root: string, id: string, socket: string, session: string, pending = true) {
  const path = join(root, "runs", id, "run.json");
  mkdirSync(join(root, "runs", id), { recursive: true });
  updateRunJson(path, () => ({
    id, chain: "test", goal: "", started: now.toISOString(), status: "running",
    agents: [{ id: "a", name: "A", session, status: "complete" }],
  }));
  const attempt = createAgentAttempt({ runJsonPath: path, runId: id, agentId: "a",
    leaseId: session, ptySocketPath: socket, now });
  updateRunJson(path, (run) => {
    const state = run!.runnerV2 as { attempts: AgentAttemptRecord[] };
    return { ...run!, runnerV2: { ...state, attempts: state.attempts.map((a) => ({
      ...a, phase: "completed", capacitySlotAcquiredAt: now.toISOString(),
      ...(pending ? { ptyCleanupPendingAt: now.toISOString() } : {}),
      processEvidence: { processPid: 12345, ptySessionId: session, processSessionIdVerified: true },
    })) } };
  });
  return { path, attempt };
}

async function scan(root: string, quiescent = true) {
  return runTypedWatchdogScan({
    runsDir: join(root, "runs"), eventsDir: join(root, "events"), stateDir: join(root, "state"),
    now, reapOrphans: false,
    dependencies: { processSessionQuiescent: () => quiescent, dispatchHooks: () => {},
      transport: { list: async () => [], remove: async () => { throw new Error("wrong daemon"); } } },
  });
}

function released(path: string, attemptId: string) {
  const run = JSON.parse(readFileSync(path, "utf8")) as { runnerV2: { attempts: AgentAttemptRecord[] } };
  return run.runnerV2.attempts.find((a) => a.id === attemptId)?.capacitySlotReleasedAt;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reconciles cleanup on the bound socket while running and holds capacity for a surviving process", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["same"]);
  const second = await daemon(root, "two.sock", ["same"]);
  const a = seed(root, "run-one", first.socket, "same");
  const b = seed(root, "run-two", second.socket, "same");
  first.failRemove(true);
  await scan(root, false);
  expect(first.removed).toEqual([]);
  expect(second.removed).toEqual(["same"]);
  expect(released(a.path, a.attempt.id)).toBeUndefined();
  expect(released(b.path, b.attempt.id)).toBeUndefined();
  first.failRemove(false);
  await scan(root);
  expect(first.removed).toEqual(["same"]);
  expect(released(a.path, a.attempt.id)).toEqual(expect.any(String));
  expect(released(b.path, b.attempt.id)).toEqual(expect.any(String));
});

it("never releases capacity using a different daemon's empty session list", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["same"]);
  const a = seed(root, "run-one", first.socket, "same", false);
  await scan(root);
  expect(released(a.path, a.attempt.id)).toBeUndefined();
  expect(first.removed).toEqual([]);
});

it("leaves a changed registry identity and the old capacity untouched", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["same"], 54321);
  const a = seed(root, "run-one", first.socket, "same");
  await scan(root);
  expect(first.removed).toEqual([]);
  expect(released(a.path, a.attempt.id)).toBeUndefined();
});

it("never removes a reused session and waits for the old process before releasing its slot", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["same"]);
  const old = seed(root, "run-one", first.socket, "same");
  createAgentAttempt({ runJsonPath: old.path, runId: "run-one", agentId: "a",
    leaseId: "same", ptySocketPath: first.socket, now });
  updateRunJson(old.path, (run) => ({ ...run!, agents: [{ id: "a", name: "A", session: "same", status: "running" }] }));
  await scan(root, false);
  expect(first.removed).toEqual([]);
  expect(released(old.path, old.attempt.id)).toBeUndefined();
  await scan(root);
  expect(first.removed).toEqual([]);
  expect(released(old.path, old.attempt.id)).toEqual(expect.any(String));
});

it("defers cleanup under the resume claim and when the bound daemon is unavailable", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["old"]);
  const a = seed(root, "run-one", first.socket, "old");
  const b = seed(root, "run-two", join(root, "missing.sock"), "other");
  const release = acquireExclusiveFileClaim(join(root, "runs", "run-one", ".resume-claim"), { waitTimeoutMs: 0 });
  try {
    const result = await scan(root);
    expect(result.transportAvailable).toBe(false);
    expect(first.removed).toEqual([]);
    expect(released(a.path, a.attempt.id)).toBeUndefined();
    expect(released(b.path, b.attempt.id)).toBeUndefined();
  } finally { release(); }
  await scan(root);
  expect(first.removed).toEqual(["old"]);
  expect(released(a.path, a.attempt.id)).toEqual(expect.any(String));
  expect(released(b.path, b.attempt.id)).toBeUndefined();
});

it("waits for an in-flight completion before reconciling its durable cleanup intent", async () => {
  const root = fixture();
  const first = await daemon(root, "one.sock", ["old"]);
  const a = seed(root, "run-one", first.socket, "old");
  const release = acquireExclusiveFileClaim(join(root, "runs", "run-one", ".completion-route-claim"), { waitTimeoutMs: 0 });
  try {
    await scan(root);
    expect(first.removed).toEqual([]);
    expect(released(a.path, a.attempt.id)).toBeUndefined();
  } finally { release(); }
  await scan(root);
  expect(first.removed).toEqual(["old"]);
  expect(released(a.path, a.attempt.id)).toEqual(expect.any(String));
});
