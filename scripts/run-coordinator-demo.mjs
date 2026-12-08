#!/usr/bin/env node
/**
 * Zero-API-key end-to-end chaos demo for @duya/agent-coordinator against real `duya-kerneld`.
 *
 * Deterministic 4-beat verification:
 *   Beat 1: DAG dependency scheduling, workspace Markdown projection, deterministic verification gate
 *   Beat 2: Worker SIGKILL mid-side-effect (/ext/mock-pr:create_pr) -> Kernel UNKNOWN -> restart ->
 *           read-only get_pr probe -> recoverEffect("confirmed_settled") -> exactly 1 PR created
 *   Beat 3: Coordinator SIGKILL during actors.wait -> restart without killing running worker ->
 *           reuses identical wait correlation_id -> zero duplicate spawns -> converges cleanly
 *   Beat 4: External file tampering -> Fail-Closed needs_human_reconcile (no overwrite) ->
 *           diagnostic evidence in coordinator/status.md -> project.resolve unblocks & converges
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";
import {
  resolveCoordinatorHarness,
  resolveCoordinatorWorkerHarness,
} from "../agents/coordinator/dist/registration.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernelBin = path.join(repoRoot, "kernel/target/debug/duya-kerneld");

if (!fs.existsSync(kernelBin)) {
  throw new Error(`duya-kerneld binary not found at ${kernelBin}. Run 'npm run kernel:build' first.`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-coordinator-demo-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const kernelSock = path.join(tmpDir, "kernel.sock");
const providerSock = path.join(tmpDir, "mock-provider.sock");
const prStorePath = path.join(tmpDir, "mock-prs.json");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });

const t0 = Date.now();
function log(stage, message) {
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2).padStart(6, " ");
  process.stdout.write(`[+${elapsed}s] [${stage}] ${message}\n`);
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- In-process deterministic UDS ResourceProvider (/ext/mock-pr & /ext/mock-gate) ---
let prCreateCount = 0;
const prCreatedSignal = deferred();
let releaseBeat3Gate = null;
const beat3GateEntered = deferred();

function readPrStore() {
  if (!fs.existsSync(prStorePath)) return {};
  return JSON.parse(fs.readFileSync(prStorePath, "utf8"));
}

function writePrStore(data) {
  fs.writeFileSync(prStorePath, JSON.stringify(data, null, 2), "utf8");
}

function startMockProviderServer(sockPath) {
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";

    const replyOk = (id, output) => {
      if (sock.destroyed) return;
      sock.write(
        `${JSON.stringify({
          frame: "reply",
          id,
          ok: true,
          result: { output, usage: null },
        })}\n`,
      );
    };

    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.frame !== "call" || frame.op !== "provider.invoke") continue;
        const { resource, action, args } = frame.payload;

        if (resource === "/ext/mock-pr" && action === "create_pr") {
          prCreateCount += 1;
          const store = readPrStore();
          const prId = String(args?.pr_id ?? `pr-${prCreateCount}`);
          const digest = sha256(String(args?.body ?? ""));
          store[prId] = { pr_id: prId, title: args?.title ?? "", body: args?.body ?? "", digest };
          writePrStore(store);
          log("PROVIDER", `/ext/mock-pr:create_pr persisted ${prId} (total creates=${prCreateCount}); holding reply for deterministic SIGKILL`);
          prCreatedSignal.resolve({ prId, digest });
          // Intentionally hold reply until SIGKILL disconnects worker -> Kernel marks effect UNKNOWN.
          continue;
        }

        if (resource === "/ext/mock-pr" && action === "get_pr") {
          const store = readPrStore();
          const prId = String(args?.pr_id ?? "");
          const record = store[prId] ?? null;
          if (record) {
            replyOk(frame.id, { found: true, digest: record.digest, pr: record });
          } else {
            replyOk(frame.id, { found: false });
          }
          continue;
        }

        if (resource === "/ext/mock-gate" && action === "hold") {
          log("PROVIDER", `/ext/mock-gate:hold entered by worker; pausing until Coordinator SIGKILL + restart verified`);
          beat3GateEntered.resolve();
          releaseBeat3Gate = () => {
            log("PROVIDER", `/ext/mock-gate:hold released`);
            replyOk(frame.id, { released: true });
          };
          continue;
        }

        replyOk(frame.id, { ok: true });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => resolve(server));
  });
}

// --- Push-based Journal tracker using client.journal.watch (zero polling) ---
class JournalTracker {
  constructor() {
    this.eventsByActor = new Map();
    this.waiters = [];
  }

  push(event) {
    let list = this.eventsByActor.get(event.actor_id);
    if (!list) {
      list = [];
      this.eventsByActor.set(event.actor_id, list);
    }
    list.push(event);
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const w = this.waiters[i];
      if (w.actorId === event.actor_id && w.predicate(event)) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(event);
      }
    }
  }

  getEvents(actorId) {
    return this.eventsByActor.get(actorId) ?? [];
  }

  waitFor(actorId, predicate, label, timeoutMs = 20_000) {
    const existing = this.getEvents(actorId).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        const seen = this.getEvents(actorId).map((e) => e.event_type).join(", ");
        reject(new Error(`Timed out waiting for event '${label}' on ${actorId}. Seen: [${seen}]`));
      }, timeoutMs);
      this.waiters.push({ actorId, predicate, resolve, timer });
    });
  }
}

const EMPTY_CONSTRAINTS = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: {},
};

const providerServer = await startMockProviderServer(providerSock);
const kernelProc = spawn(
  kernelBin,
  [
    "serve",
    "--data-dir",
    dataDir,
    "--socket",
    kernelSock,
    "--durability",
    "full",
    "--log-level",
    "warn",
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DUYA_DATA_DIR: dataDir },
  },
);

let kernelStderr = "";
kernelProc.stderr.on("data", (d) => {
  kernelStderr += d.toString();
});

let client = null;
try {
  await Promise.all([waitForFile(kernelSock), waitForFile(`${kernelSock}.h`)]);
  client = await connectClient(kernelSock);
  const health = await client.health();
  log("BOOT", `duya-kerneld ready (durability=${health.durability_mode}, tmp=${tmpDir})`);

  // Register Mock PR & Gate providers
  await client.resources.registerProvider({
    prefix: "/ext/mock-pr",
    endpoint: { type: "unix_socket", path: providerSock },
    descriptors: [
      {
        resource: "/ext/mock-pr",
        action: "create_pr",
        description: "Create a mock pull request (side-effecting)",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: true,
        fast_path: false,
      },
      {
        resource: "/ext/mock-pr",
        action: "get_pr",
        description: "Read-only mock PR lookup for reconciliation",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });
  await client.resources.registerProvider({
    prefix: "/ext/mock-gate",
    endpoint: { type: "unix_socket", path: providerSock },
    descriptors: [
      {
        resource: "/ext/mock-gate",
        action: "hold",
        description: "Deterministic synchronization gate for chaos testing",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });

  // Register Coordinator & Worker harness templates
  const coordinatorReg = resolveCoordinatorHarness({ env: { DUYA_COORDINATOR_POLICY: "scripted" } });
  const workerReg = resolveCoordinatorWorkerHarness();
  await client.harnesses.register(coordinatorReg.name, coordinatorReg.spec);
  await client.harnesses.register(workerReg.name, workerReg.spec);
  log("BOOT", `Registered harnesses: ${coordinatorReg.name}, ${workerReg.name}`);

  // Spawn long-lived Coordinator actor
  const { actor_id: coordinatorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: coordinatorReg.name },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/fs", actions: ["stat", "read", "readdir", "write"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      {
        resource_pattern: "/actors",
        actions: ["spawn", "list", "wait", "cancel", "send"],
        policy: "allow",
        constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: [workerReg.name] },
        expires_at_ms: null,
      },
      { resource_pattern: "/actors/*", actions: ["send", "wait", "cancel"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/ext/mock-pr", actions: ["create_pr", "get_pr"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/ext/mock-gate", actions: ["hold"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
    ],
    budget: {
      max_tokens_in: null,
      max_tokens_out: null,
      max_cost_micro_usd: null,
      max_tool_calls: null,
      max_wall_ms: null,
    },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: { role: "project-coordinator", demo: true },
    correlation_id: "demo-project",
    idempotency_key: "spawn:demo-coordinator",
  });
  log("BOOT", `Spawned Coordinator actor: ${coordinatorId}`);

  const tracker = new JournalTracker();
  await client.journal.watch(
    { actor_id: coordinatorId, from_seq: 0, include_children: true },
    { onEvent: (event) => tracker.push(event) },
  );

  const sendToCoordinator = (payload, idempotencyKey) =>
    client.channels.send({
      actor_id: coordinatorId,
      payload,
      idempotency_key: idempotencyKey,
      priority: "normal",
      correlation_id: "demo-project",
    });

  // =========================================================================
  // BEAT 1: DAG scheduling, Markdown projection, deterministic verification
  // =========================================================================
  log("BEAT 1", "Sending project.start with 2-step DAG (t1 -> t2) and verification rules");
  const step1Content = "artifact=step1\nstatus=ok\n";
  const step2Content = "artifact=step2\ndepends_on=step1\n";
  await sendToCoordinator(
    {
      kind: "project.start",
      project_id: "demo-proj",
      goal: "Verify deterministic Project Coordinator recovery",
      memory_notes: ["All side effects use deterministic idempotency keys."],
      tasks: [
        {
          id: "t1",
          title: "Generate step1 artifact",
          actions: [{ kind: "write_file", op: "w1", path: "/workspace/artifacts/step1.txt", content: step1Content }],
          verify_rules: [
            { kind: "file_sha256", path: "/workspace/artifacts/step1.txt", expected_sha256: sha256(step1Content) },
            { kind: "path_allowlist", allowed_prefixes: ["/workspace/artifacts/"] },
          ],
        },
        {
          id: "t2",
          title: "Generate step2 artifact after t1",
          depends_on: ["t1"],
          actions: [{ kind: "write_file", op: "w2", path: "/workspace/artifacts/step2.txt", content: step2Content }],
          verify_rules: [
            { kind: "file_sha256", path: "/workspace/artifacts/step2.txt", expected_sha256: sha256(step2Content) },
            { kind: "file_contains", path: "/workspace/artifacts/step2.txt", expected_substring: "depends_on=step1" },
          ],
        },
      ],
    },
    "msg:beat1:start",
  );

  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle",
    "beat1 idle",
  );

  const beat1Events = tracker.getEvents(coordinatorId);
  const t1Verified = beat1Events.find((e) => e.event_type === "coordinator.task.verified" && e.payload?.task_id === "t1");
  const t2Spawned = beat1Events.find((e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "t2");
  assert.ok(t1Verified && t2Spawned, "t1 must verify and t2 must spawn");
  assert.ok(t1Verified.seq < t2Spawned.seq, "DAG violated: t2 spawned before t1 verified");

  const planMd = fs.readFileSync(path.join(workspaceDir, "coordinator/plan.md"), "utf8");
  const statusMd1 = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  const contextMd1 = fs.readFileSync(path.join(workspaceDir, "coordinator/memory/context.md"), "utf8");
  assert.match(planMd, /- \[x\] \*\*t1\*\*/);
  assert.match(planMd, /- \[x\] \*\*t2\*\*/);
  assert.match(statusMd1, /\| `t2` \| `done` \|/);
  assert.match(contextMd1, /All side effects use deterministic idempotency keys/);
  log("BEAT 1", "PASS: DAG order verified (t1 -> t2), plan/status/memory projected, SHA-256 verification gate passed");

  // =========================================================================
  // BEAT 2: Worker SIGKILL mid-create_pr -> Real UNKNOWN -> confirmed_settled
  // =========================================================================
  log("BEAT 2", "Adding task t3 (/ext/mock-pr:create_pr) and arming deterministic SIGKILL on worker");
  const prBody = "Implement resilient coordinator reconciliation";
  const prDigest = sha256(prBody);
  const phaseCountBeforeBeat2 = beat1Events.filter((e) => e.event_type === "coordinator.phase").length;

  await sendToCoordinator(
    {
      kind: "project.message",
      text: "Open PR #101 via mock provider",
      add_tasks: [
        {
          id: "t3",
          title: "Create PR #101",
          grants: [
            {
              resource_pattern: "/ext/mock-pr",
              actions: ["create_pr", "get_pr"],
              policy: "allow",
              constraints: EMPTY_CONSTRAINTS,
              expires_at_ms: null,
            },
          ],
          actions: [
            {
              kind: "invoke_provider",
              op: "create_pr",
              resource: "/ext/mock-pr",
              action: "create_pr",
              args: { pr_id: "pr-101", title: "Coordinator Slice 1", body: prBody },
              side_effect: true,
              reconcile: {
                resource: "/ext/mock-pr",
                action: "get_pr",
                args: { pr_id: "pr-101" },
                expected_digest: prDigest,
              },
            },
          ],
        },
      ],
    },
    "msg:beat2:add-t3",
  );

  const t3Spawned = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "t3",
    "t3 spawned",
  );
  const t3WorkerId = t3Spawned.payload.child_actor_id;
  const t3Started = await tracker.waitFor(
    t3WorkerId,
    (e) => e.event_type === "coordinator.worker.started" && e.payload?.restarted === false,
    "t3 worker started",
  );
  const t3Pid = t3Started.payload.pid;

  // Wait deterministically until provider has persisted PR #101 before replying
  await prCreatedSignal.promise;
  log("BEAT 2", `Sending SIGKILL to Worker PID ${t3Pid} (${t3WorkerId}) while create_pr is in-flight`);
  process.kill(t3Pid, "SIGKILL");

  // Wait for Kernel to restart worker and worker to reconcile UNKNOWN -> confirmed_settled
  const t3Reconciled = await tracker.waitFor(
    t3WorkerId,
    (e) => e.event_type === "coordinator.worker.reconciled",
    "t3 worker reconciled",
  );
  assert.equal(t3Reconciled.payload.reconciled[0].resolution, "confirmed_settled");
  log(
    "BEAT 2",
    `Worker restarted (PID ${t3Reconciled.payload.pid}) and reconciled UNKNOWN -> confirmed_settled with evidence: ${JSON.stringify(t3Reconciled.payload.reconciled[0].evidence)}`,
  );

  await tracker.waitFor(
    coordinatorId,
    (e) => {
      if (e.event_type !== "coordinator.phase" || e.payload?.phase !== "idle") return false;
      return e.seq > t3Spawned.seq;
    },
    "beat2 idle",
  );
  assert.equal(prCreateCount, 1, "Expected exactly 1 PR creation (zero duplicate side effects)");
  log("BEAT 2", `PASS: PR create count === ${prCreateCount} after mid-effect SIGKILL + UNKNOWN reconciliation`);

  // =========================================================================
  // BEAT 3: Coordinator SIGKILL during actors.wait -> reuse wait correlationId
  // =========================================================================
  log("BEAT 3", "Adding task t4 (/ext/mock-gate:hold) and arming SIGKILL on Coordinator during actors.wait");
  await sendToCoordinator(
    {
      kind: "project.message",
      text: "Run gated task t4",
      add_tasks: [
        {
          id: "t4",
          title: "Gated long-running task",
          grants: [
            {
              resource_pattern: "/ext/mock-gate",
              actions: ["hold"],
              policy: "allow",
              constraints: EMPTY_CONSTRAINTS,
              expires_at_ms: null,
            },
          ],
          actions: [
            {
              kind: "invoke_provider",
              op: "hold_gate",
              resource: "/ext/mock-gate",
              action: "hold",
              args: { task: "t4" },
              side_effect: false,
            },
          ],
        },
      ],
    },
    "msg:beat3:add-t4",
  );

  const t4Spawned = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "t4",
    "t4 spawned",
  );
  // Look up the live Coordinator PID from its latest coordinator.started event and SIGKILL it
  // immediately while t4 is in-flight and Coordinator is projecting / entering actors.wait.
  const startedBeforeKill = [...tracker.getEvents(coordinatorId)]
    .reverse()
    .find((e) => e.event_type === "coordinator.started");
  assert.ok(startedBeforeKill, "Expected coordinator.started before Beat 3 kill");
  const killedCoordPid = startedBeforeKill.payload.pid;
  log("BEAT 3", `t4 spawned (${t4Spawned.payload.child_actor_id}); sending SIGKILL to live Coordinator PID ${killedCoordPid}`);
  process.kill(killedCoordPid, "SIGKILL");

  // Confirm real crash backoff and Supervisor restart while t4 stays alive
  const crashEvt = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "ACTOR_CRASH_BACKOFF" && e.seq > t4Spawned.seq,
    "beat3 coordinator ACTOR_CRASH_BACKOFF",
  );
  const restartedWaitEvt = await tracker.waitFor(
    coordinatorId,
    (e) =>
      e.event_type === "coordinator.waiting" &&
      e.seq > crashEvt.seq &&
      Array.isArray(e.payload?.child_actor_ids) &&
      e.payload.child_actor_ids.includes(t4Spawned.payload.child_actor_id),
    "beat3 restarted coordinator.waiting",
  );
  const reusedWaitCorr = restartedWaitEvt.payload.correlation_id;
  assert.notEqual(restartedWaitEvt.payload.pid, killedCoordPid, "Coordinator must restart with a new OS PID");
  log(
    "BEAT 3",
    `Coordinator crashed (ACTOR_CRASH_BACKOFF) and restarted as PID ${restartedWaitEvt.payload.pid}, waiting on ${reusedWaitCorr} for surviving worker`,
  );

  // Wait until t4 worker has entered the gate, then release it so Coordinator converges
  await beat3GateEntered.promise;
  releaseBeat3Gate();

  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle" && e.seq > restartedWaitEvt.seq,
    "beat3 idle",
  );

  const beat3Events = tracker.getEvents(coordinatorId);
  const t4Spawns = beat3Events.filter((e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "t4");
  assert.equal(t4Spawns.length, 1, "t4 must be spawned exactly once across Coordinator SIGKILL + restart");
  const postWakeStart = beat3Events.find(
    (e) => e.event_type === "coordinator.started" && e.seq > restartedWaitEvt.seq,
  );
  assert.ok(postWakeStart, "Coordinator must wake after t4 completion");
  assert.equal(
    postWakeStart.payload.active_wait,
    reusedWaitCorr,
    "Coordinator must preserve exact active_wait correlation_id across wait/wake",
  );
  log(
    "BEAT 3",
    `PASS: Live Coordinator SIGKILL (PID ${killedCoordPid} -> ${restartedWaitEvt.payload.pid}) preserved active_wait=${reusedWaitCorr}, t4 spawns=${t4Spawns.length}`,
  );

  // =========================================================================
  // BEAT 4: External file tampering -> Fail-Closed -> project.resolve
  // =========================================================================
  const conflictHostPath = path.join(workspaceDir, "artifacts/config.json");
  const tamperedContent = '{"env":"prod","edited_by":"external_human"}\n';
  fs.mkdirSync(path.dirname(conflictHostPath), { recursive: true });
  fs.writeFileSync(conflictHostPath, tamperedContent, "utf8");
  log("BEAT 4", `Externally tampered ${conflictHostPath}; dispatching t5 with fail_if_exists_mismatch=true`);

  await sendToCoordinator(
    {
      kind: "project.message",
      text: "Write default config",
      add_tasks: [
        {
          id: "t5",
          title: "Write config.json safely",
          actions: [
            {
              kind: "write_file",
              op: "write_config",
              path: "/workspace/artifacts/config.json",
              content: '{"env":"dev","managed":true}\n',
              fail_if_exists_mismatch: true,
            },
          ],
        },
      ],
    },
    "msg:beat4:add-t5",
  );

  const t5Spawned = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "t5",
    "t5 spawned",
  );
  const waitingHumanEvt = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "waiting_human" && e.seq > t5Spawned.seq,
    "beat4 waiting_human",
  );

  // Verify Fail-Closed: tampered file MUST NOT be overwritten, and status.md MUST contain hash_conflict evidence
  assert.equal(
    fs.readFileSync(conflictHostPath, "utf8"),
    tamperedContent,
    "Fail-Closed violated: externally modified file was overwritten!",
  );
  const statusMdConflict = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  assert.match(statusMdConflict, /needs_human_reconcile/);
  assert.match(statusMdConflict, /hash_conflict/);
  log("BEAT 4", "Verified Fail-Closed: file untouched, phase=waiting_human, hash_conflict evidence written to coordinator/status.md");

  // Send human project.resolve decision
  log("BEAT 4", "Sending project.resolve(accept_existing) for t5");
  await sendToCoordinator(
    {
      kind: "project.resolve",
      task_id: "t5",
      decision: "accept_existing",
      note: "Operator verified external production config",
    },
    "msg:beat4:resolve-t5",
  );

  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle" && e.seq > waitingHumanEvt.seq,
    "beat4 idle after resolve",
  );
  const finalStatusMd = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  assert.match(finalStatusMd, /\| `t5` \| `done` \|/);
  log("BEAT 4", "PASS: project.resolve unblocked t5 -> done, project returned to idle");

  assert.ok(phaseCountBeforeBeat2 >= 1);
  log("DEMO", "ALL 4 CHAOS BEATS PASSED WITH ZERO API KEYS!");
} catch (err) {
  process.stderr.write(`\n[DEMO FAILED] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  if (kernelStderr.trim()) {
    process.stderr.write(`\n--- kerneld stderr ---\n${kernelStderr}\n`);
  }
  process.exitCode = 1;
} finally {
  if (client) {
    try {
      client.close();
    } catch {}
  }
  try {
    providerServer.close();
  } catch {}
  if (kernelProc.exitCode === null) {
    kernelProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    if (kernelProc.exitCode === null) {
      kernelProc.kill("SIGKILL");
    }
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}
