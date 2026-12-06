#!/usr/bin/env node
/**
 * Complete Bidirectional Mutual Invocation E2E Demo (PR #692 Contract Slots):
 *   1. Resolves `builtin:duya-coding` <-> `builtin:duya-coordinator` mutual optional
 *      contract slots via `resolveContractBindings` + `resolveActiveHarnessRegistrations`
 *      + `buildContractSlotGrants` (zero code-level coupling between agent packages).
 *   2. Verifies `AGENT_CONTRACT_BINDINGS` is injected into BOTH harnesses:
 *        - `duya-coding` gets `slots.coordinator -> duya-coordinator`
 *        - `duya-coordinator` gets `slots.coding_worker -> duya-coding` & `slots.reviewer -> duya-coding`
 *   3. Runs a real 3-level mutual invocation through `duya-kerneld` with a zero-API-key
 *      deterministic UDS Mock Model Provider (`/models/default`):
 *        Level 1: `duya-coding` (root) invokes `spawn_agent({ slot: "coordinator", ... })`
 *                 and calls `wait_agent`.
 *        Level 2: `duya-coordinator` (child) accepts the delegated `user_msg`, uses `LlmPolicy`
 *                 to create a `duya-coding` task, resolves its `coding_worker` contract slot
 *                 from `AGENT_CONTRACT_BINDINGS`, creates an isolated Git Worktree, and spawns
 *                 `duya-coding`.
 *        Level 3: `duya-coding` (grandchild) creates `src/hello.ts` inside its isolated worktree
 *                 and returns a `coding.subagent_result` receipt to `duya-coordinator`.
 *        Unwind:  `duya-coordinator` verifies the worktree file, projects `coordinator/plan.md`
 *                 and `coordinator/status.md`, sends a replay-safe `coding.subagent_result`
 *                 receipt back to `duya-coding` (root), and exits cleanly (`one_shot`).
 *        Finish:  `duya-coding` (root) wakes from `wait_agent` with Coordinator's completed
 *                 receipt and responds to the user.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";
import {
  parsePluginManifest,
  readConsumerBindingPlanFromEnv,
  resolveContractBindings,
} from "../packages/plugin/dist/index.js";
import {
  resolveActiveHarnessRegistrations,
  resolvePluginEntryPath,
} from "../packages/plugin/dist/node/index.js";
import { resolveCodingAgentHarness } from "../agents/coding/dist/registration.js";
import { buildCodingGrants } from "../agents/coding/dist/permissions.js";
import { resolveCoordinatorHarness } from "../agents/coordinator/dist/registration.js";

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

/**
 * Deterministic UDS Mock Model Provider serving `/models/default` for all 3 levels:
 *   - Coordinator LlmPolicy prompts (identified by system prompt containing "Project Coordinator")
 *   - Grandchild `duya-coding` prompts (identified by "Task (hello-mod)")
 *   - Root `duya-coding` prompts (delegates to `slot: "coordinator"`, then waits, then summarizes)
 */
