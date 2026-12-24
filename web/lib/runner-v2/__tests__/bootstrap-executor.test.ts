import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  assertTypedMonitorRuntimeAvailable,
  buildTypedCompletionContract,
  executeLocalBootstrap,
  resolveRunnerV2LaunchEnv,
} from "@/lib/runner-v2/bootstrap-executor";
import { startLaunch } from "@/lib/runner-v2/adapters";
import { buildAgentBootstrapPlan } from "@/lib/runner-v2/agent-bootstrap-plan";
import { authorizeTypedRelaunch } from "@/lib/runner-v2/error-handling";
import { claimRoutedLaunchJob, persistRoutedLaunchJob } from "@/lib/runner-v2/launch-job";
import { transitionAgentAttempt } from "@/lib/runner-v2/agent-attempt";
import { serializeRunnerEvent } from "@/lib/runner-v2/events";
import { createRunRecord, updateRunJson, type RunStatus } from "@/lib/runner-v2/run-state";
import { createRunRecordFile } from "@/lib/runs/run-record";
import type { AgentBootstrapPlan } from "@/lib/runner-v2/agent-bootstrap-plan";
import type { RunnerV2LaunchContext } from "@/lib/runner-v2/types";

jest.mock("@/lib/api/audit-exec", () => ({
  shellEscape: (value: string) => `'${value.replace(/'/g, "'\\''")}'`,
}));

