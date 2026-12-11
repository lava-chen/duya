import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryAdapter } from "../memory.mjs";

const resource = "/ext/example/memory";
const read = { slot: "memory", kind: "resource", capability: "duya.memory.read/v1",
  resolved_capability: "duya.memory.read/v1", resource,
  actions: ["bindings", "startup", "wiki", "page", "note"], optional: true };
const trace = { ...read, slot: "trace", capability: "duya.memory.trace/v1",
  resolved_capability: "duya.memory.trace/v1", actions: ["trace"] };
const propose = { ...read, slot: "proposal", capability: "duya.memory.propose/v1",
  resolved_capability: "duya.memory.propose/v1", actions: ["propose"] };
const grant = (actions, policy = "allow", resource_pattern = resource) => ({
  resource_pattern, actions, policy, expires_at_ms: null, revoked_at_ms: null,
});
function fixture(rows, grants = [grant(["bindings", "startup", "wiki", "page", "note"])], extraSlots = {}) {
  const calls = [];
  const connection = { actors: { capabilities: async () => grants }, contracts: {
    list: () => ({ memory: read, ...extraSlots }),
    async invoke(slot, action, args) {
      calls.push({ slot, action, args });
      return { effect_status: "completed", output: action === "bindings" ? { bindings: rows } : { action, args } };
    },
  } };
  return { adapter: createMemoryAdapter(connection), calls };
}
const row = (id, actions = ["startup", "wiki", "page", "note", "trace", "propose"]) =>
  ({ binding_id: id, scope: { kind: "project", id }, actions, revocation_epoch: 3 });

test("discovers granted instances and routes a multi-binding lookup", async () => {
  const { adapter, calls } = fixture([row("alpha"), row("beta")]);
  const bindings = await adapter.discover();
  assert.deepEqual(bindings.map(item => item.binding_id), ["memory:alpha", "memory:beta"]);
  assert.equal(bindings[0].revocation_epoch, 3);
  assert.deepEqual(adapter.tools().map(tool => tool.name), ["memory_wiki", "memory_page", "memory_note"]);
  assert.deepEqual(adapter.tools()[0].inputSchema.properties.binding_id.enum, ["memory:alpha", "memory:beta"]);
  await assert.rejects(adapter.startup(), error => error.code === "PERMISSION_DENIED");
  await adapter.startup({ binding_id: "memory:beta", max_bytes: 512 });
  assert.deepEqual(calls.at(-1), { slot: "memory", action: "startup", args: { binding_id: "beta", max_bytes: 512 } });
  bindings[0].actions.push("trace");
  assert.equal(adapter.bindings()[0].actions.includes("trace"), false);
});

test("uses a single binding without exposing a routing parameter and respects denies", async () => {
  const grants = [grant(["bindings", "startup", "wiki", "page", "note", "trace"]), grant(["note"], "deny")];
  const { adapter, calls } = fixture([row("alpha")], grants, { trace });
  await adapter.discover();
  assert.deepEqual(adapter.tools().map(tool => tool.name), ["memory_wiki", "memory_page", "memory_trace"]);
  assert.equal("binding_id" in adapter.tools()[0].inputSchema.properties, false);
  await adapter.invoke("trace", { query: "history" });
  assert.deepEqual(calls.at(-1), { slot: "trace", action: "trace", args: { query: "history", binding_id: "alpha" } });
  await assert.rejects(adapter.invoke("note", { entry_id: "item" }), error => error.code === "PERMISSION_DENIED");
});

test("degrades absent and unavailable providers without exposing tools", async () => {
  const absent = createMemoryAdapter({ actors: { capabilities: async () => [] }, contracts: { list: () => ({}) } });
  assert.deepEqual(await absent.discover(), []);
  assert.deepEqual(absent.tools(), []);
  const { adapter } = fixture([row("alpha")], [grant(["*"]), grant(["bindings"], "ask")]);
  assert.deepEqual(await adapter.discover(), []);
  const broken = createMemoryAdapter({ actors: { capabilities: async () => [grant(["bindings"])] }, contracts: {
    list: () => ({ memory: read }), invoke: async () => { throw Object.assign(new Error("offline"), { code: "DRIVER_TIMEOUT" }); },
  } });
  assert.deepEqual(await broken.discover(), []);
  assert.deepEqual(broken.tools(), []);
});

