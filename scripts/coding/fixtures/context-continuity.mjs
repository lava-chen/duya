import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { runCodingAgent } from "../../../agents/coding/dist/engine/index.js";
import { openAiResponsesAdapter } from "@duya/ai";

const [trace] = process.argv.slice(2);
const path = "/agent/personal-skills/fixture/SKILL.md";
const kernel = await connectHarness();
const reqSystem = args => JSON.stringify(args.system);
const text = value => ({ type: "text", text: value });
const tool = (name, id, input) => ({ type: "tool_use", name, id, input });
const wrapped = new Proxy(kernel, {
  get(target, key) {
    if (key === "invoke") return async (resource, action, args, options) => {
      if (resource !== "/models/default" || action !== "complete") return target.invoke(resource, action, args, options);
      const blocks = args.messages.flatMap(message => message.content);
      let result;
      if (reqSystem(args).includes("rolling working snapshot")) {
        assert.match(JSON.stringify(blocks), /\[Message 1\].*ORBIT-713/);
        result = text('## 1. Goal, constraints, and user corrections\n- Preserve the key decision.\nRECALL 1 {"topic":"Release decision","keywords":["ORBIT-713","release"]}');
      } else {
        let wire;
        await openAiResponsesAdapter.complete({
          id: "fixture", providerId: "openai-codex", protocol: "openai",
          baseUrl: "https://chatgpt.com/backend-api/codex", upstreamModel: "fixture",
        }, args, {
          sessionAffinityKey: target.actorId,
          fetchImpl: async (_url, init) => {
            wire = JSON.parse(String(init.body));
            return Response.json({ model: "fixture", status: "completed", output: [] });
          },
        });
        appendFileSync(trace, JSON.stringify({ pid: process.pid, wire }) + "\n");
        const receipt = id => blocks.find(block => block.type === "tool_result" && block.toolUseId === id);
        const latest = blocks.filter(block => block.type === "text" && /^STEP[0-9]/u.test(block.text)).at(-1)?.text;
        if (latest?.startsWith("STEP1")) {
          const before = receipt("before");
          if (before) {
            assert.match(before.content, /not_compacted/);
            result = text("done-1");
          } else result = tool("conversation_history", "before", { action: "search", query: "ORBIT-713" });
        } else if (latest === "STEP2") {
          result = text("done-2");
        } else if (latest === "STEP3") {
          const disabled = receipt("disabled");
          if (disabled) {
            assert.equal(disabled.ok, false);
            assert.match(disabled.content, /disabled|unavailable/i);
            result = text("done-3");
          } else result = tool("read", "disabled", { path });
        } else if (latest === "STEP4" || latest === "STEP5") {
          const suffix = latest.at(-1);
          assert.match(JSON.stringify(blocks), /Recall folded history/);
          const read = receipt("read-" + suffix);
          const search = receipt("search-" + suffix);
          if (read) {
            assert.equal(read.ok, true);
            assert.match(read.content, /historical_reference_only/);
            assert.match(read.content, /ORBIT-713/);
            result = text("done-" + suffix);
          } else if (search) {
            assert.equal(search.ok, true);
            const [{ message_id }] = JSON.parse(search.content).hits;
            result = tool("conversation_history", "read-" + suffix, { action: "read", message_id });
          } else result = tool("conversation_history", "search-" + suffix, { action: "search", query: "ORBIT-713" });
        } else throw new Error("Unexpected fixture input: " + latest);
      }
      const call_id = "fixture-" + process.pid + "-" + crypto.randomUUID();
      options?.onStart?.(call_id);
      return { call_id, effect_status: "confirmed", trap_id: null, output: {
        content: [result], stopReason: result.type === "tool_use" ? "tool_use" : "end_turn",
        usage: { inputTokens: 10, outputTokens: 2 }, model: "continuity-fixture",
      } };
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
try {
  await runCodingAgent({ kernel: wrapped, enableMcp: false, runtimeNotices: false, idleParkMs: 100, compaction: { enabled: false } });
} finally { await kernel.close(); }
