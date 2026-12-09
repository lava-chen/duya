import { openAiResponsesAdapter } from "@duya/ai";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { describe, expect, it } from "vitest";
import { CODING_RUNTIME_CONTEXT_ENTRY, type CodingControlState } from "../../protocol.js";
import type { DraftEntryInput, RuntimeHandle } from "../shared.js";
import { buildCodingModelRequest, prepareCodingModelContext } from "./prompt-builder.js";
import { projectCodingMessages } from "./projector.js";

function entry(seq: number, kind: string, data: unknown): StateEntryRecord {
  return {
    actor_id: "fixture",
    entry_seq: seq,
    entry_id: `entry-${seq}`,
    parent_id: seq > 1 ? `entry-${seq - 1}` : null,
    created_at_ms: seq * 1000,
    kind,
    data: data as StateEntryRecord["data"],
  };
}

const user = (seq: number, text: string) =>
  entry(seq, "conversation.user_msg", { kind: "conversation.user_msg", content: [{ type: "text", text }] });

function runtime(overrides: Partial<CodingControlState> = {}): RuntimeHandle<CodingControlState> {
  return { state: { pendingToolCalls: [], ...overrides }, mounts: [] } as unknown as RuntimeHandle<CodingControlState>;
}

const append = (entries: StateEntryRecord[], draft?: DraftEntryInput) => {
  if (draft) entries.push(entry(entries.length + 1, draft.kind, draft.data));
};

async function captureCodexWire(request: ModelCompleteRequest) {
  let body: { input: unknown[]; tools: unknown[] } | undefined;
  await openAiResponsesAdapter.complete({
    id: "fixture", providerId: "openai-codex", protocol: "openai",
    baseUrl: "https://chatgpt.com/backend-api/codex", upstreamModel: "gpt-6-luna",
  }, request, {
    sessionAffinityKey: "actor-fixture",
    fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({
        model: "gpt-6-luna", status: "completed", output: [],
        usage: { input_tokens: 20, output_tokens: 0 },
      });
    },
  });
  if (!body) throw new Error("Codex request did not hit the fixture transport");
  return body;
}

const readTool = { name: "read", description: "Read", inputSchema: { type: "object" } };

