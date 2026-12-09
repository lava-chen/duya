import { describe, expect, it } from "vitest";
import type { JournalEvent } from "@duya-ai/protocol";
import { coordinatorPresentation } from "./presentation.js";

function evt(seq: number, event_type: string, payload: Record<string, unknown>): JournalEvent {
  return {
    actor_id: "act_coord",
    seq,
    epoch: 1,
    event_type,
    correlation_id: null,
    causation_ref: null,
    payload,
    created_at_ms: seq * 10,
  };
}

describe("coordinatorPresentation (single source of truth projection)", () => {
  it("projects replies, questions, spawned worktree tasks, and verified diffs purely from journal events", () => {
    let state = coordinatorPresentation.initialize("act_coord", "duya.coordinator/v1", "ACTIVE");
    state = coordinatorPresentation.reduce(state, {
      type: "journal_event",
      event: evt(1, "coordinator.started", { project_id: "p1", phase: "active", wave: 0 }),
    });
    state = coordinatorPresentation.reduce(state, {
      type: "journal_event",
      event: evt(2, "coordinator.reply", { project_id: "p1", message: "Planned 1 task." }),
    });
    state = coordinatorPresentation.reduce(state, {
      type: "journal_event",
      event: evt(3, "coordinator.task.spawned", {
        task_id: "t1",
        worker_template: "duya-coding",
        child_actor_id: "act_child",
        worktree_path: "/workspace/.duya/worktrees/t1",
      }),
    });
    state = coordinatorPresentation.reduce(state, {
      type: "journal_event",
      event: evt(4, "coordinator.task.verified", {
        task_id: "t1",
        ok: true,
        next_status: "done",
        changed_files: ["src/a.ts"],
      }),
    });
    state = coordinatorPresentation.reduce(state, {
      type: "journal_event",
      event: evt(5, "coordinator.phase", { project_id: "p1", phase: "idle", wave: 1 }),
    });

    expect(state.projectId).toBe("p1");
    expect(state.phase).toBe("idle");
    expect(state.wave).toBe(1);
    expect(state.replies).toEqual([{ seq: 2, message: "Planned 1 task." }]);
    expect(state.tasks.t1).toMatchObject({
      id: "t1",
      workerTemplate: "duya-coding",
      worktreePath: "/workspace/.duya/worktrees/t1",
      status: "done",
      changedFiles: ["src/a.ts"],
    });
  });
});

it("keeps tracked tasks, agent registry, documents, and notifications independent", () => {
  let state = coordinatorPresentation.initialize("act_coord", "duya.coordinator/v1");
  const apply = (event: JournalEvent) => { state = coordinatorPresentation.reduce(state, { type: "journal_event", event }); };
  apply(evt(1, "coordinator.started", { runtime: "native", project_id: "project" }));
  apply(evt(2, "coordinator.user_message", { message: "Review the plan" }));
  const task = { id: "t1", title: "Plan review", description: "", status: "pending", priority: "high", agentIds: [], notes: [], references: [], dependsOn: [] };
  apply(evt(3, "coordinator.task.updated", { task }));
  expect(state.agents).toEqual({});
  const agent = { id: "worker", label: "Reviewer", mode: "worker", harness: "duya-coding", status: "PARKED" };
  apply(evt(4, "coordinator.agent.updated", { agent }));
  apply(evt(5, "coordinator.task.updated", { task: { ...task, agentIds: ["worker"] } }));
  apply(evt(6, "coordinator.document.updated", { path: "plans/review.md", content: "Scopes agreed" }));
  const notice = evt(7, "coordinator.worker.message", { actor_id: "worker", status: "READY", message: "Done reviewing" });
  apply(notice);
  apply(notice);
  apply({ ...evt(8, "coordinator.agent.updated", { agent: { ...agent, label: "Wrong project" } }), actor_id: "other" });
  expect(state.tasks.t1?.agentIds).toEqual(["worker"]);
  apply(evt(8, "coordinator.task.deleted", { id: "t1" }));
  expect(state).toMatchObject({
    native: true, tasks: {}, agents: { worker: agent }, documents: { "plans/review.md": "Scopes agreed" },
    userMessages: [{ seq: 2, message: "Review the plan" }],
    workerNotices: [{ seq: 7, actorId: "worker", status: "READY", message: "Done reviewing" }],
  });
});

it("separates public replies from model transcript and runtime status", () => {
  let state = coordinatorPresentation.initialize("act_coord", "duya.coordinator/v1", "ACTIVE");
  const apply = (event: ReturnType<typeof evt>) => {
    state = coordinatorPresentation.reduce(state, { type: "journal_event", event });
  };
  apply(evt(1, "coordinator.started", { runtime: "native" }));
  apply(evt(2, "conversation.assistant_turn", { content: [{ type: "text", text: "private draft" }] }));
  apply(evt(3, "coordinator.reply", { message: "Visible reply", source: "send_message" }));
  apply(evt(4, "coordinator.notice", { message: "Actual runtime status" }));
  expect(state.replies).toEqual([{ seq: 3, message: "Visible reply" }]);
  expect(state.notice?.message).toBe("Actual runtime status");
  apply(evt(5, "coordinator.user_message", { message: "Try again" }));
  expect(state.notice).toBeUndefined();
});
