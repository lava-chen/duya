import { expect, it, vi } from "vitest";
import type { ChannelMessage, JournalEvent, UserJournalEventDraft } from "@duya-ai/protocol";
import type { CodingRuntime } from "@duya/agent-coding";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { coordinatorPresentation } from "../presentation.js";
import { routeInput } from "./native-coordinator.js";
import { actionsByName } from "./native-tools.js";
import { restoreProject } from "./project-store.js";

const message = (seq: number, text = "same question") => ({
  seq, created_at_ms: 1, priority: "normal", sender: { kind: "client" }, payload: { kind: "project.message", text },
}) as ChannelMessage;
const report = (seq: number, actor: string, job: string) => ({
  seq, created_at_ms: 1, priority: "normal", sender: { kind: "actor", id: actor },
  payload: { kind: "coding.subagent_result", result: { status: "completed", task_id: job, summary: "done" } },
}) as ChannelMessage;
const assignment = { name: "Worker", prompt: "Do the work", mode: "worker" };

function fixture() {
  const events: UserJournalEventDraft[] = [];
  const delegate = vi.fn(async (_slot: string, args: { idempotencyKey: string }) =>
    ({ child_actor_id: args.idempotencyKey, harness_template: "coding" }));
  const send = vi.fn(async () => {});
  const conn = { actorId: "root", contracts: { get: () => ({ kind: "harness" }) },
    actors: { capabilities: async () => [], delegate, send } } as unknown as HarnessConnection;
  const ctx = { project: restoreProject(null, "root"), conn, events, key: "one", history: [], checkpoint: async () => {} };
  const run = (tool: string, input: unknown, key = "one") => actionsByName.get(tool)!.run(input, { ...ctx, key });
  const admit = async (msg: ChannelMessage, commit = true, extra: ChannelMessage[] = []) => {
    const result = await routeInput(msg, {
      actorId: "root", kernel: conn, state: { extensionState: { "duya.coordinator": ctx.project } },
      config: {}, drainInbox: async () => extra, commit: async () => {},
    } as unknown as CodingRuntime);
    if (!commit || !result) return;
    // Simulate the same admission checkpoint across a serialized runtime restart.
    const saved = JSON.parse(JSON.stringify(result.controlState.extensionState));
    ctx.project = restoreProject(saved["duya.coordinator"], "root");
    events.push(...result.events);
  };
  const replay = () => {
    let state = coordinatorPresentation.initialize("root", "duya.coordinator/v1");
    for (const [i, draft] of events.entries()) {
      const entry = { ...draft, actor_id: "root", seq: i + 100 } as JournalEvent;
      state = coordinatorPresentation.reduce(state, { type: "journal_event", event: entry });
      state = coordinatorPresentation.reduce(state, { type: "journal_event", event: entry });
    }
    return state;
  };
  return { ctx, events, delegate, send, run, admit, replay };
}

it("persists exact inbox origins for multiple assignments, followups and replies without guessing by title or time", async () => {
  const f = fixture();
  await f.admit(message(11));
  await f.run("create_agent", { ...assignment, sourceMessageSeq: 999 });
  await f.run("create_agent", assignment, "two");
  await f.run("send_message", { message: "Assigned" });
  await f.admit(message(12));
  await f.run("send_to_agent", { agent_id: "one", message: "Continue" }, "follow");
  await f.run("send_to_agent", { agent_id: "one", message: "Steer", mode: "steer" }, "steer");
  await f.run("send_message", { message: "Assigned" });
  const view = f.replay();
  expect(view.userMessages.map(m => m.sourceMessageSeq)).toEqual([11, 12]);
  expect(view.replies.map(m => m.sourceMessageSeq)).toEqual([11, 12]);
  expect(view.agents.one.jobs).toHaveLength(2);
  expect(view.agents.one.jobs?.find(j => j.jobId === "job:one")?.sourceMessageSeq).toBe(11);
  expect(view.agents.one.jobs?.find(j => j.jobId === "job:follow")?.sourceMessageSeq).toBe(12);
  expect(view.agents.two.jobs?.[0]?.sourceMessageSeq).toBe(11);
  expect(JSON.stringify(f.delegate.mock.calls)).not.toContain("sourceMessageSeq");
});

it("keeps queued ownership at enqueue time but only projects jobs after actual dispatch", async () => {
  const f = fixture();
  await f.admit(message(19));
  f.ctx.project.maxConcurrentAgents = 1;
  await f.run("create_agent", assignment);
  await f.run("create_agent", assignment, "later");
  expect(Object.keys(f.replay().agents)).toEqual(["one"]);
  await f.admit(message(20));
  await f.admit(report(21, "one", "job:one"));
  expect(f.replay().agents.later.jobs?.[0]?.sourceMessageSeq).toBe(19);
  await f.run("send_message", { message: "Worker finished." });
  expect(f.replay().replies.at(-1)?.sourceMessageSeq).toBe(19);
  await f.run("send_to_agent", { agent_id: "one", message: "Automatic follow-up" }, "automatic");
  expect(f.replay().agents.one.jobs?.find(j => j.jobId === "job:automatic")).not.toHaveProperty("sourceMessageSeq");
});

it("leaves mixed-source worker notifications and legacy jobs unlinked", async () => {
  const f = fixture();
  await f.admit(message(8));
  await f.run("create_agent", assignment);
  await f.admit(message(9));
  await f.run("create_agent", assignment, "two");
  await f.admit(report(10, "one", "job:one"), true, [report(11, "two", "job:two")]);
  await f.run("send_message", { message: "Both done" });
  expect(f.replay().replies[0]).not.toHaveProperty("sourceMessageSeq");
  f.events.push({ event_type: "coordinator.user_message", payload: { message: "historical" } });
  f.events.push({ event_type: "coordinator.agent.updated", payload: { agent: {
    id: "legacy", label: "old", mode: "worker", harness: "coding", status: "PARKED",
    jobs: { a: { jobId: "a", updatedAtMs: 1, goal: "historical", status: "reported" } },
  } } });
  expect(f.replay().userMessages.at(-1)).not.toHaveProperty("sourceMessageSeq");
  expect(f.replay().agents.legacy.jobs?.[0]).not.toHaveProperty("sourceMessageSeq");
});

it("never publishes phantom work for discarded input, failed dispatch or cancelled follow-up", async () => {
  const f = fixture();
  await f.admit(message(1), false);
  expect(f.ctx.project.sourceMessageSeq).toBeUndefined();
  await f.admit(message(2));
  f.delegate.mockRejectedValueOnce(new Error("cancelled"));
  await expect(f.run("create_agent", assignment)).rejects.toThrow("cancelled");
  expect(f.replay().agents).toEqual({});
  await f.run("create_agent", assignment);
  f.send.mockRejectedValueOnce(new Error("cancelled"));
  await expect(f.run("send_to_agent", { agent_id: "one", message: "Continue" }, "cancelled")).rejects.toThrow("cancelled");
  expect(f.replay().userMessages.map(m => m.sourceMessageSeq)).toEqual([2]);
  expect(f.replay().agents.one.jobs).toHaveLength(1);
});
