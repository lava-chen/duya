// Real Kernel + private local UDS fixture. No real desktop or external side effects.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";
import { connectHarness } from "../../sdk/typescript/packages/harness-sdk/index.mjs";

const script = fileURLToPath(import.meta.url);
const resource = "/ext/receipt-fixture/test";
const crashResource = "/ext/receipt-crash-fixture/test";
const closeResult = "/ext/receipt-fixture-disconnected/test";

if (process.argv[2] === "--actor") {
  const conn = await connectHarness();
  const boot = await conn.bootstrap();
  const msg = await conn.receive({ timeoutMs: 5000 });
  const outcomes = {};
  for (const [tag, target, action, mode, key] of [
    ["lost", crashResource, "apply", "lose", "apply-once"],
    ["replay", crashResource, "apply", "lose", "apply-once"],
    ["read", resource, "read", "lose", "read-only"],
    ["reject", resource, "apply", "reject", "explicit-rejection"],
    ["before-send", closeResult, "apply", "lose", "unavailable"],
    ["malformed", resource, "apply", "malformed", "malformed"],
    ["confirmed", resource, "apply", "ok", "confirmed"],
  ]) {
    try {
      const reply = await conn.invoke(target, action, { mode }, { idempotencyKey: key, timeoutMs: 2500 });
      outcomes[tag] = { status: reply.effect_status };
    } catch (error) {
      outcomes[tag] = { code: error.code };
    }
  }
  const current = await conn.bootstrap();
  const checkpoint = await conn.commit({
    expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
    ackedSeqs: [msg.seq],
    events: [{ event_type: "receipt.fixture.result", payload: { outcomes, ambiguous: current.unresolved_effects.map(e => ({ key: e.idempotency_key, status: e.status })) } }],
  });
  await conn.park({ expectedCheckpointSeq: checkpoint.cp_seq, ackedSeqs: [] });
  await conn.close();
} else if (process.argv[2] === "--fixture") {
  const [, , , socket, trace] = process.argv;
  createServer(peer => {
    peer.on("error", () => {});
    let wire = "";
    peer.on("data", chunk => {
      wire += String(chunk);
      const newline = wire.indexOf("\n");
      if (newline === -1) return;
      const request = JSON.parse(wire.slice(0, newline));
      peer.removeAllListeners("data");
      const { action, args: { mode } } = request.payload;
      if (action === "apply" && mode === "lose") {
        appendFileSync(trace, "applied\n");
        if (process.argv[5] === "--exit-before-receipt") process.exit(17);
        peer.end();
      } else if (mode === "lose") peer.end();
      else if (mode === "malformed") peer.end("not-json\n");
      else if (mode === "reject") peer.end(JSON.stringify({
        frame: "reply", id: request.id, ok: false, error: { code: "INVALID_ARGUMENT", message: "explicit no-op", retryable: false },
      }) + "\n");
      else peer.end(JSON.stringify({ frame: "reply", id: request.id, ok: true, result: { output: { ok: true } } }) + "\n");
    });
  }).listen(socket);
} else {
  const root = mkdtempSync(join(tmpdir(), "duya-receipt-"));
  const kernelSocket = join(root, "kernel.sock");
  const providerSocket = join(root, "provider.sock");
  const crashSocket = join(root, "crash-provider.sock");
  const trace = join(root, "trace");
  const binary = fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url));
  const kernel = spawn(binary, ["serve", "--data-dir", join(root, "data"), "--socket", kernelSocket, "--sandbox", "enforce"], { stdio: "ignore" });
  const fixture = spawn(process.execPath, [script, "--fixture", providerSocket, trace], { stdio: "ignore" });
  const crashingFixture = spawn(process.execPath, [script, "--fixture", crashSocket, trace, "--exit-before-receipt"], { stdio: "ignore" });
  const observedCrash = once(crashingFixture, "exit");
  kernel.on("error", () => {});
  fixture.on("error", () => {});
  let client;
  let watch;
  try {
    for (let i = 0; i < 200 && (!existsSync(kernelSocket) || !existsSync(providerSocket) || !existsSync(crashSocket)); i++) await delay(25);
    client = await connectClient(kernelSocket);
    const descriptor = (resource, action) => ({ resource, action, side_effect: action === "apply", fast_path: action === "read", args_schema: { type: "object" } });
    for (const [path, prefix, descriptors] of [
      [crashSocket, "/ext/receipt-crash-fixture/", [descriptor(crashResource, "apply")]],
      [providerSocket, "/ext/receipt-fixture/", [descriptor(resource, "apply"), descriptor(resource, "read")]],
      [join(root, "missing.sock"), "/ext/receipt-fixture-disconnected/", [descriptor(closeResult, "apply")]],
    ]) {
      await client.resources.registerProvider({ prefix, endpoint: { type: "unix_socket", path }, descriptors });
    }
    const actor = await client.actors.spawn({
      harness_spec: { type: "command", program: process.execPath, args: [script, "--actor"], env: {} },
      idempotency_key: "receipt-fixture-actor",
      mounts: [],
      grants: [resource, crashResource, closeResult].map(resource_pattern => ({ resource_pattern, actions: ["apply", "read"], policy: "allow", constraints: {} })),
    });
    let output;
    watch = await client.journal.watch({ actor_id: actor.actor_id, from_seq: 0, include_ephemeral: false, include_children: false }, {
      onEvent: ev => { if (ev.event_type === "receipt.fixture.result") output = ev.payload; },
    });
    await client.channels.send({ actor_id: actor.actor_id, payload: { kind: "test" }, priority: "normal", idempotency_key: "run" });
    for (let i = 0; i < 240 && !output; i++) await delay(25);
    assert.ok(output, "fixture actor must publish receipt outcomes");
    assert.deepEqual(output.outcomes, {
      lost: { code: "EFFECT_UNKNOWN" }, replay: { code: "EFFECT_UNKNOWN" },
      read: { code: "DRIVER_ERROR" }, reject: { code: "INVALID_ARGUMENT" },
      "before-send": { code: "DRIVER_ERROR" }, malformed: { code: "EFFECT_UNKNOWN" }, confirmed: { status: "settled" },
    });
    assert.deepEqual(output.ambiguous.sort((a, b) => a.key.localeCompare(b.key)),
      ["apply-once", "malformed"].map(key => ({ key, status: "UNKNOWN" })));
    assert.deepEqual(await observedCrash, [17, null]);
    assert.equal(readFileSync(trace, "utf8"), "applied\n");
    console.log("PASS real Kernel: lost/invalid side-effect receipt stays UNKNOWN without replay; reads and confirmed outcomes remain distinct.");
  } finally {
    await watch?.close?.();
    await client?.close?.();
    await Promise.all([crashingFixture, fixture, kernel].map(async child => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }));
    rmSync(root, { recursive: true, force: true });
  }
}
