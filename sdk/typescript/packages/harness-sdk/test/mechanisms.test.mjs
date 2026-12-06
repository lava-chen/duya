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

test("actors.delegate and contracts.invoke enforce Kernel-trusted bootstrap slots", async () => {
  const net = await import("node:net");
  const os = await import("node:os");
  const path = await import("node:path");
  const { rmSync } = await import("node:fs");
  const { connectHarness } = await import("../index.mjs");

  const socketPath = path.join(os.tmpdir(), `duya-sdk-delegate-${process.pid}-${Date.now()}.sock`);
  const seenCalls = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        seenCalls.push(frame);
        let result = {};
        if (frame.op === "hello") {
          result = { epoch: 1, connection_id: "c1", lease_ttl_ms: 15000, heartbeat_interval_ms: 60000, server_version: "test" };
        } else if (frame.op === "bootstrap") {
          result = {
            checkpoint: null,
            entries: [],
            unacked_count: 0,
            unresolved_effects: [],
            pending_traps: [],
            mounts: [],
            workspace: { cwd: "/ws", roots: [{ path: "/ws", mode: "read_write" }], alias: "/workspace" },
            grants: [
              {
                grant_id: "g1", actor_id: "act_coord", resource_pattern: "/models/*", actions: ["*"],
                policy: "allow", constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null, allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
                expires_at_ms: null, revoked_at_ms: null, created_at_ms: 1,
              },
              {
                grant_id: "g2", actor_id: "act_coord", resource_pattern: "/fs", actions: ["stat", "read", "readdir", "write"],
                policy: "allow", constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null, allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
                expires_at_ms: null, revoked_at_ms: null, created_at_ms: 1,
              },
              {
                grant_id: "g3", actor_id: "act_coord", resource_pattern: "/actors/*", actions: ["send", "wait", "cancel"],
                policy: "allow", constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null, allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
                expires_at_ms: null, revoked_at_ms: null, created_at_ms: 1,
              },
            ],
            budget: { max_input_tokens: null, max_output_tokens: null, max_cost_micros_usd: null, max_invocations: null, max_read_bytes: null, max_spawn_depth: 4 },
            usage: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 },
            contract_slots: {
              worker: {
                slot: "worker",
                capability: "duya.harness.worker/v1",
                resolved_capability: "duya.harness.worker/v1.1",
                kind: "harness",
                provider_plugin_id: "fixture:worker",
                harness_template: "fixture-worker",
                optional: false,
                authority: {
                  read_only_workspace: true,
                  max_grants: [
                    { resource_pattern: "/models/*", actions: ["*"] },
                    { resource_pattern: "/fs", actions: ["stat", "read"] },
                  ],
                },
              },
              memory: {
                slot: "memory",
                capability: "duya.memory.read/v1",
                resolved_capability: "duya.memory.read/v1",
                kind: "resource",
                provider_plugin_id: "fixture:dreaming",
                resource: "/ext/memory/dreaming",
                actions: ["query", "delete"],
                optional: true,
                authority: { read_only_workspace: false, allowed_actions: ["query"] },
              },
            },
          };
        } else if (frame.op === "spawn") {
          result = { child_actor_id: "act_child_1", journal_seq: 1 };
        } else if (frame.op === "invoke") {
          result = { effect_status: "fast_read", output: { items: ["mem1"] }, usage: null, trap_id: null };
        }
        socket.write(`${JSON.stringify({ frame: "reply", id: frame.id, ok: true, result })}\n`);
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const conn = await connectHarness({ socketPath, actorId: "act_coord", leaseToken: "tok" });
    await conn.bootstrap();

    assert.equal(conn.contracts.get("worker")?.harness_template, "fixture-worker");
    assert.deepEqual(Object.keys(conn.contracts.list()).sort(), ["memory", "worker"]);

    const delegated = await conn.actors.delegate("worker", {
      initialMessage: { kind: "user_msg", content: [{ type: "text", text: "hi" }] },
      idempotencyKey: "idem-1",
    });
    assert.deepEqual(delegated, {
      child_actor_id: "act_child_1",
      journal_seq: 1,
      slot: "worker",
      harness_template: "fixture-worker",
      capability: "duya.harness.worker/v1.1",
    });

    const spawnFrame = seenCalls.find((c) => c.op === "spawn");
    assert.equal(spawnFrame.payload.slot, "worker");
    assert.equal(spawnFrame.payload.harness_template, "fixture-worker");
    assert.deepEqual(spawnFrame.payload.mounts, [
      { from_parent_path: "/ws", virtual_path: "/ws", mode: "read_only" },
    ]);
    assert.deepEqual(
      spawnFrame.payload.grants.map((g) => [g.resource_pattern, g.actions]),
      [
        ["/models/*", ["*"]],
        ["/fs", ["stat", "read"]],
        ["/actors/act_coord", ["send"]],
      ],
    );

    // Non-harness resource contract invocation obeys allowed_actions ceiling.
    const mem = await conn.contracts.invoke("memory", "query", { q: "build" });
    assert.deepEqual(mem.output, { items: ["mem1"] });
    await assert.rejects(
      conn.contracts.invoke("memory", "delete", {}),
      { code: "CAPABILITY_DENIED" },
    );
    await assert.rejects(
      conn.actors.delegate("memory", {}),
      { code: "INVALID_ARGUMENT" },
    );
    await assert.rejects(
      conn.actors.delegate("unbound", {}),
      { code: "CAPABILITY_DENIED" },
    );
    await conn.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(socketPath, { force: true });
  }
});
