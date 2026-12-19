import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pty } from "@/lib/pty/pty-client";
import config from "@/lib/config";
import {
  agentCompleteMarkerDurable,
  findTranscriptJsonl,
  findTranscriptJsonlByInstructionPath,
  hasTranscriptIdentityBoundary,
  readUserTextsFromTranscript,
  transcriptContainsUserTextAfter,
  scoreTranscriptIdentity,
  selectTranscriptFromCapture,
  transcriptRootFromProfile,
  type TranscriptIdentityOptions,
} from "@/lib/runner-v2/agent-transcript";
import {
  classifyContextExhaustion,
  classifyDeath,
  classifyStall,
  detectContextExhaustion,
  type MonitorDiagnosticEvent,
} from "@/lib/runner-v2/monitor-diagnostics";
import {
  captureAssertsAgentComplete,
  captureHash,
  clearMonitorState,
  computeLatch,
  crossRunAdoptionAllowed,
  findAgentCompletionEventAnyRun,
  findCompletionEventFile,
  latchExists,
  loadMonitorState,
  monitorStatePaths,
  readDeclaredAgentIds,
  readDeclaredEmits,
  readEventRunAndTimestamp,
  saveMonitorState,
  writeLatch,
} from "@/lib/runner-v2/monitor-io";
import { confirmComposerSubmission } from "@/lib/runner-v2/composer-submit";
import type { MonitorDriverIO } from "@/lib/runner-v2/monitor";
import { assertRunAgentAttemptCurrent, readRunJson, StaleRunAgentAttemptError, updateRunAgent, updateRunStatus, type RunRecord } from "@/lib/runner-v2/run-state";
import { acquireExclusiveFileClaim, ExclusiveFileClaimBusyError } from "@/lib/runner-v2/file-claim";
import { readRunnerV2AttemptState } from "@/lib/runner-v2/agent-attempt";
import { launchRunnerV2CompletionPty } from "@/lib/runner-v2/completion-launch";
import { emitRunnerEvent } from "@/lib/runner-v2/event-emitter";
import { isPayloadCompatibleWithKind } from "@/lib/generation/payload-contract";
import type { CompletionRecoveryEvidence } from "@/lib/runner-v2/completion-runner";
import { markPtyCleanupPending } from "@/lib/runner-v2/run-pty-cleanup";

// The transcript/provenance contract is owned by @/lib/runner-v2/agent-transcript
// (pure + fs-only, so it stays usable from the compiled CLI bundle and from unit
// tests without the pty). Re-exported here so this module's public surface --
// and every existing importer of it -- is unchanged by that move.
export { selectTranscriptFromCapture, transcriptRootFromProfile };
export type { TranscriptIdentityOptions };

