import assert from "node:assert/strict";
import test from "node:test";
import { KernelClient, readActorSnapshot } from "../ws.mjs";

test("buffers backfill before the watch reply and deduplicates each actor's cursor", async () => {
  let onFrame;
  const received = [];
  const journal = (actorId, seq) => ({
    frame: "push",
    kind: "journal_event",
    subscription_id: "sub_1",
    event: { actor_id: actorId, seq },
  });
  const transport = {
    async connect(handler) { onFrame = handler; },
    async send(frame) {
      if (frame.op === "journal.watch") {
        onFrame(journal("parent", 2));
        onFrame(journal("child", 1));
        onFrame({ frame: "reply", id: frame.id, ok: true, result: { subscription_id: "sub_1" } });
        onFrame(journal("parent", 2));
        onFrame(journal("parent", 3));
        onFrame(journal("child", 1));
      } else {
        onFrame({ frame: "reply", id: frame.id, ok: true, result: {} });
      }
    },
  };
  const client = new KernelClient(transport);
  await client._connect();
  const watch = await client.journal.watch({ actor_id: "parent", from_seq: 1, include_children: true }, {
    onEvent: event => received.push([event.actor_id, event.seq]),
  });
  assert.deepEqual(received, [["parent", 2], ["child", 1], ["parent", 3]]);
  await watch.unwatch();
  onFrame(journal("parent", 4));
  assert.equal(received.length, 3);
});


test("captures the journal anchor before requesting entries and approvals", async () => {
  let finishActor;
  const calls = [];
  const observation = readActorSnapshot({
    actors: {
      get() {
        calls.push("actor");
        return new Promise(resolve => { finishActor = resolve; });
      },
      async entries() {
        calls.push("entries");
        return { cp_seq: 3 };
      },
    },
    traps: {
      async list() {
        calls.push("traps");
        return { traps: [] };
      },
    },
  }, "actor1");
  assert.deepEqual(calls, ["actor"]);
  finishActor({ actor: { last_journal_seq: 7 } });
  assert.deepEqual(await observation, {
    actor: { last_journal_seq: 7 }, entries: { cp_seq: 3 }, traps: [],
  });
  assert.deepEqual(calls, ["actor", "entries", "traps"]);
});
