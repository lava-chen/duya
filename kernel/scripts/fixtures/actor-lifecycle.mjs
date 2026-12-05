import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  connectHarness,
  filterGrantedTools,
  queryUnresolvedEffects,
} from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const { actors } = kernel;
const boot = await kernel.bootstrap();
let state = boot.checkpoint?.control_state;
let acked = [];

function spawnInput(key, initialMessage = null) {
  return {
    harness_template: "fixture",
    mounts: [],
    grants: [],
    initial_message: initialMessage,
    idempotency_key: key,
  };
}

async function hold(message, children = []) {
  const firstCommit = kernel.commit({
    expectedCheckpointSeq: 0,
    ackedSeqs: [message.seq],
    events: [{ event_type: "mock.started", payload: { pid: process.pid, children } }],
  });
  kernel.onSignal(signal => {
    if (signal.signal !== "CANCEL") return;
    void firstCommit.then(({ cp_seq }) => kernel.commit({
      expectedCheckpointSeq: cp_seq,
      events: [{ event_type: "mock.cancel_observed", payload: null }],
    }));
  });
  await firstCommit;
  setInterval(() => {}, 1000);
}

if (!state) {
  const msg = await kernel.receive();
  if (msg.payload.kind === "idle") {
    await hold(msg);
  } else if (msg.payload.kind === "budget_tree") {
    const child = await actors.spawn(spawnInput("budget-child", { kind: "idle" }));
    await hold(msg, [child.child_actor_id]);
  } else if (msg.payload.kind === "finish") {
    await kernel.commit({
      expectedCheckpointSeq: 0, ackedSeqs: [msg.seq],
      controlState: { finished: true }, terminal: true,
      terminalResult: { summary: "child completed before the parent waited" },
    });
    await kernel.close();
  } else {
    const mode = msg.payload.mode;
    const first = spawnInput("first", mode === "any" ? { kind: "finish" } : null);
    const one = await actors.spawn(first, { maxAttempts: 2 });
    assert.deepEqual(await actors.spawn(first), one);
    await assert.rejects(actors.spawn({ ...first, metadata: { changed: true } }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(actors.spawn({
      ...first,
      idempotency_key: "detached",
      supervision: {
        on_parent_terminate: "detach", on_parent_cancel: "independent", on_child_failure: "notify_parent",
      },
    }), { code: "CAPABILITY_DENIED" });
    const two = await actors.spawn(spawnInput("second"));
    const children = await actors.list({ limit: 10 }, { maxAttempts: 2 });
    assert.equal(children.length, 2);
    const grants = await actors.capabilities({ maxAttempts: 2 });
    const declared = [
      { resource: "/ext/mock/public", action: "call", name: "allowed" },
      { resource: "/ext/mock/private", action: "call", name: "denied" },
      { resource: "/ext/review", action: "call", name: "ask" },
      { resource: "/ext/no-grant", action: "call", name: "ungranted" },
      { resource: "/ext/mock/public", action: "delete", name: "wrong action" },
    ];
    assert.deepEqual(filterGrantedTools(declared, grants).map(tool => tool.name), ["allowed", "ask"]);
    assert.deepEqual(await queryUnresolvedEffects(kernel), []);
    await assert.rejects(actors.cancel({
      child_actor_id: kernel.actorId, force: true,
    }), { code: "CAPABILITY_DENIED" });
    if (mode === "any") {
      const send = {
        target_actor_id: two.child_actor_id,
        payload: { kind: "idle" },
        idempotency_key: "start-second",
      };
      await assert.rejects(actors.send({ ...send, idempotency_key: "init:spoof" }), { code: "INVALID_ARGUMENT" });
      const sent = await actors.send(send, { maxAttempts: 2 });
      assert.equal((await actors.send(send)).seq, sent.seq);
      const deadline = Date.now() + 3000;
      let firstChild;
      do {
        const current = await actors.list();
        firstChild = current.find(actor => actor.child_actor_id === one.child_actor_id);
        if (firstChild.status === "TERMINATED") break;
        await delay(20);
      } while (Date.now() < deadline);
      assert.equal(firstChild.status, "TERMINATED");
    } else {
      const cancel = await actors.cancel({ child_actor_id: one.child_actor_id });
      assert.equal(cancel.status, "CREATED");
    }
    state = { mode, children: [one.child_actor_id, two.child_actor_id] };
    acked = [msg.seq];
  }
}

if (state) {
  const wait = await actors.wait({
    childActorIds: state.children,
    mode: state.mode,
    correlationId: "wait-" + state.mode,
    park: { expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, controlState: state, ackedSeqs: acked },
  });
  if (wait.status === "ready") {
    acked = [];
    assert.equal(wait.correlation_id, "wait-" + state.mode);
    if (state.mode === "any") {
      assert.equal(wait.results[0].cp_seq, 1);
      const message = await kernel.receive();
      assert.equal(message.sender.kind, "system");
      assert.equal(message.payload.child_actor_id, state.children[0]);
      assert.deepEqual(message.payload.result, { summary: "child completed before the parent waited" });
      acked = [message.seq];
      const kill = await actors.cancel({ child_actor_id: state.children[1], force: true });
      assert.equal(kill.status, "TERMINATED");
    }
    await kernel.commit({
      expectedCheckpointSeq: wait.cp_seq, ackedSeqs: acked,
      events: [{ event_type: "mock.wait.complete", payload: wait }],
      terminal: true,
    });
  } else assert.equal(wait.status, "parked");
  await kernel.close();
}
