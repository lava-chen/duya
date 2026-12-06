#!/usr/bin/env node
/**
 * Zero-API-key end-to-end integration demo for Slice 2C + Slice 3:
 *   1. Dispatches a `duya-cli-worker` task in an isolated Git Worktree with `/process` policy="ask".
 *   2. Verifies REAL Kernel `AWAITING_TRAP` pause (`coordinator.cli_worker.awaiting_trap`).
 *   3. Approves the trap via `client.traps.approve(trapId)` -> worker resumes, runs external CLI,
 *      writes `src/generated.ts` inside its isolated Worktree, and sends `task.result`.
 *   4. Coordinator runs deterministic `command_exit_zero` verification inside the Worktree.
 *   5. Exercises Worktree review & closure lifecycle:
 *      - `project.worktree(diff)` -> returns full patch;
 *      - `project.worktree(apply)` -> applies `src/generated.ts` safely to main `/workspace`;
 *      - `project.worktree(cleanup)` -> removes `.duya/worktrees/...` cleanly.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";
import {
  resolveCliWorkerHarness,
  resolveCoordinatorHarness,
  resolveCoordinatorWorkerHarness,
} from "../agents/coordinator/dist/registration.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernelBin = path.join(repoRoot, "kernel/target/debug/duya-kerneld");
if (!fs.existsSync(kernelBin)) {
  throw new Error(`duya-kerneld binary not found at ${kernelBin}. Run 'npm run kernel:build' first.`);
}

const t0 = Date.now();
function log(stage, message) {
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2).padStart(6, " ");
  process.stdout.write(`[+${elapsed}s] [${stage}] ${message}\n`);
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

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

  waitFor(actorId, predicate, label, timeoutMs = 25_000) {
    const existing = this.getEvents(actorId).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        const seen = this.getEvents(actorId).map((e) => e.event_type).join(", ");
        reject(new Error(`Timed out waiting for '${label}' on ${actorId}. Seen: [${seen}]`));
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-cli-worker-demo-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const kernelSock = path.join(tmpDir, "kernel.sock");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
fs.writeFileSync(path.join(workspaceDir, "README.md"), "# CLI Worker Demo\n", "utf8");
execFileSync("git", ["init", "-q"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.email", "demo@duya.local"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.name", "Duya Demo"], { cwd: workspaceDir });
execFileSync("git", ["add", "."], { cwd: workspaceDir });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workspaceDir });

const kernelProc = spawn(
  kernelBin,
  ["serve", "--data-dir", dataDir, "--socket", kernelSock, "--durability", "full", "--log-level", "warn"],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DUYA_DATA_DIR: dataDir } },
);
let kernelStderr = "";
kernelProc.stderr.on("data", (d) => (kernelStderr += d.toString()));

let client = null;
try {
  await Promise.all([waitForFile(kernelSock), waitForFile(`${kernelSock}.h`)]);
  client = await connectClient(kernelSock);

  const coordReg = resolveCoordinatorHarness({ env: { DUYA_COORDINATOR_POLICY: "scripted" } });
  const workerReg = resolveCoordinatorWorkerHarness();
  const cliWorkerReg = resolveCliWorkerHarness();
  await client.harnesses.register(coordReg.name, coordReg.spec);
  await client.harnesses.register(workerReg.name, workerReg.spec);
  await client.harnesses.register(cliWorkerReg.name, cliWorkerReg.spec);

  const { actor_id: coordinatorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: coordReg.name },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/fs", actions: ["stat", "read", "readdir", "write"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      {
        resource_pattern: "/actors",
        actions: ["spawn", "list", "wait", "cancel", "send"],
        policy: "allow",
        constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: [workerReg.name, cliWorkerReg.name] },
        expires_at_ms: null,
      },
      { resource_pattern: "/actors/*", actions: ["send", "wait", "cancel"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
    ],
    budget: { max_input_tokens: null, max_output_tokens: null, max_cost_micros_usd: null, max_invocations: null, max_read_bytes: null, max_spawn_depth: null },
    supervision: { on_parent_terminate: "cascade_kill", on_parent_cancel: "propagate_cancel", on_child_failure: "notify_parent" },
    metadata: { protocol: "duya.coordinator/v1", project_id: "cli-worker-proj" },
    correlation_id: "slice3-demo",
    idempotency_key: "spawn:slice3-coordinator",
  });

  const tracker = new JournalTracker();
  await client.journal.watch(
    { actor_id: coordinatorId, from_seq: 0, include_children: true },
    { onEvent: (e) => tracker.push(e) },
  );

  const send = (payload, key) =>
    client.channels.send({
      actor_id: coordinatorId,
      payload,
      idempotency_key: key,
      priority: "normal",
      correlation_id: "slice3-demo",
    });

  log("SLICE 3", "Dispatching duya-cli-worker with /process policy='ask' + command_exit_zero verification gate");
  await send(
    {
      kind: "project.start",
      project_id: "cli-worker-proj",
      goal: "Run external CLI worker with AWAITING_TRAP approval and worktree apply/cleanup",
      tasks: [
        {
          id: "ext-cli-gen",
          title: "Generate code via external CLI",
          worker_template: "duya-cli-worker",
          grants: [
            {
              resource_pattern: "/process",
              actions: ["run"],
              policy: "ask",
              constraints: EMPTY_CONSTRAINTS,
              expires_at_ms: null,
            },
          ],
          actions: [
            {
              kind: "run_cli",
              op: "generate_module",
              program: process.execPath,
              args: [
                "-e",
                "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/generated.ts', 'export const answer = 42;\\n');",
              ],
              side_effect: true,
            },
          ],
          verify_rules: [
            {
              kind: "command_exit_zero",
              program: process.execPath,
              args: [
                "-e",
                "const s = require('node:fs').readFileSync('src/generated.ts','utf8'); if (!s.includes('42')) process.exit(1);",
              ],
            },
          ],
        },
      ],
    },
    "msg:slice3:start",
  );

  const spawned = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "ext-cli-gen",
    "ext-cli-gen spawned",
  );
  const childId = spawned.payload.child_actor_id;
  const worktreeVPath = spawned.payload.worktree_path;
  assert.ok(worktreeVPath, "duya-cli-worker must run in an isolated worktree");

  const trapEvt = await tracker.waitFor(
    childId,
    (e) => e.event_type === "coordinator.cli_worker.awaiting_trap",
    "cli_worker awaiting_trap",
  );
  const trapId = trapEvt.payload.trap_id;
  log("TRAP", `Worker paused on AWAITING_TRAP (${trapId}) for ${trapEvt.payload.program}; approving via client.traps.approve`);
  await client.traps.approve(trapId);

  const verifiedEvt = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.task.verified" && e.payload?.task_id === "ext-cli-gen",
    "ext-cli-gen verified",
  );
  assert.equal(verifiedEvt.payload.ok, true, "command_exit_zero verification gate must pass");
  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle" && e.seq > verifiedEvt.seq,
    "idle after verified",
  );
  log("VERIFY", "PASS: Approved CLI worker executed in worktree and passed command_exit_zero gate");

  // Confirm main workspace does NOT have src/generated.ts before explicit apply
  const mainGenPath = path.join(workspaceDir, "src/generated.ts");
  assert.equal(fs.existsSync(mainGenPath), false, "Main workspace must remain untouched before /apply");

  // 1. /diff
  await send({ kind: "project.worktree", task_id: "ext-cli-gen", action: "diff" }, "msg:slice3:diff");
  const diffReply = await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.reply" && String(e.payload?.message).includes("Worktree diff for ext-cli-gen"),
    "worktree diff reply",
  );
  assert.match(String(diffReply.payload.message), /export const answer = 42;/);
  log("WORKTREE", "PASS: project.worktree(diff) returned full untracked patch");

  // 2. /apply
  await send({ kind: "project.worktree", task_id: "ext-cli-gen", action: "apply" }, "msg:slice3:apply");
  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.reply" && String(e.payload?.message).includes("Applied 1 file(s)"),
    "worktree apply reply",
  );
  assert.equal(fs.readFileSync(mainGenPath, "utf8"), "export const answer = 42;\n");
  log("WORKTREE", "PASS: project.worktree(apply) safely applied src/generated.ts to main workspace");

  // 3. /cleanup
  await send({ kind: "project.worktree", task_id: "ext-cli-gen", action: "cleanup" }, "msg:slice3:cleanup");
  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.reply" && String(e.payload?.message).includes("Cleaned up worktree"),
    "worktree cleanup reply",
  );
  const wtHostPath = path.join(workspaceDir, worktreeVPath.replace(/^\/workspace\//, ""));
  assert.equal(fs.existsSync(wtHostPath), false, "Worktree directory must be removed after cleanup");
  log("WORKTREE", "PASS: project.worktree(cleanup) removed isolated worktree cleanly");
  log("DEMO", "SLICE 2C + SLICE 3 (CLI WORKER + AWAITING_TRAP + COMMAND VERIFY + WORKTREE APPLY/CLEANUP) PASSED!");
} catch (err) {
  process.stderr.write(`\n[DEMO FAILED] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  if (kernelStderr.trim()) process.stderr.write(`\n--- kerneld stderr ---\n${kernelStderr}\n`);
  process.exitCode = 1;
} finally {
  if (client) try { client.close(); } catch {}
  if (kernelProc.exitCode === null) {
    kernelProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    if (kernelProc.exitCode === null) kernelProc.kill("SIGKILL");
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
