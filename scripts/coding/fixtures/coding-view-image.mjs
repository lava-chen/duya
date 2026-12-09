import assert from "node:assert/strict";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { createCodingActor } from "../../../agents/coding/dist/engine/loop/actor.js";
import { runHarnessShell } from "../../../agents/coding/dist/engine/runtime/shell.js";

const mode = process.argv[2];
const kernel = await connectHarness();
const boot = await kernel.bootstrap();
let modelCalls = (boot.entries ?? []).filter(e => e.kind === "conversation.assistant_turn").length;
const tool = (id, path) => ({ type: "tool_use", name: "view_image", id, input: { path } });
const wrapped = new Proxy(kernel, {
  get(target, key) {
    if (key === "invoke") return async (resource, action, args, options) => {
      if (resource !== "/models/default" || action !== "complete") return target.invoke(resource, action, args, options);
      const step = ++modelCalls;
      let content;
      if (step === 1) {
        assert.ok(args.tools.some(tool => tool.name === "view_image"));
        content = mode === "basic"
          ? [tool("png", "/workspace/figure.bin"), tool("denied", "/workspace/denied.png"), tool("overBatch", "/workspace/third.png")]
          : [tool("png", "/workspace/figure.bin")];
      } else if (step === 2) {
        const blocks = args.messages.flatMap(m => m.content);
        const results = blocks.filter(b => b.type === "tool_result");
        const images = blocks.filter(b => b.type === "image");
        const expected = mode === "reject" ? 0 : 1;
        assert.equal(images.length, expected);
        assert.equal(results.find(b => b.toolUseId === "png").ok, Boolean(expected));
        if (expected) {
          assert.match(images[0].url, /^data:image\/png;base64,iVBORw0KGgo/);
          assert.ok(results.every(b => !b.content.includes("iVBORw0KGgo")));
        }
        if (mode === "basic") {
          assert.equal(results.find(b => b.toolUseId === "denied").ok, false);
          assert.match(results.find(b => b.toolUseId === "overBatch").content, /At most two images/);
          assert.ok(blocks.indexOf(images[0]) > blocks.indexOf(results.at(-1)));
          content = [tool("large", "/workspace/large.png"), tool("outside", "/workspace/outbound.png")];
        } else content = [{ type: "text", text: "view-image-pass:" + mode }];
      } else {
        const blocks = args.messages.flatMap(m => m.content);
        const large = blocks.find(b => b.type === "tool_result" && b.toolUseId === "large");
        const outside = blocks.find(b => b.type === "tool_result" && b.toolUseId === "outside");
        assert.equal(large.ok, false);
        assert.match(large.content, /512 KiB/);
        assert.equal(outside.ok, false);
        assert.equal(blocks.filter(b => b.type === "image").length, 1);
        content = [{ type: "text", text: "view-image-pass:" + mode }];
      }
      const call_id = "scripted-view-image-model-" + step;
      options?.onStart?.(call_id);
      return { call_id, effect_status: "confirmed", trap_id: null, output: {
        content, stopReason: content[0]?.type === "tool_use" ? "tool_use" : "end_turn",
        usage: { inputTokens: 5, outputTokens: 2 }, model: "scripted-vision",
      } };
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
try { await runHarnessShell(wrapped, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 100, boot }); }
catch (err) { console.error(err); process.exitCode = 1; }
finally { await kernel.close(); }