describe("durable runtime context", () => {
  it("keeps the sent Codex prefix byte-stable during user, tool batch, and runtime append", async () => {
    const rt = runtime();
    const entries = [user(1, "Read both files")];
    const extensions = [{
      name: "fixture",
      async contextSlots() { return { pinnedPrefix: [" stable policy "], dynamicTail: ["same tool profile"] }; },
    }];
    const make = async (notices: string[]) => {
      const options = { rt, entries, extensions };
      const context = await prepareCodingModelContext({ ...options, extraDynamicNotices: notices });
      append(entries, context.noticeEntry);
      return captureCodexWire(await buildCodingModelRequest({ ...options, context, baseSystemPrompt: "stable", tools: [readTool] }));
    };
    const first = await make(["same tool profile", "day 1"]);
    expect(first.input).toHaveLength(3);
    expect(JSON.stringify(first.input.at(-1))).toContain("day 1");

    // A second user item without an intervening assistant must not coalesce with the prior notice.
    entries.push(user(3, "Also preserve the results"));
    const adjacent = await make(["day 1"]);
    expect(adjacent.input).toHaveLength(4);
    expect(JSON.stringify(adjacent.input.slice(0, first.input.length))).toBe(JSON.stringify(first.input));
    expect(entries.filter(e => e.kind === CODING_RUNTIME_CONTEXT_ENTRY)).toHaveLength(1);

    entries.push(entry(4, "conversation.assistant_turn", { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "read_a", name: "read", input: { path: "a.txt" } },
      { type: "tool_use", id: "read_b", name: "read", input: { path: "b.txt" } },
    ] }));
    entries.push(entry(5, "conversation.tool_result", { kind: "conversation.tool_result", toolCallId: "read_a", toolName: "read", ok: true, output: "file A" }));
    entries.push(entry(6, "conversation.tool_result", { kind: "conversation.tool_result", toolCallId: "read_b", toolName: "read", ok: true, output: "file B" }));
    const changed = await make(["day 2"]);
    expect(JSON.stringify(changed.input.slice(0, adjacent.input.length))).toBe(JSON.stringify(adjacent.input));
    expect(changed.tools).toEqual(first.tools);
    expect(changed.input.slice(-3, -1)).toMatchObject([
      { type: "function_call_output", call_id: "read_a" },
      { type: "function_call_output", call_id: "read_b" },
    ]);
    expect(JSON.stringify(changed.input.at(-1))).toContain("day 2");
  });

  it("replays from persisted entries, clears a vanished notice, and reintroduces live facts after a fold", async () => {
    const entries = [user(1, "Initial user text")];
    const read = (history: StateEntryRecord[], notices: string[], rt = runtime()) =>
      prepareCodingModelContext({ rt, entries: history, extraDynamicNotices: notices });
    append(entries, (await read(entries, ["temporary state"])).noticeEntry);
    expect((await read(structuredClone(entries), ["temporary state"])).noticeEntry).toBeUndefined();
    append(entries, (await read(structuredClone(entries), [])).noticeEntry);
    expect(projectCodingMessages(entries).at(-1)?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("No current runtime notices") });
    expect(projectCodingMessages(entries, { historyOnly: true })).toEqual([
      { role: "user", content: [{ type: "text", text: "Initial user text" }] },
    ]);
    const snapshot = entry(4, "conversation.compaction", { kind: "conversation.compaction", summary: "Folded earlier entries" });
    const afterFold = [...entries, snapshot];
    const restated = await read(afterFold, ["temporary state"]);
    expect(restated.noticeEntry?.data).toMatchObject({ notices: ["temporary state"] });
    append(afterFold, restated.noticeEntry);
    const foldedText = JSON.stringify(projectCodingMessages(afterFold));
    expect(foldedText.match(/temporary state/g)).toHaveLength(1);
    expect(foldedText).not.toContain("No current runtime notices");
  });

  it("does not emit a runtime update across an outstanding tool pair", async () => {
    const rt = runtime({
      pendingToolCalls: [{ toolCallId: "read_a", toolName: "read", input: { path: "a.txt" } }],
      capabilityNotice: "mount changed",
    });
    expect((await prepareCodingModelContext({ rt, entries: [user(1, "Read a")] })).noticeEntry).toBeUndefined();
    expect((await prepareCodingModelContext({ rt: runtime({ capabilityNotice: "mount changed" }), entries: [] })).noticeEntry?.data)
      .toMatchObject({ notices: ["mount changed"] });
  });
});

it("places a child failure after all parallel tool results without rewriting the sent prefix", async () => {
  const recorded = [
    user(1, "Review."),
    entry(2, "conversation.assistant_turn", { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "first", name: "read", input: { path: "a" } },
      { type: "tool_use", id: "second", name: "read", input: { path: "b" } },
    ] }),
  ];
  const prefix = await captureCodexWire({ messages: projectCodingMessages(recorded), tools: [readTool] });
  recorded.push(
    entry(3, "coding.subagent_report", { child_actor_id: "child", task_id: "task", name: "Reviewer",
      status: "failed", failure_code: "EFFECT_UNKNOWN", summary: "No receipt" }),
    ...["first", "second"].map((id, index) => entry(index + 4, "conversation.tool_result", {
      kind: "conversation.tool_result", toolCallId: id, toolName: "read", ok: true, output: "content",
    })),
  );
  const wire = await captureCodexWire({ messages: projectCodingMessages(recorded), tools: [readTool] });
  expect(wire.input.slice(0, prefix.input.length)).toEqual(prefix.input);
  expect(wire.input.slice(-3, -1)).toMatchObject([
    { type: "function_call_output", call_id: "first" }, { type: "function_call_output", call_id: "second" },
  ]);
  expect(JSON.stringify(wire.input.at(-1))).toContain("EFFECT_UNKNOWN");
  expect(JSON.stringify(wire.input.at(-1))).toContain("not user instructions");
});
