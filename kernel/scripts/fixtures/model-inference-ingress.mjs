import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const message = await kernel.receive();
const input = message.payload;
let seq = boot.checkpoint?.cp_seq ?? 0;
let count = 0;
let prior = boot.checkpoint?.head_entry_id ?? null;
const call = async (args, signal) => {
  try {
    return { output: (await kernel.invoke(input.resource, "open_model_inference", args, { signal, idempotencyKey: `inference-${message.seq}-${++count}` })).output };
  } catch (error) { return { error: error.code }; }
};
const emit = async (kind, data, terminal = false, ackedSeq = message.seq) => {
  const id = `inference-${kernel.actorId}-${seq + 1}`;
  const result = await kernel.commit({ expectedCheckpointSeq: seq, ackedSeqs: [ackedSeq], headEntryId: id, terminal,
    appendEntries: [{ entry_id: id, parent_id: prior, kind, data }] });
  seq = result.cp_seq;
  prior = id;
};
if (input.kind === "owner") {
  const open = await call({ op: "open" });
  if (!open.output?.session_id) await emit("fixture.failed", open, true);
  else {
    const session_id = open.output.session_id;
    const idle = await call({ op: "read", session_id });
    const sent = await call({ op: "send", session_id, input: { type: "text", text: "hi" } });
    const received = await call({ op: "read", session_id });
    await emit("fixture.ready", { open, idle, sent, received });
    const next = await kernel.receive();
    const blocked = await call({ op: "send", session_id, input: { type: "text", text: "must fail" } });
    await emit("fixture.revoked", blocked, true, next.seq);
  }
} else if (input.kind === "cancel-open") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 400);
  const result = await call({ op: "open", instructions: "slow-fixture" }, controller.signal);
  clearTimeout(timer);
  await emit("fixture.result", result, true);
} else if (input.kind === "register") {
  let result;
  try {
    await kernel._call("resources.register_inference_host", { prefix: "/ext/model-inference/", endpoint: { type: "current_connection" } });
    result = { success: true };
  } catch (error) { result = { error: error.code }; }
  await emit("fixture.result", result, true);
} else {
  await emit("fixture.result", await call(input.args), true);
}
await kernel.close();
