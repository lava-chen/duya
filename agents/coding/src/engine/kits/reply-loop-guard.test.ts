import { describe, expect, it } from "vitest";
import { LLMReplyLoopGuard, LOOP_WINDOW, ReplyLoopError, llmReplyLoopMessage } from "./reply-loop-guard.js";

describe("LLMReplyLoopGuard", () => {
  it("does not trip on normal code, braces, or numeric tables", () => {
    const guard = new LLMReplyLoopGuard();
    for (let i = 0; i < 400; i++) {
      expect(guard.feed({ type: "text_delta", text: `const item${i} = ${i * 2};\n` })).toBeUndefined();
      expect(guard.feed({ type: "text_delta", text: "}\n" })).toBeUndefined();
      expect(guard.feed({ type: "text_delta", text: `| ${i} | ${i + 1} | 0x${i.toString(16)} |\n` })).toBeUndefined();
    }
  });

  it("trips on repetitive thinking loops", () => {
    const guard = new LLMReplyLoopGuard();
    const phrases = ["Now.", "Writing.", "Go.", "Let me write."];
    let trip;
    for (let i = 0; i < LOOP_WINDOW + 20; i++) {
      trip = guard.feed({ type: "thinking_delta", text: `${phrases[i % phrases.length]} ` });
      if (trip) break;
    }
    expect(trip).toBeDefined();
    expect(trip?.reasoning).toBe(true);
    expect(trip?.runOn).toBe(false);
    expect(trip?.window).toBe(LOOP_WINDOW);
    expect(new ReplyLoopError(trip!).code).toBe("MODEL_REPLY_LOOP");
    expect(llmReplyLoopMessage(trip!)).toContain("reasoning");
  });

  it("trips on repetitive text loops", () => {
    const guard = new LLMReplyLoopGuard();
    let trip;
    for (let i = 0; i < LOOP_WINDOW; i++) {
      trip = guard.feed({ type: "text_delta", text: "OK.\n" });
      if (trip) break;
    }
    expect(trip).toBeDefined();
    expect(trip?.reasoning).toBe(false);
    expect(trip?.runOn).toBe(false);
    expect(guard.spoke).toBe(true);
  });

  it("trips on CJK sentence loops", () => {
    const guard = new LLMReplyLoopGuard();
    let trip;
    for (let i = 0; i < LOOP_WINDOW; i++) {
      trip = guard.feed({ type: "text_delta", text: i % 2 === 0 ? "好的我明白了。" : "我现在开始。" });
      if (trip) break;
    }
    expect(trip).toBeDefined();
    expect(trip?.reasoning).toBe(false);
    expect(trip?.units.length).toBeLessThanOrEqual(2);
  });

  it("trips on unbroken run-on word and emoji loops", () => {
    const guard = new LLMReplyLoopGuard();
    let trip;
    const chunk = "mcp ".repeat(1100);
    for (let i = 0; i < 4; i++) {
      trip = guard.feed({ type: "text_delta", text: chunk });
      if (trip) break;
    }
    expect(trip).toBeDefined();
    expect(trip?.runOn).toBe(true);

    const emojiGuard = new LLMReplyLoopGuard();
    let emojiTrip;
    const emojiChunk = "🤯".repeat(4200);
    for (let i = 0; i < 4; i++) {
      emojiTrip = emojiGuard.feed({ type: "text_delta", text: emojiChunk });
      if (emojiTrip) break;
    }
    expect(emojiTrip).toBeDefined();
    expect(emojiTrip?.runOn).toBe(true);
  });
});
