// A fixed instruction exercises Live routing without a model or access to OS input.
import assert from "node:assert/strict";
import { connectHarness } from "@duya-ai/harness-sdk";
import { LiveHarnessLoop } from "../dist/engine/actor.js";
import { routeRealtimeToolCall } from "../dist/engine/decider/index.js";
import { verifyObservationAgainstPredicate } from "../dist/engine/planner/index.js";
import { MotorExecutionResultSchema, SessionLeaseViewSchema } from "../dist/protocol/index.js";

const conn = await connectHarness();
const loop = new LiveHarnessLoop(conn);
await loop.initialize();
let seq = loop.currentCheckpointSeq;
let previous = null;
let message;
async function record(kind, data, terminal = false) {
  const entry_id = "fixture-" + kind;
  const checkpoint = await conn.commit({
    expectedCheckpointSeq: seq, ackedSeqs: [message.seq], terminal, headEntryId: entry_id,
    appendEntries: [{ entry_id, parent_id: previous, kind, data }],
  });
  seq = checkpoint.cp_seq;
  previous = entry_id;
}

try {
  message = await conn.receive({ timeoutMs: 10_000 });
  assert.equal(message.payload.kind, "panel.click");
  const before = await loop.observeReadOnly();
  assert.equal(before.active_app_id, "org.example.MockApp");
  const button = before.elements.find(n => n.role === "push_button" && n.name === "OK");
  assert.ok(button && button.states.includes("enabled") && !button.sensitive);
  const [x, y, w, h] = button.logical_bbox;
  const scope = {
    allowed_app_ids: [before.active_app_id], allowed_regions: [{ x, y, w, h }], allow_unverified_targets: false,
  };
  const lease = SessionLeaseViewSchema.parse((await loop.invokeGuarded("/ext/desktop/session", "acquire",
    { ttl_ms: 30_000, scope }, "panel.acquire")).output);
  assert.equal(lease.owner_actor_id, conn.actorId);
  assert.deepEqual(lease.scope, scope);
  const fence = { session_id: lease.session_id, expected_control_gen: lease.control_gen };
  const request = routeRealtimeToolCall({
    call: { id: "fixture", name: "desktop_click", args: { x: x + w / 2, y: y + h / 2 } },
    fence, scope, latestSnapshot: before,
  });
  assert.equal(request.resource, "/ext/desktop/semantic");
  const execute = async (key, override = fence) => MotorExecutionResultSchema.parse(
    (await loop.invokeGuarded(request.resource, request.action, { ...request.args, fence: override }, key)).output);
  const stale = await execute("panel.stale", { ...fence, expected_control_gen: lease.control_gen + 1 });
  assert.equal(stale.outcome, "stale_session_fence");
  assert.equal(stale.committed_input_count, 0);
  const outside = MotorExecutionResultSchema.parse((await loop.invokeGuarded(
    request.resource, request.action, { ...request.args, target_point: [x + w, y + h] }, "panel.outside",
  )).output);
  assert.equal(outside.outcome, "scope_violation");
  assert.equal(outside.committed_input_count, 0);
  const result = await execute("panel.click");
  assert.equal(result.outcome, "input_emitted_unverified");
  assert.equal(result.committed_input_count, 1);
  // Replaying the same operation must return the receipt, not a second click.
  assert.deepEqual(await execute("panel.click"), result);
  const predicate = { kind: "ui_state_equals", element_id: button.element_id, state: "selected", value: true };
  assert.equal(verifyObservationAgainstPredicate(predicate, result, before), false);
  const textRequest = routeRealtimeToolCall({
    call: { id: "fixture-text", name: "desktop_type", args: { text: "Duya Live QA 27" } },
    fence, scope, latestSnapshot: before,
  });
  // Explicit exact target: desktop_type without identity/point cannot establish field ownership.
  assert.equal(textRequest.resource, "/ext/desktop/sensitive");
  const verifiedText = { ...textRequest.args, target_element_id: button.element_id };
  const type = async key => MotorExecutionResultSchema.parse(
    (await loop.invokeGuarded("/ext/desktop/semantic", "execute", verifiedText, key)).output);
  const typed = await type("panel.text");
  assert.equal(typed.outcome, "input_emitted_unverified");
  assert.deepEqual(await type("panel.text"), typed);
  const after = await loop.observeReadOnly();
  assert.equal(after.active_app_id, before.active_app_id);
  assert.ok(after.frame_seq > before.frame_seq && after.captured_at_us > before.captured_at_us);
  assert.notEqual(after.frame_diff_hash, before.frame_diff_hash);
  assert.ok(after.ui_epoch > before.ui_epoch);
  assert.equal(verifyObservationAgainstPredicate(predicate, result, after), true);
  await record("panel.click", { verified: true, staleRejected: true });

  message = await conn.receive({ timeoutMs: 10_000 });
  assert.equal(message.payload.kind, "panel.revoked");
  assert.ok(Date.now() < lease.expires_at_ms, "revocation test requires an unexpired lease");
  const click = await execute("panel.new-click").then(() => "unexpected success", e => e.code);
  assert.equal(await type("panel.new-text").then(() => "unexpected success", e => e.code), "CAPABILITY_DENIED");
  const read = await loop.observeReadOnly().then(() => "unexpected success", e => e.code);
  await loop.invokeGuarded("/ext/desktop/session", "release", { session_id: lease.session_id }, "panel.release");
  await record("panel.revoked", { click, read }, true);
} catch (error) {
  if (!message) throw error;
  await record("panel.failure", { error: error.message, code: error.code ?? null }, true);
} finally {
  await conn.close();
}
