import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AnchorHTMLAttributes, CSSProperties, ReactNode } from "react";
import { TaskDetailHeader } from "../task-detail-header";
import type { Task } from "@/lib/tasks/task-types";

jest.mock("@aliimam/icons", () => ({
  ArrowLeftFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  CalendarFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  ClockFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  CloseCircleFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  CopyFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  EditFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  JudgeFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  InfoCircleFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  Link2Filled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  LinkFilled: ({ className }: { className?: string; style?: CSSProperties }) => (
    <svg className={className} aria-hidden="true" />
  ),
  PauseFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  PlayFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  RotateLeftFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  TagFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  TickCircleFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  ToggleOffFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  ToggleOnFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
  UserFilled: ({ className }: { className?: string }) => (
    <svg className={className} aria-hidden="true" />
  ),
}));

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({
    children,
    href,
    ...props
  }: {
    children: ReactNode;
    href: string;
  } & AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

jest.mock("@/lib/ui/copy-to-clipboard", () => ({
  copyToClipboard: jest.fn(),
}));

jest.mock("@/lib/tasks/task-transforms", () => ({
  timeAgo: () => "1d ago",
}));

jest.mock("../type-badge", () => ({
  TypeBadge: ({ type }: { type: string }) => <span data-testid="detail-type-badge">{type}</span>,
}));

jest.mock("../priority-badge", () => ({
  PriorityBadge: ({ priority }: { priority: string }) => <span>{priority}</span>,
}));

const taskWithActions: Task = {
  id: "FEAT-001",
  title: "Create automated smoke test suite for critical marketplace user journeys",
  description: "",
  completed: false,
  status: "open",
  priority: "high",
  rawPriority: 1,
  type: "feature",
  owner: "",
  assignee: "",
  createdBy: "",
  createdAt: "2026-05-19T00:00:00Z",
  updatedAt: "2026-05-21T00:00:00Z",
  labels: [],
  dependencyCount: 0,
  dependentCount: 0,
  commentCount: 1,
  metadata: {},
  chainBinding: {
    chain_id: "smoke-test-suite-generator",
    chain_name: "smoke-test-suite-generator",
    auto_run: false,
  },
};

describe("TaskDetailHeader", () => {
  it("uses the typed task ID without repeating the type badge", () => {
    render(
      <TaskDetailHeader
        task={taskWithActions}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        isRunning={false}
      />,
    );

    expect(screen.getByText("FEAT-001")).toBeInTheDocument();
    expect(screen.queryByTestId("detail-type-badge")).not.toBeInTheDocument();
  });

  it("keeps task actions in one content-width wrapping group", () => {
    render(
      <TaskDetailHeader
        task={taskWithActions}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        isRunning={false}
      />
    );

    const editButton = screen.getByRole("button", { name: /edit/i });
    const actionRow = editButton.parentElement;

    expect(actionRow).toHaveClass("min-w-0");
    expect(actionRow).toHaveClass("flex-wrap");
    expect(actionRow).toHaveClass("justify-end");
    expect(actionRow).toHaveClass("gap-y-2");
    expect(screen.getByRole("link", { name: /decision/i }).parentElement).toBe(actionRow);
    expect(screen.getByRole("button", { name: /run/i }).parentElement).toBe(actionRow);
    expect(screen.getByRole("button", { name: /close/i }).parentElement).toBe(actionRow);
  });

  it("keeps the back-to-list control visible below the split-pane breakpoint", () => {
    render(
      <TaskDetailHeader
        task={taskWithActions}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.getByRole("button", { name: /back/i })).toHaveClass("lg:hidden");
  });

  it("does not show provenance-only child tasks as decision tasks", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          id: "TASK-092",
          type: "task",
          metadata: {
            decision_id: "decision-1",
            decision_plan_task_id: "task-1",
          },
          chainBinding: undefined,
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.queryByRole("link", { name: /decision/i })).not.toBeInTheDocument();
  });

  it("renders auto-run as a header switch and toggles future runs", async () => {
    const onToggleAutoRun = jest.fn().mockResolvedValue(undefined);
    render(
      <TaskDetailHeader
        task={taskWithActions}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={onToggleAutoRun}
        isRunning={false}
      />
    );

    const switchButton = screen.getByRole("switch", { name: /auto-run/i });

    expect(switchButton).toHaveAttribute("aria-checked", "false");
    fireEvent.click(switchButton);
    await waitFor(() => expect(onToggleAutoRun).toHaveBeenCalledWith(true));
  });

  it("shows the exact auto-run failure in a prominent banner and retries generation", async () => {
    const onResetAutoRunAttempts = jest.fn().mockResolvedValue(undefined);
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: {
            ...taskWithActions.chainBinding!,
            chain_id: "",
            auto_run: true,
            auto_run_retries: 3,
            generation_status: "failed",
            generated_chain_run_id: "run-generation",
          },
          metadata: {
            generation_last_error: "Chain output was malformed JSON",
          },
          dependentCount: 2,
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onResetAutoRunAttempts={onResetAutoRunAttempts}
        isRunning={false}
      />
    );

    expect(screen.getByRole("switch", { name: /auto-run/i })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Chain generation failed");
    expect(screen.getByRole("alert")).toHaveTextContent("Chain output was malformed JSON");
    expect(screen.getByRole("alert")).toHaveTextContent("blocking 2 dependent tasks");
    expect(screen.getByRole("link", { name: /open failed run/i })).toHaveAttribute(
      "href",
      "/runs?runId=run-generation",
    );
    fireEvent.click(screen.getByRole("button", { name: /retry chain generation/i }));
    await waitFor(() => expect(onResetAutoRunAttempts).toHaveBeenCalledTimes(1));
  });

  it("shows the exact transient failure while automatic recovery is active", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: {
            ...taskWithActions.chainBinding!,
            chain_id: "",
            auto_run: true,
            auto_run_retries: 1,
            generation_status: "running",
            generated_chain_run_id: "run-failed-generation",
          },
          metadata: {
            generation_last_error: "generated chain delivery contract invalid",
          },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onResetAutoRunAttempts={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Chain generation failed; retrying");
    expect(screen.getByRole("alert")).toHaveTextContent("generated chain delivery contract invalid");
    expect(screen.getByRole("alert")).toHaveTextContent("Auto-recovery is active after 1/3 failed attempts");
    expect(screen.getByRole("link", { name: /open failed run/i })).toHaveAttribute(
      "href",
      "/runs?runId=run-failed-generation",
    );
    expect(screen.queryByRole("button", { name: /retry chain generation/i })).not.toBeInTheDocument();
  });

  it("prefers the current resume failure over a stale generation error", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: {
            ...taskWithActions.chainBinding!,
            auto_run: true,
            auto_run_retries: 1,
          },
          metadata: {
            generation_last_error: "old generation error",
            resume_last_error: "current resume error",
          },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        isRunning={false}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("current resume error");
    expect(screen.getByRole("alert")).not.toHaveTextContent("old generation error");
  });

  it("shows a pause control when auto-run is enabled and pauses on click", async () => {
    const onToggleAutoRunPause = jest.fn().mockResolvedValue(undefined);
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: { ...taskWithActions.chainBinding!, auto_run: true },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onToggleAutoRunPause={onToggleAutoRunPause}
        isRunning={false}
      />
    );

    const pauseSwitch = screen.getByRole("switch", { name: /pause auto-run/i });
    expect(pauseSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText(/paused by user/i)).not.toBeInTheDocument();

    fireEvent.click(pauseSwitch);
    await waitFor(() => expect(onToggleAutoRunPause).toHaveBeenCalledWith(true));
  });

  it("shows the resume control and reason badge when auto_run_paused is set, and clears on click", async () => {
    const onToggleAutoRunPause = jest.fn().mockResolvedValue(undefined);
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: {
            ...taskWithActions.chainBinding!,
            auto_run: true,
            auto_run_paused: true,
            auto_run_paused_reason: "Paused by user",
          },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onToggleAutoRunPause={onToggleAutoRunPause}
        isRunning={false}
      />
    );

    const pauseSwitch = screen.getByRole("switch", { name: /pause auto-run/i });
    expect(pauseSwitch).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("resume")).toBeInTheDocument();
    expect(screen.getByText("Paused by user")).toBeInTheDocument();

    fireEvent.click(pauseSwitch);
    await waitFor(() => expect(onToggleAutoRunPause).toHaveBeenCalledWith(false));
  });

  it("treats a legacy reason-only pause as paused (pre-boolean-writer migration)", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: {
            ...taskWithActions.chainBinding!,
            auto_run: true,
            auto_run_paused: undefined,
            auto_run_paused_reason: "waiting on design review",
          },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onToggleAutoRunPause={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.getByRole("switch", { name: /pause auto-run/i })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("waiting on design review")).toBeInTheDocument();
  });

  it("does not show the pause control when auto-run is disabled for the task", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          chainBinding: { ...taskWithActions.chainBinding!, auto_run: false },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        onToggleAutoRunPause={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.queryByRole("switch", { name: /pause auto-run/i })).not.toBeInTheDocument();
  });

  it("does not offer an active auto-run switch on a closed task", () => {
    render(
      <TaskDetailHeader
        task={{
          ...taskWithActions,
          completed: true,
          status: "closed",
          chainBinding: {
            ...taskWithActions.chainBinding!,
            auto_run: true,
          },
        }}
        onBack={jest.fn()}
        onClose={jest.fn()}
        onReopen={jest.fn()}
        onRunChain={jest.fn()}
        onEdit={jest.fn()}
        onToggleAutoRun={jest.fn()}
        isRunning={false}
      />
    );

    expect(screen.queryByRole("switch", { name: /auto-run/i })).not.toBeInTheDocument();
    expect(screen.getByText(/auto-run on/i)).toBeInTheDocument();
  });
});
