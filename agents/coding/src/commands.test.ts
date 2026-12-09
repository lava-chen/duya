import { expect, it } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { BootstrapReply, ChannelMessage } from "@duya-ai/protocol";
import { runCodingAgent } from "./index.js";

it("runs /compact through the shared command contract and persists a summary without a user turn", async () => {
  const commits: Array<{ appendEntries?: Array<{ kind: string; data: unknown }>; ackedSeqs?: number[] }> = [];
  const requests: unknown[] = [];
  let received = false;
  const boot = {
    checkpoint: { cp_seq: 1, head_entry_id: "user_1", base_entry_id: null, control_state: null },
    entries: [{ actor_id: "coding", entry_id: "user_1", parent_id: null, entry_seq: 1,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", channelSeq: 1, content: [{ type: "text", text: "fix the parser" }] }, created_at_ms: 1 }],
    unresolved_effects: [], pending_traps: [], mounts: [], grants: [],
  } as unknown as BootstrapReply;
  const kernel = {
    actorId: "coding", abortSignal: new AbortController().signal,
    actors: { async capabilities() { return []; } },
    async listResources() { return []; },
    async bootstrap() { return boot; },
    async pollSteer() { return []; },
    async receive() {
      if (received) return null;
      received = true;
      return { seq: 2, priority: "normal", sender: { kind: "client", id: "test" }, payload: { kind: "agent_command", command: "compact", argument: "" } } as ChannelMessage;
    },
    async invoke(resource: string, action: string, args: unknown) {
      if (resource === "/fs") throw new Error("missing");
      expect(resource).toBe("/models/default");
      expect(action).toBe("complete");
      requests.push(args);
      return { call_id: "summary_1", output: { content: [{ type: "text", text: "Goal: fix the parser." }] } };
    },
    async commit(input: typeof commits[number]) { commits.push(input); return { cp_seq: commits.length, journal_seq: commits.length }; },
    async park() { return { parked: true, cp_seq: commits.length + 1 }; },
    async close() {},
  } as unknown as HarnessConnection;
  await runCodingAgent({ kernel, enableMcp: false });
  expect(requests).toHaveLength(1);
  const entries = commits.flatMap((c) => c.appendEntries ?? []);
  expect(entries.find((e) => e.kind === "common.commands")?.data).toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "compact" }), expect.objectContaining({ name: "effort" })]) });
  expect(entries.find((e) => e.kind === "common.commands")?.data).not.toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: "select-model" })]) });
  expect(entries.find((e) => e.kind === "conversation.compaction")?.data).toMatchObject({ summary: "Goal: fix the parser." });
  expect(entries.find((e) => e.kind === "common.command_result")?.data).toMatchObject({ command: "compact", ok: true });
  expect(entries.some((e) => e.kind === "conversation.user_msg")).toBe(false);
  expect(commits.at(-1)?.ackedSeqs).toContain(2);
});

it("persists effort and includes it in the next model call", async () => {
  const commits: Array<{ controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
  const requests: Array<Record<string, unknown>> = [];
  const messages = [
    { seq: 1, priority: "normal", sender: { kind: "client", id: "test" }, payload: { kind: "agent_command", command: "effort", argument: "high" } },
    { seq: 2, priority: "normal", sender: { kind: "client", id: "test" }, payload: { kind: "user_msg", content: [{ type: "text", text: "Hello" }] } },
  ];
  const kernel = {
    actorId: "coding", abortSignal: new AbortController().signal,
    actors: { async capabilities() { return []; } },
    async listResources() { return []; },
    async bootstrap() { return { checkpoint: null, entries: [], unresolved_effects: [], pending_traps: [], mounts: [], grants: [] }; },
    async pollSteer() { return []; },
    async receive() { return messages.shift() ?? null; },
    async invoke(resource: string, _action: string, args: Record<string, unknown>) {
      if (resource === "/fs") throw new Error("missing");
      requests.push(args);
      return { call_id: "model_1", output: { content: [{ type: "text", text: "Hello" }], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, model: "test" } };
    },
    async commit(input: typeof commits[number]) { commits.push(input); return { cp_seq: commits.length, journal_seq: commits.length }; },
    async park() { return { parked: true, cp_seq: commits.length + 1 }; },
    async close() {},
  } as unknown as HarnessConnection;
  await runCodingAgent({ kernel, enableMcp: false, runtimeNotices: false });
  expect(commits.some((commit) => commit.controlState?.reasoningEffort === "high")).toBe(true);
  expect(requests).toEqual([expect.objectContaining({ reasoningEffort: "high" })]);
});