async function startMutualMockModelProvider(socketPath) {
  const seenCalls = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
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

        const args = frame.payload?.args ?? {};
        const system = typeof args.system === "string" ? args.system : "";
        const messages = Array.isArray(args.messages) ? args.messages : [];
        const allText = messages
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
          .join("\n");
        const toolResults = messages.flatMap((m) =>
          Array.isArray(m.content) ? m.content.filter((b) => b && b.type === "tool_result") : [],
        );

        let content;
        let stopReason = "end_turn";

        if (system.includes("Project Coordinator")) {
          // Level 2: duya-coordinator LlmPolicy
          if (seenCalls.includes("grandchild-coding:done")) {
            seenCalls.push("coordinator:summary");
            content = [
              {
                type: "text",
                text: JSON.stringify({
                  actions: [
                    {
                      kind: "reply_user",
                      message: "Coordinator completed hello-mod via coding_worker slot.",
                    },
                  ],
                }),
              },
            ];
          } else {
            seenCalls.push("coordinator:plan");
            content = [
              {
                type: "text",
                text: JSON.stringify({
                  actions: [
                    {
                      kind: "create_tasks",
                      project_id: "mutual-demo",
                      goal: "Build src/hello.ts via coding_worker slot",
                      tasks: [
                        {
                          id: "hello-mod",
                          title: "Create src/hello.ts",
                          prompt: "Create src/hello.ts exporting hello() returning 'hello-mutual'",
                          worker_template: "duya-coding",
                          verify_rules: [
                            {
                              kind: "file_contains",
                              path: "/workspace/src/hello.ts",
                              expected_substring: "hello-mutual",
                            },
                          ],
                        },
                      ],
                    },
                    {
                      kind: "reply_user",
                      message: "Dispatched hello-mod to coding_worker slot.",
                    },
                  ],
                }),
              },
            ];
          }
        } else if (allText.includes("Task (hello-mod)")) {
          // Level 3: grandchild duya-coding worker inside isolated worktree
          if (toolResults.length === 0) {
            seenCalls.push("grandchild-coding:write");
            stopReason = "tool_use";
            content = [
              {
                type: "tool_use",
                id: "tc_grandchild_write",
                name: "write",
                input: {
                  path: "/workspace/src/hello.ts",
                  data: 'export function hello(): string {\n  return "hello-mutual";\n}\n',
                },
              },
            ];
          } else {
            seenCalls.push("grandchild-coding:done");
            content = [
              {
                type: "text",
                text: JSON.stringify({
                  summary: "Created src/hello.ts returning hello-mutual",
                  changed_files: ["src/hello.ts"],
                  verification: ["wrote /workspace/src/hello.ts"],
                  artifacts: ["/workspace/src/hello.ts"],
                  open_questions: [],
                }),
              },
            ];
          }
        } else {
          // Level 1: root duya-coding agent delegating to `slot: "coordinator"`
          if (toolResults.length === 0) {
            seenCalls.push("root-coding:spawn_coordinator");
            stopReason = "tool_use";
            content = [
              {
                type: "tool_use",
                id: "tc_root_spawn_coord",
                name: "spawn_agent",
                input: {
                  slot: "coordinator",
                  prompt: "Implement src/hello.ts exporting hello() returning 'hello-mutual'",
                  mode: "one_shot",
                },
              },
            ];
          } else if (toolResults.length === 1) {
            // Parse child_actor_id and task_id from spawn_agent tool_result
            const raw = toolResults[0].content;
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            const childActorId = parsed.child_actor_id;
            const taskId = parsed.task_id;
            seenCalls.push(`root-coding:wait_coordinator(${childActorId})`);
            stopReason = "tool_use";
            content = [
              {
                type: "tool_use",
                id: "tc_root_wait_coord",
                name: "wait_agent",
                input: {
                  mode: "all",
                  targets: [{ child_actor_id: childActorId, task_id: taskId }],
                },
              },
            ];
          } else {
            seenCalls.push("root-coding:final_reply");
            const waitRaw = toolResults[1].content;
            content = [
              {
                type: "text",
                text: `Mutual invocation succeeded! Coordinator receipt: ${typeof waitRaw === "string" ? waitRaw : JSON.stringify(waitRaw)}`,
              },
            ];
          }
        }

        const response = {
          content,
          stopReason,
          usage: { inputTokens: 40, outputTokens: 20 },
          model: "mock-mutual-v1",
        };
        socket.write(
          `${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: {
              output: response,
              usage: {
                input_tokens: 40,
                output_tokens: 20,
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

  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { server, seenCalls };
}

// =========================================================================
// Step 1: Resolve PR #692 Mutual Contracts (`duya-coding` <-> `duya-coordinator`)
// =========================================================================
const codingPluginDir = path.join(repoRoot, "agents/coding");
const coordinatorPluginDir = path.join(repoRoot, "agents/coordinator");
const codingManifest = parsePluginManifest(
  JSON.parse(fs.readFileSync(path.join(codingPluginDir, "duya-plugin.json"), "utf8")),
);
const coordinatorManifest = parsePluginManifest(
  JSON.parse(fs.readFileSync(path.join(coordinatorPluginDir, "duya-plugin.json"), "utf8")),
);

const plugins = [
  { pluginDir: codingPluginDir, source: "builtin", manifest: codingManifest },
  { pluginDir: coordinatorPluginDir, source: "builtin", manifest: coordinatorManifest },
];
const resolution = resolveContractBindings({
  plugins,
  pinnedPluginIds: [codingManifest.id, coordinatorManifest.id],
  resolveEntryPath: resolvePluginEntryPath,
});
assert.deepEqual(resolution.diagnostics, [], "Expected zero diagnostics for mutual optional peer contracts");

const baseCodingHarness = resolveCodingAgentHarness();
const baseCoordinatorHarness = resolveCoordinatorHarness({
  env: {
    DUYA_COORDINATOR_POLICY: "llm",
    DUYA_MODEL_PROFILE: "default",
  },
});

const activeHarnesses = resolveActiveHarnessRegistrations({
  plugins,
  resolution,
  baseRegistrations: {
    [codingManifest.id]: baseCodingHarness,
    [coordinatorManifest.id]: baseCoordinatorHarness,
  },
});
const codingHarness = activeHarnesses.find((h) => h.name === "duya-coding");
const coordinatorHarness = activeHarnesses.find((h) => h.name === "duya-coordinator");
assert.ok(codingHarness, "duya-coding harness must be resolved");
assert.ok(coordinatorHarness, "duya-coordinator harness must be resolved");

const codingPlan = readConsumerBindingPlanFromEnv(codingHarness.spec.env);
const coordinatorPlan = readConsumerBindingPlanFromEnv(coordinatorHarness.spec.env);
assert.equal(codingPlan?.slots.coordinator?.harnessName, "duya-coordinator");
assert.equal(coordinatorPlan?.slots.coding_worker?.harnessName, "duya-coding");
assert.equal(coordinatorPlan?.slots.reviewer?.harnessName, "duya-coding");

log(
  "CONTRACTS",
  `Resolved mutual slots: coding.coordinator=${codingPlan.slots.coordinator.harnessName}, coordinator.coding_worker=${coordinatorPlan.slots.coding_worker.harnessName}`,
);

// =========================================================================
// Step 2: Prepare temp Git workspace + Kernel + Mock Model Provider
// =========================================================================
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mutual-demo-"));
const dataDir = path.join(tmpRoot, "kernel-data");
const workspaceDir = path.join(tmpRoot, "workspace");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
fs.writeFileSync(path.join(workspaceDir, "README.md"), "# Mutual Demo Repo\n", "utf8");
execFileSync("git", ["init", "-q"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.email", "demo@duya.local"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.name", "Duya Demo"], { cwd: workspaceDir });
execFileSync("git", ["add", "."], { cwd: workspaceDir });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workspaceDir });

const socketPath = path.join(tmpRoot, "kernel.sock");
const modelSocketPath = path.join(tmpRoot, "mock-model.sock");
const { server: mockModelServer, seenCalls } = await startMutualMockModelProvider(modelSocketPath);

const kernelProc = spawn(
  kernelBin,
  ["serve", "--data-dir", dataDir, "--socket", socketPath, "--sandbox", "disabled", "--durability", "normal"],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let kernelStderr = "";
kernelProc.stderr.on("data", (d) => {
  kernelStderr += d.toString("utf8");
});

let client;
try {
  await waitForFile(socketPath, 8000);
  client = await connectClient(socketPath);
  log("KERNEL", `Connected to duya-kerneld at ${socketPath}`);

  await client.resources.registerProvider({
    prefix: "/models/",
    endpoint: { type: "unix_socket", path: modelSocketPath },
    descriptors: [
      {
        resource: "/models/default",
        action: "complete",
        description: "Demo model provider for mutual invocation",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });
  for (const h of activeHarnesses) {
    await client.harnesses.register(
      h.name,
      h.spec,
      h.contractSlots ? { contractSlots: h.contractSlots } : undefined,
    );
  }
  log("KERNEL", `Registered harnesses: [${activeHarnesses.map((h) => h.name).join(", ")}]`);

  // Step 3: Spawn root `duya-coding` with PR #692 contract-derived grants
  const rootGrants = buildCodingGrants("auto-approve", {
    contractPlan: resolution.plan,
    consumerPluginId: codingManifest.id,
  });
  const spawnGrant = rootGrants.find((g) => g.resource_pattern === "/actors" && g.actions.includes("spawn"));
  assert.deepEqual(spawnGrant?.constraints.allowed_harnesses, ["duya-coding", "duya-coordinator"]);

  const rootActor = await client.actors.spawn({
    harness_spec: { type: "template", name: "duya-coding" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: rootGrants,
    budget: {
      max_input_tokens: null,
      max_output_tokens: null,
      max_cost_micros_usd: null,
      max_invocations: null,
      max_read_bytes: null,
      max_spawn_depth: 4,
    },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: {
      protocol: "duya.coding/v1",
      role: "root-coding",
    },
    correlation_id: "mutual-root",
    idempotency_key: "spawn:mutual-root",
  });
  log("ROOT", `Spawned root duya-coding actor=${rootActor.actor_id}`);

  // Watch all events (root + coordinator child + coding grandchild)
  const observedEvents = [];
  let spawnedWorktreePath = null;
  let trustedSlotsSeen = [];
  let crashCount = 0;
  let resolveRootDone;
  const rootDonePromise = new Promise((resolve) => {
    resolveRootDone = resolve;
  });

  const watch = await client.journal.watch(
    { actor_id: rootActor.actor_id, from_seq: 0, include_children: true },
    {
      onEvent: (event) => {
        observedEvents.push(event);
        if (event.event_type === "ACTOR_CRASH_BACKOFF") {
          crashCount += 1;
          log("CRASH", `${event.actor_id} ${JSON.stringify(event.payload)}`);
        } else if (event.event_type === "coordinator.started") {
          if (Array.isArray(event.payload?.trusted_contract_slots)) {
            trustedSlotsSeen = event.payload.trusted_contract_slots;
          }
          log(
            "COORDINATOR",
            `Started child coordinator=${event.actor_id} trusted_slots=${JSON.stringify(event.payload?.trusted_contract_slots)} env_slots=${JSON.stringify(event.payload?.contract_slots)}`,
          );
        } else if (event.event_type === "coordinator.task.spawned") {
          if (typeof event.payload?.worktree_path === "string") {
            spawnedWorktreePath = event.payload.worktree_path;
          }
          log("COORDINATOR", `Spawned grandchild coding worker=${event.payload?.child_actor_id} worktree=${event.payload?.worktree_path}`);
        } else if (event.event_type === "coordinator.task.verified") {
          log("COORDINATOR", `Verified task=${event.payload?.task_id} ok=${event.payload?.ok} status=${event.payload?.next_status}`);
        } else if (
          event.actor_id === rootActor.actor_id &&
          seenCalls.includes("root-coding:final_reply") &&
          event.event_type === "CHECKPOINT_COMMITTED"
        ) {
          resolveRootDone(event);
        }
      },
    },
  );

  // Send initial user message to root `duya-coding`
  await client.channels.send({
    actor_id: rootActor.actor_id,
    idempotency_key: "msg:mutual-1",
    priority: "normal",
    correlation_id: "mutual-turn-1",
    payload: {
      kind: "user_msg",
      content: [{ type: "text", text: "Delegate building src/hello.ts to the coordinator slot." }],
    },
  });

  const timeout = setTimeout(() => {
    throw new Error(
      `Timed out waiting for mutual invocation completion. Seen model calls: [${seenCalls.join(", ")}], events: [${observedEvents.map((e) => `${e.actor_id}:${e.event_type}`).join(", ")}]`,
    );
  }, 45_000);

  await rootDonePromise;
  clearTimeout(timeout);
  await watch.unwatch();

  // =========================================================================
  // Step 4: Verify all 3 levels succeeded with zero crashes!
  // =========================================================================
  log("VERIFY", `Model call trace: [${seenCalls.join(" -> ")}]`);
  assert.equal(crashCount, 0, "Expected zero ACTOR_CRASH_BACKOFF events across all 3 levels");
  assert.deepEqual(trustedSlotsSeen, ["coding_worker", "reviewer"], "Coordinator must receive Kernel-trusted contract_slots on bootstrap");
  assert.ok(seenCalls.includes("root-coding:spawn_coordinator"), "Root coding must spawn coordinator");
  assert.ok(seenCalls.some((c) => c.startsWith("root-coding:wait_coordinator")), "Root coding must wait for coordinator");
  assert.ok(seenCalls.includes("coordinator:plan"), "Coordinator must plan via LlmPolicy");
  assert.ok(seenCalls.includes("grandchild-coding:write"), "Grandchild coding must edit worktree");
  assert.ok(seenCalls.includes("grandchild-coding:done"), "Grandchild coding must return receipt");
  assert.ok(seenCalls.includes("coordinator:summary"), "Coordinator must summarize verified task");
  assert.ok(seenCalls.includes("root-coding:final_reply"), "Root coding must complete after receiving coordinator receipt");

  // Verify Coordinator projected plan.md & status.md
  const planMd = fs.readFileSync(path.join(workspaceDir, "coordinator/plan.md"), "utf8");
  const statusMd = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  assert.ok(planMd.includes("hello-mod"), "coordinator/plan.md must contain hello-mod");
  assert.ok(planMd.includes("`done`"), "coordinator/plan.md must show hello-mod as done");
  assert.ok(statusMd.includes("src/hello.ts"), "coordinator/status.md must include src/hello.ts diff summary");

  // Verify grandchild coding wrote src/hello.ts inside its isolated worktree
  assert.ok(spawnedWorktreePath, "Expected coordinator.task.spawned to report worktree_path");
  const relWorktree = spawnedWorktreePath.replace(/^\/workspace\//, "");
  const wtHello = path.join(workspaceDir, relWorktree, "src/hello.ts");
  assert.ok(fs.existsSync(wtHello), `Expected isolated worktree file at ${wtHello}`);
  assert.ok(fs.readFileSync(wtHello, "utf8").includes("hello-mutual"));

  // Verify root duya-coding's final assistant turn mentions completion
  const { entries } = await client.actors.entries({ actor_id: rootActor.actor_id, limit: 100 });
  const assistantTurns = entries.filter((e) => e.kind === "conversation.assistant_turn");
  const lastTurnText = JSON.stringify(assistantTurns[assistantTurns.length - 1]?.data ?? {});
  assert.ok(lastTurnText.includes("Mutual invocation succeeded!"), "Root coding must produce final reply");
  assert.ok(lastTurnText.includes("completed"), "Root coding must receive completed status from coordinator");

  log("PASS", "3-level mutual invocation (duya-coding -> duya-coordinator -> duya-coding) PASSED!");
} finally {
  if (client) client.close();
  mockModelServer.close();
  kernelProc.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 200));
  if (kernelStderr.trim() && process.env.DEBUG_KERNEL) {
    process.stderr.write(kernelStderr);
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
