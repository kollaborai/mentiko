import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createPtyClient } from "@/lib/pty/pty-client";
import { sendDaemonCommand } from "@/lib/pty/daemon-command";
import { executeLocalBootstrap } from "@/lib/runner-v2/bootstrap-executor";
import type { AgentBootstrapPlan } from "@/lib/runner-v2/agent-bootstrap-plan";
import { fenceRunAttempts, readRunnerV2AttemptState } from "@/lib/runner-v2/agent-attempt";
import { processSessionIsQuiescent } from "@/lib/runner-v2/process-session";
import { removeRunPtySessions } from "@/lib/runner-v2/pty-scope";
import { admittedResumeAgents } from "@/lib/runner-v2/routing-receipt";
import { withInitialAdmission } from "@/lib/runner-v2/routing-state";
import { withRelaunchAuthorization } from "@/lib/runner-v2/relaunch-authorization";
import { claimRoutedLaunchJob, persistRoutedLaunchJob } from "@/lib/runner-v2/launch-job";
import { updateRunJson } from "@/lib/runner-v2/run-state";

it("fails, fences, cleans and resumes an admitted initial agent on a real isolated PTY", async () => {
  const root = mkdtempSync("/tmp/mrpty-");
  const socket = join(root, "daemon.sock");
  const runDir = join(root, "runs", "run-1");
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  for (const dir of [runDir, workspace, state]) mkdirSync(dir, { recursive: true });
  const codeRoot = resolve(__dirname, "../../../..");
  const env = { NODE_ENV: "test" as const, PATH: process.env.PATH || "/usr/bin:/bin", HOME: root, SHELL: "/bin/bash",
    MENTIKO_RUNNER_V2_SHELL: "/bin/bash", MENTIKO_GLOBAL_ROOT: root, MENTIKO_CODE_ROOT: codeRoot,
    NAMESPACE_ID: "default", ORG_ID: "default", PTY_SOCKET_PATH: socket, PTY_MANAGER_DIR: root,
    PTY_DAEMON: "isolated", MENTIKO_PTY_SCOPE: JSON.stringify([root, "default", "default"]),
    RUNS_DIR: join(root, "runs"), STATE_DIR: state, EVENTS_DIR: join(root, "events") };
  const daemon = spawn(process.execPath, [join(codeRoot, "lib", "pty-manager.mjs"), "daemon"], {
    env: { ...env, __PTY_DAEMON_CHILD: "1" }, stdio: "ignore",
  });
  const exited = once(daemon, "exit");
  const previous = { gap: process.env.MENTIKO_PTY_SUBMIT_GAP_MS, poll: process.env.MENTIKO_RUNNER_V2_SUBMISSION_POLL_MS,
    deadline: process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS };
  process.env.MENTIKO_PTY_SUBMIT_GAP_MS = "0";
  process.env.MENTIKO_RUNNER_V2_SUBMISSION_POLL_MS = "50";
  process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = "4000";
  try {
    let ready = false;
    for (let i = 0; i < 100 && daemon.exitCode === null; i++) {
      try { ready = (await sendDaemonCommand({ cmd: "status" }, socket)).ok; break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    expect(ready).toBe(true);
    const fakeCli = join(root, "cli.sh");
    writeFileSync(fakeCli, "stty -echo\nprintf '❯ '\nwhile IFS= read -r line; do printf '\\n❯ '; done\n");
    const chainPath = join(runDir, "chain.json");
    writeFileSync(chainPath, JSON.stringify({ id: "chain", name: "Chain", agents: [{ id: "writer" }] }));
    const runJsonPath = join(runDir, "run.json");
    updateRunJson(runJsonPath, () => withInitialAdmission({ id: "run-1", chain: "Chain", goal: "test",
      started: new Date().toISOString(), status: "running", agents: [{ id: "writer", name: "Writer", session: "", status: "pending" }] }, "writer"));
    const plan: AgentBootstrapPlan = { agentId: "writer", agentName: "Writer", cli: "test", sessionPrefix: "writer",
      sessionName: "writer-run-1", monitorSessionName: "monitor-writer-run-1", statePath: join(state, "writer.state"),
      artifactsDir: join(runDir, "artifacts"), eventsDir: join(root, "events"), projectRoot: workspace,
      sourceWorkspacePath: workspace, runContextExports: { ...env, MENTIKO_RUN_ID: "run-1", MENTIKO_RUN_DIR: runDir,
        MENTIKO_AGENT_ID: "writer", ARTIFACTS_DIR: join(runDir, "artifacts") },
      instructionPath: join(runDir, "artifacts", "writer-instructions.md"),
      instructionPointer: `Read ${join(runDir, "artifacts", "writer-instructions.md")}`,
      localStartCommand: `exec /bin/sh '${fakeCli}'`, monitorCommand: "exec /bin/sleep 30",
      monitorSpec: { chainPath, emits: "done", interval: "5", maxStale: "5", runId: "run-1" } };
    const context = { chainPath, runDir, runId: "run-1", chainId: "chain", chainName: "Chain", workspacePath: workspace,
      cwd: workspace, logFd: 1, env };
    const pty = createPtyClient(env, { requireSessionLeader: true });
    await executeLocalBootstrap(plan, context, pty);
    const first = readRunnerV2AttemptState(runJsonPath).attempts[0];
    expect(first.phase).toBe("instructions_submitted");
    expect(processSessionIsQuiescent(first.processEvidence!.processPid!)).toBe(false);
    updateRunJson(runJsonPath, (run) => fenceRunAttempts({ ...run!, status: "stopped" }, new Date().toISOString(),
      { cause: "stop", releaseCapacity: false }));
    const stopped = updateRunJson(runJsonPath, (run) => run!);
    await removeRunPtySessions("default", "default", stopped);
    expect(processSessionIsQuiescent(first.processEvidence!.processPid!)).toBe(true);
    expect(admittedResumeAgents(stopped)).toEqual(["writer"]);
    updateRunJson(runJsonPath, (run) => fenceRunAttempts({ ...run!, status: "running" }, new Date().toISOString(),
      { cause: "resume", releaseCapacity: true }));
    const job = persistRoutedLaunchJob({ runJsonPath, runId: "run-1", runDir, chainPath,
      occurrenceId: "resume:run-1:1", targetAgentIds: ["writer"], environment: env });
    updateRunJson(runJsonPath, (run) => ({ ...run!, agents: [{ id: "writer", name: "Writer", session: "", status: "pending" }],
      relaunchAuthorizations: withRelaunchAuthorization({ run: run!, runId: "run-1", agentId: "writer",
        launchJobId: job.id, authorizedAt: new Date().toISOString(), attempts: readRunnerV2AttemptState(runJsonPath).attempts }) }));
    expect(claimRoutedLaunchJob({ runJsonPath, jobId: job.id, ownerId: "worker", leaseMs: 60000 })).toBeDefined();
    await executeLocalBootstrap(plan, { ...context, env: { ...env, MENTIKO_LAUNCH_JOB_ID: job.id,
      MENTIKO_LAUNCH_JOB_OWNER_ID: "worker", MENTIKO_COMPLETION_OCCURRENCE_ID: job.occurrenceId } }, pty);
    const attempts = readRunnerV2AttemptState(runJsonPath).attempts;
    expect(attempts).toHaveLength(2);
    expect(attempts[0].capacitySlotReleasedAt).toBeDefined();
    expect(attempts[1].phase).toBe("instructions_submitted");
    expect(attempts[1].processEvidence!.processPid).not.toBe(first.processEvidence!.processPid);
    expect(processSessionIsQuiescent(attempts[1].processEvidence!.processPid!)).toBe(false);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGTERM");
    await exited;
    for (const [key, value] of Object.entries({ MENTIKO_PTY_SUBMIT_GAP_MS: previous.gap,
      MENTIKO_RUNNER_V2_SUBMISSION_POLL_MS: previous.poll, MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS: previous.deadline })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