function tempDir() {
  return mkdtempSync(join(tmpdir(), "runner-v2-bootstrap-exec-"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function seedRunJson(root: string, status: RunStatus = "pending"): string {
  const runJsonPath = join(root, "run.json");
  updateRunJson(runJsonPath, () => ({
    ...createRunRecord({ runId: "run-1", chainName: "Test Chain", goal: "bootstrap test" }),
    status,
    agents: [{ id: "writer", name: "Writer", session: "", status: "pending" }],
  }));
  return runJsonPath;
}

function plan(root: string): AgentBootstrapPlan {
  return {
    agentId: "writer",
    agentName: "Writer",
    cli: "claude",
    sessionPrefix: "writer",
    sessionName: "workspace-writer-run-1",
    monitorSessionName: "monitor-workspace-writer-run-1",
    statePath: join(root, "state", "writer-run-1.state"),
    artifactsDir: join(root, "artifacts"),
    eventsDir: join(root, "events"),
    projectRoot: join(root, "workspace"),
    sourceWorkspacePath: join(root, "workspace"),
    profileId: "default",
    profilePath: join(root, "profiles", "default.json"),
    runContextExports: {
      PATH: "/repo/bin:/bin",
      MENTIKO_BIN: "/repo/bin/mentiko",
      MENTIKO_RUN_ID: "run-1",
      RUN_ID: "run-1",
      NAMESPACE_ID: "default",
      ORG_ID: "default",
      MENTIKO_AGENT_ID: "writer",
      MENTIKO_AGENT_EMITS: "done",
      MENTIKO_CODE_ROOT: "/repo",
      MENTIKO_PROJECT_ROOT: join(root, "workspace"),
      MENTIKO_ORG_ROOT: "",
      MENTIKO_NAMESPACE_ROOT: "",
      EVENTS_DIR: join(root, "events"),
      ARTIFACTS_DIR: join(root, "artifacts"),
      MENTIKO_SESSION_ID: "",
      MENTIKO_SESSION_TOKEN: "",
      MENTIKO_WEB_URL: "",
      KOLLABOR_ENGINE_URL: "",
    },
    instructionPath: join(root, "artifacts", "writer-instructions.md"),
    instructionPointer: `Read ${join(root, "artifacts", "writer-instructions.md")}`,
    localStartCommand: "eval \"$(node '/repo/lib/runner-agent-profile.js' command --profile-path '/tmp/profile.json' --interactive true --namespace-id 'default' --org-id 'default')\"",
    monitorSpec: {
      chainPath: join(root, "chain.json"),
      emits: "done",
      interval: "5",
      maxStale: "5",
      runId: "run-1",
    },
    monitorCommand: "monitor-chain-agent workspace-writer-run-1",
  };
}

function routedPlan(root: string, agentId: string, agentName: string, emits: string): AgentBootstrapPlan {
  const base = plan(root);
  const sessionName = `workspace-${agentId}-run-1`;
  return {
    ...base,
    agentId,
    agentName,
    sessionPrefix: agentId,
    sessionName,
    monitorSessionName: `monitor-${sessionName}`,
    statePath: join(root, "state", `${agentId}-run-1.state`),
    instructionPath: join(root, "artifacts", `${agentId}-instructions.md`),
    instructionPointer: `Read ${join(root, "artifacts", `${agentId}-instructions.md`)}`,
    monitorCommand: `monitor-chain-agent ${sessionName}`,
    runContextExports: {
      ...base.runContextExports,
      MENTIKO_AGENT_ID: agentId,
      MENTIKO_AGENT_EMITS: emits,
    },
  };
}

describe("runner-v2 bootstrap executor", () => {
  beforeAll(() => {
    process.env.MENTIKO_RUNNER_V2_SUBMISSION_POLL_MS = "5";
    process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = "200";
  });

  afterAll(() => {
    delete process.env.MENTIKO_RUNNER_V2_SUBMISSION_POLL_MS;
    delete process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
  });

  it("fails before PTY allocation when the compiled typed monitor bundle is absent", () => {
    const root = tempDir();

    expect(() => assertTypedMonitorRuntimeAvailable(root)).toThrow(
      `typed monitor runtime bundle missing: ${join(root, "lib", "monitor-v2.js")}`,
    );
  });

  it("accepts a concrete compiled typed monitor bundle", () => {
    const root = tempDir();
    const monitor = join(root, "lib", "monitor-v2.js");
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(monitor, "#!/usr/bin/env node\n");

    expect(() => assertTypedMonitorRuntimeAvailable(root)).not.toThrow();
  });

  it("loads task context once at the typed bootstrap boundary and carries the JSON snapshot", async () => {
    const previousFetch = globalThis.fetch;
    const fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer service-token");
      const body = JSON.stringify(url.endsWith("/comments")
        ? { data: { comments: [{ created_at: "2026-08-10T15:00:00.000Z", author: "marco", text: "Keep the target path exact." }] } }
        : { data: { issue: {
          id: "TASK-12",
          title: "Propagate task context",
          description: "Carry the task snapshot into the agent launch.",
          issue_type: "task",
          priority: 1,
          acceptance_criteria: "The agent sees TASK_CONTEXT_JSON.",
          design: "Load it at typed bootstrap.",
          notes: "Do not launch with blank task variables.",
        } } });
      return { ok: true, status: 200, text: async () => body } as Response;
    });
    globalThis.fetch = fetch as typeof globalThis.fetch;

    try {
      const env = await resolveRunnerV2LaunchEnv({
        taskId: "TASK-12",
        runId: "run-1",
        chainId: "task-context-chain",
        env: {
          NODE_ENV: "test",
          MENTIKO_WEB_URL: "http://mentiko.test",
          MENTIKO_SESSION_TOKEN: "run-token",
          BETTER_AUTH_SECRET: "service-token",
          NAMESPACE_ID: "default",
          ORG_ID: "default",
        },
      });

      expect(env).toMatchObject({
        TASK_ID: "TASK-12",
        TASK_TITLE: "Propagate task context",
        TASK_PRIORITY: "1",
        TASK_COMMENTS: "  [2026-08-10T15:00:00.000Z marco] Keep the target path exact.",
      });
      expect(env.TASK_CONTEXT).toContain("TITLE: Propagate task context");
      expect(JSON.parse(env.TASK_CONTEXT_JSON || "{}")).toMatchObject({
        task: { id: "TASK-12", title: "Propagate task context" },
        source_run_id: "run-1",
        chain_id: "task-context-chain",
      });

      await resolveRunnerV2LaunchEnv({
        taskId: "TASK-12",
        runId: "run-1",
        chainId: "task-context-chain",
        env,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      if (previousFetch) globalThis.fetch = previousFetch;
      else delete (globalThis as { fetch?: typeof globalThis.fetch }).fetch;
    }
  });

  it("uses the launcher process credential when the child env omits the service secret", async () => {
    const previousFetch = globalThis.fetch;
    const previousSecret = process.env.BETTER_AUTH_SECRET;
    const fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer process-token");
      const url = String(input);
      const body = url.endsWith("/comments")
        ? { data: { comments: [] } }
        : { data: { issue: { id: "TASK-13", title: "Process credential fallback" } } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) } as Response;
    });
    globalThis.fetch = fetch as typeof globalThis.fetch;
    process.env.BETTER_AUTH_SECRET = "process-token";

    try {
      await resolveRunnerV2LaunchEnv({
        taskId: "TASK-13",
        runId: "run-13",
        chainId: "task-context-chain",
        env: {
          NODE_ENV: "test",
          MENTIKO_WEB_URL: "http://mentiko.test",
          NAMESPACE_ID: "default",
          ORG_ID: "default",
        },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = previousSecret;
      if (previousFetch) globalThis.fetch = previousFetch;
      else delete (globalThis as { fetch?: typeof globalThis.fetch }).fetch;
    }
  });

  it("builds an exact typed completion contract for declared emits", () => {
    const root = tempDir();
    const contract = buildTypedCompletionContract({
      agentId: "writer",
      artifactsDir: join(root, "artifacts"),
      eventsDir: join(root, "events"),
      runContextExports: {
        PATH: "/repo/bin:/usr/bin:/bin",
        MENTIKO_BIN: "/repo/bin/mentiko",
        MENTIKO_RUN_ID: "run-1",
        RUN_ID: "run-1",
        MENTIKO_AGENT_ID: "writer",
        MENTIKO_AGENT_EMITS: "done",
      },
    });

    expect(contract).toContain("Run context: RUN_ID=run-1, MENTIKO_AGENT_ID=writer");
    expect(contract).toContain(`- ${join(root, "artifacts", "writer-summary.json")}`);
    expect(contract).toContain(`- ${join(root, "artifacts", "writer-summary.md")}`);
    expect(contract).toContain("MENTIKO_BIN='/repo/bin/mentiko' MENTIKO_AGENT_ID='writer' MENTIKO_RUN_ID='run-1' PATH='/repo/bin:/usr/bin:/bin' '/repo/bin/mentiko' emit 'done'");
    expect(contract).toContain("It supplies the runner environment inline in case your command shell does not inherit it");
    expect(contract).toContain("Do NOT hand-write any .event file.");
    expect(contract).toContain("Do not put literal line breaks inside JSON strings");
    expect(contract).toContain("Before emitting completion, validate the summary with: node -e");
    expect(contract).toContain("The final non-empty line must be exactly AGENT_COMPLETE.");
    expect(contract.split("\n")).toContain("The completion marker line must contain exactly the token AGENT_COMPLETE and nothing else.");
    expect(contract.split("\n")).toContain("The final non-empty line must be exactly AGENT_COMPLETE. Do not write anything after it. Do not put AGENT_COMPLETE inside files or earlier in your response.");
  });

  it("emits completion with runner context when the agent command shell dropped its environment", () => {
    const root = tempDir();
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const mentikoBin = join(binDir, "mentiko");
    writeFileSync(mentikoBin, [
      "#!/bin/sh",
      "printf '%s\\n' \"$MENTIKO_BIN\" \"$MENTIKO_AGENT_ID\" \"$MENTIKO_RUN_ID\" \"$PATH\" \"$*\"",
      "",
    ].join("\n"));
    chmodSync(mentikoBin, 0o700);

    const contract = buildTypedCompletionContract({
      agentId: "writer",
      artifactsDir: join(root, "artifacts"),
      eventsDir: join(root, "events"),
      runContextExports: {
        PATH: "/usr/bin:/bin",
        MENTIKO_BIN: mentikoBin,
        MENTIKO_RUN_ID: "run-80",
        MENTIKO_AGENT_ID: "writer",
        MENTIKO_AGENT_EMITS: "draft-ready",
      },
    });
    const emitCommand = contract.split("\n").find((line) => line.trimStart().startsWith("MENTIKO_BIN="));
    expect(emitCommand).toBeDefined();

    const output = execFileSync("/bin/sh", ["-c", emitCommand?.trim() || ""], {
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: "/usr/bin:/bin" },
    });

    expect(output.trim().split("\n")).toEqual([
      mentikoBin,
      "writer",
      "run-80",
      `${binDir}:/usr/bin:/bin`,
      "emit draft-ready",
    ]);
  });

  it("keeps generation-result punctuation exact in the core-generation contract", () => {
    const contract = buildTypedCompletionContract({
      agentId: "generator",
      artifactsDir: "/run/artifacts",
      eventsDir: "/run/events",
      coreGenerationChain: true,
      runContextExports: {
        PATH: "/repo/bin:/usr/bin:/bin",
        MENTIKO_BIN: "/repo/bin/mentiko",
        MENTIKO_RUN_ID: "run-generation",
        MENTIKO_AGENT_ID: "generator",
        MENTIKO_AGENT_EMITS: "generation-complete",
      },
    });

    expect(contract).toContain("/run/artifacts/generation-result.json.");
    expect(contract).not.toContain("generation-result.json.\",,");
    expect(contract).toContain("'/repo/bin/mentiko' emit 'generation-complete'");
    expect(contract).toContain("the generation file remains authoritative:");
  });

  it("creates local pty session and sends start script plus existing instruction pointer", async () => {
    const root = tempDir();
    const chainPath = join(root, "chain.json");
    const workspacePath = join(root, "workspace");
    const profilesDir = join(root, "profiles");
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(chainPath, JSON.stringify({
      config: { cli: "chain-cli", project_root: workspacePath },
      agents: [{ id: "writer", name: "Writer", cli: "codex", emits: "done" }],
    }));
    const calls: Array<{ op: string; args: unknown[] }> = [];
    let instructionPointerSent = false;
    const executor = {
      remove: jest.fn(async (...args: unknown[]) => { calls.push({ op: "remove", args }); }),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (...args: unknown[]) => {
        calls.push({ op: "spawn", args });
        return { name: String(args[0]), pid: 123 };
      }),
      sendKeys: jest.fn(async (...args: unknown[]) => {
        calls.push({ op: "sendKeys", args });
        if (String(args[1]).includes("-instructions.md")) instructionPointerSent = true;
      }),
      capture: jest.fn(async () => instructionPointerSent ? "claude ready >\n❯ " : "claude ready >"),
    };
    const runJsonPath = seedRunJson(root);

    const typedPlan = buildAgentBootstrapPlan({
      chainPath,
      runDir: root,
      runId: "run-1",
      agentId: "writer",
      workspacePath,
      env: {
        ...context(root).env,
        AGENT_PROFILES_DIR: profilesDir,
        EVENTS_DIR: join(root, "events"),
        STATE_DIR: join(root, "state"),
        MENTIKO_CLI: "environment-cli",
      },
    });
    typedPlan.runContextExports.TASK_ID = "TASK-12";
    typedPlan.runContextExports.TASK_CONTEXT = "TASK ID: TASK-12\nTITLE: Typed task";
    await executeLocalBootstrap(typedPlan, {
      chainPath: join(root, "chain.json"),
      runDir: root,
      runId: "run-1",
      chainId: "test-chain",
      chainName: "Test Chain",
      logFd: 1,
      cwd: "/repo",
      env: {
        NODE_ENV: "test",
        RUNS_DIR: root,
        MENTIKO_ORG_ROOT: root,
        PATH: "/bin",
        SECRET_THAT_MUST_NOT_BE_IN_SCRIPT: "nope",
      },
    }, executor);

    const instructions = readFileSync(join(root, "artifacts", "writer-instructions.md"), "utf8");
    expect(instructions).toContain("Agent-ID: writer");
    expect(instructions).toContain("COMPLETION CONTRACT:");
    expect(instructions).toContain("Run context: RUN_ID=run-1, MENTIKO_AGENT_ID=writer");
    expect(instructions).toContain(`Event root: EVENTS_DIR=${join(root, "events")}`);
    expect(instructions).toContain(`Artifact root: ARTIFACTS_DIR=${join(root, "artifacts")}`);
    expect(instructions).toContain(join(root, "artifacts", "writer-summary.json"));
    expect(instructions).toContain(join(root, "artifacts", "writer-summary.md"));
    expect(instructions).toContain(`'${typedPlan.runContextExports.MENTIKO_BIN}' emit 'done'`);
    expect(instructions).toContain("Do NOT hand-write any .event file.");
    expect(instructions).toContain("Typed task context:");
    expect(instructions).toContain("TASK ID: TASK-12\nTITLE: Typed task");
    expect(instructions).toContain("CURRENT EXECUTION FACTS (AUTHORITATIVE — COPY THESE VALUES EXACTLY WHEN RECORDING THIS RUN):");
    expect(instructions).toContain("TASK_ID=TASK-12");
    expect(instructions).toContain("RUN_ID=run-1");
    expect(instructions).toContain("NODE_WORKSPACE=");
    expect(instructions).toContain("NODE_BASE_COMMIT=");
    expect(instructions).toContain("Never source current task/run/workspace/base-commit facts from DESCRIPTION, ACCEPTANCE CRITERIA, DESIGN NOTES, NOTES, or examples.");
    expect(instructions).not.toContain("ensure-event-file");
    expect(instructions).not.toContain("monitor-chain-agent");
    const startScript = readFileSync(join(root, "artifacts", "writer-start.sh"), "utf8");
    expect(startScript).toContain(`export PATH='${typedPlan.runContextExports.PATH}'`);
    expect(startScript).toContain(`export MENTIKO_BIN='${typedPlan.runContextExports.MENTIKO_BIN}'`);
    expect(startScript).toContain("export MENTIKO_RUN_ID='run-1'");
    expect(startScript).toContain("export MENTIKO_AGENT_ID='writer'");
    expect(startScript).toContain("exec 'codex'");
    expect(startScript).not.toContain("SECRET_THAT_MUST_NOT_BE_IN_SCRIPT");
    expect(startScript).not.toContain("chain-runner.sh");
    expect(calls.map((call) => call.op)).toEqual(["remove", "spawn", "sendKeys", "sendKeys", "remove", "spawn"]);
    const bootstrapShell = executor.spawn.mock.calls[0][1] as string;
    expect(executor.sendKeys).toHaveBeenNthCalledWith(
      1,
      "workspace-writer-run-1",
      // no trailing \r: the daemon appends the return itself (sendKeys sets enter:true)
      `exec '${bootstrapShell}' '${join(root, "artifacts", "writer-start.sh")}'`,
    );
    expect(executor.spawn).toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.objectContaining({
        cwd: join(root, "workspace"),
        env: expect.objectContaining({
          MENTIKO_RUNNER_V2_ACTIVE: "1",
          MENTIKO_RUNNER_V2_MODE: "typed-plan",
          PATH: typedPlan.runContextExports.PATH,
          MENTIKO_BIN: typedPlan.runContextExports.MENTIKO_BIN,
          MENTIKO_RUN_ID: "run-1",
          MENTIKO_AGENT_ID: "writer",
          MENTIKO_AGENT_ATTEMPT_ID: "run-1:writer:1",
        }),
      }),
    );
    expect(executor.spawn).not.toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.objectContaining({
        env: expect.objectContaining({
          SECRET_THAT_MUST_NOT_BE_IN_SCRIPT: "nope",
        }),
      }),
    );
    expect(executor.sendKeys).toHaveBeenLastCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
    // the pointer must NOT embed a trailing enter: multi-line text goes to the
    // CLI as a bracketed paste and an embedded \r is swallowed into the paste;
    // the pty daemon appends the enter after its paste settle delay.
    const pointerSend = executor.sendKeys.mock.calls[executor.sendKeys.mock.calls.length - 1][1] as string;
    expect(pointerSend.endsWith("\r")).toBe(false);
    const happyAttempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(happyAttempts[0]?.phase).toBe("instructions_submitted");
    expect(JSON.parse(readFileSync(runJsonPath, "utf8"))).toMatchObject({
      sessions: ["workspace-writer-run-1"],
      agents: [{ id: "writer", status: "running", session: "workspace-writer-run-1" }],
    });
    const monitorSpawn = executor.spawn.mock.calls[executor.spawn.mock.calls.length - 1];
    const monitorShellArgs = monitorSpawn[2] as string[];
    expect(monitorSpawn[0]).toBe("monitor-workspace-writer-run-1");
    expect(monitorSpawn[1]).toBe(bootstrapShell);
    expect(monitorShellArgs[0]).toBe("-c");
    expect(monitorShellArgs[1]).toContain("export MENTIKO_AGENT_ATTEMPT_ID='run-1:writer:1'");
    expect(monitorShellArgs[1]).toContain("exec node ");
    expect(monitorShellArgs[1]).toContain("monitor-v2.js");
    expect(monitorSpawn[3]).toMatchObject({
      cwd: join(root, "workspace"),
      env: expect.objectContaining({ MENTIKO_AGENT_ATTEMPT_ID: "run-1:writer:1" }),
    });
  });

  it("describes unavailable workspace attribution without assuming why tracking is unavailable", async () => {
    const root = tempDir();
    mkdirSync(join(root, "workspace"), { recursive: true });
    const runJsonPath = seedRunJson(root);
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), context(root), executor);

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    expect(run.workspaceExecution.tracking).toBe("unavailable");
    const instructions = readFileSync(join(root, "artifacts", "writer-instructions.md"), "utf8");
    expect(instructions).toContain("report workspace attribution as unavailable (workspace not git-tracked)");
    expect(instructions).not.toContain("report workspace attribution as blocked");
  });

  it("does not describe a Git workspace as untracked when prior execution prevents a baseline", async () => {
    const root = tempDir();
    const workspace = initializeGitWorkspace(root);
    writeFileSync(join(root, "chain.json"), JSON.stringify({
      config: { project_root: workspace },
      agents: [{ id: "writer" }],
    }));
    const runJsonPath = seedRunJson(root);
    updateRunJson(runJsonPath, (run) => {
      if (!run) throw new Error("run fixture missing");
      return { ...run, sessions: ["previous-agent-session"] };
    });
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), {
      ...context(root),
      workspacePath: workspace,
    }, executor);

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    expect(run.workspaceExecution).toMatchObject({
      tracking: "unavailable",
      reason: expect.stringContaining("durable launch or agent execution evidence"),
    });
    const instructions = readFileSync(join(root, "artifacts", "writer-instructions.md"), "utf8");
    expect(instructions).toContain("report workspace attribution as unavailable; do not infer the task delta from HEAD");
    expect(instructions).not.toContain("workspace not git-tracked");
  });

  it("launches a Git-backed agent in its run-owned worktree with baseline evidence", async () => {
    const root = tempDir();
    const workspace = initializeGitWorkspace(root);
    writeFileSync(join(workspace, "component.ts"), "export const value = 'preexisting-dirty';\n");
    writeFileSync(join(root, "chain.json"), JSON.stringify({
      config: { project_root: workspace },
      agents: [{ id: "writer" }],
    }));
    const runJsonPath = seedRunJson(root);
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), {
      ...context(root),
      workspacePath: workspace,
    }, executor);

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    expect(run.workspaceExecution).toMatchObject({
      tracking: "git",
      isolation: "git-worktree",
      concurrentWritesIsolated: true,
      baseline: { dirtyFromHead: true },
      baselineRef: expect.stringContaining("refs/mentiko/runs/"),
      integrationRef: expect.stringContaining("refs/mentiko/runs/"),
      handoffs: [{
        agentId: "writer",
        tracking: "git",
        nodeWorkspaceRecordPath: expect.any(String),
      }],
    });
    const handoffPath = run.workspaceExecution.handoffs[0].artifactPath as string;
    const handoff = JSON.parse(readFileSync(handoffPath, "utf8"));
    expect(handoff).toMatchObject({
      kind: "workspace-handoff",
      tracking: "git",
      isolation: "git-worktree",
      concurrentWritesIsolated: true,
      workspacePath: expect.stringContaining(".internal/workspace-isolation/worktrees/"),
      nodeBaseCommit: run.workspaceExecution.baseline.snapshotCommit,
      changeSet: { summary: { filesChanged: 0 } },
    });
    const agentSpawn = executor.spawn.mock.calls.find((call) => call[0] === "workspace-writer-run-1");
    expect(agentSpawn?.[3]).toMatchObject({
      cwd: handoff.workspacePath,
      env: expect.objectContaining({ MENTIKO_PROJECT_ROOT: handoff.workspacePath }),
    });
    expect(handoff.workspacePath).not.toBe(workspace);
    expect(readFileSync(join(workspace, "component.ts"), "utf8")).toContain("preexisting-dirty");
    const instructions = readFileSync(join(root, "artifacts", "writer-instructions.md"), "utf8");
    expect(instructions).toContain("WORKSPACE EVIDENCE:");
    expect(instructions).toContain(`Run baseline artifact: ${run.workspaceExecution.baselineArtifactPath}`);
    expect(instructions).toContain(`Agent handoff artifact: ${handoffPath}`);
    expect(instructions).toContain("HEAD is not the run baseline.");
    expect(instructions).toContain("the handoff artifact changeSet is the authoritative task delta");
    expect(instructions).toContain("Isolation: dedicated Git worktree (concurrent node writes are isolated).");
    expect(instructions).toContain(`Node workspace: ${handoff.workspacePath}`);
    const nodeChainName = readdirSync(join(root, "artifacts")).find((name) => name.endsWith("-chain.json"));
    expect(nodeChainName).toBeDefined();
    const nodeChainPath = join(root, "artifacts", nodeChainName!);
    const nodeChain = JSON.parse(readFileSync(nodeChainPath, "utf8")) as { config?: { project_root?: string } };
    expect(nodeChain.config?.project_root).toBe(handoff.workspacePath);
    expect(instructions).toContain(nodeChainPath);
    expect(instructions).not.toContain(`project_root\": \"${workspace}`);
  });

  it("retains capacity and the worktree when failed startup cannot prove the agent PTY stopped", async () => {
    const root = tempDir();
    const workspace = initializeGitWorkspace(root);
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const liveSessions = new Set<string>();
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => [...liveSessions].map((name) => ({ name }))),
      spawn: jest.fn(async (name: string) => {
        liveSessions.add(name);
        return { name, pid: 123 };
      }),
      sendKeys: jest.fn(async () => {
        throw new Error("start command transport failed");
      }),
      capture: jest.fn(async () => ""),
    };

    await expect(executeLocalBootstrap(plan(root), {
      ...context(root),
      workspacePath: workspace,
    }, executor)).rejects.toThrow(
      "capacity retained because startup cleanup was not proven: PTY removal could not be proven",
    );

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    const attempt = run.runnerV2.attempts[0];
    const handoff = JSON.parse(readFileSync(run.workspaceExecution.handoffs[0].artifactPath, "utf8"));
    const nodeWorkspacePath = handoff.workspacePath as string;
    expect(attempt).toMatchObject({
      phase: "process_spawned",
      capacitySlotAcquiredAt: expect.any(String),
    });
    expect(attempt.capacitySlotReleasedAt).toBeUndefined();
    expect(liveSessions.has("workspace-writer-run-1")).toBe(true);
    expect(existsSync(nodeWorkspacePath)).toBe(true);
  });

  it("retains capacity when PTYs stop but durable startup worktree cleanup fails", async () => {
    const root = tempDir();
    const workspace = initializeGitWorkspace(root);
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const liveSessions = new Set<string>();
    const executor = {
      remove: jest.fn(async (name: string) => {
        liveSessions.delete(name);
      }),
      list: jest.fn(async () => [...liveSessions].map((name) => ({ name }))),
      spawn: jest.fn(async (name: string) => {
        liveSessions.add(name);
        return { name, pid: 123 };
      }),
      sendKeys: jest.fn(async () => {
        const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
        writeFileSync(run.workspaceExecution.handoffs[0].nodeWorkspaceRecordPath, "{invalid-json");
        throw new Error("start command transport failed");
      }),
      capture: jest.fn(async () => ""),
    };

    await expect(executeLocalBootstrap(plan(root), {
      ...context(root),
      workspacePath: workspace,
    }, executor)).rejects.toThrow(
      "capacity retained because startup cleanup was not proven",
    );

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    const attempt = run.runnerV2.attempts[0];
    const handoff = JSON.parse(readFileSync(run.workspaceExecution.handoffs[0].artifactPath, "utf8"));
    const nodeWorkspacePath = handoff.workspacePath as string;
    expect(attempt).toMatchObject({
      phase: "process_spawned",
      capacitySlotAcquiredAt: expect.any(String),
    });
    expect(attempt.capacitySlotReleasedAt).toBeUndefined();
    expect(liveSessions.size).toBe(0);
    expect(existsSync(nodeWorkspacePath)).toBe(true);
  });

  it("blocks the run and preserves a changed startup worktree instead of requeueing it", async () => {
    const root = tempDir();
    const workspace = initializeGitWorkspace(root);
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const liveSessions = new Set<string>();
    const executor = {
      remove: jest.fn(async (name: string) => {
        liveSessions.delete(name);
      }),
      list: jest.fn(async () => [...liveSessions].map((name) => ({ name }))),
      spawn: jest.fn(async (name: string) => {
        liveSessions.add(name);
        return { name, pid: 123 };
      }),
      sendKeys: jest.fn(async () => {
        const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
        const handoff = JSON.parse(readFileSync(run.workspaceExecution.handoffs[0].artifactPath, "utf8"));
        writeFileSync(join(handoff.workspacePath, "component.ts"), "export const value = 'startup-change';\n");
        throw new Error("start command transport failed");
      }),
      capture: jest.fn(async () => ""),
    };

    await expect(executeLocalBootstrap(plan(root), {
      ...context(root),
      workspacePath: workspace,
    }, executor)).resolves.toBeUndefined();

    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    const attempt = run.runnerV2.attempts[0];
    const handoff = JSON.parse(readFileSync(run.workspaceExecution.handoffs[0].artifactPath, "utf8"));
    expect(run).toMatchObject({
      status: "blocked",
      blockedReason: expect.stringContaining("changed its isolated worktree; preserved for review"),
      agents: [expect.objectContaining({ id: "writer", status: "blocked" })],
    });
    expect(attempt).toMatchObject({
      phase: "released",
      terminalReason: "interrupted_bootstrap_changes",
      capacitySlotReleasedAt: expect.any(String),
    });
    expect(liveSessions.size).toBe(0);
    expect(existsSync(handoff.workspacePath)).toBe(true);
    expect(readFileSync(join(handoff.workspacePath, "component.ts"), "utf8")).toContain("startup-change");
  });

  it("leaves watcher and watchdog ownership with the background worker", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = {
      ...executorWithCapture("claude ready >"),
      has: jest.fn(async () => false),
    };

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(executor.has).not.toHaveBeenCalled();
    expect(executor.remove).not.toHaveBeenCalledWith("mentiko-watchdog");
    expect(executor.remove).not.toHaveBeenCalledWith("mentiko-chain-watcher");
    expect(executor.spawn.mock.calls.map((call) => call[0])).not.toEqual(
      expect.arrayContaining(["mentiko-watchdog", "mentiko-chain-watcher"]),
    );
    expect(executor.spawn).toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.anything(),
    );
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      sessions: ["workspace-writer-run-1"],
      agents: [expect.objectContaining({ id: "writer", status: "running" })],
    });
  });

  it("registers a routed target that is absent from a shell-created run", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = join(root, "run.json");
    updateRunJson(runJsonPath, () => ({
      ...createRunRecord({ runId: "run-1", chainName: "Test Chain", goal: "bootstrap test" }),
      status: "running",
      agents: [],
    }));
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(JSON.parse(readFileSync(runJsonPath, "utf8"))).toMatchObject({
      status: "running",
      sessions: ["workspace-writer-run-1"],
      agents: [{
        id: "writer",
        name: "Writer",
        status: "running",
        session: "workspace-writer-run-1",
        started: expect.any(String),
      }],
    });
  });

  it("rejects a terminal run before stale state can relaunch an already completed agent", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "completed");
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(join(root, "state", "writer-run-1.state"), "session: workspace-writer-run-1\nagent_id: writer\nstatus: completed\n");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      agents: [{ id: "writer", name: "Writer", session: "workspace-writer-run-1", status: "complete" }],
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
    }));
    const executor = executorWithCapture("claude ready >");

    await expect(executeLocalBootstrap(plan(root), context(root), executor)).rejects.toThrow(
      "run run-1 is terminal (completed)",
    );

    expect(executor.spawn).not.toHaveBeenCalled();
    expect(executor.sendKeys).not.toHaveBeenCalled();
    expect(readFileSync(join(root, "state", "writer-run-1.state"), "utf8")).toContain("status: completed");
    expect(JSON.parse(readFileSync(runJsonPath, "utf8"))).toMatchObject({
      status: "completed",
      runnerV2: { attempts: [expect.objectContaining({ phase: "completed" })] },
    });
  });

  it("rejects an unscoped relaunch when the target AgentAttempt is terminal", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      agents: [{ id: "writer", name: "Writer", session: "writer-run-1", status: "complete" }],
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
    }));
    const executor = executorWithCapture("claude ready >");

    await expect(executeLocalBootstrap(plan(root), context(root), executor)).rejects.toThrow(
      "agent writer has terminal attempt run-1:writer:1 (completed)",
    );
    expect(executor.spawn).not.toHaveBeenCalled();
  });

  it("allows the resume route's durable resumedAt to create a fresh typed attempt", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      resumedAt: "2026-07-15T00:02:00.000Z",
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
    }));
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(executor.spawn).toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.objectContaining({ cwd: join(root, "workspace") }),
    );
    const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
    expect(run.runnerV2.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "run-1:writer:1", phase: "completed" }),
      expect.objectContaining({ id: "run-1:writer:2", leaseId: "workspace-writer-run-1" }),
    ]));
  });

  it("moves a rejected attempt's summary and completion event aside before the resumed attempt starts", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      resumedAt: "2026-07-15T00:02:00.000Z",
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "stuck",
          desiredPhase: "stuck",
          observedPhase: "stuck",
          terminalReason: "instruction_submission_unconfirmed",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
    }));
    const bootstrapPlan = plan(root);
    const oldTime = new Date("2026-07-15T00:01:00.000Z");
    mkdirSync(bootstrapPlan.artifactsDir, { recursive: true });
    mkdirSync(bootstrapPlan.eventsDir, { recursive: true });
    const summary = join(bootstrapPlan.artifactsDir, "writer-summary.json");
    writeFileSync(summary, JSON.stringify({ status: "partial" }));
    utimesSync(summary, oldTime, oldTime);
    const leftover = (source: string) => serializeRunnerEvent({
      event: "done", source, runId: "run-1", timestamp: oldTime.toISOString(), processed: false,
    });
    writeFileSync(join(bootstrapPlan.eventsDir, "run-1-writer-done.event"), leftover("writer"));
    writeFileSync(join(bootstrapPlan.eventsDir, "run-1-editor-done.event"), leftover("editor"));

    await executeLocalBootstrap(bootstrapPlan, context(root), executorWithCapture("claude ready >"));

    // the old verdict and the old "done" can no longer complete this attempt
    expect(existsSync(summary)).toBe(false);
    expect(readdirSync(bootstrapPlan.artifactsDir)).toContain("writer-summary.before-run-1-writer-2.json");
    expect(readdirSync(bootstrapPlan.eventsDir).filter((name) => name.endsWith(".event")))
      .toEqual(["run-1-editor-done.event"]);
    expect(readdirSync(join(bootstrapPlan.eventsDir, "archive"))).toContain("run-1-writer-done.event");
  });

  it("admits a routed revisit only through an authorization scoped to the same agent and launch job", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    const job = persistRoutedLaunchJob({
      runJsonPath,
      occurrenceId: "run-1:step-two:two-done",
      runId: "run-1",
      runDir: root,
      chainPath: join(root, "chain.json"),
      targetAgentIds: ["writer"],
      now: new Date("2026-07-15T00:01:30.000Z"),
    });
    claimRoutedLaunchJob({
      runJsonPath,
      jobId: job.id,
      ownerId: "gate-owner",
      pid: process.pid,
      leaseMs: 60_000,
    });
    updateRunJson(runJsonPath, (run) => {
      if (!run) throw new Error("run.json not found");
      const runnerV2 = run.runnerV2;
      if (!isRecord(runnerV2)) throw new Error("runnerV2 state missing from run fixture");
      return {
        ...run,
        runnerV2: {
          ...runnerV2,
          attempts: [{
            id: "run-1:writer:1",
            runId: "run-1",
            agentId: "writer",
            phase: "completed",
            desiredPhase: "completed",
            observedPhase: "completed",
            terminalReason: "completed_from_event",
            instructionLedger: [],
            recoveryDecisionCount: 0,
            createdAt: "2026-07-15T00:00:00.000Z",
            updatedAt: "2026-07-15T00:01:00.000Z",
            transitions: [],
          }],
        },
        relaunchAuthorizations: {
          writer: { launchJobId: job.id, authorizedAt: "2026-07-15T00:02:00.000Z" },
        },
      };
    });
    const routedContext = {
      ...context(root),
      env: {
        ...context(root).env,
        MENTIKO_LAUNCH_JOB_ID: job.id,
        MENTIKO_LAUNCH_JOB_OWNER_ID: "gate-owner",
        MENTIKO_COMPLETION_OCCURRENCE_ID: job.occurrenceId,
      },
    };
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), routedContext, executor);

    expect(executor.spawn).toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.objectContaining({ cwd: join(root, "workspace") }),
    );
  });

  it("does not admit a second terminal agent on an authorization scoped to another agent", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
      // scoped to a different agent in the same run: must not admit writer
      relaunchAuthorizations: {
        designer: { launchJobId: "job-revisit", authorizedAt: "2026-07-15T00:02:00.000Z" },
      },
    }));
    const routedContext = {
      ...context(root),
      env: { ...context(root).env, MENTIKO_LAUNCH_JOB_ID: "job-revisit" },
    };
    const executor = executorWithCapture("claude ready >");

    await expect(executeLocalBootstrap(plan(root), routedContext, executor)).rejects.toThrow(
      "agent writer has terminal attempt run-1:writer:1 (completed)",
    );
    expect(executor.spawn).not.toHaveBeenCalled();
  });

  it("does not admit a terminal agent when the authorization names a different launch job", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
      relaunchAuthorizations: {
        writer: { launchJobId: "job-first-visit", authorizedAt: "2026-07-15T00:02:00.000Z" },
      },
    }));
    const routedContext = {
      ...context(root),
      env: { ...context(root).env, MENTIKO_LAUNCH_JOB_ID: "job-revisit" },
    };
    const executor = executorWithCapture("claude ready >");

    await expect(executeLocalBootstrap(plan(root), routedContext, executor)).rejects.toThrow(
      "agent writer has terminal attempt run-1:writer:1 (completed)",
    );
    expect(executor.spawn).not.toHaveBeenCalled();
  });

  it("admits a retry authorization once and refuses after the new attempt is terminal", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    updateRunJson(runJsonPath, (run) => ({
      ...run!,
      runnerV2: {
        attempts: [{
          id: "run-1:writer:1",
          runId: "run-1",
          agentId: "writer",
          phase: "completed",
          desiredPhase: "completed",
          observedPhase: "completed",
          terminalReason: "completed_from_event",
          instructionLedger: [],
          recoveryDecisionCount: 0,
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:01:00.000Z",
          transitions: [],
        }],
      },
    }));
    authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer" }); // retry path: no launchJobId
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), context(root), executor);
    const spawnsAfterFirst = executor.spawn.mock.calls.length;
    expect(spawnsAfterFirst).toBeGreaterThan(0);

    const second = JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2.attempts
      .find((attempt: { id: string }) => attempt.id === "run-1:writer:2");
    expect(second).toBeTruthy(); // the authorization admitted exactly one new attempt
    transitionAgentAttempt({ runJsonPath, attemptId: second.id, to: "completed" });

    await expect(executeLocalBootstrap(plan(root), context(root), executor)).rejects.toThrow(
      "agent writer has terminal attempt run-1:writer:2 (completed)",
    );
    expect(executor.spawn.mock.calls.length).toBe(spawnsAfterFirst); // refused: nothing new spawned
  });

  it("keeps separate authorizations for different agents in the same run", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }, { id: "designer" }] }));
    const runJsonPath = seedRunJson(root, "running");
    const job = persistRoutedLaunchJob({
      runJsonPath,
      occurrenceId: "run-1:step-two:two-done",
      runId: "run-1",
      runDir: root,
      chainPath: join(root, "chain.json"),
      targetAgentIds: ["designer"],
    });
    claimRoutedLaunchJob({
      runJsonPath,
      jobId: job.id,
      ownerId: "gate-owner",
      pid: process.pid,
      leaseMs: 60_000,
    });
    const terminalAttempt = (agentId: string) => ({
      id: `run-1:${agentId}:1`,
      runId: "run-1",
      agentId,
      phase: "completed",
      desiredPhase: "completed",
      observedPhase: "completed",
      terminalReason: "completed_from_event",
      instructionLedger: [],
      recoveryDecisionCount: 0,
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:01:00.000Z",
      transitions: [],
    });
    updateRunJson(runJsonPath, (run) => {
      if (!run) throw new Error("run.json not found");
      const runnerV2 = run.runnerV2;
      if (!isRecord(runnerV2)) throw new Error("runnerV2 state missing from run fixture");
      return {
        ...run,
        runnerV2: {
          ...runnerV2,
          attempts: [terminalAttempt("writer"), terminalAttempt("designer")],
        },
      };
    });
    authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer" }); // retry relaunch of A
    authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "designer", launchJobId: job.id }); // routed revisit of B

    const map = JSON.parse(readFileSync(runJsonPath, "utf8")).relaunchAuthorizations;
    expect(Object.keys(map).sort()).toEqual(["designer", "writer"]); // B must not overwrite A

    const executor = executorWithCapture("claude ready >");
    await executeLocalBootstrap(plan(root), context(root), executor); // A, direct bootstrap — admitted
    await executeLocalBootstrap(routedPlan(root, "designer", "Designer", "designer-done"), {
      ...context(root),
      env: {
        ...context(root).env,
        MENTIKO_LAUNCH_JOB_ID: job.id,
        MENTIKO_LAUNCH_JOB_OWNER_ID: "gate-owner",
        MENTIKO_COMPLETION_OCCURRENCE_ID: job.occurrenceId,
      },
    }, executor); // B, routed bootstrap — admitted
    const attempts = JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2.attempts
      .map((attempt: { id: string }) => attempt.id);
    expect(attempts).toEqual(expect.arrayContaining(["run-1:writer:2", "run-1:designer:2"])); // both admitted
    expect(executor.spawn.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  describe("same-agent retry and routed revisit authorizations coexist (#25)", () => {
    const terminalWriter = {
      id: "run-1:writer:1",
      runId: "run-1",
      agentId: "writer",
      phase: "completed",
      desiredPhase: "completed",
      observedPhase: "completed",
      terminalReason: "completed_from_event",
      instructionLedger: [],
      recoveryDecisionCount: 0,
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:01:00.000Z",
      transitions: [],
    };

    function seedSameAgentRun() {
      const root = tempDir();
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      const runJsonPath = seedRunJson(root, "running");
      const job = persistRoutedLaunchJob({
        runJsonPath,
        occurrenceId: "run-1:writer:writer-done",
        runId: "run-1",
        runDir: root,
        chainPath: join(root, "chain.json"),
        targetAgentIds: ["writer"],
      });
      claimRoutedLaunchJob({ runJsonPath, jobId: job.id, ownerId: "gate-owner", pid: process.pid, leaseMs: 60_000 });
      updateRunJson(runJsonPath, (run) => ({
        ...run!,
        runnerV2: { ...(run!.runnerV2 as object), attempts: [terminalWriter] },
      }));
      const routedContext = {
        ...context(root),
        env: {
          ...context(root).env,
          MENTIKO_LAUNCH_JOB_ID: job.id,
          MENTIKO_LAUNCH_JOB_OWNER_ID: "gate-owner",
          MENTIKO_COMPLETION_OCCURRENCE_ID: job.occurrenceId,
        },
      };
      return { root, runJsonPath, job, routedContext };
    }

    function writerAttemptIds(runJsonPath: string) {
      return (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2.attempts as Array<{ id: string; launchJobId?: string }>)
        .filter((attempt) => attempt.id.startsWith("run-1:writer:"))
        .map((attempt) => [attempt.id, attempt.launchJobId ?? null]);
    }

    it("scenario A: a retry authorization is not overwritten by a later routed revisit", async () => {
      const { root, runJsonPath, job, routedContext } = seedSameAgentRun();
      authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer" });
      authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer", launchJobId: job.id });

      const stored = JSON.parse(readFileSync(runJsonPath, "utf8")).relaunchAuthorizations.writer;
      expect(Object.keys(stored).sort()).toEqual(["direct", `job:${job.id}`]);

      const executor = executorWithCapture("claude ready >");
      await executeLocalBootstrap(plan(root), context(root), executor);
      transitionAgentAttempt({ runJsonPath, attemptId: "run-1:writer:2", to: "completed" });
      await executeLocalBootstrap(plan(root), routedContext, executor);
      transitionAgentAttempt({ runJsonPath, attemptId: "run-1:writer:3", to: "completed" });

      expect(writerAttemptIds(runJsonPath)).toEqual([
        ["run-1:writer:1", null],
        ["run-1:writer:2", null],
        ["run-1:writer:3", job.id],
      ]);
      await expect(executeLocalBootstrap(plan(root), context(root), executor)).rejects.toThrow(
        "agent writer has terminal attempt run-1:writer:3 (completed)",
      );
    });

    it("scenario B: a routed authorization is not overwritten by a later retry", async () => {
      const { root, runJsonPath, job, routedContext } = seedSameAgentRun();
      authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer", launchJobId: job.id });
      authorizeTypedRelaunch(runJsonPath, "run-1", { agentId: "writer" });

      const stored = JSON.parse(readFileSync(runJsonPath, "utf8")).relaunchAuthorizations.writer;
      expect(Object.keys(stored).sort()).toEqual(["direct", `job:${job.id}`]);

      const executor = executorWithCapture("claude ready >");
      await executeLocalBootstrap(plan(root), routedContext, executor);
      transitionAgentAttempt({ runJsonPath, attemptId: "run-1:writer:2", to: "completed" });
      await executeLocalBootstrap(plan(root), context(root), executor);
      transitionAgentAttempt({ runJsonPath, attemptId: "run-1:writer:3", to: "completed" });

      expect(writerAttemptIds(runJsonPath)).toEqual([
        ["run-1:writer:1", null],
        ["run-1:writer:2", job.id],
        ["run-1:writer:3", null],
      ]);
      await expect(executeLocalBootstrap(plan(root), routedContext, executor)).rejects.toThrow(
        "agent writer has terminal attempt run-1:writer:3 (completed)",
      );
    });
  });

  it("makes two absent fan-out targets durably acceptable through real bootstrap registration", async () => {
    const root = tempDir();
    const runJsonPath = join(root, "run.json");
    writeFileSync(join(root, "chain.json"), JSON.stringify({
      agents: [{ id: "writer" }, { id: "designer" }, { id: "editor" }],
    }));
    updateRunJson(runJsonPath, () => ({
      ...createRunRecord({ runId: "run-1", chainName: "Test Chain", goal: "bootstrap test" }),
      status: "running",
      agents: [{ id: "writer", name: "Writer", session: "writer-run-1", status: "complete" }],
      sessions: ["writer-run-1"],
    }));
    const executor = executorWithCapture("claude ready >");
    const designer = routedPlan(root, "designer", "Designer", "designer-done");
    const editor = routedPlan(root, "editor", "Editor", "editor-done");

    await executeLocalBootstrap(designer, context(root), executor);
    await executeLocalBootstrap(editor, context(root), executor);

    const adapterContext = { runJsonPath, stateDir: join(root, "state") };
    expect(startLaunch({
      kind: "fan-out",
      agentIds: ["designer"],
      command: "must not spawn: designer already accepted",
      env: { MENTIKO_RUN_ID: "run-1" },
    }, adapterContext)).toMatchObject({
      targets: [expect.objectContaining({ agentId: "designer", session: "workspace-designer-run-1" })],
    });
    expect(startLaunch({
      kind: "fan-out",
      agentIds: ["editor"],
      command: "must not spawn: editor already accepted",
      env: { MENTIKO_RUN_ID: "run-1" },
    }, adapterContext)).toMatchObject({
      targets: [expect.objectContaining({ agentId: "editor", session: "workspace-editor-run-1" })],
    });
    expect(JSON.parse(readFileSync(runJsonPath, "utf8"))).toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({ id: "designer", status: "running", session: "workspace-designer-run-1" }),
        expect.objectContaining({ id: "editor", status: "running", session: "workspace-editor-run-1" }),
      ]),
    });
  });

  it("blocks before pty launch when chain concurrency cap is full", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root, "running");
    createRunRecordFile(root, {
      ...createRunRecord({ runId: "run-existing", chainName: "Existing Chain", goal: "hold capacity" }),
      status: "running",
      sessions: ["other-agent"],
      agents: [{ id: "other", name: "Other", session: "other-agent", status: "running" }],
    });
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), {
      ...context(root),
      env: {
        ...context(root).env,
        MENTIKO_MAX_CONCURRENT_CHAINS: "1",
        MENTIKO_CAP_MAX_WAIT_SECS: "0",
        MENTIKO_CAP_POLL_SECS: "0.01",
      },
    }, executor);

    expect(executor.remove).not.toHaveBeenCalled();
    expect(executor.spawn).not.toHaveBeenCalled();
    expect(executor.sendKeys).not.toHaveBeenCalled();
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      status: "blocked",
      status_message: expect.stringContaining("concurrency cap: waited"),
      agents: [expect.objectContaining({ id: "writer", status: "blocked" })],
    });
    const attempts = (run.runnerV2 || {}).attempts || [];
    expect(attempts[0]).toMatchObject({
      phase: "human_action_required",
      terminalReason: "concurrency_cap_blocked",
    });
  });

  it("promotes pending to running before pty launch when a chain cap slot is available", async () => {
    const root = tempDir();
    writeProfile(root, { enabled: true, ready_patterns: [{ name: "ready", value: "claude ready" }] });
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture("claude ready >");

    await executeLocalBootstrap(plan(root), {
      ...context(root),
      env: {
        ...context(root).env,
        MENTIKO_MAX_CONCURRENT_CHAINS: "1",
      },
    }, executor);

    expect(executor.spawn).toHaveBeenCalledWith(
      "workspace-writer-run-1",
      expect.any(String),
      [],
      expect.objectContaining({ cwd: join(root, "workspace") }),
    );
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      status: "running",
      sessions: ["workspace-writer-run-1"],
      agents: [expect.objectContaining({ id: "writer", status: "running" })],
    });
    const attempts = (run.runnerV2 || {}).attempts || [];
    expect(attempts[0]?.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: "lease_acquired" }),
      expect.objectContaining({ to: "pty_allocated" }),
    ]));
  });

  it("retries bare enters until the composer accepts the pasted instructions", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    // readiness poll sees a booted CLI; the first two post-send captures show
    // the composer still holding the paste (enter swallowed during boot),
    // then it clears after a bare-enter retry.
    const captures = [
      "claude ready >",
      "❯ [Pasted text #1 +7 lines]\n  statusline",
      "❯ Read instructions\n  statusline",
      "❯ \n  statusline",
      "❯ \n  statusline",
    ];
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async () => {}),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => captures.length > 1 ? captures.shift()! : captures[0]),
    };

    await executeLocalBootstrap(plan(root), {
      chainPath: join(root, "chain.json"),
      runDir: root,
      runId: "run-1",
      chainId: "test-chain",
      chainName: "Test Chain",
      logFd: 1,
      cwd: "/repo",
      env: { NODE_ENV: "test", RUNS_DIR: root, MENTIKO_ORG_ROOT: root, PATH: "/bin" },
    }, executor);

    expect(executor.sendRaw).toHaveBeenCalledWith("workspace-writer-run-1", "\r");
    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("keeps pressing enter until Codex stops ignoring it while it is still loading (#351)", async () => {
    // Codex draws its composer and takes text several seconds before it acts on
    // enter. Four quick retries were all spent in that gap.
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const pointer = plan(root).instructionPointer;
    let enters = 0;
    const executor = {
      ...executorWithCapture("claude ready >"),
      sendRaw: jest.fn(async () => { enters += 1; }),
    };
    executor.capture.mockImplementation(async () => {
      if (!executor.sendKeys.mock.calls.flat().join(" ").includes("writer-instructions.md")) return "claude ready >";
      return enters < 7 ? `› ${pointer}\n${"─".repeat(60)}\n  ? for shortcuts` : "• Working (0s • esc to interrupt)\n› Ask Codex to do anything";
    });

    await executeLocalBootstrap(plan(root), context(root), executor);

    const attempts = JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2.attempts;
    expect(attempts[0]?.phase).toBe("instructions_submitted");
    expect(enters).toBe(7);
  });

  it("gives a slow CLI 45 seconds to accept the instructions by default (#351)", async () => {
    const previousDeadline = process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
    delete process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
    const realNow = Date.now.bind(Date);
    let skippedMs = 0;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => realNow() + skippedMs);
    try {
      const root = tempDir();
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      const runJsonPath = seedRunJson(root);
      const pointer = plan(root).instructionPointer;
      const executor = executorWithCapture("claude ready >");
      executor.capture.mockImplementation(async () => {
        if (!executor.sendKeys.mock.calls.flat().join(" ").includes("writer-instructions.md")) return "claude ready >";
        if (skippedMs > 0) return "• Working (0s • esc to interrupt)\n› Ask Codex to do anything";
        skippedMs = 45_000;
        return `› ${pointer}\n${"─".repeat(60)}\n  ? for shortcuts`;
      });

      await executeLocalBootstrap(plan(root), context(root), executor);

      const attempts = JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2.attempts;
      expect(attempts[0]?.phase).toBe("instructions_submitted");
    } finally {
      clock.mockRestore();
      if (previousDeadline !== undefined) process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = previousDeadline;
    }
  });

  it("confirms Codex instruction delivery from its working state without a transcript profile", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const bootstrapPlan = plan(root);
    let instructionPointerSent = false;
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => {
        if (text.includes(bootstrapPlan.instructionPath)) instructionPointerSent = true;
      }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => instructionPointerSent
        ? "› Ask Codex to do anything\n• Working (0s • esc to interrupt)"
        : "claude ready >"),
    };

    await executeLocalBootstrap(bootstrapPlan, context(root), executor);

    expect(executor.sendRaw).not.toHaveBeenCalled();
    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("confirms Codex instruction delivery from the attempt's transcript user message", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const transcriptRoot = join(root, "codex-logs");
    mkdirSync(transcriptRoot, { recursive: true });
    const profilePath = join(root, "codex-profile.json");
    const transcriptPath = join(transcriptRoot, "codex.jsonl");
    writeFileSync(profilePath, JSON.stringify({ log_path: transcriptRoot }));
    const bootstrapPlan = plan(root);
    bootstrapPlan.runContextExports.MENTIKO_AGENT_PROFILE_PATH = profilePath;
    let instructionPointerSent = false;
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => {
        if (!text.includes(bootstrapPlan.instructionPath)) return;
        instructionPointerSent = true;
        const timestamp = new Date().toISOString();
        writeFileSync(transcriptPath, [
          { type: "session_meta", timestamp, payload: { cwd: bootstrapPlan.projectRoot } },
          { type: "event_msg", timestamp, payload: { type: "user_message", message: text } },
        ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => instructionPointerSent ? "› Ask Codex to do anything" : "claude ready >"),
    };

    await executeLocalBootstrap(bootstrapPlan, context(root), executor);

    expect(executor.sendRaw).not.toHaveBeenCalled();
    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("ignores a prior attempt's Codex transcript when confirming the current pointer", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    const transcriptRoot = join(root, "codex-logs");
    mkdirSync(transcriptRoot, { recursive: true });
    const profilePath = join(root, "codex-profile.json");
    writeFileSync(profilePath, JSON.stringify({ log_path: transcriptRoot }));
    const bootstrapPlan = plan(root);
    bootstrapPlan.runContextExports.MENTIKO_AGENT_PROFILE_PATH = profilePath;
    const oldTimestamp = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(transcriptRoot, "prior-attempt.jsonl"), [
      { type: "session_meta", timestamp: oldTimestamp, payload: { cwd: bootstrapPlan.projectRoot } },
      { type: "event_msg", timestamp: oldTimestamp, payload: { type: "user_message", message: bootstrapPlan.instructionPointer } },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    let instructionPointerSent = false;
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => {
        if (text.includes(bootstrapPlan.instructionPath)) instructionPointerSent = true;
      }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => instructionPointerSent ? "› Ask Codex to do anything" : "claude ready >"),
    };

    await executeLocalBootstrap(bootstrapPlan, context(root), executor);

    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("stuck");
    expect(attempts[0]?.terminalReason).toBe("instruction_submission_unconfirmed");
  });

  it("does not record submission while the composer is absent during startup", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    let instructionPointerSent = false;
    let phaseWhileComposerAbsent: string | undefined;
    const postSendCaptures = [
      "claude: finishing startup...",
      "❯ Read the instructions file",
      "❯ ",
    ];
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => {
        if (text.includes("-instructions.md")) instructionPointerSent = true;
      }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => {
        if (!instructionPointerSent) return "claude ready >";
        const output = postSendCaptures.shift() || "❯ ";
        if (output === "claude: finishing startup...") {
          phaseWhileComposerAbsent = JSON.parse(readFileSync(runJsonPath, "utf8"))
            .runnerV2.attempts[0].phase;
        }
        return output;
      }),
    };

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(phaseWhileComposerAbsent).toBe("ready_for_instructions");
    expect(executor.sendRaw).toHaveBeenCalledTimes(2);
    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("marks the attempt stuck when the composer never accepts the paste", async () => {
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    let sent = false;
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => { if (text.includes("writer-instructions.md")) sent = true; }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => sent ? "❯ [Pasted text #1 +7 lines]\n  statusline" : "claude ready >"),
    };

    await executeLocalBootstrap(plan(root), {
      chainPath: join(root, "chain.json"),
      runDir: root,
      runId: "run-1",
      chainId: "test-chain",
      chainName: "Test Chain",
      logFd: 1,
      cwd: "/repo",
      env: { NODE_ENV: "test", RUNS_DIR: root, MENTIKO_ORG_ROOT: root, PATH: "/bin" },
    }, executor);

    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("stuck");
    expect(executor.sendRaw.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(executor.sendRaw.mock.calls.length).toBeLessThanOrEqual(4);
    // session must be left alive for monitor rescue, and the monitor must
    // still be watching it
    expect(executor.remove).toHaveBeenCalledTimes(2); // only the pre-spawn idempotent removes
    expect(executor.spawn).toHaveBeenLastCalledWith(
      "monitor-workspace-writer-run-1",
      expect.any(String),
      ["-c", "export MENTIKO_AGENT_ATTEMPT_ID='run-1:writer:1'; monitor-chain-agent workspace-writer-run-1"],
      expect.anything(),
    );
  });

  it("bounds a stalled composer capture by the submission deadline and leaves monitor recovery active", async () => {
    const previousDeadline = process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
    process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = "20";
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-07-09T00:00:00.000Z"));

    try {
      const root = tempDir();
      const runJsonPath = seedRunJson(root);
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      let captureCount = 0;
      const executor = {
        remove: jest.fn(async () => {}),
        list: jest.fn(async () => []),
        spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
        sendKeys: jest.fn(async () => {}),
        sendRaw: jest.fn(async () => {}),
        capture: jest.fn(() => {
          captureCount += 1;
          if (captureCount === 1) return Promise.resolve("claude ready >");
          // Models the PTY client's independent 10s socket timeout. The
          // submission confirmation must finish at 20ms without waiting for it.
          return new Promise<string>((resolve) => setTimeout(() => resolve("❯ Read instructions"), 10_000));
        }),
      };

      const startedAt = Date.now();
      const bootstrap = executeLocalBootstrap(plan(root), context(root), executor);
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(20);
      await expect(bootstrap).resolves.toBeUndefined();

      expect(Date.now() - startedAt).toBeLessThanOrEqual(20);
      expect(executor.capture).toHaveBeenCalledTimes(2);
      expect(executor.sendRaw).not.toHaveBeenCalled();
      const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
      expect(attempts[0]?.phase).toBe("stuck");
      expect(executor.spawn).toHaveBeenLastCalledWith(
        "monitor-workspace-writer-run-1",
        expect.any(String),
        ["-c", "export MENTIKO_AGENT_ATTEMPT_ID='run-1:writer:1'; monitor-chain-agent workspace-writer-run-1"],
        expect.anything(),
      );
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
      if (previousDeadline === undefined) delete process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
      else process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = previousDeadline;
    }
  });

  it("bounds a stalled bare-enter retry by the submission deadline", async () => {
    const previousDeadline = process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
    process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = "20";
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-07-09T00:00:00.000Z"));

    try {
      const root = tempDir();
      const runJsonPath = seedRunJson(root);
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      const captures = ["claude ready >", "❯ Read instructions"];
      const executor = {
        remove: jest.fn(async () => {}),
        list: jest.fn(async () => []),
        spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
        sendKeys: jest.fn(async () => {}),
        sendRaw: jest.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 10_000))),
        capture: jest.fn(async () => captures.shift() || "❯ Read instructions"),
      };

      const startedAt = Date.now();
      const bootstrap = executeLocalBootstrap(plan(root), context(root), executor);
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(20);
      await expect(bootstrap).resolves.toBeUndefined();

      expect(Date.now() - startedAt).toBeLessThanOrEqual(20);
      expect(executor.sendRaw).toHaveBeenCalledTimes(1);
      const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
      expect(attempts[0]?.phase).toBe("stuck");
      expect(executor.spawn).toHaveBeenLastCalledWith(
        "monitor-workspace-writer-run-1",
        expect.any(String),
        ["-c", "export MENTIKO_AGENT_ATTEMPT_ID='run-1:writer:1'; monitor-chain-agent workspace-writer-run-1"],
        expect.anything(),
      );
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
      if (previousDeadline === undefined) delete process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS;
      else process.env.MENTIKO_RUNNER_V2_SUBMISSION_DEADLINE_MS = previousDeadline;
    }
  });

  it("submits instructions for a profile-less agent in legacy mode (v1: missing profile is unknown, not blocked)", async () => {
    const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
    delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    // no readiness glyph, no known prompt token: the killed isLikelyAgentPrompt
    // heuristic would have polled to a timeout here; v1 treats a missing profile
    // as unknown -> legacy proceeds.
    const executor = executorWithCapture("plain zsh shell with no ready glyph");

    try {
      const noProfilePlan = { ...plan(root) };
      delete noProfilePlan.profileId;
      delete noProfilePlan.profilePath;
      await executeLocalBootstrap(noProfilePlan, context(root), executor);
    } finally {
      if (previous !== undefined) process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
    }

    expect(executor.sendKeys).toHaveBeenCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
    const attempts = (JSON.parse(readFileSync(join(root, "run.json"), "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("blocks a profile-less agent at the readiness deadline under fail-closed (no instructions)", async () => {
    const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
    process.env.MENTIKO_READINESS_FAIL_CLOSED = "1";
    const root = tempDir();
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture("plain zsh shell");

    try {
      const noProfilePlan = { ...plan(root) };
      delete noProfilePlan.profileId;
      delete noProfilePlan.profilePath;
      noProfilePlan.runContextExports = {
        ...noProfilePlan.runContextExports,
        MENTIKO_CLI_READY_TIMEOUT: "0.1",
        MENTIKO_CLI_READY_POLL: "0.02",
      };
      await executeLocalBootstrap(noProfilePlan, context(root), executor);
    } finally {
      if (previous === undefined) delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
      else process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
    }

    expect(executor.sendKeys).toHaveBeenCalledTimes(1);
    expect(executor.remove).toHaveBeenCalledTimes(1);
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      status: "blocked",
      completed: expect.any(String),
      blockedReason: expect.stringContaining("startup_recovery:unknown"),
      agents: [expect.objectContaining({ id: "writer", status: "blocked" })],
    });
    expect(run.agents[0].completed).toBeUndefined();
    expect(readFileSync(join(root, "state", "writer-run-1.state"), "utf8")).toContain("status: blocked");
    expect(readFileSync(join(root, "artifacts", "writer-startup-capture.txt"), "utf8")).toBe("plain zsh shell");
    expect(JSON.parse(readFileSync(join(root, "artifacts", "writer-startup-readiness.json"), "utf8"))).toMatchObject({
      status: "unknown",
    });
    const attempts = (run.runnerV2 || {}).attempts || [];
    expect(attempts[0]).toMatchObject({ terminalReason: "readiness_deadline_expired" });
    expect(attempts[0]?.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: "startup_failed", reason: "readiness_deadline_expired" }),
    ]));
  });

  it("uses the selected profile ready pattern instead of generic prompt heuristics", async () => {
    const root = tempDir();
    writeProfile(root, {
      enabled: true,
      ready_patterns: [{ name: "provider-ready", type: "text", value: "Provider boot complete" }],
    });
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture("Provider boot complete\nno prompt glyph yet");

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(executor.sendKeys).toHaveBeenCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
    const attempts = (JSON.parse(readFileSync(join(root, "run.json"), "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });

  it("applies a bounded typed startup recovery decision before submitting instructions", async () => {
    const root = tempDir();
    const profilesDir = join(root, "profiles");
    const advisorCli = join(root, "advisor-cli.sh");
    writeProfile(root, {
      enabled: true,
      ready_patterns: [{ name: "ready", type: "text", value: "Provider boot complete" }],
      recoverable_patterns: [{ name: "press-enter", type: "text", value: "Press Enter", action: "recover", risk: "low" }],
    });
    writeFileSync(advisorCli, [
      "#!/usr/bin/env bash",
      "cat >/dev/null",
      "printf '%s\\n' '{\"action\":\"send_keys\",\"keys\":[\"ENTER\"],\"confidence\":0.99,\"risk\":\"low\",\"reason\":\"benign startup prompt\"}'",
      "",
    ].join("\n"));
    chmodSync(advisorCli, 0o700);
    writeFileSync(join(profilesDir, "advisor.json"), JSON.stringify({
      id: "advisor",
      name: "Advisor",
      cli: advisorCli,
      isAdvisorDefault: true,
    }));
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    const runJsonPath = seedRunJson(root);
    let captureCount = 0;
    let instructionPointerSent = false;
    const executor = {
      remove: jest.fn(async () => {}),
      list: jest.fn(async () => []),
      spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
      sendKeys: jest.fn(async (_name: string, text: string) => {
        if (text.includes("-instructions.md")) instructionPointerSent = true;
      }),
      sendRaw: jest.fn(async () => {}),
      capture: jest.fn(async () => {
        if (instructionPointerSent) return "Provider boot complete\n❯ ";
        captureCount += 1;
        return captureCount === 1 ? "Press Enter to continue" : "Provider boot complete";
      }),
    };
    const recoveryPlan = plan(root);
    recoveryPlan.runContextExports = {
      ...recoveryPlan.runContextExports,
      AGENT_PROFILES_DIR: profilesDir,
      MENTIKO_STARTUP_RECOVERY: "1",
      MENTIKO_STARTUP_RECOVERY_MAX: "1",
    };

    await executeLocalBootstrap(recoveryPlan, context(root), executor);

    expect(executor.sendRaw).toHaveBeenCalledWith("workspace-writer-run-1", "\r");
    expect(readFileSync(join(root, "artifacts", "writer-startup-recovery-decisions.jsonl"), "utf8")).toContain(
      "\"action\":\"send_keys\"",
    );
    const attempts = (JSON.parse(readFileSync(runJsonPath, "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]).toMatchObject({
      phase: "instructions_submitted",
      recoveryDecisionCount: 1,
    });
  });

  it.each([
    {
      label: "blocked",
      readiness: { enabled: true, blocked_patterns: [{ name: "auth-required", value: "Log in required", action: "block" }] },
      output: "Log in required\nclaude ready >",
      terminalPhase: "human_action_required",
      reason: "readiness_policy_blocked",
    },
    {
      label: "recover",
      readiness: { enabled: true, recoverable_patterns: [{ name: "mcp-auth", value: "MCP auth refresh needed", action: "recover" }] },
      output: "MCP auth refresh needed\nclaude ready >",
      terminalPhase: "startup_failed",
      reason: "readiness_policy_recoverable",
    },
    {
      label: "retry",
      readiness: { enabled: true, retry_patterns: [{ name: "rate-limit", value: "Rate limit exceeded", action: "retry" }] },
      output: "Rate limit exceeded\nclaude ready >",
      terminalPhase: "startup_failed",
      reason: "readiness_policy_retry",
    },
  ])("blocks without killing the session when the selected profile reports $label readiness", async ({ readiness, output, terminalPhase, reason }) => {
    const root = tempDir();
    writeProfile(root, readiness);
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture(output);

    await executeLocalBootstrap(plan(root), context(root), executor);

    expect(executor.sendKeys).toHaveBeenCalledTimes(1);
    expect(executor.remove).toHaveBeenCalledTimes(1);
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      status: "blocked",
      blockedReason: expect.stringContaining("startup_recovery:"),
      agents: [expect.objectContaining({ id: "writer", status: "blocked" })],
    });
    expect(readFileSync(join(root, "state", "writer-run-1.state"), "utf8")).toContain("status: blocked");
    expect(readFileSync(join(root, "artifacts", "writer-startup-capture.txt"), "utf8")).toBe(output);
    expect(JSON.parse(readFileSync(join(root, "artifacts", "writer-startup-readiness.json"), "utf8"))).toMatchObject({
      status: readiness.recoverable_patterns ? "recover" : readiness.retry_patterns ? "retry" : "blocked",
    });
    const attempts = (run.runnerV2 || {}).attempts || [];
    expect(attempts[0]).toMatchObject({ terminalReason: reason });
    expect(attempts[0]?.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: terminalPhase, reason }),
    ]));
  });

  describe("codex startup hold (#123): banner must not pass readiness while Waiting for startup is on screen", () => {
    const startupScreen = "OpenAI Codex (v0.169.0)\nWaiting for startup  · esc cancel";
    const bannerScreen = "OpenAI Codex (v0.169.0)";

    function writeCodexProfile(root: string) {
      mkdirSync(join(root, "profiles"), { recursive: true });
      // Saved on-disk codex profile: banner ready pattern only, no startup
      // pattern — the hold must come from the built-in cli rule, not the file.
      writeFileSync(join(root, "profiles", "default.json"), JSON.stringify({
        id: "default",
        name: "Default",
        cli: "codex",
        readiness: { enabled: true, ready_patterns: [{ name: "codex tui banner", type: "text", value: "OpenAI Codex (v", action: "ready", risk: "low", enabled: true }] },
      }));
    }

    function executorWithStartupCountdown(startupPolls: number, beforeReady = startupScreen) {
      let remaining = startupPolls;
      let instructionPointerSent = false;
      const pointerAtRemaining: number[] = [];
      return {
        pointerAtRemaining,
        remove: jest.fn(async () => {}),
        list: jest.fn(async () => []),
        spawn: jest.fn(async (name: string) => ({ name, pid: 123 })),
        sendKeys: jest.fn(async (_name: string, text: string) => {
          if (text.includes("-instructions.md")) {
            instructionPointerSent = true;
            pointerAtRemaining.push(remaining);
          }
        }),
        sendRaw: jest.fn(async () => {}),
        capture: jest.fn(async () => {
          if (remaining > 0) {
            remaining -= 1;
            return beforeReady;
          }
          return instructionPointerSent ? `${bannerScreen}\n❯ ` : bannerScreen;
        }),
      };
    }

    function codexPlan(root: string, timeoutSecs: string) {
      const base = plan(root);
      return {
        ...base,
        cli: "codex",
        runContextExports: {
          ...base.runContextExports,
          MENTIKO_READINESS_FAIL_CLOSED: "1",
          MENTIKO_CLI_READY_POLL: "1",
          MENTIKO_CLI_READY_TIMEOUT: timeoutSecs,
        },
      };
    }

    it("keeps polling a saved codex profile through the startup wait and injects only once it clears", async () => {
      const root = tempDir();
      writeCodexProfile(root);
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      seedRunJson(root);
      const executor = executorWithStartupCountdown(2);

      await executeLocalBootstrap(codexPlan(root, "30"), context(root), executor);

      // The pointer went out only after both startup-line polls were consumed.
      expect(executor.pointerAtRemaining).toEqual([0]);
    }, 20_000);

    it("keeps polling through the startup wait with fail-closed unset (default mode) too", async () => {
      // Round-2 P1: a plain unknown proceeds immediately in default mode, so
      // the hold must gate the pointer there just like fail-closed does.
      const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
      delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
      try {
        const root = tempDir();
        writeCodexProfile(root);
        writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
        seedRunJson(root);
        const executor = executorWithStartupCountdown(2);
        const openPlan = codexPlan(root, "30");
        // "0" is not "1": planReadinessFailClosed stays off (default mode).
        openPlan.runContextExports.MENTIKO_READINESS_FAIL_CLOSED = "0";

        await executeLocalBootstrap(openPlan, context(root), executor);

        // On the old head the pointer went out on the first poll (remaining=1).
        expect(executor.pointerAtRemaining).toEqual([0]);
      } finally {
        if (previous !== undefined) process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
      }
    }, 20_000);

    it("waits for the profile's ready pattern in default mode instead of pasting into a CLI that has drawn nothing", async () => {
      // Real codex draws its first screen about three seconds after launch. A
      // paste before that is lost or left unsubmitted, and the attempt is
      // labeled stuck while the monitor rescues it.
      const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
      delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
      try {
        const root = tempDir();
        writeCodexProfile(root);
        writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
        seedRunJson(root);
        const executor = executorWithStartupCountdown(2, "");
        const openPlan = codexPlan(root, "30");
        openPlan.runContextExports.MENTIKO_READINESS_FAIL_CLOSED = "0";

        await executeLocalBootstrap(openPlan, context(root), executor);

        expect(executor.pointerAtRemaining).toEqual([0]);
      } finally {
        if (previous !== undefined) process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
      }
    }, 20_000);

    it("proceeds after a short wait in default mode when a stale ready pattern never matches", async () => {
      const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
      delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
      const realNow = Date.now.bind(Date);
      let skippedMs = 0;
      const clock = jest.spyOn(Date, "now").mockImplementation(() => realNow() + skippedMs);
      try {
        const root = tempDir();
        writeCodexProfile(root);
        writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
        seedRunJson(root);
        const executor = executorWithCapture("a banner this profile does not know\n❯ ");
        executor.capture.mockImplementationOnce(async () => {
          // well inside the 90 second readiness timeout
          skippedMs = 21_000;
          return "a banner this profile does not know\n❯ ";
        });
        const openPlan = codexPlan(root, "90");
        openPlan.runContextExports.MENTIKO_READINESS_FAIL_CLOSED = "0";

        await executeLocalBootstrap(openPlan, context(root), executor);

        expect(executor.sendKeys).toHaveBeenCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
      } finally {
        clock.mockRestore();
        if (previous !== undefined) process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
      }
    }, 20_000);

    it("does not hold when the startup phrase only survives in scrollback above a ready composer", async () => {
      // Round-2 P1: the loop captures 80 lines; a stale startup line far up
      // must not hold an agent whose live footer is already a ready composer.
      const root = tempDir();
      writeCodexProfile(root);
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      seedRunJson(root);
      const scrollbackScreen = [
        "OpenAI Codex (v0.169.0)",
        "resolving MCP servers",
        "Waiting for startup  · esc cancel",
        "",
        "model ready",
        "context loaded",
        "❯ ",
      ].join("\n");
      const executor = executorWithCapture(scrollbackScreen);

      await executeLocalBootstrap(codexPlan(root, "5"), context(root), executor);

      expect(executor.sendKeys).toHaveBeenCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
      const attempts = (JSON.parse(readFileSync(join(root, "run.json"), "utf8")).runnerV2 || {}).attempts || [];
      expect(attempts[0]?.phase).toBe("instructions_submitted");
    }, 20_000);

    it("blocks at the readiness deadline when Waiting for startup never clears", async () => {
      const root = tempDir();
      writeCodexProfile(root);
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      seedRunJson(root);
      const executor = executorWithStartupCountdown(Number.POSITIVE_INFINITY);

      await executeLocalBootstrap(codexPlan(root, "2"), context(root), executor);

      expect(executor.pointerAtRemaining).toEqual([]);
      const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
      expect(run).toMatchObject({ status: "blocked", blockedReason: expect.stringContaining("readiness") });
      const attempts = (run.runnerV2 || {}).attempts || [];
      expect(attempts[0]).toMatchObject({ terminalReason: "readiness_deadline_expired" });
    }, 20_000);

    it("leaves claude profiles ready even when the codex startup text is on screen", async () => {
      const root = tempDir();
      writeProfile(root, { enabled: true, ready_patterns: [{ name: "claude hint", value: "claude ready", action: "ready" }] });
      writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
      seedRunJson(root);
      const executor = executorWithCapture("claude ready >\nWaiting for startup  · esc cancel");
      const base = plan(root);
      base.runContextExports.MENTIKO_READINESS_FAIL_CLOSED = "1";
      base.runContextExports.MENTIKO_CLI_READY_TIMEOUT = "5";

      await executeLocalBootstrap(base, context(root), executor);

      expect(executor.sendKeys).toHaveBeenCalled();
    }, 20_000);
  });

  it("does not inject instructions when fail-closed is on and the selected profile has no ready signal", async () => {
    const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
    process.env.MENTIKO_READINESS_FAIL_CLOSED = "1";
    const root = tempDir();
    writeProfile(root, { enabled: true, blocked_patterns: [{ name: "blocked", value: "blocked" }] });
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture("claude ready >");

    try {
      await executeLocalBootstrap(plan(root), context(root), executor);
    } finally {
      if (previous === undefined) delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
      else process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
    }

    expect(executor.sendKeys).toHaveBeenCalledTimes(1);
    expect(executor.remove).toHaveBeenCalledTimes(1);
    const run = JSON.parse(readFileSync(join(root, "run.json"), "utf8"));
    expect(run).toMatchObject({
      status: "blocked",
      blockedReason: expect.stringContaining("startup_recovery:no_ready_signal"),
      agents: [expect.objectContaining({ id: "writer", status: "blocked" })],
    });
    expect(readFileSync(join(root, "state", "writer-run-1.state"), "utf8")).toContain("status: blocked");
    expect(readFileSync(join(root, "artifacts", "writer-startup-capture.txt"), "utf8")).toBe("claude ready >");
    expect(JSON.parse(readFileSync(join(root, "artifacts", "writer-startup-readiness.json"), "utf8"))).toMatchObject({
      status: "no_ready_signal",
    });
    const attempts = (run.runnerV2 || {}).attempts || [];
    expect(attempts[0]).toMatchObject({ terminalReason: "readiness_no_ready_signal" });
    expect(attempts[0]?.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: "startup_failed", reason: "readiness_no_ready_signal" }),
    ]));
  });

  it("prefers the configured executable shell over SHELL", async () => {
    const fixture = shellBootstrapFixture({
      installed: ["configured-shell", "user-shell", "bash"],
      configuredShell: "configured-shell",
      shell: "user-shell",
    });

    await executeLocalBootstrap(plan(fixture.root), fixture.context, fixture.executor);

    const agentSpawn = fixture.executor.spawn.mock.calls[0];
    expect(agentSpawn[1]).toBe(join(fixture.binDir, "configured-shell"));
    expect(agentSpawn[3]?.env?.SHELL).toBe(join(fixture.binDir, "configured-shell"));
    expect(fixture.executor.spawn.mock.calls[1][1]).toBe(join(fixture.binDir, "configured-shell"));
    expect(fixture.executor.sendKeys.mock.calls[0][1]).toBe(
      `exec '${join(fixture.binDir, "configured-shell")}' '${join(fixture.root, "artifacts", "writer-start.sh")}'`,
    );
  });

  it("uses SHELL when the configured shell is missing", async () => {
    const fixture = shellBootstrapFixture({
      installed: ["user-shell", "bash"],
      configuredShell: "missing-configured-shell",
      shell: "user-shell",
    });

    await executeLocalBootstrap(plan(fixture.root), fixture.context, fixture.executor);

    expect(fixture.executor.spawn.mock.calls[0][1]).toBe(join(fixture.binDir, "user-shell"));
  });

  it("skips a non-executable configured shell and falls back to bash", async () => {
    const fixture = shellBootstrapFixture({
      installed: ["configured-shell", "bash", "sh"],
      nonExecutable: ["configured-shell"],
      configuredShell: "configured-shell",
      shell: "missing-user-shell",
    });

    await executeLocalBootstrap(plan(fixture.root), fixture.context, fixture.executor);

    expect(fixture.executor.spawn.mock.calls[0][1]).toBe(join(fixture.binDir, "bash"));
  });

  it("uses sh when bash and the configured shells are unavailable", async () => {
    const fixture = shellBootstrapFixture({
      installed: ["sh"],
      configuredShell: "missing-configured-shell",
      shell: "missing-user-shell",
    });

    await executeLocalBootstrap(plan(fixture.root), fixture.context, fixture.executor);

    expect(fixture.executor.spawn.mock.calls[0][1]).toBe(join(fixture.binDir, "sh"));
    expect(fixture.executor.spawn.mock.calls[1][1]).toBe(join(fixture.binDir, "sh"));
  });

  it("fails clearly before spawning when no executable shell is available", async () => {
    const fixture = shellBootstrapFixture({
      installed: [],
      configuredShell: "missing-configured-shell",
      shell: "missing-user-shell",
    });

    await expect(executeLocalBootstrap(plan(fixture.root), fixture.context, fixture.executor)).rejects.toThrow(
      "No executable shell found for runner-v2 bootstrap",
    );
    expect(fixture.executor.spawn).not.toHaveBeenCalled();
  });

  it("preserves legacy permissive readiness when the selected profile policy is disabled and fail-closed is off", async () => {
    const previous = process.env.MENTIKO_READINESS_FAIL_CLOSED;
    delete process.env.MENTIKO_READINESS_FAIL_CLOSED;
    const root = tempDir();
    writeProfile(root, { enabled: false });
    writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
    seedRunJson(root);
    const executor = executorWithCapture("plain startup text with no generic prompt");

    try {
      await executeLocalBootstrap(plan(root), context(root), executor);
    } finally {
      if (previous !== undefined) process.env.MENTIKO_READINESS_FAIL_CLOSED = previous;
    }

    expect(executor.sendKeys).toHaveBeenCalledWith("workspace-writer-run-1", expect.stringContaining("writer-instructions.md"));
    const attempts = (JSON.parse(readFileSync(join(root, "run.json"), "utf8")).runnerV2 || {}).attempts || [];
    expect(attempts[0]?.phase).toBe("instructions_submitted");
  });
});

