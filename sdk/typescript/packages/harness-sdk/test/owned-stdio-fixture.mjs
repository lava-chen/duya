// Native host launches this actual SDK fixture; not a user harness or model.
import assert from "node:assert/strict";
import { connectHarness } from "../index.mjs";

if (process.env.DUYA_TEST_WRONG_ACTOR === "1") {
  await assert.rejects(
    connectHarness({ actorId: "another-actor" }),
    (err) => /actor does not match owned process/.test(err.message),
  );
  process.exit(0);
}
const harness = await connectHarness();
assert.equal(process.env.DUYA_LEASE_TOKEN, undefined);
assert.equal(process.env.DUYA_HARNESS_TRANSPORT, undefined);
const boot = await harness.bootstrap();
assert.equal(boot.grants.length, 0);
if (process.env.DUYA_TEST_STALE_EPOCH === "1") {
  harness.epoch += 1;
  await assert.rejects(harness.bootstrap(), /stale epoch/i);
  assert.equal(harness.leaseLost, true);
  await harness.close();
  process.exit(0);
}
await assert.rejects(
  harness.invoke("/fs", "read", { path: "/should-not-run" }),
  (err) => /limited to diagnostic lifecycle/.test(err.message),
);
await assert.rejects(
  harness._call("actors.list", {}),
  (err) => /limited to diagnostic lifecycle/.test(err.message),
);
const message = await harness.receive({ timeoutMs: 1000 });
assert.equal(message.payload.question, "fixture request");
const answer = "echo: " + message.payload.question;
const commit = await harness.commit({
  expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
  controlState: { answer },
  ackedSeqs: [message.seq],
  terminal: true,
  events: [{ event_type: "fixture.echo", payload: { answer } }],
});
assert.equal(commit.cp_seq, 1);
await harness.close();
process.exit(0);
