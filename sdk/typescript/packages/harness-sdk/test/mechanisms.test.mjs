import assert from "node:assert/strict";
import test from "node:test";
import {
  createTrapBarrier,
  createVirtualFsClient,
  filterGrantedTools,
  parkForTraps,
  queryUnresolvedEffects,
  recoverEffect,
  retryProtocolOperation,
} from "../index.mjs";

test("retries only explicitly replayable requests and preserves unknown effects", async () => {
  let calls = 0;
  const transient = async () => {
    if (++calls === 1) throw Object.assign(new Error("temporary"), { retryable: true });
    return "done";
  };
  await assert.rejects(retryProtocolOperation(transient, { idempotencyKey: "" }), /idempotency key/);
  assert.equal(calls, 0);
  assert.equal(await retryProtocolOperation(transient, { idempotencyKey: "stable" }, {
    baseDelayMs: 0, maxAttempts: 2,
  }), "done");

  calls = 0;
  await assert.rejects(retryProtocolOperation(async () => {
    calls++;
    throw Object.assign(new Error("unknown"), { code: "EFFECT_UNKNOWN", retryable: true });
  }, "read"), { code: "EFFECT_UNKNOWN" });
  assert.equal(calls, 1);
});

test("filters denied, revoked and expired grants while retaining approvable declarations", () => {
  const tool = name => ({ resource: "/mock/" + name, action: "read", name });
  const grant = (name, policy, extras = {}) => ({
    resource_pattern: "/mock/" + name, actions: ["read"], policy, ...extras,
  });
  assert.deepEqual(filterGrantedTools([tool("public"), tool("secret"), tool("review")], [
    grant("*", "allow"),
    grant("secret", "deny"),
    grant("public", "deny", { expires_at_ms: 10 }),
    grant("public", "deny", { revoked_at_ms: 1 }),
    grant("review", "ask"),
  ], 10).map(tool => tool.name), ["public", "review"]);
});

test("recovers only an explicit decision with evidence and maps a settled trap barrier", async () => {
  const decisions = [];
  const kernel = {
    bootstrap: async () => ({ unresolved_effects: [{ idempotency_key: "one" }] }),
    resolveEffect: async decision => decisions.push(decision),
    park: async input => {
      assert.deepEqual(input.waitTraps, { trap_ids: ["t1", "t2"], mode: "all" });
      return { parked: false, cp_seq: 2, next_messages: [] };
    },
  };
  assert.equal((await queryUnresolvedEffects(kernel))[0].idempotency_key, "one");
  assert.throws(() => recoverEffect(kernel, { idempotencyKey: "one", resolution: "NOT_EXECUTED", evidence: {} }), /Invalid effect resolution/);
  assert.throws(() => recoverEffect(kernel, { idempotencyKey: "one", resolution: "confirmed_not_executed" }), /evidence/);
  const decision = { idempotencyKey: "one", resolution: "confirmed_settled", evidence: { record: "already written" } };
  await recoverEffect(kernel, decision);
  assert.deepEqual(decisions, [decision]);
  const result = await parkForTraps(kernel, { expectedCheckpointSeq: 1 }, createTrapBarrier(["t1", "t2"], "all"));
  assert.equal(result.status, "traps_already_settled");
  assert.equal(result.result.cp_seq, 2);
});

test("filesystem client uses the sandbox resource and retains read/write options", async () => {
  const received = [];
  const fs = createVirtualFsClient({
    invoke: async (...args) => {
      received.push(args);
      return { output: { data: "text", eof: true, etag: "v1", bytes_written: 4 } };
    },
  });
  assert.equal((await fs.read("/workspace/test", { offset: 2, maxBytes: 4 })).data, "text");
  await fs.write("/workspace/test", "text", { precondition: { mode: "if_match", etag: "v1" } });
  assert.deepEqual(received[0].slice(0, 3), ["/fs", "read", {
    path: "/workspace/test", offset: 2, max_bytes: 4, encoding: "utf8",
  }]);
  assert.deepEqual(received[1][2].precondition, { mode: "if_match", etag: "v1" });
  assert.match(received[1][3].idempotencyKey, /^fs-write:/);
  await fs.write("/workspace/test", "retry", { idempotencyKey: "file-update-1" });
  assert.equal(received[2][3].idempotencyKey, "file-update-1");
});
