#!/usr/bin/env node
/**
 * Cross-plugin end-to-end integration demo:
 *   1. Resolves Mod-style plugin dependencies (`builtin:duya-coordinator` -> optional `builtin:duya-coding`)
 *      via `@duya/plugin` to derive topological load order and `allowed_harnesses`.
 *   2. Launches real `duya-kerneld`, registers real `duya-coordinator` and real `duya-coding` harnesses.
 *   3. Dispatches TWO parallel `duya-coding` tasks against the same Git repo (both editing `src/shared.ts`
 *      plus their own module) inside isolated per-task Git Worktrees under `/workspace/.duya/worktrees/`.
 *   4. Verifies each `duya-coding` child reads read-only `/memory/context.md`, edits only its isolated
 *      worktree without clobbering the sibling or main branch, reports via `coding.subagent_result`,
 *      passes Coordinator's deterministic verification gate, and projects Diff summaries to `coordinator/status.md`.
 *
 * Default mode uses a zero-API-key deterministic UDS Mock Model Provider (`/models/default`).
 * Set `DUYA_DEMO_REAL_MODEL_SOCKET=/path/to/model.sock` to connect a real pre-configured model provider instead.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";
import {
  assertPluginDependencies,
  parsePluginManifest,
} from "../packages/plugin/dist/index.js";
import {
  resolveCoordinatorHarness,
  resolveCoordinatorWorkerHarness,
} from "../agents/coordinator/dist/registration.js";
import { resolveCodingAgentHarness } from "../agents/coding/dist/registration.js";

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

  waitFor(actorId, predicate, label, timeoutMs = 30_000) {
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

// =========================================================================
// Step 1: Mod-style Plugin Dependency Resolution (zero code coupling!)
// =========================================================================
const coordinatorManifest = parsePluginManifest(
  JSON.parse(fs.readFileSync(path.join(repoRoot, "agents/coordinator/duya-plugin.json"), "utf8")),
);
const codingManifest = parsePluginManifest(
  JSON.parse(fs.readFileSync(path.join(repoRoot, "agents/coding/duya-plugin.json"), "utf8")),
);

const pluginResolution = assertPluginDependencies([coordinatorManifest, codingManifest]);
assert.deepEqual(pluginResolution.order, ["builtin:duya-coding", "builtin:duya-coordinator"]);
const derivedCodingHarnesses = pluginResolution.allowedHarnessesByPlugin["builtin:duya-coordinator"];
assert.deepEqual(derivedCodingHarnesses, ["duya-coding"]);
log(
  "PLUGINS",
  `Resolved Mod dependencies: order=[${pluginResolution.order.join(" -> ")}], derived allowed_harnesses=[${derivedCodingHarnesses.join(", ")}]`,
);

// =========================================================================
// Step 2: Prepare temporary Git repo & Mock Model Provider
// =========================================================================
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-coord-coding-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const kernelSock = path.join(tmpDir, "kernel.sock");
const modelSock = process.env.DUYA_DEMO_REAL_MODEL_SOCKET || path.join(tmpDir, "mock-model.sock");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });

const baseSharedContent = "export const version = 'base';\n";
fs.writeFileSync(path.join(workspaceDir, "README.md"), "# Demo Repo\n", "utf8");
fs.writeFileSync(path.join(workspaceDir, "src/shared.ts"), baseSharedContent, "utf8");

execFileSync("git", ["init", "-q"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.email", "demo@duya.local"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.name", "Duya Demo"], { cwd: workspaceDir });
execFileSync("git", ["add", "."], { cwd: workspaceDir });
execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: workspaceDir });
log("GIT", `Initialized temporary git repo at ${workspaceDir}`);

const alphaContent = "export const alpha = 'from-coding-a';\n";
const betaContent = "export const beta = 'from-coding-b';\n";
const sharedAlphaContent = "export const version = 'alpha-branch';\n";
const sharedBetaContent = "export const version = 'beta-branch';\n";

let memoryReadsObserved = 0;

function extractConversationText(args) {
  const messages = Array.isArray(args?.messages) ? args.messages : [];
  return JSON.stringify(messages);
}

function countToolResults(args) {
  const messages = Array.isArray(args?.messages) ? args.messages : [];
  let count = 0;
  for (const m of messages) {
    if (Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_result") count += 1;
      }
    }
  }
  return count;
}

function startMockModelProvider(sockPath) {
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";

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
        const { args } = frame.payload;
        const convo = extractConversationText(args);
        const isAlpha = convo.includes("coding-a");
        const taskTag = isAlpha ? "coding-a" : "coding-b";
        const toolResults = countToolResults(args);

        if (convo.includes("Shared convention: strict-worktree-isolation")) {
          memoryReadsObserved += 1;
        }

        let response;
        if (toolResults === 0) {
          // Turn 1: Read shared project memory mounted read-only at /memory/context.md
          response = {
            content: [
              {
                type: "tool_use",
                id: `call_read_mem_${taskTag}`,
                name: "read",
                input: { path: "/memory/context.md" },
              },
            ],
            stopReason: "tool_use",
            usage: { inputTokens: 80, outputTokens: 25 },
            model: "mock-coder-v1",
          };
        } else if (toolResults === 1) {
          // Turn 2: Write task-specific module + edit shared.ts inside isolated worktree /workspace
          response = {
            content: [
              {
                type: "tool_use",
                id: `call_write_mod_${taskTag}`,
                name: "write",
                input: {
                  path: isAlpha ? "/workspace/src/alpha.ts" : "/workspace/src/beta.ts",
                  data: isAlpha ? alphaContent : betaContent,
                },
              },
              {
                type: "tool_use",
                id: `call_write_shared_${taskTag}`,
                name: "write",
                input: {
                  path: "/workspace/src/shared.ts",
                  data: isAlpha ? sharedAlphaContent : sharedBetaContent,
                },
              },
            ],
            stopReason: "tool_use",
            usage: { inputTokens: 120, outputTokens: 60 },
            model: "mock-coder-v1",
          };
        } else {
          // Turn 3: Return structured SubagentResult JSON
          const resultObj = {
            summary: isAlpha
              ? "Implemented alpha module and updated shared.ts in isolated worktree"
              : "Implemented beta module and updated shared.ts in isolated worktree",
            changed_files: isAlpha
              ? ["src/alpha.ts", "src/shared.ts"]
              : ["src/beta.ts", "src/shared.ts"],
            verification: ["read /memory/context.md", "wrote isolated worktree files"],
            artifacts: [],
            open_questions: [],
          };
          response = {
            content: [{ type: "text", text: JSON.stringify(resultObj) }],
            stopReason: "end_turn",
            usage: { inputTokens: 140, outputTokens: 50 },
            model: "mock-coder-v1",
          };
        }

        sock.write(
          `${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: {
              output: response,
              usage: {
                input_tokens: response.usage.inputTokens,
                output_tokens: response.usage.outputTokens,
                cost_micros_usd: 0,
                invocations: 1,
                read_bytes: 0,
              },
            },
          })}\n`,
        );
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => resolve(server));
  });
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

const mockModelServer = process.env.DUYA_DEMO_REAL_MODEL_SOCKET
  ? null
  : await startMockModelProvider(modelSock);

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
  log("BOOT", `duya-kerneld ready (mode=${process.env.DUYA_DEMO_REAL_MODEL_SOCKET ? "real-model" : "mock-model"})`);

  // Register `/models/default` provider
  await client.resources.registerProvider({
    prefix: "/models/",
    endpoint: { type: "unix_socket", path: modelSock },
    descriptors: [
      {
        resource: "/models/default",
        action: "complete",
        description: "Demo model provider for duya-coding",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });

  // Register harnesses in resolved plugin dependency order
  const codingReg = resolveCodingAgentHarness({ idleMs: 5000 });
  const coordinatorReg = resolveCoordinatorHarness({ env: { DUYA_COORDINATOR_POLICY: "scripted" } });
  const workerReg = resolveCoordinatorWorkerHarness();
  await client.harnesses.register(codingReg.name, codingReg.spec);
  await client.harnesses.register(coordinatorReg.name, coordinatorReg.spec);
  await client.harnesses.register(workerReg.name, workerReg.spec);
  log("BOOT", `Registered harnesses: ${codingReg.name}, ${coordinatorReg.name}, ${workerReg.name}`);

  const allowedHarnesses = [...new Set([workerReg.name, ...derivedCodingHarnesses])];

  // Spawn Coordinator with derived allowed_harnesses + /models/default + /process (for git worktree)
  const { actor_id: coordinatorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: coordinatorReg.name },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/fs", actions: ["stat", "read", "readdir", "write"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      {
        resource_pattern: "/actors",
        actions: ["spawn", "list", "wait", "cancel", "send"],
        policy: "allow",
        constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: allowedHarnesses },
        expires_at_ms: null,
      },
      { resource_pattern: "/actors/*", actions: ["send", "wait", "cancel"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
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
    metadata: { role: "project-coordinator", slice: "2A" },
    correlation_id: "slice2a-demo",
    idempotency_key: "spawn:slice2a-coordinator",
  });

  const tracker = new JournalTracker();
  await client.journal.watch(
    { actor_id: coordinatorId, from_seq: 0, include_children: true },
    { onEvent: (event) => tracker.push(event) },
  );

  log("DISPATCH", "Sending project.start with TWO parallel duya-coding tasks editing the same repo");
  await client.channels.send({
    actor_id: coordinatorId,
    idempotency_key: "msg:slice2a:start",
    priority: "normal",
    correlation_id: "slice2a-demo",
    payload: {
      kind: "project.start",
      project_id: "parallel-coding",
      goal: "Run two parallel duya-coding workers in isolated Git worktrees",
      memory_notes: ["Shared convention: strict-worktree-isolation"],
      tasks: [
        {
          id: "coding-a",
          title: "Implement alpha module",
          worker_template: "duya-coding",
          prompt: "Create /workspace/src/alpha.ts and update /workspace/src/shared.ts for alpha.",
          verify_rules: [
            { kind: "file_sha256", path: "/workspace/src/alpha.ts", expected_sha256: sha256(alphaContent) },
            { kind: "file_contains", path: "/workspace/src/shared.ts", expected_substring: "alpha-branch" },
            { kind: "path_allowlist", allowed_prefixes: ["/workspace/src/"] },
          ],
        },
        {
          id: "coding-b",
          title: "Implement beta module",
          worker_template: "duya-coding",
          prompt: "Create /workspace/src/beta.ts and update /workspace/src/shared.ts for beta.",
          verify_rules: [
            { kind: "file_sha256", path: "/workspace/src/beta.ts", expected_sha256: sha256(betaContent) },
            { kind: "file_contains", path: "/workspace/src/shared.ts", expected_substring: "beta-branch" },
            { kind: "path_allowlist", allowed_prefixes: ["/workspace/src/"] },
          ],
        },
      ],
    },
  });

  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle",
    "slice2a idle",
  );

  const events = tracker.getEvents(coordinatorId);
  const spawnA = events.find((e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "coding-a");
  const spawnB = events.find((e) => e.event_type === "coordinator.task.spawned" && e.payload?.task_id === "coding-b");
  assert.ok(spawnA && spawnB, "Both coding-a and coding-b must be spawned");
  assert.equal(spawnA.payload.worker_template, "duya-coding");
  assert.equal(spawnB.payload.worker_template, "duya-coding");
  assert.ok(spawnA.payload.worktree_path && spawnB.payload.worktree_path, "Both tasks must receive isolated worktrees");
  assert.notEqual(spawnA.payload.worktree_path, spawnB.payload.worktree_path, "Worktrees must be distinct");

  const wtAHost = path.join(workspaceDir, spawnA.payload.worktree_path.replace(/^\/workspace\//, ""));
  const wtBHost = path.join(workspaceDir, spawnB.payload.worktree_path.replace(/^\/workspace\//, ""));

  // Verify strict parallel worktree isolation & untouched main branch
  assert.equal(fs.readFileSync(path.join(wtAHost, "src/alpha.ts"), "utf8"), alphaContent);
  assert.equal(fs.readFileSync(path.join(wtAHost, "src/shared.ts"), "utf8"), sharedAlphaContent);
  assert.equal(fs.existsSync(path.join(wtAHost, "src/beta.ts")), false, "Worktree A must not contain beta.ts");

  assert.equal(fs.readFileSync(path.join(wtBHost, "src/beta.ts"), "utf8"), betaContent);
  assert.equal(fs.readFileSync(path.join(wtBHost, "src/shared.ts"), "utf8"), sharedBetaContent);
  assert.equal(fs.existsSync(path.join(wtBHost, "src/alpha.ts")), false, "Worktree B must not contain alpha.ts");

  assert.equal(
    fs.readFileSync(path.join(workspaceDir, "src/shared.ts"), "utf8"),
    baseSharedContent,
    "Main branch working tree MUST remain untouched (Fail-Closed human review boundary)",
  );

  if (!process.env.DUYA_DEMO_REAL_MODEL_SOCKET) {
    assert.ok(memoryReadsObserved >= 2, `Expected both duya-coding children to read /memory/context.md (observed=${memoryReadsObserved})`);
  }

  const statusMd = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  assert.match(statusMd, /\| `coding-a` \| `done` \|/);
  assert.match(statusMd, /\| `coding-b` \| `done` \|/);
  assert.match(statusMd, /## Worktree Diff Summaries \(Pending Human Review\)/);
  assert.match(statusMd, /alpha-branch/);
  assert.match(statusMd, /beta-branch/);

  log("VERIFY", `Worktree A: ${spawnA.payload.worktree_path} (alpha.ts + shared.ts[alpha-branch])`);
  log("VERIFY", `Worktree B: ${spawnB.payload.worktree_path} (beta.ts + shared.ts[beta-branch])`);
  log("VERIFY", `Main repo src/shared.ts untouched (${baseSharedContent.trim()})`);
  log("VERIFY", `Both duya-coding children read read-only /memory/context.md (reads=${memoryReadsObserved})`);
  log("VERIFY", "coordinator/status.md projected Worktree Diff Summaries for both tasks");
  log("DEMO", "SLICE 2A CROSS-PLUGIN PARALLEL DUYA-CODING WORKTREE DEMO PASSED!");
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
  if (mockModelServer) {
    try {
      mockModelServer.close();
    } catch {}
  }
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
