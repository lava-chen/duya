import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  connectHarness,
  createDeterministicIdempotencyKey,
  createTurnTracker,
  isLeaseLostError,
  reconcileOnBootstrap,
} from "../index.mjs";

test("isLeaseLostError matches only STALE_EPOCH and LEASE_EXPIRED", () => {
  assert.equal(isLeaseLostError({ code: "STALE_EPOCH" }), true);
  assert.equal(isLeaseLostError({ code: "LEASE_EXPIRED" }), true);
  assert.equal(isLeaseLostError({ code: "CANCELLED" }), false);
  assert.equal(isLeaseLostError({ code: "CHECKPOINT_CONFLICT" }), false);
  assert.equal(isLeaseLostError(new Error("STALE_EPOCH")), false);
  assert.equal(isLeaseLostError(null), false);
  assert.equal(isLeaseLostError(undefined), false);
  assert.equal(isLeaseLostError("STALE_EPOCH"), false);
});

test("createDeterministicIdempotencyKey is invariant to object key order and supports scope", () => {
  const a = createDeterministicIdempotencyKey("/fs", "write", {
    path: "/workspace/a.txt",
    meta: { z: 1, a: [true, { y: 2, x: 3 }, undefined, null] },
    omit: undefined,
  });
  const b = createDeterministicIdempotencyKey("/fs", "write", {
    meta: { a: [true, { x: 3, y: 2 }, null, null], z: 1 },
    path: "/workspace/a.txt",
  });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);

  const scoped = createDeterministicIdempotencyKey("/fs", "write", { path: "/workspace/a.txt" }, "turn-4");
  assert.ok(scoped.startsWith("turn-4:"));
  assert.match(scoped.slice("turn-4:".length), /^[0-9a-f]{64}$/);

  const emptyScope = createDeterministicIdempotencyKey("/fs", "write", { path: "/workspace/a.txt" }, "");
  assert.equal(emptyScope, scoped.slice("turn-4:".length));

  const differentAction = createDeterministicIdempotencyKey("/fs", "read", { path: "/workspace/a.txt" });
  assert.notEqual(differentAction, emptyScope);
});

test("createTurnTracker validates inputs, advances cp_seq, and preserves acks on failure", async () => {
  assert.throws(() => createTurnTracker(-1), TypeError);
  assert.throws(() => createTurnTracker(1.5), TypeError);
  assert.throws(() => createTurnTracker("0"), TypeError);

  const tracker = createTurnTracker(3);
  assert.equal(tracker.checkpointSeq, 3);
  assert.deepEqual(tracker.ackedSeqs, []);

  for (const bad of [[1, 2], { from: 1, to: 3 }, -1, 1.2, true, false, "1", null, undefined, {}]) {
    assert.throws(() => tracker.ack(bad), TypeError, `expected TypeError for ${JSON.stringify(bad)}`);
  }

  tracker.ack(5);
  tracker.ack({ seq: 2 });
  tracker.ack(5);
  assert.deepEqual(tracker.ackedSeqs, [2, 5]);

  const snapshot = tracker.ackedSeqs;
  snapshot.push(99);
  assert.deepEqual(tracker.ackedSeqs, [2, 5]);

  const seenCommits = [];
  const failingConn = {
    async commit(input) {
      seenCommits.push(input);
      const err = new Error("conflict");
      err.code = "CHECKPOINT_CONFLICT";
      throw err;
    },
  };
  await assert.rejects(() => tracker.commit(failingConn, { events: [] }), { code: "CHECKPOINT_CONFLICT" });
  assert.equal(seenCommits[0].expectedCheckpointSeq, 3);
  assert.deepEqual(seenCommits[0].ackedSeqs, [2, 5]);
  assert.equal(tracker.checkpointSeq, 3);
  assert.deepEqual(tracker.ackedSeqs, [2, 5]);

  const okConn = {
    async commit(input) {
      seenCommits.push(input);
      return { cp_seq: 4, journal_seq: 10 };
    },
    async park(input) {
      seenCommits.push({ kind: "park", ...input });
      return { parked: true, cp_seq: 5 };
    },
  };
  const commitReply = await tracker.commit(okConn, { ackedSeqs: [1, 2], events: [] });
  assert.equal(commitReply.cp_seq, 4);
  assert.deepEqual(seenCommits[1].ackedSeqs, [1, 2, 5]);
  assert.equal(tracker.checkpointSeq, 4);
  assert.deepEqual(tracker.ackedSeqs, []);

  tracker.ack(7);
  await tracker.park(okConn, { reason: "idle" });
  assert.equal(seenCommits[2].expectedCheckpointSeq, 4);
  assert.deepEqual(seenCommits[2].ackedSeqs, [7]);
  assert.equal(tracker.checkpointSeq, 5);
  assert.deepEqual(tracker.ackedSeqs, []);

  tracker.ack(8);
  tracker.resetAcks();
  assert.deepEqual(tracker.ackedSeqs, []);
});