function context(root: string): RunnerV2LaunchContext {
  return {
    chainPath: join(root, "chain.json"),
    runDir: root,
    runId: "run-1",
    chainId: "test-chain",
    chainName: "Test Chain",
    logFd: 1,
    cwd: "/repo",
    env: {
      NODE_ENV: "test" as const,
      RUNS_DIR: root,
      MENTIKO_ORG_ROOT: root,
      PATH: "/bin",
    },
  };
}

function shellBootstrapFixture(input: {
  installed: string[];
  nonExecutable?: string[];
  configuredShell: string;
  shell: string;
}) {
  const root = tempDir();
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const nonExecutable = new Set(input.nonExecutable || []);
  for (const name of input.installed) {
    const executable = !nonExecutable.has(name);
    const mode = executable ? 0o700 : 0o600;
    const path = join(binDir, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode });
    chmodSync(path, mode);
  }
  writeFileSync(join(root, "chain.json"), JSON.stringify({ agents: [{ id: "writer" }] }));
  seedRunJson(root);

  const baseContext = context(root);
  return {
    root,
    binDir,
    context: {
      ...baseContext,
      env: {
        ...baseContext.env,
        PATH: binDir,
        MENTIKO_RUNNER_V2_SHELL: input.configuredShell,
        SHELL: input.shell,
      },
    },
    executor: executorWithCapture("claude ready >"),
  };
}

