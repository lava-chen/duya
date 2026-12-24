import test from "node:test";
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import { APP_PROTOCOL, bindAppPort, createAppClient, verifyAppViewBinding } from "../app.mjs";

test("uses a real MessagePort to create, send and receive a cursor page; rejects foreign Actor and malformed messages", async t => {
  const pair = new MessageChannel();
  const calls = [];
  const release = bindAppPort(pair.port1, {
    create: async () => "host-owned",
    send: async (...args) => calls.push(args),
    poll: async (...args) => { calls.push(args); return {next: 8, events: [{name:"counter.changed", data:{value:1}}]}; },
  });
  const app = createAppClient(pair.port2);
  t.after(() => {app.close(); release(); pair.port1.close(); pair.port2.close();});
  await assert.rejects(app.send("other-actor", "counter.add", 1), /not confirmed/);
  const actor = await app.create();
  assert.equal(actor, "host-owned");
  await assert.rejects(app.send(actor, "counter.add", new Uint8Array([1])), /not confirmed/);
  await assert.rejects(app.send(actor, "counter.add", "x".repeat(4097)), /not confirmed/);
  await app.send(actor, "counter.add", {amount:1});
  assert.deepEqual(await app.poll(actor, 4), {next:8, events:[{name:"counter.changed",data:{value:1}}]});
  assert.deepEqual(calls, [[actor,"counter.add",{amount:1}],[actor,4]]);
});

test("unknown protocol does not acquire host authority", async t => {
  const pair = new MessageChannel();
  let count = 0;
  const close = bindAppPort(pair.port1, {create: async () => {count++; return "one";}});
  t.after(() => {close(); pair.port1.close(); pair.port2.close();});
  pair.port2.postMessage({protocol:"other/v2",id:1,method:"create"});
  const reply = new Promise(resolve => pair.port2.once("message",resolve));
  pair.port2.postMessage({protocol:APP_PROTOCOL,id:2,method:"create"});
  assert.deepEqual(await reply, {protocol:APP_PROTOCOL,id:2,value:"one"});
  assert.equal(count, 1);
});

test("Host detachment disposes a late or unacknowledged new Actor", async t => {
  for (const closeBeforeSpawn of [true, false]) {
    const pair = new MessageChannel();
    let begin, complete, disposed;
    const started = new Promise(resolve => { begin = resolve; });
    const done = new Promise(resolve => { disposed = resolve; });
    const created = new Promise(resolve => { complete = resolve; });
    const stop = bindAppPort(pair.port1, {
      create: () => { begin(); return created; },
      disposeUndelivered: async id => { assert.equal(id, "not-accepted"); disposed(); },
    });
    t.after(() => { stop(); pair.port1.close(); pair.port2.close(); });
    const got = new Promise(resolve => pair.port2.once("message", resolve));
    pair.port2.postMessage({protocol: APP_PROTOCOL, id: 1, method: "create"});
    await started;
    if (closeBeforeSpawn) stop();
    complete("not-accepted");
    if (!closeBeforeSpawn) { assert.equal((await got).value, "not-accepted"); stop(); }
    await done;
  }
});

test("Host detach preserves a delivered Actor after the view acknowledges it", async t => {
  const pair = new MessageChannel();
  const app = createAppClient(pair.port2);
  let killed = 0;
  const stop = bindAppPort(pair.port1, {
    create: async () => "accepted",
    disposeUndelivered: async () => { killed++; },
  });
  t.after(() => {app.close(); stop(); pair.port1.close(); pair.port2.close();});
  assert.equal(await app.create(), "accepted");
  stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(killed, 0);
});

test("the Host-approved identity and exact HTML bytes must match before a view can connect", async () => {
  const html = "<h1>My App</h1>";
  const hex = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html))).toString("hex");
  const accepted = {pluginId:"org.app", version:"1.0.0", artifactIntegrity:"sha256-"+"a".repeat(64), htmlSha256:hex};
  assert.equal(await verifyAppViewBinding(accepted, accepted, accepted.pluginId, html), true);
  assert.equal(await verifyAppViewBinding(accepted, accepted, accepted.pluginId, html+" "), false);
  assert.equal(await verifyAppViewBinding(accepted, accepted, "other.app", html), false);
  assert.equal(await verifyAppViewBinding(accepted, null, accepted.pluginId, html), false);
  assert.equal(await verifyAppViewBinding(accepted, {...accepted, version:"1.0.1"}, accepted.pluginId, html), false);
  assert.equal(await verifyAppViewBinding(accepted, {...accepted, artifactIntegrity:"sha256-"+"b".repeat(64)}, accepted.pluginId, html), false);
});
