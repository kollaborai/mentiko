import { composerHoldsText, composerState, confirmComposerSubmission, isCodexWorking, isComposerHoldingInput } from "@/lib/runner-v2/composer-submit";

const HOLDING = "some output\n❯ finish and print AGENT_COMPLETE";
const EMPTY = "some output\n> finish and print AGENT_COMPLETE\n❯ ";
const CODEX_IDLE = "some output\n› Ask Codex to do anything";
const CODEX_WORKING = "› Ask Codex to do anything\n• Working (3s • esc to interrupt)";

describe("isComposerHoldingInput", () => {
  it("is true when text sits after the last prompt caret", () => {
    expect(isComposerHoldingInput(HOLDING)).toBe(true);
  });

  it("is false once the paste is accepted into history", () => {
    expect(isComposerHoldingInput(EMPTY)).toBe(false);
  });

  it("is false when no composer is rendered at all", () => {
    expect(isComposerHoldingInput("plain shell output")).toBe(false);
  });
});

describe("composerState", () => {
  it("distinguishes an absent composer from an accepted one", () => {
    expect(composerState(HOLDING)).toBe("holding");
    expect(composerState(EMPTY)).toBe("empty");
    // A CLI still booting renders no composer. This is missing evidence, not
    // proof of delivery -- conflating the two silently killed a real run.
    expect(composerState("claude: starting up...")).toBe("absent");
    expect(composerState("")).toBe("absent");
    expect(composerState(CODEX_IDLE)).toBe("codex-empty");
  });
});

describe("Codex submission screen states", () => {
  it("recognizes Codex's active working indicator", () => {
    expect(isCodexWorking(CODEX_WORKING)).toBe(true);
    expect(isCodexWorking(CODEX_IDLE)).toBe(false);
    expect(isCodexWorking("The agent is working on the report")).toBe(false);
  });
});

