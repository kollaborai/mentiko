import { act, fireEvent, render, screen } from "@testing-library/react";
import { TaskDetailHeader } from "./task-detail-header";
import type { Task } from "@/lib/tasks/task-types";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

jest.mock("@/components/ui/button", () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...rest}>{children}</button>
  ),
}));

jest.mock("@/components/ui/detail-header", () => ({
  SplitDetailHeader: ({ identity, actions }: { identity: React.ReactNode; actions: React.ReactNode }) => (
    <div>
      <div>{identity}</div>
      <div>{actions}</div>
    </div>
  ),
}));

jest.mock("@/components/ui/back-button", () => ({
  BackButton: () => <button>back</button>,
}));

jest.mock("@aliimam/icons", () => new Proxy({}, {
  get: (_target, name: string) => {
    const Stub = (props: React.SVGProps<SVGSVGElement>) => <svg data-icon={name} {...props} />;
    Stub.displayName = name;
    return Stub;
  },
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "TASK-1",
    title: "Resume loop guard",
    description: "",
    completed: false,
    status: "open",
    priority: "medium",
    rawPriority: 2,
    type: "task",
    owner: "",
    assignee: "",
    createdBy: "",
    createdAt: "2026-11-15T00:00:00Z",
    updatedAt: "2026-11-15T00:00:00Z",
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    chainBinding: {
      chain_id: "release-review",
      auto_run: true,
      auto_run_retries: 3,
    },
    ...overrides,
  };
}

function renderHeader(task: Task, onResetAutoRunAttempts = jest.fn().mockResolvedValue(undefined)) {
  return render(
    <TaskDetailHeader
      task={task}
      onBack={jest.fn()}
      onClose={jest.fn()}
      onReopen={jest.fn()}
      onRunChain={jest.fn()}
      onEdit={jest.fn()}
      onResetAutoRunAttempts={onResetAutoRunAttempts}
      onToggleAutoRun={jest.fn()}
      onToggleAutoRunPause={jest.fn()}
      isRunning={false}
    />
  );
}

describe("TaskDetailHeader auto-run failure banner", () => {
  it("shows the recorded resume error as the failure reason at the retry ceiling", () => {
    renderHeader(makeTask({
      metadata: {
        resume_last_error: "Run run-loop not found",
        last_run_error: "older last-run error",
      },
    }));

    const banner = screen.getByTestId("auto-run-failure-banner");
    expect(banner).toHaveTextContent("Run run-loop not found");
    // the current resume error supersedes the older recorded errors
    expect(banner).not.toHaveTextContent("older last-run error");
    expect(banner).toHaveTextContent("Auto-recovery stopped after 3/3 failed attempts");
  });

  it("keeps the existing last-run error display when no resume error was recorded", () => {
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 3,
        last_run_error: "chain runner exited nonzero",
      },
      metadata: {},
    }));

    const banner = screen.getByTestId("auto-run-failure-banner");
    expect(banner).toHaveTextContent("chain runner exited nonzero");
  });

  it("a cleared resume error (reset via Retry task) no longer masks a newer run error", () => {
    // After the retry reset nulls resume_last_error, the next failure --
    // even one recorded before any execution starts -- is the shown reason,
    // not the stale resume error from the previous loop (#142 review P2).
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 1,
        last_run_error: "newer failure after reset",
      },
      metadata: {
        resume_last_error: null,
      },
    }));

    const banner = screen.getByTestId("auto-run-failure-banner");
    expect(banner).toHaveTextContent("newer failure after reset");
  });

  it("an operational pause is labeled as automatic, never as the user's action", () => {
    // The scanner/route pause (#142) carries an operational reason; the header
    // must not present it as a user pause.
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 0,
        auto_run_paused: true,
        auto_run_paused_reason: "resume outcome unknown for run run-1: unreadable run record",
      },
      metadata: {},
    }));

    const pauseLabel = screen.getByTitle("auto-run paused automatically by the system");
    expect(pauseLabel).toHaveTextContent("resume outcome unknown for run run-1: unreadable run record");
    expect(pauseLabel).not.toHaveTextContent("paused by user");

    const bannerHeading = screen.getByText("Auto-run paused automatically");
    const bannerFootnote = screen.getByText("Dispatch is paused without consuming a retry");
    expect(bannerHeading.className).toContain("text-amber-800");
    expect(bannerHeading.className).toContain("dark:text-amber-200");
    expect(bannerFootnote.className).toContain("text-amber-800");
    expect(bannerFootnote.className).toContain("dark:text-amber-200");
  });

  it("offers Retry task for an operational pause before any retries are consumed", async () => {
    const onResetAutoRunAttempts = jest.fn().mockResolvedValue(undefined);
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 0,
        auto_run_paused: true,
        auto_run_paused_reason: "Resume dispatch timed out",
      },
      metadata: {},
    }), onResetAutoRunAttempts);

    const banner = screen.getByTestId("auto-run-failure-banner");
    expect(banner).toHaveTextContent("Resume dispatch timed out");
    const retryButton = screen.getByRole("button", { name: "Retry task" });
    await act(async () => {
      fireEvent.click(retryButton);
    });
    expect(onResetAutoRunAttempts).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      kind: "system",
      reason: "Resume dispatch timed out",
      title: "auto-run paused automatically by the system",
    },
    {
      kind: "user",
      reason: "Paused by user",
      title: "paused by user",
    },
  ])("uses readable foregrounds for $kind pause controls and reasons", ({ reason, title }) => {
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 0,
        auto_run_paused: true,
        auto_run_paused_reason: reason,
      },
      metadata: {},
    }));

    expect([
      screen.getByRole("switch", { name: /pause auto-run/i }).className,
      screen.getByTitle(title).className,
    ]).toEqual([
      expect.stringContaining("text-foreground/80"),
      expect.stringContaining("text-foreground/80"),
    ]);
  });

  it("a literal user pause keeps the user wording", () => {
    renderHeader(makeTask({
      chainBinding: {
        chain_id: "release-review",
        auto_run: true,
        auto_run_retries: 0,
        auto_run_paused: true,
        auto_run_paused_reason: "Paused by user",
      },
      metadata: {},
    }));

    expect(screen.getByTitle("paused by user")).toHaveTextContent("Paused by user");
  });
});
