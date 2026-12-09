import assert from "node:assert/strict";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import { createCodingActor } from "../../../agents/coding/dist/engine/loop/actor.js";
import { runHarnessShell } from "../../../agents/coding/dist/engine/runtime/shell.js";

const mode = process.argv[2];
const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const entries = new Map((boot.entries ?? []).filter((e) => e.kind === "conversation.tool_result").map((e) => [e.data.toolName, e.data]));
let call = 0;
const tool = (name, input) => ({ type: "tool_use", name, id: name + "-1", input });
const final = (text) => ({ type: "text", text });
const wrapped = new Proxy(kernel, {
  get(target, key) {
    if (key === "invoke") return async (resource, action, args, options) => {
      if (resource !== "/models/default" || action !== "complete") return target.invoke(resource, action, args, options);
      const bash = entries.get("bash");
      const wait = entries.get("bash_wait");
      let part;
      if (!bash) {
        part = tool("bash", mode === "crash" ? {
          command: "printf once >> blocking-crash-marker; sleep 20",
        } : { command: "sleep 0.7; exit 19", background: true });
      } else if (mode === "crash") {
        assert.equal(bash.output?.status, "unknown");
        assert.equal(bash.ok, false);
        assert.match(JSON.stringify(args.messages), /Do not rerun automatically/);
        part = final("blocked-shell-UNKNOWN-reached-model");
      } else if (mode === "detached") {
        assert.equal(bash.output.status, "running");
        part = final("detached-shell-did-not-request-wait");
      } else if (!wait) {
        assert.match(bash.output?.job_id, /^job_/);
        part = tool("bash_wait", { job_id: bash.output.job_id });
      } else {
        assert.equal(wait.output.job_id, bash.output.job_id);
        assert.equal(wait.output.exit_code, 19);
        assert.equal(wait.output.status, "failed");
        assert.equal(wait.ok, false);
        assert.match(JSON.stringify(args.messages), /exit_code.{1,8}19/);
        part = final("waited-shell-resumed-once");
      }
      const call_id = "scripted-model-" + kernel.epoch + "-" + ++call;
      options?.onStart?.(call_id);
      return { call_id, effect_status: "confirmed", trap_id: null, output: {
        content: [part], stopReason: part.type === "tool_use" ? "tool_use" : "end_turn",
        usage: { inputTokens: 5, outputTokens: 2 }, model: "scripted",
      } };
    };
    if (key === "commit") return async (input) => {
      const reply = await target.commit(input);
      for (const e of input.appendEntries ?? []) {
        if (e.kind === "conversation.tool_result") entries.set(e.data.toolName, e.data);
      }
      return reply;
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
await runHarnessShell(wrapped, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 80, boot });
await kernel.close();
