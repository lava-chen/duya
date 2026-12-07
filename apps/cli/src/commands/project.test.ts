import { describe, expect, it } from "vitest";
import type { JournalEvent } from "@duya-ai/protocol";
import {
  buildProjectCoordinatorGrants,
  formatCoordinatorJournalEvent,
  parseProjectCommandArgs,
  parseProjectReplCommand,
} from "./project.js";

describe("duya project CLI helpers", () => {
  it("parses project CLI flags and positional goal", () => {
    const parsed = parseProjectCommandArgs(
      ["--id", "my-proj", "--model", "fast", "--policy", "llm", "Build", "auth"],
      null,
      "/tmp/demo",
    );
    expect(parsed).toEqual({
      projectId: "my-proj",
      modelProfile: "fast",
      policyMode: "llm",
      goalText: "Build auth",
    });
  });

  it("builds Coordinator grants using derived allowed_harnesses without hardcoding duya-coding", () => {
    const grantsWithCoding = buildProjectCoordinatorGrants(["duya-coding"], "default");
    const spawnGrant = grantsWithCoding.find((g) => g.resource_pattern === "/actors");
    expect(spawnGrant?.constraints.allowed_harnesses).toEqual([
      "duya-coordinator-worker",
      "duya-cli-worker",
      "duya-coding",
    ]);

    const grantsWithoutCoding = buildProjectCoordinatorGrants([], "default");
    const spawnWithout = grantsWithoutCoding.find((g) => g.resource_pattern === "/actors");
    expect(spawnWithout?.constraints.allowed_harnesses).toEqual([
      "duya-coordinator-worker",
      "duya-cli-worker",
    ]);
  });

  it("parses interactive REPL inputs for start, message, worktree, trap approval, /resolve, /cancel, and /exit", () => {
    expect(parseProjectReplCommand("Add metrics", "p1", false)).toEqual({
      payload: { kind: "project.start", project_id: "p1", goal: "Add metrics", tasks: [] },
    });
    expect(parseProjectReplCommand("Also add tests", "p1", true)).toEqual({
      payload: { kind: "project.message", text: "Also add tests" },
    });
    expect(parseProjectReplCommand("/diff t1", "p1", true)).toEqual({
      payload: { kind: "project.worktree", task_id: "t1", action: "diff" },
    });
    expect(parseProjectReplCommand("/apply t1", "p1", true)).toEqual({
      payload: { kind: "project.worktree", task_id: "t1", action: "apply" },
    });
    expect(parseProjectReplCommand("/cleanup t1", "p1", true)).toEqual({
      payload: { kind: "project.worktree", task_id: "t1", action: "cleanup" },
    });
    expect(parseProjectReplCommand("/approve trap_123", "p1", true)).toEqual({
      trapAction: { decision: "approve", trapId: "trap_123" },
    });
    expect(parseProjectReplCommand("/deny trap_456", "p1", true)).toEqual({
      trapAction: { decision: "deny", trapId: "trap_456" },
    });
    expect(parseProjectReplCommand("/resolve t1 retry fix hash", "p1", true)).toEqual({
      payload: { kind: "project.resolve", task_id: "t1", decision: "retry", note: "fix hash" },
    });
    expect(parseProjectReplCommand("/cancel t2", "p1", true)).toEqual({
      payload: { kind: "project.message", cancel_task_ids: ["t2"] },
    });
    expect(parseProjectReplCommand("/exit", "p1", true)).toEqual({ exit: true });
  });

  it("formats Coordinator journal events for terminal rendering", () => {
    const makeEvt = (event_type: string, payload: Record<string, unknown>): JournalEvent => ({
      actor_id: "act_1",
      seq: 1,
      epoch: 1,
      event_type,
      correlation_id: null,
      causation_ref: null,
      payload,
      created_at_ms: 1,
    });

    expect(formatCoordinatorJournalEvent(makeEvt("coordinator.reply", { message: "Planned 2 tasks." }))).toBe(
      "[Coordinator] Planned 2 tasks.",
    );
    expect(
      formatCoordinatorJournalEvent(
        makeEvt("coordinator.task.spawned", {
          task_id: "t1",
          worker_template: "duya-coding",
          child_actor_id: "act_child",
          worktree_path: "/workspace/.duya/worktrees/t1",
        }),
      ),
    ).toContain("[Spawned] t1 (duya-coding)");
    expect(formatCoordinatorJournalEvent(makeEvt("coordinator.phase", { phase: "waiting_human" }))).toContain(
      "/resolve <task_id>",
    );
  });
});
