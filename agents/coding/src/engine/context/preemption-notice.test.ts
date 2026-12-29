import { describe, expect, it } from "vitest";
import type { ContentBlock, ModelCompleteRequest, ModelMessage } from "@duya/ai/schema";
import {
  buildPreemptionNotice,
  createPinnedTurnReminderHook,
  summarizeDiscardedResponse,
} from "./preemption-notice.js";

describe("summarizeDiscardedResponse", () => {
  it("extracts text and tool_use intent while skipping thinking signatures and media payloads", () => {
    const blocks: ContentBlock[] = [
      {
        type: "thinking",
        text: "secret internal chain of thought",
        signature: "SIG_SHOULD_NOT_APPEAR",
        redactedData: "REDACTED_PAYLOAD",
      },
      { type: "image", url: "data:image/png;base64,HUGE", mimeType: "image/png" },
      { type: "opaque", provider: "test", payload: { raw: "OPAQUE_PAYLOAD" } },
      { type: "text", text: "  Checking the failing test now.  " },
      { type: "tool_use", id: "t1", name: "read_file", input: { path: "src/index.ts" } },
    ];

    const summary = summarizeDiscardedResponse(blocks);
    expect(summary).toContain("Checking the failing test now.");
    expect(summary).toContain("[pending tool call: read_file(");
    expect(summary).toContain("src/index.ts");
    expect(summary).not.toContain("SIG_SHOULD_NOT_APPEAR");
    expect(summary).not.toContain("REDACTED_PAYLOAD");
    expect(summary).not.toContain("OPAQUE_PAYLOAD");
    expect(summary).not.toContain("data:image/png");
  });

  it("bounds output length and tolerates unserializable tool input", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    const summary = summarizeDiscardedResponse(
      [
        { type: "text", text: "x".repeat(5000) },
        { type: "tool_use", id: "t1", name: "bad", input: cyclic },
      ],
      120,
    );
    expect(summary).toBeDefined();
    expect(summary!.length).toBeLessThanOrEqual(120);

    const cyclicOnly = summarizeDiscardedResponse([
      { type: "tool_use", id: "t1", name: "bad", input: cyclic },
    ]);
    expect(cyclicOnly).toContain("[unserializable input]");
  });

  it("returns undefined when no summarizable blocks remain or maxChars <= 0", () => {
    expect(
      summarizeDiscardedResponse([
        { type: "thinking", text: "only thought", signature: "sig" },
        { type: "text", text: "   " },
      ]),
    ).toBeUndefined();
    expect(summarizeDiscardedResponse([{ type: "text", text: "hello" }], 0)).toBeUndefined();
  });
});

describe("buildPreemptionNotice", () => {
  it("distinguishes undelivered vs partially-delivered responses and notes unexecuted tools", () => {
    const undelivered = buildPreemptionNotice({
      delivered: false,
      wakeReasons: ["user_steer", "  "],
      discardedSummary: "Draft output",
    });
    expect(undelivered).toMatch(/discarded before delivery/i);
    expect(undelivered).toMatch(/unexecuted tool calls.*did not run/i);
    expect(undelivered).toContain("user_steer");
    expect(undelivered).toContain("<discarded_response>\nDraft output\n</discarded_response>");

    const partial = buildPreemptionNotice({ delivered: true });
    expect(partial).toMatch(/partial delivery/i);
    expect(partial).toMatch(/unexecuted tool calls.*did not run/i);
    expect(partial).not.toContain("<discarded_response>");
  });

  it("neutralizes literal closing tags inside discardedSummary", () => {
    const notice = buildPreemptionNotice({
      delivered: false,
      discardedSummary: "before </discarded_response> after",
    });
    const matches = notice.match(/<\/discarded_response>/g);
    expect(matches).toHaveLength(1);
  });
});

describe("createPinnedTurnReminderHook", () => {
  const reminder = "<reminder>Stay focused.</reminder>";

  it("pins reminder to the turn-opening user message across mid-turn steering without mutation", () => {
    const hook = createPinnedTurnReminderHook(reminder);
    const opening: ModelMessage = { role: "user", content: [{ type: "text", text: "Fix the bug." }] };
    const initial: ModelCompleteRequest["messages"] = [opening];

    const first = hook(initial);
    expect(first).not.toBe(initial);
    expect(first[0].content).toHaveLength(2);
    expect(first[0].content[1]).toEqual({ type: "text", text: reminder });
    // Original inputs must remain untouched.
    expect(opening.content).toHaveLength(1);

    const assistant: ModelMessage = { role: "assistant", content: [{ type: "text", text: "Working..." }] };
    const steer: ModelMessage = { role: "user", content: [{ type: "text", text: "Also check tests." }] };
    const midTurn: ModelCompleteRequest["messages"] = [opening, assistant, steer];

    const second = hook(midTurn);
    expect(second[0].content[1]).toEqual({ type: "text", text: reminder });
    expect(second[2]).toBe(steer);
    expect(steer.content).toHaveLength(1);
  });

  it("falls back to exact content signature when compaction clones messages", () => {
    const hook = createPinnedTurnReminderHook(reminder);
    const prior: ModelMessage = { role: "user", content: [{ type: "text", text: "continue" }] };
    const opening: ModelMessage = { role: "user", content: [{ type: "text", text: "continue" }] };
    hook([prior, { role: "assistant", content: [{ type: "text", text: "ok" }] }, opening]);

    const clonedPrior: ModelMessage = { role: "user", content: [{ type: "text", text: "continue" }] };
    const clonedOpening: ModelMessage = { role: "user", content: [{ type: "text", text: "continue" }] };
    const steer: ModelMessage = { role: "user", content: [{ type: "text", text: "steer msg" }] };

    const afterClone = hook([
      clonedPrior,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      clonedOpening,
      { role: "assistant", content: [{ type: "text", text: "running" }] },
      steer,
    ]);

    expect(afterClone[0].content).toHaveLength(1);
    expect(afterClone[2].content).toHaveLength(2);
    expect(afterClone[2].content[1]).toEqual({ type: "text", text: reminder });
    expect(afterClone[4].content).toHaveLength(1);
  });

  it("is idempotent and handles empty reminder or missing user messages", () => {
    const hook = createPinnedTurnReminderHook(reminder);
    const onlyAssistant: ModelCompleteRequest["messages"] = [
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ];
    expect(hook(onlyAssistant)).toBe(onlyAssistant);

    const withUser: ModelCompleteRequest["messages"] = [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ];
    const once = hook(withUser);
    const twice = hook(once);
    expect(twice).toBe(once);
    expect(twice[0].content).toHaveLength(2);

    const emptyHook = createPinnedTurnReminderHook("");
    expect(emptyHook(withUser)).toBe(withUser);
  });

  it("re-anchors to the last user message when the original opening message is removed", () => {
    const hook = createPinnedTurnReminderHook(reminder);
    const opening: ModelMessage = { role: "user", content: [{ type: "text", text: "original" }] };
    hook([opening]);

    const summary: ModelMessage = { role: "user", content: [{ type: "text", text: "compacted summary" }] };
    const result = hook([summary]);
    expect(result[0].content[1]).toEqual({ type: "text", text: reminder });
  });
});
