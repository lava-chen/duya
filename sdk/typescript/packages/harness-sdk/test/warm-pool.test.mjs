import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectHarness } from "../index.mjs";

test("connectHarness completes warm.ready and hello over one socket and clears warm env", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-warm-pool-"));
  const socketPath = path.join(dir, "kernel.sock");
  const receivedFrames = [];
  let acceptedConnections = 0;

  const server = net.createServer((socket) => {
    acceptedConnections += 1;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        receivedFrames.push(frame);
        if (frame.op === "warm.ready") {
          socket.write(`${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: { actor_id: "actor-warm-1", lease_token: "lease-warm-1" },
          })}\n`);
        } else if (frame.op === "hello") {
          socket.write(`${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: { epoch: 7, connection_id: "conn-warm-1", heartbeat_interval_ms: 5000 },
          })}\n`);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  const prevActorId = process.env.DUYA_ACTOR_ID;
  const prevLeaseToken = process.env.DUYA_LEASE_TOKEN;
  const prevWarmToken = process.env.DUYA_WARM_TOKEN;
  const prevWarmTemplate = process.env.DUYA_WARM_TEMPLATE;
  delete process.env.DUYA_ACTOR_ID;
  delete process.env.DUYA_LEASE_TOKEN;
  process.env.DUYA_WARM_TOKEN = "warm-token-123";
  process.env.DUYA_WARM_TEMPLATE = "duya-coding";

  t.after(async () => {
    if (prevActorId === undefined) delete process.env.DUYA_ACTOR_ID;
    else process.env.DUYA_ACTOR_ID = prevActorId;
    if (prevLeaseToken === undefined) delete process.env.DUYA_LEASE_TOKEN;
    else process.env.DUYA_LEASE_TOKEN = prevLeaseToken;
    if (prevWarmToken === undefined) delete process.env.DUYA_WARM_TOKEN;
    else process.env.DUYA_WARM_TOKEN = prevWarmToken;
    if (prevWarmTemplate === undefined) delete process.env.DUYA_WARM_TEMPLATE;
    else process.env.DUYA_WARM_TEMPLATE = prevWarmTemplate;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const conn = await connectHarness({ socketPath });
  try {
    assert.equal(acceptedConnections, 1);
    assert.equal(receivedFrames.length, 2);
    assert.equal(receivedFrames[0].op, "warm.ready");
    assert.deepEqual(receivedFrames[0].payload, {
      template: "duya-coding",
      warm_token: "warm-token-123",
      protocol_version: "1",
    });
    assert.equal(receivedFrames[1].op, "hello");
    assert.deepEqual(receivedFrames[1].payload, {
      actor_id: "actor-warm-1",
      lease_token: "lease-warm-1",
      protocol_version: "1",
      supported_features: ["capability-negotiation-v1"],
    });
    assert.equal(conn.actorId, "actor-warm-1");
    assert.equal(conn.epoch, 7);
    assert.equal(conn.connectionId, "conn-warm-1");
    assert.equal(process.env.DUYA_WARM_TOKEN, undefined);
    assert.equal(process.env.DUYA_WARM_TEMPLATE, undefined);
  } finally {
    await conn.close();
  }
});
