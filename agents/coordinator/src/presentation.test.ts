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
