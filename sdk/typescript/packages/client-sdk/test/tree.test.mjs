import { test } from "node:test";
import assert from "node:assert/strict";
import { observeActorTree } from "../tree.mjs";

test("reconciles a subtree and routes child approvals after reconnect", async () => {
  const usage = n => ({ input_tokens: n, output_tokens: n, cost_micros_usd: n, invocations: n, read_bytes: n });
  const actor = (actor_id, parent_actor_id, n) => ({ actor_id, parent_actor_id, status: "PARKED", last_journal_seq: 0, budget: { max_input_tokens: 30 }, usage: usage(n), reserved_usage: usage(0) });
  const actors = [actor("parent", null, 2), actor("child", "parent", 3)];
  let traps = [{ actor_id: "child", trap_id: "trap-1", status: "OPEN" }];
  let decision;
  const makeClient = () => ({
    actors: {
      get: async id => ({ actor: actors.find(item => item.actor_id === id) }),
      list: async ({ parent_actor_id }) => ({ actors: actors.filter(item => item.parent_actor_id === parent_actor_id) }),
    },
    traps: {
      list: async id => ({ traps: traps.filter(item => item.actor_id === id) }),
      resolve: async input => { decision = input; traps = []; return { trap_status: "APPROVED" }; },
    },
    journal: { watch: async () => ({ unwatch: async () => {} }) },
  });
  const observation = await observeActorTree(makeClient(), "parent");
  assert.deepEqual(observation.snapshot.nodes.parent.children, ["child"]);
  assert.equal(observation.snapshot.usage.input_tokens, 5);
  assert.equal(observation.snapshot.pendingTraps[0].trap_id, "trap-1");
  await observation.reconnect(makeClient());
  assert.equal(observation.snapshot.pendingTraps[0].actor_id, "child");
  await observation.approve("trap-1");
  await observation.sync();
  assert.equal(decision.trap_id, "trap-1");
  assert.equal(decision.decision, "approve");
  assert.deepEqual(observation.snapshot.pendingTraps, []);
  await observation.close();
});

test("paginates a parent with more than 500 children", async () => {
  const usage = { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 };
  const root = { actor_id: "root", parent_actor_id: null, created_at_ms: 2, last_journal_seq: 0, budget: {}, usage, reserved_usage: usage };
  const children = Array.from({ length: 501 }, (_, i) => ({ ...root, actor_id: `c${String(500 - i).padStart(3, "0")}`, parent_actor_id: "root", created_at_ms: 1 }));
  const client = {
    actors: {
      get: async id => ({ actor: id === "root" ? root : children.find(child => child.actor_id === id) }),
      list: async ({ parent_actor_id, before_actor_id }) => ({ actors: parent_actor_id === "root" ?
        children.filter(child => !before_actor_id || child.actor_id < before_actor_id).slice(0, 500) : [] }),
    },
    traps: { list: async () => ({ traps: [] }) },
    journal: { watch: async () => ({ unwatch: async () => {} }) },
  };
  const observation = await observeActorTree(client, "root");
  assert.equal(observation.snapshot.nodes.root.children.length, 501);
  assert.equal(Object.keys(observation.snapshot.nodes).length, 502);
  await observation.close();
});