test("reconcileOnBootstrap awaits handler for every unresolved effect", async () => {
  const seen = [];
  const conn = {
    async bootstrap() {
      return {
        unresolved_effects: [
          { idempotency_key: "eff-1" },
          { idempotency_key: "eff-2" },
        ],
      };
    },
  };
  const out = await reconcileOnBootstrap(conn, async (effect, c) => {
    assert.equal(c, conn);
    seen.push(effect.idempotency_key);
    return `reconciled:${effect.idempotency_key}`;
  });
  assert.deepEqual(seen, ["eff-1", "eff-2"]);
  assert.equal(out.reconciledCount, 2);
  assert.deepEqual(out.results, ["reconciled:eff-1", "reconciled:eff-2"]);
  assert.equal(out.bootstrap.unresolved_effects.length, 2);

  const empty = await reconcileOnBootstrap({ async bootstrap() { return {}; } }, () => "nope");
  assert.equal(empty.reconciledCount, 0);
  assert.deepEqual(empty.results, []);
});

async function withMockKernel(handler, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-safety-test-"));
  const socketPath = path.join(dir, "kernel.sock");
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        handler(JSON.parse(line), socket);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  try {
    await fn(socketPath);
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("HarnessConnection negotiates features and handles CANCEL without closing socket", async () => {
  let helloPayload = null;
  let activeSocket = null;
  let pingCount = 0;

  await withMockKernel(
    (frame, socket) => {
      activeSocket = socket;
      if (frame.op === "hello") {
        helloPayload = frame.payload;
        socket.write(`${JSON.stringify({
          frame: "reply",
          id: frame.id,
          ok: true,
          result: {
            epoch: 3,
            connection_id: "conn-1",
            protocol_version: "1",
            server_version: "0.2.0",
            negotiated_features: ["capability-negotiation-v1"],
            heartbeat_interval_ms: 5000,
          },
        })}\n`);
      } else if (frame.op === "resources.list") {
        pingCount += 1;
        socket.write(`${JSON.stringify({
          frame: "reply",
          id: frame.id,
          ok: true,
          result: { resources: [] },
        })}\n`);
      }
    },
    async (socketPath) => {
      const conn = await connectHarness({ socketPath, actorId: "a1", leaseToken: "tok" });
      try {
        assert.deepEqual(helloPayload.supported_features, ["capability-negotiation-v1"]);
        assert.equal(conn.protocolVersion, "1");
        assert.equal(conn.serverVersion, "0.2.0");
        assert.deepEqual(conn.negotiatedFeatures, ["capability-negotiation-v1"]);
        assert.equal(conn.leaseLost, false);

        const aborted = new Promise((resolve) => {
          conn.abortSignal.addEventListener("abort", () => resolve(conn.abortSignal.reason), { once: true });
        });
        activeSocket.write(`${JSON.stringify({
          frame: "push",
          kind: "signal",
          signal: "CANCEL",
          cancel_gen: 1,
          reason: "user-stop",
        })}\n`);

        assert.equal(await aborted, "user-stop");
        assert.equal(conn.leaseLost, false);

        // CANCEL must not close the socket: subsequent RPCs continue to work.
        conn.resetAbortSignal();
        const resources = await conn.listResources();
        assert.deepEqual(resources, []);
        assert.equal(pingCount, 1);
      } finally {
        await conn.close();
      }
    },
  );
});

test("STALE_EPOCH reply stops heartbeat, sets leaseLost, aborts signal, and fires onLeaseLost once", async () => {
  await withMockKernel(
    (frame, socket) => {
      if (frame.op === "hello") {
        socket.write(`${JSON.stringify({
          frame: "reply",
          id: frame.id,
          ok: true,
          result: {
            epoch: 2,
            connection_id: "conn-2",
            server_version: "0.2.0",
            heartbeat_interval_ms: 1000,
          },
        })}\n`);
      } else if (frame.op === "resources.list") {
        socket.write(`${JSON.stringify({
          frame: "reply",
          id: frame.id,
          ok: false,
          error: { code: "STALE_EPOCH", message: "epoch superseded", retryable: false },
        })}\n`);
      } else if (frame.op === "receive") {
        socket.write(`${JSON.stringify({
          frame: "reply",
          id: frame.id,
          ok: false,
          error: { code: "LEASE_EXPIRED", message: "lease expired", retryable: false },
        })}\n`);
      }
    },
    async (socketPath) => {
      const conn = await connectHarness({ socketPath, actorId: "a2", leaseToken: "tok2" });
      try {
        const events = [];
        const off = conn.onLeaseLost((err) => events.push(err));
        assert.equal(typeof off, "function");
        assert.ok(conn._hbTimer !== null);

        await assert.rejects(() => conn.listResources(), { code: "STALE_EPOCH" });
        assert.equal(conn.leaseLost, true);
        assert.equal(conn._hbTimer, null);
        assert.equal(conn.abortSignal.aborted, true);
        assert.equal(conn.abortSignal.reason?.code, "STALE_EPOCH");
        assert.equal(events.length, 1);
        assert.equal(events[0].code, "STALE_EPOCH");

        // Second lease-lost error must not re-fire listeners.
        await assert.rejects(() => conn.receive(), { code: "LEASE_EXPIRED" });
        assert.equal(events.length, 1);

        off();
      } finally {
        await conn.close();
      }
    },
  );
});