export interface LiveMonitorContext {
  sessionName: string;
  chainPath: string;
  runId: string;
  runDir: string;
  runJsonPath: string;
  agentId: string;
  workspaceType: string;
  eventsDir: string;
  stateDir: string;
  /** Optional run-local monitor bookkeeping root. Core monitors retain their existing root. */
  monitorStateDir?: string;
  namespaceId: string;
  orgId: string;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export type CompletionEvidence =
  | { kind: "declared-event"; path: string }
  | { kind: "durable-marker"; transcriptPath: string }
  | { kind: "core-generation-artifact"; artifactPath: string; jobId: string; generationKind: string }
  | { kind: "core-decision-artifact"; artifactPath: string; decisionId: string; decisionPhase: string };

export function createLiveMonitorIO(context: LiveMonitorContext): MonitorDriverIO {
  const initialAttempts = readRunnerV2AttemptState(context.runJsonPath).attempts
    .filter((a) => a.runId === context.runId && a.agentId === context.agentId);
  const attemptId = context.env.MENTIKO_AGENT_ATTEMPT_ID || (initialAttempts.length === 1 ? initialAttempts[0].id : undefined);
  context = { ...context, env: { ...context.env, ...(attemptId ? { MENTIKO_AGENT_ATTEMPT_ID: attemptId } : {}) } };
  const allowUnbound = initialAttempts.length <= 1;
  const guard = attemptId ? { runId: context.runId, agentId: context.agentId, attemptId, requireActive: true } : undefined;
  const current = (): boolean => {
    try {
      const run = readRunJson(context.runJsonPath);
      if (!guard) return !readRunnerV2AttemptState(context.runJsonPath).attempts
        .some((a) => a.runId === context.runId && a.agentId === context.agentId)
        && ["pending", "running"].includes(run.status);
      const attempts = readRunnerV2AttemptState(context.runJsonPath).attempts;
      if (!attempts.some((a) => a.id === guard.attemptId)) return false;
      assertRunAgentAttemptCurrent(run, guard);
      return true;
    } catch (error) {
      if (error instanceof StaleRunAgentAttemptError) return false;
      throw error;
    }
  };
  const owned = async <T>(action: () => T | Promise<T>): Promise<T | undefined> => {
    let release: () => void;
    try { release = acquireExclusiveFileClaim(join(context.runDir, ".resume-claim"), { waitTimeoutMs: 0 }); }
    catch (error) { if (error instanceof ExclusiveFileClaimBusyError) return undefined; throw error; }
    try { return current() ? await action() : undefined; } finally { release(); }
  };
  const launchOwned = (session: string, options: CompletionLaunchOptions = {}) =>
    owned(() => launchCompletionSession(session, context, options));
  let completionEvidence: CompletionEvidence | null = null;
  // A cross-run event is usable only after crossRunAdoptionAllowed accepts its
  // task/predecessor or freshness+chain proof. Preserve that accepted evidence
  // into the typed completion entrypoint; otherwise it re-reads only this run's
  // events and falsely fails the completion it just allowed the monitor to take.
  let acceptedCrossRunCompletionEvent = false;
  const completeFromFreshEvidence = async (session: string): Promise<boolean> => {
    completionEvidence = await probeCompletionEvidence(session, context) || completionEvidence;
    if (!completionEvidence) return false;
    if (!current()) return false;
    await owned(() => writeLatch(session));
    await launchOwned(session, {
      completionRecoveryEvidence: completionEvidence.kind === "durable-marker"
        ? "durable-marker"
        : acceptedCrossRunCompletionEvent ? "accepted-cross-run-event" : undefined,
    });
    return true;
  };
  return {
    hasSession: (session) => pty.alive(session),
    observe: async (session) => {
      const capture = await pty.capture(session, 20).catch(() => "");
      const expectedEvent = readDeclaredEmits(context.chainPath, context.agentId);
      let eventFile = findCompletionEventFile({
        eventsDir: context.eventsDir,
        runId: context.runId,
        agentId: context.agentId,
        expectedEvent,
        sessionName: context.sessionName,
        attemptId,
        allowUnbound,
      });

      // Cross-run completion recovery: this run has NO completion event of its own,
      // yet the agent has printed a standalone AGENT_COMPLETE AND its declared emit
      // event already exists under ANOTHER run (a duplicate run of work a prior run
      // finished). Gated on the agent asserting completion, so an actively-working
      // run (which has not printed the marker) is never short-circuited; run-scoped
      // isolation above stays the primary signal.
      //
      // Finding the event is not enough to adopt it: a stale event from an
      // unrelated prior run must not complete this run. crossRunAdoptionAllowed
      // requires either a proven predecessor/task relation, or a tight freshness
      // window plus matching chain identity; otherwise this leaves the event for
      // the reconcile late-event recovery (recoverLateCompletionEvents) instead of
      // latching here.
      if (!eventFile && expectedEvent && captureAssertsAgentComplete(capture)) {
        const allAgentIds = readDeclaredAgentIds(context.chainPath);
        const candidateDir = context.eventsDir;
        const candidate = findAgentCompletionEventAnyRun({
          eventsDir: candidateDir,
          agentId: context.agentId,
          emitsEvent: expectedEvent,
          allAgentIds,
        });
        if (candidate) {
          const { runId: candidateRunId, timestamp: candidateTimestamp } = readEventRunAndTimestamp(candidateDir, candidate);
          const currentRun = safeReadRunJson(context.runJsonPath);
          const candidateRun = candidateRunId
            ? safeReadRunJson(join(dirname(context.runDir), candidateRunId, "run.json"))
            : null;
          const allowed = Boolean(currentRun) && crossRunAdoptionAllowed({
            candidateRunId,
            candidateTimestamp,
            now: new Date(),
            currentRun: currentRun ?? {},
            candidateRun,
          });
          if (allowed) {
            eventFile = candidate;
            acceptedCrossRunCompletionEvent = true;
            console.log(
              `monitor: ${context.agentId} asserted AGENT_COMPLETE and its '${expectedEvent}' completion event ` +
                `exists under another run (${candidate}, run ${candidateRunId}); completing run ${context.runId} cleanly instead of escalating`,
            );
          } else {
            console.log(
              `monitor: ${context.agentId} asserted AGENT_COMPLETE and a '${expectedEvent}' completion event exists ` +
                `under another run (${candidate}, run ${candidateRunId || "unknown"}), but adoption requires a proven ` +
                `predecessor/task relation or fresh+matching-chain evidence; leaving it for reconcile late-event ` +
                `recovery instead of completing run ${context.runId}`,
            );
          }
        }
      }

      completionEvidence = await probeCompletionEvidence(session, context, eventFile || undefined)
        || completionEvidence;
      const latched = computeLatch({
        alreadyLatched: latchExists(session),
        markerDurable: completionEvidence?.kind === "durable-marker",
        completionEventPresent: completionEvidence?.kind === "declared-event"
          || completionEvidence?.kind === "core-generation-artifact",
      });
      if (latched) await owned(() => writeLatch(session));
      return {
        processGone: context.workspaceType === "local"
          ? await monitorAgentProcessGone(session, context.env, context.monitorStateDir)
          : false,
        captureHash: captureHash(capture, 20),
        completionEventPresent: Boolean(eventFile),
        latched,
        // Reuse the same 20-line capture: an agent wedged on a context-window-limit
        // error shows it as its stuck tail every tick. Never override a real latch —
        // the reducer checks latched first, so a completed-then-errored agent still
        // completes.
        contextExhausted: !latched && detectContextExhaustion(capture),
      };
    },
    // A nudge the CLI never submitted is worse than no nudge: the monitor
    // believes it asked the agent to finish, the text sits in the composer,
    // and the run cannot close. A successful PTY write does not prove that
    // Codex accepted the nudge: its `›` glyph cannot distinguish transcript
    // from composer, and the Enter sent with a paste can be swallowed. Use the
    // same confirmation contract as bootstrap, with a new transcript user
    // message as Codex's durable proof of delivery.
    sendNudge: async (session, message) => {
      await owned(async () => {
      // Pin the transcript and count its user-authored segments before sending.
      // Nudges are intentionally identical across stale cycles, so finding the
      // same text anywhere in the transcript could be an older delivery while
      // this copy is still sitting in Codex's composer.
      const transcriptPath = await resolveTranscriptJsonl(session, context.env, context);
      const previousUserTextCount = transcriptPath
        ? readUserTextsFromTranscript(transcriptPath).length
        : -1;
      await pty.sendKeys(session, message);
      const submitted = await confirmComposerSubmission({
        capture: (lines) => pty.capture(session, lines),
        sendEnter: () => pty.sendRaw(session, "\r"),
        hasAcceptedSubmissionEvidence: () => Boolean(
          transcriptPath
          && previousUserTextCount >= 0
          && transcriptContainsUserTextAfter(transcriptPath, message, previousUserTextCount),
        ),
      }, {
        // Codex can keep the `›` composer visually indistinguishable from its
        // transcript while its paste-burst window is still swallowing Enter.
        // Keep retrying the bare Enter for the whole confirmation deadline;
        // the durable user message is the stopping condition. When no
        // attempt-scoped transcript is available, an absent composer cannot
        // produce stronger evidence; stop this confirmation promptly so the
        // monitor can keep evaluating its durable nudge budget.
        pollMs: positiveInt(context.env.MENTIKO_MONITOR_NUDGE_SUBMIT_POLL_MS, 1_500),
        deadlineMs: positiveInt(context.env.MENTIKO_MONITOR_NUDGE_SUBMIT_DEADLINE_MS, 12_000),
        maxEnterRetries: Number.POSITIVE_INFINITY,
        stopOnAbsentComposer: !transcriptPath,
      });
      if (!submitted) {
        // Not terminal: the next tick re-evaluates and may nudge again. Log it
        // so an unsubmittable composer is visible instead of looking like an
        // agent that ignored the nudge.
        console.log(
          `monitor: nudge for ${context.agentId} was not confirmed submitted; neither durable transcript nor composer evidence arrived before the retry deadline`,
        );
      }
      });
    },
    onComplete: async (session) => {
      completionEvidence = completionEvidence || await probeCompletionEvidence(session, context);
      await launchOwned(session, {
        completionRecoveryEvidence: completionEvidence?.kind === "durable-marker"
          ? "durable-marker"
          : acceptedCrossRunCompletionEvent ? "accepted-cross-run-event" : undefined,
      });
    },
    recheckCompletion: async (session) => {
      completionEvidence = await probeCompletionEvidence(session, context) || completionEvidence;
      if (completionEvidence) await owned(() => writeLatch(session));
      return Boolean(completionEvidence);
    },
    onDied: async (session) => {
      if (!current()) return "terminal";
      if (await completeFromFreshEvidence(session)) return "complete";
      const currentRun = safeReadRunJson(context.runJsonPath);
      if (currentRun?.status === "completed") return "complete";
      if (
        currentRun
        && ["blocked", "failed", "stopped", "cancelled"].includes(currentRun.status)
      ) {
        return "terminal";
      }
      const hasCompletionEvent = Boolean(currentCompletionEventPath(context));
      const verdict = classifyDeath({
        hasCompletionEvent,
        runId: context.runId,
        agentId: context.agentId,
        reason: "monitor: agent CLI process exited before producing its completion event",
        timestamp: timestamp(),
      });
      if (verdict.outcome === "complete-normally") {
        await launchOwned(session);
        return "complete";
      }
      await owned(() => {
      updateRunAgent(
        context.runJsonPath,
        context.agentId,
        verdict.agentStatus,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      updateRunStatus(
        context.runJsonPath,
        verdict.runStatus,
        verdict.diagnostic.reason,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      writeDiagnosticEvent(context.eventsDir, verdict.diagnostic);
      });
      return "terminal";
    },
    onStalled: async (session, kind, count) => {
      if (!current()) return "terminal";
      if (await completeFromFreshEvidence(session)) return "complete";
      const reason = kind === "escalate"
        ? `monitor: no real progress after ${count} nudges; escalating instead of nudging an unresponsive session indefinitely`
        : `monitor: agent output quiescent for ${count} stale cycles; no AGENT_COMPLETE and no completion event`;
      const verdict = classifyStall({
        runId: context.runId,
        agentId: context.agentId,
        reason,
        staleCount: count,
        timestamp: timestamp(),
      });
      await owned(() => {
      updateRunAgent(
        context.runJsonPath,
        context.agentId,
        verdict.agentStatus,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      updateRunStatus(
        context.runJsonPath,
        verdict.runStatus,
        verdict.diagnostic.reason,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      writeDiagnosticEvent(context.eventsDir, verdict.diagnostic);
      });
      return "terminal";
    },
    onContextExhausted: async (session) => {
      if (!current()) return "terminal";
      if (await completeFromFreshEvidence(session)) return "complete";
      const verdict = classifyContextExhaustion({
        runId: context.runId,
        agentId: context.agentId,
        reason:
          "monitor: agent CLI exhausted its model context window (repeated context-limit error); " +
          "the run cannot generate output to complete and its wedged session was torn down",
        timestamp: timestamp(),
      });
      // FAILED (not blocked): a context-full agent is unresumable, so surface it in
      // Runs/Activity as failed with a clear reason, not a resumable stall.
      await owned(async () => {
      if (attemptId) markPtyCleanupPending(context.runJsonPath, context.runId, attemptId, session);
      updateRunAgent(
        context.runJsonPath,
        context.agentId,
        verdict.agentStatus,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      updateRunStatus(
        context.runJsonPath,
        verdict.runStatus,
        verdict.diagnostic.reason,
        undefined,
        undefined,
        guard,
        { actor: "system", reason: verdict.diagnostic.reason },
      );
      writeDiagnosticEvent(context.eventsDir, verdict.diagnostic);
      // The watchdog reconciles the recorded intent against the bound socket
      // and process identity before releasing capacity.
      });
      return "terminal";
    },
    sleep: (seconds) => sleepMs(seconds * 1000),
    loadState: (session) => loadMonitorState(session, context.monitorStateDir),
    saveState: (session, state) => saveMonitorState(session, state, context.monitorStateDir),
    clearState: (session) => clearMonitorState(session, context.monitorStateDir),
    log: (message) => console.log(message),
  };
}

/** Best-effort run.json read for the cross-run adoption guard -- never throws. */
function safeReadRunJson(path: string): RunRecord | null {
  try {
    return existsSync(path) ? readRunJson(path) : null;
  } catch {
    return null;
  }
}

/**
 * Core generation has a durable, run-scoped handoff artifact. It is completion
 * evidence only when every identity boundary agrees: core chain metadata,
 * current job/kind metadata, post-attempt mtime, valid JSON, and the existing
 * generation payload contract. A filename alone is never authoritative.
 */
export function hasAuthoritativeGenerationArtifact(context: LiveMonitorContext): boolean {
  return Boolean(authoritativeGenerationArtifact(context));
}

function authoritativeGenerationArtifact(
  context: LiveMonitorContext,
): Extract<CompletionEvidence, { kind: "core-generation-artifact" }> | null {
  const run = safeReadRunJson(context.runJsonPath);
  if (!run) return null;
  let chain: Record<string, unknown>;
  try {
    chain = JSON.parse(readFileSync(context.chainPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const chainMetadata = chain.metadata && typeof chain.metadata === "object" && !Array.isArray(chain.metadata)
    ? chain.metadata as Record<string, unknown>
    : null;
  if (chainMetadata?.coreGenerationChain !== true) return null;

  const metadata = run.metadata && typeof run.metadata === "object" && !Array.isArray(run.metadata)
    ? run.metadata as Record<string, unknown>
    : null;
  const jobId = typeof metadata?.generationJobId === "string"
    ? metadata.generationJobId
    : typeof metadata?.jobId === "string" ? metadata.jobId : "";
  const kind = typeof metadata?.generationKind === "string" ? metadata.generationKind : "";
  if (!jobId || !kind) return null;
  if (!existsSync(join(context.runDir, ".internal", "generation-import-token"))) return null;

  const artifactPath = join(context.runDir, "artifacts", "generation-result.json");
  if (!existsSync(artifactPath)) return null;
  const attempts = readRunnerV2AttemptState(context.runJsonPath).attempts;
  const attempt = [...attempts].reverse().find((candidate) => candidate.agentId === context.agentId);
  if (!attempt) return null;
  const started = Date.parse(attempt.createdAt);
  try {
    if (!Number.isFinite(started) || statSync(artifactPath).mtimeMs < started) return null;
    const payload = JSON.parse(readFileSync(artifactPath, "utf8"));
    return isPayloadCompatibleWithKind(payload, kind)
      ? { kind: "core-generation-artifact", artifactPath, jobId, generationKind: kind }
      : null;
  } catch {
    return null;
  }
}

async function probeCompletionEvidence(
  sessionName: string,
  context: LiveMonitorContext,
  knownEventPath?: string,
): Promise<CompletionEvidence | null> {
  const eventPath = knownEventPath || currentCompletionEventPath(context);
  if (eventPath) return { kind: "declared-event", path: eventPath };

  const transcriptPath = await durableMarkerTranscript(sessionName, context.env, context);
  if (transcriptPath) return { kind: "durable-marker", transcriptPath };

  return authoritativeGenerationArtifact(context) || authoritativeDecisionArtifact(context);
}

/**
 * Decision counterpart to authoritativeGenerationArtifact (C3).
 *
 * Without this the monitor had no evidence path for a decision run whose agent
 * died before printing AGENT_COMPLETE: probeCompletionEvidence returned null,
 * the completion entrypoint never ran, and a perfectly valid decision-result.json
 * was terminalized as a failure. Same identity discipline as the generation
 * side — decision id + phase on the run, the run-scoped import token, and an
 * artifact written after this attempt started.
 */
function authoritativeDecisionArtifact(
  context: LiveMonitorContext,
): Extract<CompletionEvidence, { kind: "core-decision-artifact" }> | null {
  const run = safeReadRunJson(context.runJsonPath);
  if (!run) return null;
  const metadata = run.metadata && typeof run.metadata === "object" && !Array.isArray(run.metadata)
    ? run.metadata as Record<string, unknown>
    : null;
  const decisionId = typeof metadata?.decisionId === "string" ? metadata.decisionId : "";
  const decisionPhase = typeof metadata?.decisionPhase === "string" ? metadata.decisionPhase : "";
  if (!decisionId || !decisionPhase) return null;
  if (!existsSync(join(context.runDir, ".internal", "decision-import-token"))) return null;

  const artifactPath = join(context.runDir, "artifacts", "decision-result.json");
  if (!existsSync(artifactPath)) return null;

  const attempts = readRunnerV2AttemptState(context.runJsonPath).attempts;
  const attempt = [...attempts].reverse().find((candidate) => candidate.agentId === context.agentId);
  if (!attempt) return null;
  const started = Date.parse(attempt.createdAt);
  try {
    if (!Number.isFinite(started) || statSync(artifactPath).mtimeMs < started) return null;
    const payload = JSON.parse(readFileSync(artifactPath, "utf8")) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return Object.keys(payload as Record<string, unknown>).length > 0
      ? { kind: "core-decision-artifact", artifactPath, decisionId, decisionPhase }
      : null;
  } catch {
    return null;
  }
}

function currentCompletionEventPath(context: LiveMonitorContext): string {
  const expectedEvent = readDeclaredEmits(context.chainPath, context.agentId);
  const attempts = readRunnerV2AttemptState(context.runJsonPath).attempts
    .filter((a) => a.runId === context.runId && a.agentId === context.agentId);
  return findCompletionEventFile({
    eventsDir: context.eventsDir,
    runId: context.runId,
    agentId: context.agentId,
    expectedEvent,
    sessionName: context.sessionName,
    attemptId: context.env.MENTIKO_AGENT_ATTEMPT_ID,
    allowUnbound: attempts.length <= 1,
  });
}

async function monitorAgentProcessGone(
  sessionName: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  monitorStateDir?: string,
): Promise<boolean> {
  const panePid = await pty.pid(sessionName);
  if (!panePid) return false;
  const paths = monitorStatePaths(sessionName, monitorStateDir);
  const graceMax = positiveInt(env.MENTIKO_MONITOR_NEVER_ARMED_GRACE, 5);

  if (hasPgrep()) {
    if (hasChildProcess(panePid)) {
      mkdirSync(dirname(paths.armed), { recursive: true });
      writeFileSync(paths.armed, "");
      rmSync(paths.armedGrace, { force: true });
      return false;
    }

    if (!existsSync(paths.armed)) {
      const grace = readPositiveIntFile(paths.armedGrace) + 1;
      mkdirSync(dirname(paths.armedGrace), { recursive: true });
      writeFileSync(paths.armedGrace, String(grace));
      if (grace < graceMax) return false;
    }

    await sleepMs(1000);
    if (hasChildProcess(panePid)) {
      writeFileSync(paths.armed, "");
      rmSync(paths.armedGrace, { force: true });
      return false;
    }
    return true;
  }

  return spawnSync("ps", ["-p", String(panePid)], { stdio: "ignore" }).status !== 0;
}

async function durableMarkerTranscript(
  sessionName: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  context?: LiveMonitorContext,
): Promise<string> {
  const transcript = await resolveTranscriptJsonl(sessionName, env, context);
  if (!transcript) return "";
  return agentCompleteMarkerDurable(transcript) ? transcript : "";
}

async function resolveTranscriptJsonl(
  sessionName: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  context?: LiveMonitorContext,
): Promise<string> {
  const explicit = env.MENTIKO_TRANSCRIPT_JSONL;
  const identity = transcriptIdentityFromContext(context);
  if (explicit) {
    try {
      // A symlink or directory is not durable transcript provenance. Match the
      // typed CLI boundary: only a regular file selected by the caller may be
      // scored or used as completion evidence.
      if (!lstatSync(explicit).isFile()) return "";
    } catch {
      return "";
    }
    if (!context) return explicit;
    return scoreTranscriptIdentity(explicit, undefined, identity) === null ? "" : explicit;
  }

  if (!hasTranscriptIdentityBoundary(identity)) return "";
  const capture = await pty.capture(sessionName, positiveInt(env.MENTIKO_TRANSCRIPT_CAPTURE_LINES, 2000)).catch(() => "");
  const root = transcriptRootFromProfile(env.MENTIKO_AGENT_PROFILE_PATH);
  if (!root) {
    // Route B (durable transcript detection) is CLI-agnostic by design, but it
    // still needs a log directory. An agent profile with no log_path kills it
    // silently -- name the agent and profile so a misconfigured profile is
    // diagnosable instead of looking like a run that never completes. Not
    // fatal: completion still falls back to the declared event file (route A).
    if (context) {
      console.log(
        `monitor: ${context.agentId} has no transcript log_path in its agent profile ` +
          `(${env.MENTIKO_AGENT_PROFILE_PATH || "unset"}); durable AGENT_COMPLETE transcript ` +
          "detection is unavailable for this attempt, falling back to the declared completion event",
      );
    }
    return "";
  }
  // Two independent finders feed the same scored selection: a session UUID
  // scraped off the screen (CLI-dependent -- only present when the CLI prints
  // one), and the instruction-pointer path recorded verbatim in the
  // transcript's own content the moment it was pasted into the composer at
  // bootstrap (CLI-agnostic -- see findTranscriptJsonlByInstructionPath).
  // selectTranscriptFromCapture scores and ambiguity-checks candidates from
  // both through scoreTranscriptIdentity, so a screen UUID only ever raises a
  // candidate's score -- its absence never disqualifies the run.
  return selectTranscriptFromCapture(
    capture,
    (uuid) => findTranscriptJsonl(root, uuid, 4),
    identity,
    () => findTranscriptJsonlByInstructionPath(root, identity, 4),
  );
}

function transcriptIdentityFromContext(context?: LiveMonitorContext): TranscriptIdentityOptions {
  if (!context) return {};
 const run = safeReadRunJson(context.runJsonPath);
 const attempts = readRunnerV2AttemptState(context.runJsonPath).attempts;
 const attempt = [...attempts].reverse().find((candidate) => candidate.agentId === context.agentId && candidate.runId === context.runId);
  const envAttemptStartedAt = typeof context.env.MENTIKO_TRANSCRIPT_ATTEMPT_STARTED_AT === "string"
    ? context.env.MENTIKO_TRANSCRIPT_ATTEMPT_STARTED_AT
    : undefined;
  const envInstructionPath = typeof context.env.MENTIKO_TRANSCRIPT_INSTRUCTION_PATH === "string"
    ? context.env.MENTIKO_TRANSCRIPT_INSTRUCTION_PATH
    : undefined;
 return {
   // The CLI records the cwd it ran in: the attempt's project root, which for an
   // isolated run is the node worktree, never the registered source workspace.
   workspacePath: typeof context.env.MENTIKO_PROJECT_ROOT === "string" && context.env.MENTIKO_PROJECT_ROOT
     ? context.env.MENTIKO_PROJECT_ROOT
     : typeof run?.workspacePath === "string" ? run.workspacePath : undefined,
    attemptStartedAt: attempt?.createdAt || envAttemptStartedAt,
   runId: context.runId,
    instructionPath: attempt?.instructionLedger.at(-1)?.instructionPath || envInstructionPath,
 };
}

interface CompletionLaunchOptions {
  completionRecoveryEvidence?: CompletionRecoveryEvidence;
}

async function launchCompletionSession(
  sessionName: string,
  context: LiveMonitorContext,
  options: CompletionLaunchOptions = {},
): Promise<void> {
  const completionSession = `complete-${sessionName}-${Math.floor(Date.now() / 1000)}`;
  await launchRunnerV2CompletionPty({
    completionSession,
    sessionName,
    chainPath: context.chainPath,
    env: {
      ...context.env,
      MENTIKO_RUN_ID: context.runId,
      RUN_ID: context.runId,
      NAMESPACE_ID: context.namespaceId,
      ORG_ID: context.orgId,
      WORKSPACE_TYPE: context.workspaceType,
      MENTIKO_RUN_DIR: context.runDir,
      MENTIKO_CODE_ROOT: config.codeRoot,
      EVENTS_DIR: context.eventsDir,
      STATE_DIR: context.stateDir,
      MENTIKO_RUNNER_V2: "1",
      MENTIKO_RUNNER_V2_COMPLETION: "1",
      MENTIKO_MONITOR_COMPLETION_LATCH: options.completionRecoveryEvidence || "",
    },
  });
}

function writeDiagnosticEvent(eventsDir: string, event: MonitorDiagnosticEvent): void {
  mkdirSync(eventsDir, { recursive: true });
  emitRunnerEvent({
    event: event.event,
    source: event.source,
    runId: event.runId,
    scope: "run",
    filenameMode: "diagnostic",
    diagnosticAgent: event.agent,
    diagnosticReason: event.reason,
    diagnosticStaleCount: event.staleCount,
    timestamp: new Date().toISOString(),
    idempotencyKey: `monitor-diagnostic:${event.filename}`,
    eventsDir,
    data: JSON.stringify({ agent: event.agent, reason: event.reason, staleCount: event.staleCount }),
  });
}

function hasPgrep(): boolean {
  // Single shell-string form (no args array) so this does not trip Node's DEP0190
  // "args + shell:true" deprecation. `command -v` is a shell builtin, so shell:true
  // is required; there are no args to escape here.
  return spawnSync("command -v pgrep", { shell: true, stdio: "ignore" }).status === 0;
}

function hasChildProcess(pid: number): boolean {
  return spawnSync("pgrep", ["-P", String(pid)], { stdio: "ignore" }).status === 0;
}

function readPositiveIntFile(path: string): number {
  try {
    return positiveInt(readFileSync(path, "utf8").trim(), 0);
  } catch {
    return 0;
  }
}

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}
