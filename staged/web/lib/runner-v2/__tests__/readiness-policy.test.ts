import providerCatalog from "@/config/agent-provider-catalog.json";
import { applyBuiltinCliStartupHold, classifyCliReadiness } from "@/lib/runner-v2/readiness-policy";
import type { AgentProfileReadinessConfig } from "@/lib/types";

describe("runner-v2 readiness policy", () => {
  it("matches selected profile ready text patterns with shell literal casing", () => {
    const readiness: AgentProfileReadinessConfig = {
      enabled: true,
      ready_patterns: [{ name: "ready-banner", type: "text", value: "Ready" }],
    };

    expect(classifyCliReadiness({ readiness, output: "Ready\n>", failClosed: true })).toMatchObject({
      status: "ready",
      reason: "matched ready-banner",
      pattern: "ready-banner",
    });
    expect(classifyCliReadiness({ readiness, output: "ready\n>", failClosed: true })).toMatchObject({
      status: "unknown",
      reason: "no readiness pattern matched",
    });
  });

  it("matches selected profile regex patterns case-insensitively", () => {
    const readiness: AgentProfileReadinessConfig = {
      enabled: true,
      ready_patterns: [{ name: "regex-ready", type: "regex", value: "hooks[- ]active" }],
    };

    expect(classifyCliReadiness({ readiness, output: "HOOKS ACTIVE", failClosed: true })).toMatchObject({
      status: "ready",
      pattern: "regex-ready",
    });
  });

  it("uses shell group priority: blocked beats recover, retry, and ready", () => {
    const readiness: AgentProfileReadinessConfig = {
      enabled: true,
      blocked_patterns: [{ name: "auth", value: "Auth required", action: "block", risk: "high" }],
      recoverable_patterns: [{ name: "recover", value: "Auth required", action: "recover" }],
      retry_patterns: [{ name: "retry", value: "Auth required", action: "retry" }],
      ready_patterns: [{ name: "ready", value: "Auth required" }],
    };

    expect(classifyCliReadiness({ readiness, output: "Auth required", failClosed: true })).toMatchObject({
      status: "blocked",
      reason: "matched auth",
      action: "block",
      risk: "high",
    });
  });

  it("preserves disabled-policy legacy permissive readiness unless fail-closed is on", () => {
    const readiness: AgentProfileReadinessConfig = { enabled: false };

    expect(classifyCliReadiness({ readiness, output: "", failClosed: false })).toMatchObject({
      status: "ready",
      reason: "readiness disabled",
    });
    expect(classifyCliReadiness({ readiness, output: "", failClosed: true })).toMatchObject({
      status: "no_ready_signal",
      reason: "readiness not enabled (fail-closed)",
    });
  });

  it("classifies enabled profiles with no ready patterns as no-ready-signal only under fail-closed", () => {
    const readiness: AgentProfileReadinessConfig = {
      enabled: true,
      blocked_patterns: [{ name: "blocked", value: "blocked" }],
    };

    expect(classifyCliReadiness({ readiness, output: "plain prompt", failClosed: false })).toMatchObject({
      status: "ready",
      reason: "no ready patterns configured",
    });
    expect(classifyCliReadiness({ readiness, output: "plain prompt", failClosed: true })).toMatchObject({
      status: "no_ready_signal",
      reason: "readiness enabled but no ready_patterns configured (fail-closed)",
    });
  });

  it("recognizes the current Claude Code screen with every shipped Claude profile, and not its trust dialog (#351)", () => {
    // Captured from Claude Code v2.1.355 on December 23, 2026.
    const promptScreen = [
      " ▐▛███▛█   Claude Code v2.1.355",
      "❯ Try \"fix typecheck errors\"",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    ].join("\n");
    const trustDialog = " Trust this folder?\n ❯ No, exit\n   Yes, I trust this folder\n enter to confirm · esc to cancel";
    const profiles = providerCatalog.profileBundles
      .flatMap((bundle) => bundle.profiles as Array<{ cli: string; readiness?: unknown }>)
      .filter((profile) => profile.cli === "claude");

    expect(profiles.length).toBeGreaterThan(0);
    for (const profile of profiles) {
      const readiness = profile.readiness as AgentProfileReadinessConfig;
      expect(classifyCliReadiness({ readiness, output: promptScreen, failClosed: true }).status).toBe("ready");
      expect(classifyCliReadiness({ readiness, output: trustDialog, failClosed: true }).status).toBe("unknown");
    }
  });

  describe("built-in cli startup hold (#123)", () => {
    const codexReadiness: AgentProfileReadinessConfig = {
      enabled: true,
      ready_patterns: [
        { name: "codex tui banner", type: "text", value: "OpenAI Codex (v", action: "ready", risk: "low", enabled: true },
      ],
    };
    const bannerScreen = "OpenAI Codex (v0.169.0)\nFind and fix a bug";
    const startupScreen = "OpenAI Codex (v0.169.0)\nWaiting for startup  · esc cancel";

    it("holds a matched codex ready verdict while Waiting for startup is on screen", () => {
      const ready = classifyCliReadiness({ readiness: codexReadiness, output: startupScreen, failClosed: true });
      expect(ready.status).toBe("ready");
      expect(applyBuiltinCliStartupHold("codex", startupScreen, ready)).toMatchObject({
        status: "unknown",
        reason: expect.stringContaining("Waiting for startup"),
        startupHold: true,
      });
    });

    it("does not hold when the startup phrase only survives in scrollback above a ready composer", () => {
      // The wait loops capture 80-120 lines including scrollback; a stale
      // startup line up there must not hold an agent whose live footer is a
      // ready composer (#123 round 2).
      const scrollback = [
        "OpenAI Codex (v0.169.0)",
        "resolving MCP servers",
        "Waiting for startup  · esc cancel",
        "",
        "model ready",
        "context loaded",
        "❯ ",
      ].join("\n");
      const ready = classifyCliReadiness({ readiness: codexReadiness, output: scrollback, failClosed: true });
      expect(ready.status).toBe("ready");
      const held = applyBuiltinCliStartupHold("codex", scrollback, ready);
      expect(held.status).toBe("ready");
      expect(held.startupHold).toBeUndefined();
    });

    it("passes the same profile once the startup line is gone", () => {
      const ready = classifyCliReadiness({ readiness: codexReadiness, output: bannerScreen, failClosed: true });
      expect(ready.status).toBe("ready");
      expect(applyBuiltinCliStartupHold("codex", bannerScreen, ready).status).toBe("ready");
    });

    it("leaves claude profiles and non-ready verdicts untouched", () => {
      const ready = classifyCliReadiness({ readiness: codexReadiness, output: startupScreen, failClosed: true });
      expect(applyBuiltinCliStartupHold("claude", startupScreen, ready).status).toBe("ready");
      expect(applyBuiltinCliStartupHold(undefined, startupScreen, ready).status).toBe("ready");
      const unknown = classifyCliReadiness({ readiness: codexReadiness, output: "blank", failClosed: true });
      expect(applyBuiltinCliStartupHold("codex", startupScreen, unknown).status).toBe("unknown");
    });
  });
});
