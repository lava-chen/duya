import assert from "node:assert/strict";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { runCodingAgent } from "../../../agents/coding/dist/engine/index.js";

const [mode] = process.argv.slice(2);
const prefix = "/agent/marketplace/duya-official.pdf/skills/duya-pdf/SKILL.md";
const kernel = await connectHarness();
let step = 0;
const wrapped = new Proxy(kernel, {
  get(target, key) {
    if (key === "invoke") return async (resource, action, args, options) => {
      if (resource !== "/models/default" || action !== "complete") return target.invoke(resource, action, args, options);
      const serialized = JSON.stringify(args);
      let content;
      if (++step === 1) {
        assert.equal(serialized.includes(prefix), mode === "enabled", "Installed skill must appear only when mounted");
        content = mode === "enabled" ? [{ type: "tool_use", name: "read", id: "market-read", input: { path: prefix } }]
          : [{ type: "text", text: "market-skill-pass:disabled" }];
      } else {
        const result = args.messages.flatMap(message => message.content).find(block => block.type === "tool_result" && block.toolUseId === "market-read");
        assert.equal(result?.ok, true);
        assert.match(result.content, /name: pdf/u);
        content = [{ type: "text", text: "market-skill-pass:enabled" }];
      }
      const call_id = "market-mock-" + step;
      options?.onStart?.(call_id);
      return { call_id, effect_status: "confirmed", trap_id: null, output: {
        content, stopReason: content[0]?.type === "tool_use" ? "tool_use" : "end_turn",
        usage: { inputTokens: 10, outputTokens: 2 }, model: "marketplace-test",
      } };
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
try { await runCodingAgent({ kernel: wrapped, enableMcp: false, runtimeNotices: false, idleParkMs: 100 }); }
finally { await kernel.close(); }