describe("confirmComposerSubmission", () => {
  const fast = { pollMs: 1, deadlineMs: 200, maxEnterRetries: 4 };

  it("confirms without sending an enter when the composer already cleared", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture: async () => EMPTY, sendEnter },
      fast,
    );
    expect(ok).toBe(true);
    expect(sendEnter).not.toHaveBeenCalled();
  });

  it("retries bare enters and confirms once the composer clears", async () => {
    let calls = 0;
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture: async () => (++calls >= 3 ? EMPTY : HOLDING), sendEnter },
      fast,
    );
    expect(ok).toBe(true);
    expect(sendEnter).toHaveBeenCalled();
  });

  it("returns false when the composer never clears — never fabricates success", async () => {
    const ok = await confirmComposerSubmission(
      { capture: async () => HOLDING, sendEnter: async () => undefined },
      fast,
    );
    expect(ok).toBe(false);
  });

  describe("held text", () => {
    const text = "You are Mentiko agent: step-one.\n\nYour full instructions are in this file:\n/runs/run-1/artifacts/step-one-instructions.md";
    const RULE = "─".repeat(60);
    // The terminal wraps the path in the middle of a word.
    const SENT = "OpenAI Codex (v0.179.0)\n› You are Mentiko agent: step-one.\n  Your full instructions are in this file:   \n  /runs/run-1/artifacts/step-\n  one-instructions.md";
    const CODEX_HOLDING = `${SENT}\n${RULE}\n  GPT-5.6 default\n  ? for shortcuts`;
    const DIALOG = "Do you trust this folder?\n› 1. Yes, continue\n  2. No";
    const limits = { pollMs: 1, deadlineMs: 300, maxEnterRetries: 4, acceptCodexWorking: true, heldText: { text, deadlineMs: 20_000 } };

    it("recognizes our whole text unsent in the composer", () => {
      expect(composerHoldsText(CODEX_HOLDING, text)).toBe(true);
    });

    it.each([
      ["accepted, with the empty composer below", `${SENT}\n\n${RULE}\n› Ask Codex to do anything\n${RULE}`],
      ["accepted, with output below", `${SENT}\n• Reading the file\n${RULE}`],
      ["followed by a question", `${SENT}\nPress enter to approve`],
      ["followed by a dialog", `${SENT}\n${DIALOG}\n${RULE}`],
      ["only partly there", `› You are Mentiko agent: step-one.\n${RULE}`],
      ["not there", `Trust this folder?\n❯ No, exit\n${RULE}`],
      ["on an empty screen", ""],
    ])("does not treat our text as unsent when it is %s", (_name, screen) => {
      expect(composerHoldsText(screen, text)).toBe(false);
    });

    it("waits past the normal deadline while our text is unsent, without pressing enter more often", async () => {
      const sendEnter = jest.fn().mockResolvedValue(undefined);
      const startedAt = Date.now();
      const ok = await confirmComposerSubmission(
        { capture: async () => (Date.now() - startedAt > 900 ? CODEX_WORKING : CODEX_HOLDING), sendEnter },
        limits,
      );
      expect(ok).toBe(true);
      expect(sendEnter).toHaveBeenCalledTimes(4);
    });

    it.each([
      ["a dialog", [DIALOG]],
      ["a screen without a composer", ["kollab is thinking"]],
      ["a dialog that replaces our text", [CODEX_HOLDING, CODEX_HOLDING, DIALOG]],
    ])("keeps the normal limits on %s", async (_name, screens) => {
      let captures = 0;
      const sendEnter = jest.fn().mockResolvedValue(undefined);
      const startedAt = Date.now();
      const ok = await confirmComposerSubmission(
        { capture: async () => screens[Math.min(captures++, screens.length - 1)], sendEnter },
        limits,
      );
      expect(ok).toBe(false);
      expect(sendEnter).toHaveBeenCalledTimes(4);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    });
  });

  it("caps enter retries instead of hammering the session", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    await confirmComposerSubmission(
      { capture: async () => HOLDING, sendEnter },
      { ...fast, maxEnterRetries: 2 },
    );
    expect(sendEnter).toHaveBeenCalledTimes(2);
  });

  it("never confirms against a screen with no composer rendered (booting CLI)", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture: async () => "claude: starting up...", sendEnter },
      fast,
    );
    expect(ok).toBe(false);
    expect(sendEnter).toHaveBeenCalled();
  });

  it("confirms an execute-and-exit CLI from caller-scoped durable evidence", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const hasAcceptedExecutionEvidence = jest.fn().mockResolvedValue(true);
    const ok = await confirmComposerSubmission(
      {
        capture: async () => "work complete\nAGENT_COMPLETE",
        sendEnter,
        hasAcceptedExecutionEvidence,
      },
      fast,
    );
    expect(ok).toBe(true);
    expect(hasAcceptedExecutionEvidence).toHaveBeenCalledWith(
      "work complete\nAGENT_COMPLETE",
    );
    expect(sendEnter).not.toHaveBeenCalled();
  });

  it("uses durable submission evidence when Codex has no recognizable composer glyph", async () => {
    let evidenceChecks = 0;
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      {
        capture: async () => CODEX_IDLE,
        sendEnter,
        hasAcceptedSubmissionEvidence: () => ++evidenceChecks >= 2,
      },
      { ...fast, maxEnterRetries: Number.POSITIVE_INFINITY },
    );
    expect(ok).toBe(true);
    expect(sendEnter).toHaveBeenCalledTimes(1);
  });

  it("fails fast without blind enter retries when a running CLI has no composer", async () => {
    const capture = jest.fn().mockResolvedValue("agent output with no composer");
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture, sendEnter },
      { ...fast, stopOnAbsentComposer: true },
    );
    expect(ok).toBe(false);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(sendEnter).not.toHaveBeenCalled();
  });

  it("accepts Codex's active working state only when the caller opts in", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture: async () => CODEX_WORKING, sendEnter },
      { ...fast, acceptCodexWorking: true },
    );
    expect(ok).toBe(true);
    expect(sendEnter).not.toHaveBeenCalled();
  });

  it("does not mistake Codex's idle composer placeholder for delivered instructions", async () => {
    const sendEnter = jest.fn().mockResolvedValue(undefined);
    const ok = await confirmComposerSubmission(
      { capture: async () => CODEX_IDLE, sendEnter },
      { ...fast, acceptCodexWorking: true },
    );
    expect(ok).toBe(false);
    expect(sendEnter).not.toHaveBeenCalled();
  });

  it("confirms once a booting CLI finally renders an empty composer", async () => {
    let calls = 0;
    const ok = await confirmComposerSubmission(
      { capture: async () => (++calls >= 3 ? EMPTY : "claude: starting up..."), sendEnter: async () => undefined },
      fast,
    );
    expect(ok).toBe(true);
  });

  it("treats a transport failure as unconfirmed, not confirmed", async () => {
    const ok = await confirmComposerSubmission(
      {
        capture: async () => { throw new Error("pty rpc failed"); },
        sendEnter: async () => { throw new Error("pty rpc failed"); },
      },
      fast,
    );
    expect(ok).toBe(false);
  });

  it("bounds a stalled capture by the shared submission deadline", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-08-14T00:00:00.000Z"));
    try {
      const confirmation = confirmComposerSubmission(
        {
          capture: () => new Promise<string>(() => {}),
          sendEnter: async () => undefined,
        },
        { pollMs: 5, deadlineMs: 20 },
      );
      await jest.advanceTimersByTimeAsync(20);
      await expect(confirmation).resolves.toBe(false);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it("bounds a stalled bare-enter retry by the shared submission deadline", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-08-14T00:00:00.000Z"));
    try {
      const confirmation = confirmComposerSubmission(
        {
          capture: async () => HOLDING,
          sendEnter: () => new Promise<void>(() => {}),
        },
        { pollMs: 5, deadlineMs: 20 },
      );
      await jest.advanceTimersByTimeAsync(20);
      await expect(confirmation).resolves.toBe(false);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
});
