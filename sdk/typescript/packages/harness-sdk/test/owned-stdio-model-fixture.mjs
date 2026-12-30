// Actual Harness SDK against the diagnostic exact-model actor ingress.
// Fixture-only provider endpoint; no arbitrary resources or real credentials.
import assert from "node:assert/strict";
import { connectHarness } from "../index.mjs";

const harness = await connectHarness();
const boot = await harness.bootstrap();
const message = await harness.receive({ timeoutMs: 1000 });
assert.equal(message.payload.question, "fixture request");
const denial = err => err.code === "CAPABILITY_DENIED";
if (message.payload.denied === true || process.env.DUYA_TEST_MODEL_DENIED === "1") {
  assert.equal(boot.grants.length, 0);
  await assert.rejects(harness.invoke("/models/exact", "complete", { prompt: "not authorized" }, {
    idempotencyKey: "fixture-denied-model", stream: true,
  }), denial);
  await harness.commit({
    expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
    ackedSeqs: [message.seq], terminal: true, events: [{ event_type: "fixture.model_denied", payload: { denied: true } }],
  });
  await harness.close();
  process.exit(0);
}
assert.equal(boot.grants.length, 1);
assert.equal(boot.grants[0].resource_pattern, "/models/exact");
const descriptors = await harness.listResources("/models/");
assert.equal(descriptors.length, 1);
assert.equal(descriptors[0].resource, "/models/exact");
assert.equal(descriptors[0].side_effect, true);
await assert.rejects(harness.invoke("/models/other", "complete", { prompt: "not authorized" }), denial);
await assert.rejects(harness.invoke("/fs", "read", { path: "/no" }), denial);
await assert.rejects(harness._call("actors.list", {}), denial);
const chunks = [];
const response = await harness.invoke("/models/exact", "complete", { prompt: "fixture" }, {
  idempotencyKey: "fixture-model-success",
  sideEffect: false, // caller cannot downgrade the model's effect protection
  stream: true,
  onDelta: (delta, sequence) => chunks.push([sequence, delta.text]),
});
assert.equal(response.effect_status, "settled");
assert.equal(response.usage.input_tokens, 3);
assert.deepEqual(chunks, [[0, "verified"]]);
assert(JSON.stringify(response.output).includes("verified"));
const receipt = await harness.commit({
  expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
  ackedSeqs: [message.seq], terminal: true, events: [{ event_type: "fixture.model", payload: { answer: "verified" } }],
});
assert.equal(receipt.cp_seq, 1);
await harness.close();
process.exit(0);
