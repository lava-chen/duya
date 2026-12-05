import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  connectHarness,
  filterGrantedTools,
  queryUnresolvedEffects,
} from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const { actors } = kernel;
const boot = await kernel.bootstrap();
let state = boot.checkpoint?.control_state;
let acked = [];

function spawnInput(key, initialMessage = null) {
  return {
    harness_template: "fixture",
    mounts: [],
    grants: [],
    initial_message: initialMessage,
    idempotency_key: key,
  };
}

async function hold(message, children = []) {
  const firstCommit = kernel.commit({
    expectedCheckpointSeq: 0,
    ackedSeqs: [message.seq],
    events: [{ event_type: "mock.started", payload: { pid: process.pid, children } }],
  });
  kernel.onSignal(signal => {
    if (signal.signal !== "CANCEL") return;
    void firstCommit.then(({ cp_seq }) => kernel.commit({
      expectedCheckpointSeq: cp_seq,
      events: [{ event_type: "mock.cancel_observed", payload: null }],
    }));
  });
  await firstCommit;
  setInterval(() => {}, 1000);
}

const allow = (resource_pattern, actions) => ({
  resource_pattern, actions, policy: "allow", constraints: {}, expires_at_ms: null,
});

async function complete(message, event_type, payload) {
  await kernel.commit({
    expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
    ackedSeqs: [message.seq],
    events: [{ event_type, payload }],
    terminal: true,
  });
}

async function sendReceipt(parent, correlation, key) {
  return actors.send({
    target_actor_id: parent,
    idempotency_key: key,
    priority: "normal",
    correlation_id: correlation,
    // No payload field can override the authoritative sender/correlation envelope.
    payload: { kind: "receipt", sender: "forged", correlation_id: "forged" },
  });
}

