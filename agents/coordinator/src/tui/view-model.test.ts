import { describe, expect, it } from "vitest";
import { renderCoordinatorInspector } from "./layout.js";
import type { ActorRecord, JournalEvent, TrapRecord } from "@duya-ai/protocol";
import {
  COORDINATOR_PROTOCOL_ID,
  createInitialCoordinatorViewState,
  reduceCoordinatorViewState,
  resolveCoordinatorKeyIntent,
} from "./view-model.js";

function makeActor(overrides: Partial<ActorRecord> = {}): ActorRecord {
  return {
    actor_id: "act_coord_1",
    parent_actor_id: null,
    fork_source: null,
    root_correlation_id: "project:demo",
    status: "ACTIVE",
    harness_spec: { type: "template", name: "duya-coordinator" },
    mounts: [{ virtual_path: "/workspace", host_path: "/tmp/demo", mode: "read_write" }],
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: { protocol: COORDINATOR_PROTOCOL_ID, project_id: "demo-proj" },
    lease_epoch: 1,
    lease_expires_at_ms: null,
    consecutive_failures: 0,
    max_consecutive_failures: 3,
    last_channel_seq: 1,
    last_journal_seq: 1,
    latest_cp_seq: 2,
    wake_at_ms: null,
    pause_requested: false,
    kill_requested: false,
    cancel_gen: 0,
    budget: {
      max_spawn_depth: 3,
      max_input_tokens: 100000,
      max_output_tokens: 50000,
      max_cost_micros_usd: 5_000_000,
      max_invocations: 100,
      max_read_bytes: null,
    },
    usage: {
      input_tokens: 1200,
      output_tokens: 400,
      cost_micros_usd: 15000,
      invocations: 3,
      read_bytes: 0,
    },
    reserved_usage: {
      input_tokens: 0,
      output_tokens: 0,
      cost_micros_usd: 0,
      invocations: 0,
      read_bytes: 0,
    },
    created_at_ms: 1000,
    updated_at_ms: 2000,
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  event_type: string,
  payload: Record<string, unknown>,
  actor_id = "act_coord_1",
): JournalEvent {
  return {
    actor_id,
    seq,
    epoch: 1,
    event_type,
    correlation_id: null,
    causation_ref: null,
    payload,
    created_at_ms: 1000 + seq * 100,
  };
}

function makeTrap(overrides: Partial<TrapRecord> = {}): TrapRecord {
  return {
    trap_id: "trap_1",
    actor_id: "act_cli_1",
    epoch: 1,
    effect_key: "eff_1",
    request_hash: "deadbeef12345678",
    kind: "policy:ask",
    resource: "/process",
    action: "run",
    prompt: { program: "npm", args: ["publish"] },
    status: "OPEN",
    decision: null,
    resolved_by: null,
    created_at_ms: 1500,
    resolved_at_ms: null,
    consumed_at_ms: null,
    ...overrides,
  };
}

describe("CoordinatorViewModel pure reducer", () => {
  it("hydrates from actor snapshot, workspace markdown partitions, traps, and replayed journal events idempotently", () => {
    const initial = createInitialCoordinatorViewState("act_coord_1");
    const planMd = [
      "# Project Plan: demo-proj",
      "",
      "- **Goal**: Ship Coordinator TUI",
      "- **Phase**: `active`",
      "- **Wave**: `2`",
      "",
      "## Tasks",
      "",
      "- [x] **t1**: Implement schema — `done` (attempt 1/2, worker: `duya-coding`)",
      "- [ ] **t2**: Run external CLI — `running` (attempt 1/2, worker: `duya-cli-worker`) (depends on: t1)",
    ].join("\n");
    const statusMd = [
      "# Project Status: demo-proj",
      "",
      "| Task | Status | Attempt | Child Actor | Summary / Error |",
      "| --- | --- | --- | --- | --- |",
      "| `t1` | `done` | 1/2 | `act_child_1` | Done |",
      "| `t2` | `running` | 1/2 | `act_cli_1` | - |",
      "",
      "## Worktree Diff Summaries (Pending Human Review)",
      "",
      "### t1 (`/workspace/.duya/worktrees/t1-a1`)",
      "",
      "- **Changed Files**: `src/schema.ts`",
      "- **Diff Stat**: `1 file changed`",
      "```diff",
      "+export const v = 1;",
      "```",
    ].join("\n");
    const contextMd = "# Project Memory: demo-proj\n\n## Shared Notes\n\n- Use strict TypeScript\n";
    const decisionsMd = "# Project Decisions: demo-proj\n\n## Append-Only Decision Log\n\n- [ADR-1] Keep ViewModel pure\n";

    const events = [
      makeEvent(1, "coordinator.user_message", { message: "Ship Coordinator TUI" }),
      makeEvent(2, "coordinator.reply", { message: "Starting 2 tasks." }),
      makeEvent(3, "coordinator.reconciled", {
        reconciled: [{ idempotency_key: "proj:demo:plan.md:v1", resolution: "confirmed_settled" }],
      }),
      makeEvent(1, "coordinator.cli_worker.awaiting_trap", {
        trap_id: "trap_1",
        task_id: "t2",
        program: "npm",
        args: ["publish"],
      }, "act_cli_1"),
    ];

    let state = reduceCoordinatorViewState(initial, {
      type: "hydrate",
      actor: makeActor(),
      traps: [makeTrap()],
      workspaceFiles: { planMd, statusMd, contextMd, decisionsMd },
      events,
    });

    expect(state.projectId).toBe("demo-proj");
    expect(state.goal).toBe("Ship Coordinator TUI");
    expect(state.wave).toBe(2);
    expect(state.memory.decisions).toContain("[ADR-1] Keep ViewModel pure");
    expect(state.memory.context).toContain("Use strict TypeScript");
    expect(state.taskGroups.actionNeeded.map((t) => t.id)).toEqual(["t2"]);
    expect(state.taskGroups.readyForReview.map((t) => t.id)).toEqual(["t1"]);
    expect(state.pendingActions[0]?.kind).toBe("trap");
    expect(state.pendingActions[1]?.kind).toBe("review");

    // Replaying identical events on reconnect must be completely idempotent
    const timelineLen = state.timeline.length;
    state = reduceCoordinatorViewState(state, {
      type: "hydrate",
      actor: makeActor(),
      traps: [makeTrap()],
      workspaceFiles: { planMd, statusMd, contextMd, decisionsMd },
      events,
    });
    expect(state.timeline).toHaveLength(timelineLen);
    expect(state.connectionState).toBe("connected");
  });

  it("derives attention 4-grouping and priority-ordered pendingActions queue across traps, reconcile, questions, blocked, and review", () => {
    let state = createInitialCoordinatorViewState("act_coord");
    state = reduceCoordinatorViewState(state, {
      type: "hydrate",
      actor: makeActor(),
      events: [
        makeEvent(1, "coordinator.tasks.updated", {
          project_id: "p1",
          goal: "Multi-task",
          tasks: [
            { id: "t_done_applied", title: "Applied", worker_template: "duya-coding", status: "done", depends_on: [], active_attempt: 1, max_attempts: 2 },
            { id: "t_review", title: "Needs Review", worker_template: "duya-coding", status: "done", depends_on: [], active_attempt: 1, max_attempts: 2, worktree_path: "/workspace/.duya/worktrees/r1" },
            { id: "t_running", title: "Running", worker_template: "duya-coding", status: "running", depends_on: [], active_attempt: 1, max_attempts: 2, child_actor_id: "child_run" },
            { id: "t_reconcile", title: "Reconcile", worker_template: "duya-coordinator-worker", status: "needs_human_reconcile", depends_on: [], active_attempt: 1, max_attempts: 2 },
            { id: "t_question", title: "Question", worker_template: "duya-coding", status: "running", depends_on: [], active_attempt: 1, max_attempts: 2 },
            { id: "t_trap", title: "Trap", worker_template: "duya-cli-worker", status: "running", depends_on: [], active_attempt: 1, max_attempts: 2, child_actor_id: "act_cli_1" },
          ],
        }),
        makeEvent(2, "coordinator.task.question", {
          task_id: "t_question",
          attempt: 1,
          question: "Use PostgreSQL or SQLite?",
          options: ["PostgreSQL", "SQLite"],
        }),
        makeEvent(3, "coordinator.task.receipt", {
          task_id: "t_reconcile",
          attempt: 1,
          status: "needs_human_reconcile",
          summary: "Hash mismatch on /workspace/cfg.json",
          evidence: { kind: "hash_conflict", target: "/workspace/cfg.json", expected: "aaa", actual: "bbb" },
        }),
        makeEvent(4, "coordinator.worktree.applied", { task_id: "t_done_applied", applied_files: ["a.ts"] }),
      ],
      traps: [makeTrap({ trap_id: "trap_9", actor_id: "act_cli_1" })],
    });

    expect(state.taskGroups.actionNeeded.map((t) => t.id)).toEqual([
      "t_question",
      "t_reconcile",
      "t_trap",
    ]);
    expect(state.taskGroups.readyForReview.map((t) => t.id)).toEqual(["t_review"]);
    expect(state.taskGroups.inProgress.map((t) => t.id)).toEqual(["t_running"]);
    expect(state.taskGroups.done.map((t) => t.id)).toEqual(["t_done_applied"]);

    expect(state.pendingActions.map((a) => a.kind)).toEqual([
      "trap",
      "reconcile",
      "question",
      "review",
    ]);
  });

  it("classifies foreground vs background timeline items and exposes verbose details without mutating source state", () => {
    let state = createInitialCoordinatorViewState("act_coord");
    state = reduceCoordinatorViewState(state, {
      type: "hydrate",
      actor: makeActor(),
      events: [
        makeEvent(1, "coordinator.user_message", { message: "Build feature" }),
        makeEvent(2, "coordinator.task.spawned", {
          task_id: "t1",
          attempt: 1,
          worker_template: "duya-coding",
          child_actor_id: "act_c1",
          worktree_path: "/workspace/.duya/worktrees/t1",
        }),
        makeEvent(3, "coordinator.task.verified", {
          task_id: "t1",
          ok: true,
          next_status: "done",
          failures: [],
          evidence: { rule_0: { kind: "command_exit_zero", program: "vitest", exit_code: 0 } },
          changed_files: ["src/a.ts"],
          worktree_path: "/workspace/.duya/worktrees/t1",
        }),
        makeEvent(4, "coordinator.reply", { message: "All done!" }),
      ],
    });

    const fg = state.timeline.filter((i) => i.tier === "foreground");
    const bg = state.timeline.filter((i) => i.tier === "background");
    expect(fg.map((i) => i.kind)).toEqual(["human_message", "coordinator_reply"]);
    expect(bg.map((i) => i.kind)).toEqual(["task_spawned", "task_verified"]);
    expect(bg[1]?.verboseDetails).toContain("pass: command_exit_zero: vitest");
    expect(bg[1]?.verboseDetails).toContain("worktree=/workspace/.duya/worktrees/t1");
    expect(bg[1]?.durationMs).toBe(100);
  });

  it("enforces anti-misoperation key guards: disables bare Enter on reconcile/trap and requires Shift+Y for trap approval", () => {
    let state = createInitialCoordinatorViewState("act_coord");
    state = reduceCoordinatorViewState(state, {
      type: "hydrate",
      actor: makeActor(),
      events: [
        makeEvent(1, "coordinator.tasks.updated", {
          project_id: "p1",
          goal: "Guard test",
          tasks: [
            { id: "t1", title: "Reconcile me", worker_template: "duya-coordinator-worker", status: "needs_human_reconcile", depends_on: [], active_attempt: 1, max_attempts: 2 },
            { id: "t2", title: "Trap me", worker_template: "duya-cli-worker", status: "running", depends_on: [], active_attempt: 1, max_attempts: 2, child_actor_id: "act_cli_1" },
          ],
        }),
      ],
      traps: [makeTrap({ trap_id: "trap_safe", actor_id: "act_cli_1" })],
    });

    // Jumping via Ctrl+G focuses highest-priority blocker (trap_safe)
    state = reduceCoordinatorViewState(state, { type: "jump_next_action" });
    expect(state.focusedArea).toBe("blocker");
    expect(state.focusedActionId).toBe("trap:trap_safe");

    // Bare Enter and lowercase 'y' MUST NOT approve trap
    expect(
      resolveCoordinatorKeyIntent(state, { name: "return", sequence: "\r" }, { narrow: false, composerEmpty: true }),
    ).toMatchObject({ type: "noop_safety_guard" });
    expect(
      resolveCoordinatorKeyIntent(state, { name: "y", sequence: "y", shift: false }, { narrow: false, composerEmpty: true }),
    ).toMatchObject({ type: "noop_safety_guard" });

    // Shift+Y approves trap, 'n' rejects trap
    expect(
      resolveCoordinatorKeyIntent(state, { name: "y", sequence: "Y", shift: true }, { narrow: false, composerEmpty: true }),
    ).toEqual({ type: "resolve_trap", trapId: "trap_safe", decision: "approve" });
    expect(
      resolveCoordinatorKeyIntent(state, { name: "n", sequence: "n" }, { narrow: false, composerEmpty: true }),
    ).toEqual({ type: "resolve_trap", trapId: "trap_safe", decision: "deny" });

    // Jump again via Ctrl+G cycles to needs_human_reconcile card
    state = reduceCoordinatorViewState(state, { type: "jump_next_action" });
    expect(state.focusedActionId).toBe("reconcile:t1");

    // Bare Enter MUST NOT resolve conflict
    expect(
      resolveCoordinatorKeyIntent(state, { name: "return", sequence: "\r" }, { narrow: false, composerEmpty: true }),
    ).toMatchObject({ type: "noop_safety_guard" });

    // Only [a], [r], [x] resolve conflict
    expect(
      resolveCoordinatorKeyIntent(state, { name: "a", sequence: "a" }, { narrow: false, composerEmpty: true }),
    ).toEqual({ type: "resolve_reconcile", taskId: "t1", decision: "accept_existing" });
    expect(
      resolveCoordinatorKeyIntent(state, { name: "r", sequence: "r" }, { narrow: false, composerEmpty: true }),
    ).toEqual({ type: "resolve_reconcile", taskId: "t1", decision: "retry" });
    expect(
      resolveCoordinatorKeyIntent(state, { name: "x", sequence: "x" }, { narrow: false, composerEmpty: true }),
    ).toEqual({ type: "resolve_reconcile", taskId: "t1", decision: "abort" });
  });

  it("tracks unread updates when scrolled up (anti-scroll-hijacking) and clears them when jumping to bottom", () => {
    let state = createInitialCoordinatorViewState("act_coord");
    state = reduceCoordinatorViewState(state, { type: "scroll_timeline", delta: 5 });
    expect(state.scrollOffset).toBe(5);

    state = reduceCoordinatorViewState(state, {
      type: "journal_event",
      event: makeEvent(1, "coordinator.reply", { message: "Update 1" }),
    });
    state = reduceCoordinatorViewState(state, {
      type: "journal_event",
      event: makeEvent(2, "coordinator.reply", { message: "Update 2" }),
    });
    expect(state.scrollOffset).toBe(5);
    expect(state.unreadUpdates).toBe(2);

    state = reduceCoordinatorViewState(state, { type: "jump_timeline_bottom" });
    expect(state.scrollOffset).toBe(0);
    expect(state.unreadUpdates).toBe(0);
  });
});

it("renders native Agents and project documents separately from unscheduled tracker items", () => {
  let state = createInitialCoordinatorViewState("act_coord_1");
  const apply = (event: JournalEvent) => { state = reduceCoordinatorViewState(state, { type: "journal_event", event }); };
  apply(makeEvent(1, "coordinator.started", { runtime: "native", project_id: "p1", phase: "idle" }));
  apply(makeEvent(2, "coordinator.task.updated", { task: { id: "t1", title: "Unassigned", status: "pending", priority: "high" } }));
  apply(makeEvent(3, "coordinator.agent.updated", { agent: { id: "a1", label: "Reviewer", harness: "test", mode: "worker", status: "PARKED" } }));
  apply(makeEvent(4, "coordinator.document.updated", { path: "plans/main.md", content: "Project plan" }));
  apply(makeEvent(5, "coordinator.worker.message", { actor_id: "a1", status: "done", message: "Reviewed" }));
  apply(makeEvent(6, "coordinator.started", { runtime: "native", project_id: "other", phase: "active" }, "a1"));
  const renderTab = (tab: "tasks" | "outputs" | "memory") =>
    renderCoordinatorInspector({ ...state, activeTab: tab }, 65, 14).map(row => row.spans.map(span => span.text).join("")).join("\n");
  expect(renderTab("tasks")).toContain("Unassigned (pending)");
  expect(renderTab("tasks")).not.toContain("Reviewer");
  expect(renderTab("outputs")).toContain("Reviewer · PARKED [worker]");
  expect(renderTab("memory")).toContain("Project plan");
  expect(state.projectId).toBe("p1");
  expect(state.timeline.at(-1)?.body).toBe("Reviewed");
  expect(state.pendingActions).toEqual([]);
  apply(makeEvent(7, "coordinator.task.deleted", { id: "t1" }));
  expect(state.tasks).toEqual({});
  expect(Object.keys(state.agents)).toEqual(["a1"]);

  // Native pending actions & constraints sync
  apply(makeEvent(8, "coordinator.constraints.synced", {
    entries: [{ key: "ro", scope: "project", text: "Read only", expiresAt: Date.now() + 60_000, revision: 1 }],
  }));
  apply(makeEvent(9, "coordinator.agent.updated", {
    agent: { id: "a2", label: "Editor", harness: "duya-coding", mode: "subagent", status: "PARKED", worktree: "/workspace/.duya/worktrees/a2", changedFiles: ["a.ts"] },
  }));
  apply(makeEvent(10, "coordinator.agent.worktree_diff", {
    actor_id: "a2", worktree_path: "/workspace/.duya/worktrees/a2", changed_files: ["a.ts"], diff_stat: "1 file", patch: "+hi",
  }));
  expect(state.constraints).toHaveLength(1);
  expect(state.pendingActions).toHaveLength(1);
  expect(state.pendingActions[0]).toMatchObject({ kind: "review", taskId: "a2" });
  expect(renderTab("memory")).toContain("ACTIVE CONSTRAINTS (1)");
});
