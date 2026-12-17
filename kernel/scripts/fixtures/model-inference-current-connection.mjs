import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const message = await kernel.receive();
let result;
try {
  await kernel.invoke("/ext/inference-ingress-probe/generate", "probe", {}, { idempotencyKey: "inference-ingress-probe" });
  result = { unexpectedSuccess: true };
} catch (error) {
  result = { code: error.code, message: error.message };
}
const entry = `ingress-probe-${kernel.actorId}`;
await kernel.commit({
  expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
  ackedSeqs: message ? [message.seq] : [],
  appendEntries: [{ entry_id: entry, parent_id: null, kind: "inference-ingress.probe", data: result }],
  headEntryId: entry,
  terminal: true,
});
await kernel.close();