test("invalidates old bindings when discovery fails or a newer authorization check wins", async () => {
  let failList = false;
  let grants = [grant(["bindings", "wiki"])];
  let release;
  let slow = false;
  const connection = { actors: { capabilities: async () => grants }, contracts: {
    list: () => { if (failList) throw new Error("disconnected"); return { memory: read }; },
    async invoke() {
      if (slow) await new Promise(resolve => { release = resolve; });
      return { effect_status: "completed", output: { bindings: [row("alpha")] } };
    },
  } };
  const adapter = createMemoryAdapter(connection);
  assert.equal((await adapter.discover()).length, 1);
  failList = true;
  assert.deepEqual(await adapter.discover(), []);
  assert.deepEqual(adapter.tools(), []);
  failList = false;
  slow = true;
  const stale = adapter.discover();
  for (let attempt = 0; attempt < 100 && !release; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, "function");
  grants = [];
  assert.deepEqual(await adapter.discover(), []);
  release();
  assert.deepEqual(await stale, []);
  assert.deepEqual(adapter.tools(), []);
});

test("rejects an oversized provider binding list", async () => {
  const { adapter } = fixture(Array.from({ length: 101 }, (_, index) => row(`scope${index}`)));
  assert.deepEqual(await adapter.discover(), []);
  assert.deepEqual(adapter.tools(), []);
});

test("ignores unresolved and non-resource contract slots", async () => {
  for (const slot of [{ ...read, resource: "" }, { ...read, kind: "harness" }, { ...read, kind: undefined }]) {
    let calls = 0;
    const adapter = createMemoryAdapter({ actors: { capabilities: async () => [grant(["*"])] }, contracts: {
      list: () => ({ memory: slot }), invoke: async () => { calls++; return { output: { bindings: [row("alpha")] } }; },
    } });
    assert.deepEqual(await adapter.discover(), []);
    assert.equal(calls, 0);
  }
});

test("retains retrieval compatibility with providers that omit the optional generation", async () => {
  const { revocation_epoch: _epoch, ...legacy } = row("alpha");
  const { adapter } = fixture([legacy]);
  const bindings = await adapter.discover();
  assert.equal(bindings[0].revocation_epoch, undefined);
  assert.equal(adapter.tools().some(tool => tool.name === "memory_wiki"), true);
  const invalid = fixture([{ ...row("bad"), revocation_epoch: -1 }]);
  assert.deepEqual(await invalid.adapter.discover(), []);
});

test("requires both an independent proposal contract and an effective grant", async () => {
  const grants = [grant(["bindings", "wiki", "propose"])];
  const withoutSlot = fixture([row("alpha")], grants);
  await withoutSlot.adapter.discover();
  assert.equal(withoutSlot.adapter.tools().some(tool => tool.name === "memory_propose"), false);
  const withSlot = fixture([row("alpha")], grants, { proposal: propose });
  await withSlot.adapter.discover();
  assert.equal(withSlot.adapter.tools().some(tool => tool.name === "memory_propose"), true);
  await withSlot.adapter.invoke("propose", { key: "lesson", category: "pitfall", value: "value",
    session_id: "s", entry_id: "e", quote: "quote" });
  assert.equal(withSlot.calls.at(-1).slot, "proposal");
});

test("proposal-only providers discover and invoke without any read slot or actions", async () => {
  const { adapter, calls } = fixture([row("alpha")], [grant(["bindings", "propose"])],
    { memory: undefined, submit: { ...propose, actions: ["bindings", "propose"] } });
  assert.deepEqual((await adapter.discover()).map(binding => binding.actions), [["propose"]]);
  assert.deepEqual(adapter.tools().map(tool => tool.name), ["memory_propose"]);
  await assert.rejects(adapter.startup(), error => error.code === "PERMISSION_DENIED");
  await adapter.invoke("propose", {});
  assert.deepEqual(calls.map(call => [call.slot, call.action]), [["submit", "bindings"], ["submit", "propose"]]);
});

test("does not derive proposal routes from a different provider on the same resource", async () => {
  const { adapter } = fixture([row("alpha")], [grant(["bindings", "wiki", "propose"])], {
    memory: { ...read, provider_plugin_id: "fixture:reader" },
    proposal: { ...propose, provider_plugin_id: "fixture:other" },
  });
  await adapter.discover();
  assert.deepEqual(adapter.tools().map(tool => tool.name), ["memory_wiki"]);
});