if (state?.pendingApproval) {
  const msg = await kernel.receive();
  assert.equal(msg.sender.kind, "system");
  assert.equal(msg.payload.kind, "trap_resolved");
  assert.equal(msg.payload.decision, "approve");
  const { args, key, trapId } = state.pendingApproval;
  assert.equal(msg.payload.trap_id, trapId);
  await kernel.invoke("/fs", "write", args, { idempotencyKey: key });
  await assert.rejects(kernel.invoke("/process", "run", { program: "/bin/true", cwd: "/workspace" },
    { idempotencyKey: "approval-does-not-grant-process" }), { code: "CAPABILITY_DENIED" });
  await complete(msg, "mock.approved_after_restart", { trapId });
  state = null;
  await kernel.close();
} else if (!state) {
  const msg = await kernel.receive();
  if (msg.payload.kind === "idle") {
    if (msg.payload.expectedCorrelation) {
      assert.equal(msg.correlation_id, msg.payload.expectedCorrelation);
      assert.equal(msg.sender.kind, "actor");
      assert.equal(msg.sender.id, msg.payload.expectedSender);
    }
    await hold(msg);
  } else if (msg.payload.kind === "approval_restart") {
    const key = "approval-write";
    const args = {
      path: "/workspace/approved.txt", data: "approved", encoding: "utf8",
      precondition: { mode: "any" }, create_parents: false,
    };
    const result = await kernel.invoke("/fs", "write", args, {
      idempotencyKey: key, onTrap: "return_pending",
    });
    assert.equal(result.effect_status, "trap_pending");
    const parked = await kernel.park({
      expectedCheckpointSeq: 0,
      controlState: { pendingApproval: { args, key, trapId: result.trap_id } },
      ackedSeqs: [msg.seq], reason: "awaiting_trap",
    });
    assert.equal(parked.parked, true);
    await kernel.close();
  } else if (msg.payload.kind === "budget_tree") {
    const child = await actors.spawn(spawnInput("budget-child", { kind: "idle" }));
    await hold(msg, [child.child_actor_id]);
  } else if (msg.payload.kind === "receipt") {
    const { parent, correlation, persist } = msg.payload;
    await sendReceipt(parent, "wrong-receipt-correlation", "wrong");
    const sent = await sendReceipt(parent, correlation, "correct");
    assert.equal((await sendReceipt(parent, correlation, "correct")).seq, sent.seq);
    if (persist) {
      const parked = await kernel.park({ expectedCheckpointSeq: 0, ackedSeqs: [msg.seq] });
      assert.equal(parked.parked, true);
      await kernel.close();
    } else {
      await hold(msg);
    }
  } else if (msg.payload.kind === "cross_read") {
    await assert.rejects(actors.entries({
      actor_id: msg.payload.target, head_entry_id: null, after_seq: null, limit: 1,
    }), { code: "CAPABILITY_DENIED" });
    await complete(msg, "mock.cross_read_denied", {});
  } else if (msg.payload.kind === "inspect_parent") {
    const childGrants = [
      allow("/fs", ["read", "write"]),
      allow("/net", ["http"]),
      allow("/actors", ["spawn"]),
    ];
    const inspect = {
      ...spawnInput("inspect-child", { kind: "inspect_child" }),
      security_profile: "read_only",
      grants: childGrants,
    };
    await assert.rejects(actors.spawn({
      ...inspect,
      idempotency_key: "inspect-bypass",
      grants: [{
        ...allow("/process", ["run"]),
        constraints: { extra: { environment: { network: "allow" } } },
      }],
    }), { code: "CAPABILITY_DENIED", message: /environment grant overrides/ });
    await assert.rejects(actors.spawn({
      ...inspect, idempotency_key: "host-widen", security_profile: "host",
    }), { code: "CAPABILITY_DENIED" });
    const child = await actors.spawn(inspect);
    await hold(msg, [child.child_actor_id]);
  } else if (msg.payload.kind === "inspect_child") {
    assert.equal(boot.workspace.profile, "read_only");
    assert.equal(boot.workspace.network, "deny");
    assert.equal((await kernel.invoke("/fs", "read", {
      path: "/workspace/sentinel.txt", encoding: "utf8",
    }, { idempotencyKey: "inspect-read" })).output.data, "original");
    await assert.rejects(kernel.invoke("/fs", "write", {
      path: "/workspace/sentinel.txt", data: "forbidden", encoding: "utf8",
      precondition: { mode: "any" }, create_parents: false,
    }, { idempotencyKey: "blocked-inspect-write" }), { code: "CAPABILITY_DENIED" });
    await assert.rejects(kernel.invoke("/net", "http", {
      url: "https://registry.npmjs.org/", method: "GET",
    }, { idempotencyKey: "blocked-inspect-net" }), { code: "CAPABILITY_DENIED", message: /disallows networking/ });
    await assert.rejects(actors.spawn({
      ...spawnInput("wider-grandchild"), security_profile: "workspace",
    }), { code: "CAPABILITY_DENIED" });
    await complete(msg, "mock.inspect_attenuated", {});
  } else if (msg.payload.kind === "readonly_child") {
    assert.equal((await kernel.invoke("/fs", "read", {
      path: "/workspace/sentinel.txt", encoding: "utf8",
    }, { idempotencyKey: "allowed-read" })).output.data, "original");
    await assert.rejects(kernel.invoke("/fs", "write", {
      path: "/workspace/sentinel.txt", data: "not-written", encoding: "utf8",
      precondition: { mode: "any" }, create_parents: false,
    }, { idempotencyKey: "readonly-write" }), { code: "CAPABILITY_DENIED" });
    await assert.rejects(kernel.invoke("/process", "run", {
      program: "/bin/sh", args: ["-c", "printf not-written > sentinel.txt"], cwd: "/workspace",
    }, { idempotencyKey: "readonly-shell-write" }), { code: "CAPABILITY_DENIED" });
    await assert.rejects(kernel.invoke("/process", "run", {
      program: "/usr/bin/git", args: ["config", "--local", "user.name", "fixture"], cwd: "/workspace",
    }, { idempotencyKey: "readonly-direct-git-write" }), { code: "CAPABILITY_DENIED" });
    await complete(msg, "mock.readonly_check", {});
  } else if (msg.payload.kind === "readonly_parent") {
    const { child_actor_id } = await actors.spawn({
      ...spawnInput("readonly-child", { kind: "readonly_child" }),
      mounts: [{ virtual_path: "/workspace", from_parent_path: "/workspace", mode: "read_only" }],
      grants: [allow("/fs", ["read"])],
    });
    await assert.rejects(actors.entries({
      actor_id: child_actor_id, head_entry_id: null, after_seq: null, limit: 1,
    }), { code: "CAPABILITY_DENIED" });
    await hold(msg, [child_actor_id]);
  } else if (msg.payload.kind === "cancel_exit") {
    const cancel = new Promise(resolve => {
      kernel.onSignal(signal => { if (signal.signal === "CANCEL") resolve(); });
    });
    const firstCommit = await kernel.commit({
      expectedCheckpointSeq: 0, ackedSeqs: [msg.seq],
      events: [{ event_type: "mock.started", payload: { pid: process.pid } }],
    });
    await cancel;
    await kernel.exit({ expectedCheckpointSeq: firstCommit.cp_seq, reason: "cancelled" });
    await kernel.close();
  } else if (msg.payload.kind === "receipt_any" || msg.payload.kind === "receipt_all" || msg.payload.kind === "wait_cancel" || msg.payload.kind === "cancel_precedence") {
    const early = msg.payload.kind === "receipt_any";
    const waitCancel = msg.payload.kind === "wait_cancel";
    const expectInterrupt = msg.payload.kind === "cancel_precedence";
    const receipt = { kind: "receipt", parent: kernel.actorId, correlation: "task-a", persist: !early };
    const one = await actors.spawn({
      ...spawnInput("receipt-a", early ? receipt : waitCancel ? { kind: "cancel_exit" } : null),
      metadata: { fixtureRole: "receipt" },
      grants: [allow(`/actors/${kernel.actorId}`, ["send"])],
    });
    const childIds = [one.child_actor_id];
    if (!waitCancel && !expectInterrupt) {
      childIds.push((await actors.spawn({ ...spawnInput("receipt-b"), metadata: { fixtureRole: "silent" } })).child_actor_id);
    }
    let cp = 0;
    if (early) {
      const wrong = await kernel.receive();
      const matched = await kernel.receive();
      assert.equal(wrong.correlation_id, "wrong-receipt-correlation");
      assert.equal(matched.correlation_id, "task-a");
      assert.equal(matched.sender.id, one.child_actor_id);
      assert.equal(matched.sender.kind, "actor");
      assert.equal(matched.payload.sender, "forged");
      const committed = await kernel.commit({ expectedCheckpointSeq: 0, ackedSeqs: [msg.seq, wrong.seq, matched.seq] });
      cp = committed.cp_seq;
      acked = [];
    } else {
      acked = [msg.seq];
    }
    state = { mode: early ? "any" : "all", children: childIds, receiptCase: true, expectedCp: cp,
      messageCorrelations: { [one.child_actor_id]: "task-a" }, wantCancelled: waitCancel, expectInterrupt };
  } else if (msg.payload.kind === "finish") {
    const committed = await kernel.commit({
      expectedCheckpointSeq: 0, ackedSeqs: [msg.seq],
      appendEntries: [{ entry_id: `entry-${kernel.actorId}`, parent_id: null, kind: "mock.result", data: { value: 42 } }],
      headEntryId: `entry-${kernel.actorId}`,
      controlState: { finished: true },
    });
    await kernel.exit({ expectedCheckpointSeq: committed.cp_seq, reason: "completed" });
    await kernel.close();
  } else {
    const mode = msg.payload.mode;
    const first = spawnInput("first", mode === "any" ? { kind: "finish" } : null);
    const one = await actors.spawn(first, { maxAttempts: 2 });
    assert.deepEqual(await actors.spawn(first), one);
    await assert.rejects(actors.spawn({ ...first, metadata: { changed: true } }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(actors.spawn({
      ...first,
      idempotency_key: "detached",
      supervision: {
        on_parent_terminate: "detach", on_parent_cancel: "independent", on_child_failure: "notify_parent",
      },
    }), { code: "CAPABILITY_DENIED" });
    const two = await actors.spawn(spawnInput("second"));
    const children = await actors.list({ limit: 10 }, { maxAttempts: 2 });
    assert.equal(children.length, 2);
    const childEntries = await actors.entries({ actor_id: two.child_actor_id, head_entry_id: null, after_seq: null, limit: 2 });
    assert.equal(childEntries.actor_id, two.child_actor_id);
    assert(childEntries.entries.every(entry => entry.actor_id === two.child_actor_id));
    await assert.rejects(actors.entries({ actor_id: kernel.actorId, head_entry_id: null, after_seq: null, limit: 2 }), { code: "CAPABILITY_DENIED" });
    const grants = await actors.capabilities({ maxAttempts: 2 });
    const declared = [
      { resource: "/ext/mock/public", action: "call", name: "allowed" },
      { resource: "/ext/mock/private", action: "call", name: "denied" },
      { resource: "/ext/review", action: "call", name: "ask" },
      { resource: "/ext/no-grant", action: "call", name: "ungranted" },
      { resource: "/ext/mock/public", action: "delete", name: "wrong action" },
    ];
    assert.deepEqual(filterGrantedTools(declared, grants).map(tool => tool.name), ["allowed", "ask"]);
    assert.deepEqual(await queryUnresolvedEffects(kernel), []);
    await assert.rejects(actors.cancel({
      child_actor_id: kernel.actorId, force: true,
    }), { code: "CAPABILITY_DENIED" });
    if (mode === "any") {
      const send = {
        target_actor_id: two.child_actor_id,
        payload: { kind: "idle", expectedCorrelation: "task-correlation", expectedSender: kernel.actorId },
        correlation_id: "task-correlation",
        idempotency_key: "start-second",
      };
      await assert.rejects(actors.send({ ...send, idempotency_key: "init:spoof" }), { code: "INVALID_ARGUMENT" });
      const sent = await actors.send(send, { maxAttempts: 2 });
      assert.equal((await actors.send(send)).seq, sent.seq);
      const deadline = Date.now() + 3000;
      let firstChild;
      do {
        const current = await actors.list();
        firstChild = current.find(actor => actor.child_actor_id === one.child_actor_id);
        if (firstChild.status === "TERMINATED") break;
        await delay(20);
      } while (Date.now() < deadline);
      assert.equal(firstChild.status, "TERMINATED");
      const resultEntries = await actors.entries({ actor_id: one.child_actor_id, head_entry_id: null, after_seq: null, limit: 1 });
      assert.equal(resultEntries.entries.length, 1);
      assert.deepEqual(resultEntries.entries[0].data, { value: 42 });
    } else {
      const cancel = await actors.cancel({ child_actor_id: one.child_actor_id });
      assert.equal(cancel.status, "CREATED");
    }
    state = { mode, children: [one.child_actor_id, two.child_actor_id] };
    acked = [msg.seq];
  }
}

if (state) {
  const wait = await actors.wait({
    childActorIds: state.children,
    mode: state.mode,
    correlationId: "wait-" + state.mode,
    messageCorrelations: state.messageCorrelations,
    park: { expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? state.expectedCp ?? 0, controlState: state, ackedSeqs: acked },
  });
  if (wait.status === "interrupted" && state.expectInterrupt) {
    const control = wait.next_messages.find(msg => msg.sender.kind === "system" && msg.sender.id === "kernel" &&
      msg.idempotency_key.startsWith("signal_cancel:") && msg.payload.kind === "cancelled");
    assert.ok(control, "interruption must expose the pending authenticated cancel");
    await kernel.commit({
      expectedCheckpointSeq: wait.cp_seq, ackedSeqs: [control.seq],
      events: [{ event_type: "mock.wait.cancel_precedence", payload: control.payload }],
      terminal: true,
    });
  } else if (wait.status === "ready") {
    assert.ok(!state.expectInterrupt, "receipt must not overtake pending parent cancel");
    assert.equal(wait.correlation_id, "wait-" + state.mode);
    if (state.receiptCase && state.mode === "any") {
      assert.equal(wait.results[0].status, "ACTIVE");
      assert.equal(wait.results[0].child_actor_id, state.children[0]);
    }
    if (state.wantCancelled) {
      const entries = await actors.entries({
        actor_id: state.children[0], head_entry_id: null, after_seq: null, limit: 1,
      });
      assert.equal(entries.terminal_reason.reason, "cancelled");
    }
    if (!state.receiptCase && state.mode === "any") {
      assert.equal(wait.results[0].cp_seq, 2);
      const kill = await actors.cancel({ child_actor_id: state.children[1], force: true });
      assert.equal(kill.status, "TERMINATED");
    }
    await kernel.commit({
      expectedCheckpointSeq: wait.cp_seq, ackedSeqs: acked,
      events: [{ event_type: "mock.wait.complete", payload: wait }],
      terminal: true,
    });
  } else assert.equal(wait.status, "parked");
  await kernel.close();
}