function writeProfile(root: string, readiness: unknown) {
  mkdirSync(join(root, "profiles"), { recursive: true });
  writeFileSync(join(root, "profiles", "default.json"), JSON.stringify({
    id: "default",
    name: "Default",
    cli: "claude",
    readiness,
  }));
}

function executorWithCapture(output: string) {
  let instructionPointerSent = false;
  return {
    remove: jest.fn(async () => {}),
    list: jest.fn(async () => []),
    spawn: jest.fn(async (
      name: string,
      _cmd?: string,
      _args?: string[],
      _opts?: { cwd?: string; env?: Record<string, string> },
    ) => ({ name, pid: 123 })),
    sendKeys: jest.fn(async (_name: string, text: string) => {
      if (text.includes("-instructions.md")) instructionPointerSent = true;
    }),
    sendRaw: jest.fn(async () => {}),
    capture: jest.fn(async () => instructionPointerSent ? `${output}\n❯ ` : output),
  };
}

function initializeGitWorkspace(root: string): string {
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "Bootstrap Test"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "bootstrap@example.com"], { cwd: workspace });
  writeFileSync(join(workspace, "component.ts"), "export const value = 'original';\n");
  execFileSync("git", ["add", "component.ts"], { cwd: workspace });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: workspace });
  return workspace;
}

async function flushMicrotasks(iterations = 12): Promise<void> {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}
