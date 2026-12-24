import assert from "node:assert/strict";
import test from "node:test";
import { installedAppIpc, type OwnedAppEndpoint } from "./installed-app-ipc.ts";

function owned(pluginId: string) {
  const calls: string[] = [];
  const binding = { pluginId, version: "1.0.0", artifactIntegrity: "sha256-f", htmlSha256: "f" } as const;
  const endpoint: OwnedAppEndpoint = { binding, readBinding: async () => binding,
    close: async () => { calls.push("close"); },
    adapter: { create: async () => "owned-actor",
      disposeUndelivered: async id => { calls.push("dispose:"+id); },
      send: async (id, command) => { calls.push(id+":"+command); },
      poll: async () => ({ next: 0, events: [] }),
    } };
  return { endpoint, calls };
}

test("unconfigured Host cannot create an app endpoint", async () => {
  const owner = {};
  const route = installedAppIpc();
  assert.equal(await route.open(owner, "test.study"), null);
  assert.throws(() => route.invoke(owner, "close", "bad"));
});

test("requires exact view ownership and Actor minted through that view", async () => {
  const owner = {}, other = {};
  const { endpoint, calls } = owned("test.study");
  const route = installedAppIpc(async () => endpoint);
  const { handle } = (await route.open(owner, "test.study"))!;
  await assert.rejects(route.invoke(owner, "send", handle, "owned-actor", "task.add", null));
  await assert.rejects(route.invoke(other, "create", handle));
  const session = await route.invoke(owner, "create", handle);
  await assert.rejects(route.invoke(owner, "send", handle, "other-actor", "task.add", null));
  await assert.rejects(route.invoke(owner, "send", handle, session, "task.add", "x".repeat(25000)));
  await route.invoke(owner, "send", handle, session, "task.add", null);
  assert.deepEqual(calls, ["owned-actor:task.add"]);
  route.ownerChanged(undefined);
  await assert.rejects(route.invoke(owner, "poll", handle, session, 0));
  assert.deepEqual(calls, ["owned-actor:task.add", "close"]);
});

test("cleans up an Actor created after its owning view closes", async () => {
  const owner = {};
  const { endpoint, calls } = owned("test.study");
  let release!: (value: string) => void;
  endpoint.adapter.create = () => new Promise(resolve => { release = resolve; });
  const route = installedAppIpc(async () => endpoint);
  const { handle } = (await route.open(owner, "test.study"))!;
  const creation = route.invoke(owner, "create", handle);
  await route.invoke(owner, "close", handle);
  release("late");
  await assert.rejects(creation);
  assert.deepEqual(calls, ["close", "dispose:late"]);
});

test("an old async open cannot regain authority if the same frame returns", async () => {
  const owner = {};
  const { endpoint, calls } = owned("test.study");
  let release!: (value: OwnedAppEndpoint) => void;
  const route = installedAppIpc(() => new Promise(resolve => { release = resolve; }));
  const opening = route.open(owner, "test.study");
  route.ownerChanged(undefined);
  route.ownerChanged(owner);
  release(endpoint);
  assert.equal(await opening, null);
  assert.deepEqual(calls, ["close"]);
});
