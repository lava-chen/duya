import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary, type LocalHostHandle } from "@duya/client/host";
import { resolveCliDistribution } from "./distribution.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HARNESS_SDK_URL = pathToFileURL(
  path.join(REPO_ROOT, "sdk/typescript/packages/harness-sdk/index.mjs"),
).href;

const kerneldExists = fs.existsSync(resolveKerneldBinary());
const cliPath = path.join(REPO_ROOT, "apps/cli/dist/index.js");
const cliExists = fs.existsSync(cliPath);
const mustRun = process.env.DUYA_REQUIRE_COORDINATOR_E2E === "1";
if (mustRun && (!kerneldExists || !cliExists)) {
  throw new Error("Coordinator E2E requires freshly built duya-kerneld and CLI binaries");
}
const execCli = promisify(execFile);

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function writeMinimalCoordinatorPlugin(dataDir: string): void {
  const pluginDir = path.join(dataDir, "plugins", "coordinator");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "duya-plugin.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture:coordinator",
      version: "0.1.0",
      agent: {
        name: "coordinator",
        harnessName: "fixture-coordinator",
        version: "0.1.0",
        trustTier: "in-process-trusted",
        entrypoint: { program: "node", args: ["./coordinator.mjs"] },
        protocol: { id: "fixture.coordinator/v1" },
        requires: {
          models: ["*"],
          resources: [
            { resource: "/fs", actions: ["stat", "read", "readdir", "write"] },
          ],
        },
      },
      contracts: {
        consumes: [
          {
            slot: "coding",
            capability: "duya.harness.worker/v1",
            optional: false,
            authority: {
              readOnlyWorkspace: true,
              maxSpawnDepth: 2,
              maxGrants: [
                { resource: "/models/*", actions: ["*"] },
                { resource: "/fs", actions: ["stat", "read", "readdir"] },
              ],
            },
          },
        ],
      },
    }),
  );

  // Minimal third-party Coordinator built solely on `@duya-ai/harness-sdk` — zero
  // imports from `@duya/agent-coding` or `@duya/plugin` and zero env parsing.
  const coordinatorSource = `
import crypto from "node:crypto";
import { connectHarness } from ${JSON.stringify(HARNESS_SDK_URL)};

const EMPTY_CONSTRAINTS = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

const SUPERVISION = {
  on_parent_terminate: "cascade_kill",
  on_parent_cancel: "propagate_cancel",
  on_child_failure: "notify_parent",
};

async function runCodingTool(kernel, taskId, task) {
  return kernel.actors.delegate("coding", {
    initialMessage: {
      kind: "user_msg",
      content: [{ type: "text", text: task }],
      delegation: { task_id: taskId, mode: "one_shot" },
    },
    idempotencyKey: "delegate:" + taskId,
  });
}

async function readChildReceipt(kernel, childActorId, taskId) {
  const { entries } = await kernel.actors.entries({ actor_id: childActorId, limit: 100 });
  const entry = [...entries].reverse().find(
    (item) => item.kind === "coding.subagent_result" && item.data?.task_id === taskId,
  );
  return entry?.data ?? null;
}

async function probe(fn) {
  try {
    await fn();
    return { ok: true, code: null, message: null };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main() {
  const kernel = await connectHarness();
  const boot = await kernel.bootstrap();
  let cpSeq = boot.checkpoint?.cp_seq ?? 0;
  let headEntryId = boot.checkpoint?.head_entry_id ?? null;
  let state = boot.checkpoint?.control_state && typeof boot.checkpoint.control_state === "object"
    ? { ...boot.checkpoint.control_state }
    : {};

  function draftEntry(kind, data) {
    const entry_id = "e_" + crypto.randomUUID();
    const draft = { entry_id, parent_id: headEntryId, kind, data };
    headEntryId = entry_id;
    return draft;
  }

  // Resume pending coding delegation across park/wake leases.
  if (state.pendingChildId && state.pendingTaskId) {
    const receipt = await readChildReceipt(kernel, state.pendingChildId, state.pendingTaskId);
    if (receipt) {
      const msg = await kernel.receive({ timeoutMs: 200 });
      const ackedSeqs = msg ? [msg.seq] : [];
      const entry = draftEntry("coordinator.result", {
        slot: "coding",
        childActorId: state.pendingChildId,
        capability: state.pendingCapability,
        harnessTemplate: state.pendingHarnessTemplate,
        receipt,
      });
      const committed = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: { ...state, pendingChildId: null, pendingTaskId: null },
        appendEntries: [entry],
        headEntryId,
        ackedSeqs,
      });
      cpSeq = committed.cp_seq;
      state = { ...state, pendingChildId: null, pendingTaskId: null };
    }
  }

  while (true) {
    const msg = await kernel.receive({ timeoutMs: 1_500 });
    if (!msg) {
      const parked = await kernel.park({
        expectedCheckpointSeq: cpSeq,
        controlState: state,
        headEntryId,
        reason: "idle",
      });
      if (parked.parked) break;
      cpSeq = parked.cp_seq;
      continue;
    }

    const payload = msg.payload ?? {};
    if (payload.kind === "coding.subagent_result" || payload.kind === "child_exited") {
      const childId = state.pendingChildId ?? payload.child_actor_id ?? null;
      const taskId = state.pendingTaskId ?? payload.result?.task_id ?? null;
      const receipt = childId && taskId ? await readChildReceipt(kernel, childId, taskId) : null;
      const appendEntries = receipt
        ? [draftEntry("coordinator.result", {
            slot: "coding",
            childActorId: childId,
            capability: state.pendingCapability,
            harnessTemplate: state.pendingHarnessTemplate,
            receipt,
          })]
        : [];
      const committed = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: receipt ? { ...state, pendingChildId: null, pendingTaskId: null } : state,
        appendEntries,
        headEntryId,
        ackedSeqs: [msg.seq],
      });
      cpSeq = committed.cp_seq;
      if (receipt) state = { ...state, pendingChildId: null, pendingTaskId: null };
      continue;
    }

    if (payload.kind === "delegate_task") {
      const taskId = String(payload.task_id ?? "task_1");
      const task = String(payload.task ?? "");
      const trustedBinding = kernel.contracts.get("coding");
      const delegated = await runCodingTool(kernel, taskId, task);
      const nextState = {
        ...state,
        trustedSlotTemplate: trustedBinding?.harness_template ?? null,
        pendingChildId: delegated.child_actor_id,
        pendingTaskId: taskId,
        pendingCapability: delegated.capability,
        pendingHarnessTemplate: delegated.harness_template,
      };
      const waitReply = await kernel.actors.wait({
        childActorIds: [delegated.child_actor_id],
        mode: "all",
        correlationId: taskId,
        messageCorrelations: { [delegated.child_actor_id]: taskId },
        park: {
          expectedCheckpointSeq: cpSeq,
          controlState: nextState,
          headEntryId,
          ackedSeqs: [msg.seq],
          reason: "waiting_for_coding",
        },
      });
      cpSeq = waitReply.cp_seq;
      state = nextState;
      if (waitReply.status === "parked") break;
      if (waitReply.status === "ready") {
        const receipt = await readChildReceipt(kernel, delegated.child_actor_id, taskId);
        if (receipt) {
          const entry = draftEntry("coordinator.result", {
            slot: "coding",
            childActorId: delegated.child_actor_id,
            capability: delegated.capability,
            harnessTemplate: delegated.harness_template,
            receipt,
          });
          const committed = await kernel.commit({
            expectedCheckpointSeq: cpSeq,
            controlState: { ...state, pendingChildId: null, pendingTaskId: null },
            appendEntries: [entry],
            headEntryId,
          });
          cpSeq = committed.cp_seq;
          state = { ...state, pendingChildId: null, pendingTaskId: null };
        }
      }
      continue;
    }

    if (payload.kind === "security_probe") {
      const workspaceRoot = boot.workspace?.roots?.[0]?.path ?? "/workspace";
      const report = {
        directSpawnBypass: await probe(() =>
          kernel.actors.spawn({
            harness_template: "duya-coding",
            mounts: [],
            grants: [],
            budget: null,
            supervision: SUPERVISION,
            metadata: {},
            initial_message: null,
            idempotency_key: "probe-bypass",
          }),
        ),
        grantCeilingEscalation: await probe(() =>
          kernel.actors.delegate("coding", {
            grants: [{
              resource_pattern: "/fs",
              actions: ["write"],
              policy: "allow",
              constraints: EMPTY_CONSTRAINTS,
              expires_at_ms: null,
            }],
            idempotencyKey: "probe-grants",
          }),
        ),
        workspaceCeilingEscalation: await probe(() =>
          kernel.actors.delegate("coding", {
            mounts: [{
              from_parent_path: workspaceRoot,
              virtual_path: workspaceRoot,
              mode: "read_write",
            }],
            idempotencyKey: "probe-rw",
          }),
        ),
        depthCeilingEscalation: await probe(() =>
          kernel.actors.delegate("coding", {
            budget: {
              max_input_tokens: null,
              max_output_tokens: null,
              max_cost_micros_usd: null,
              max_invocations: null,
              max_read_bytes: null,
              max_spawn_depth: 5,
            },
            idempotencyKey: "probe-depth",
          }),
        ),
      };
      const entry = draftEntry("coordinator.security_report", report);
      const committed = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state,
        appendEntries: [entry],
        headEntryId,
        ackedSeqs: [msg.seq],
      });
      cpSeq = committed.cp_seq;
      continue;
    }

    const committed = await kernel.commit({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      headEntryId,
      ackedSeqs: [msg.seq],
    });
    cpSeq = committed.cp_seq;
  }

  await kernel.close();
}

main().catch((err) => {
  process.stderr.write("fixture-coordinator fatal: " + (err instanceof Error ? err.stack ?? err.message : String(err)) + "\\n");
  process.exit(1);
});
`;

  fs.writeFileSync(path.join(pluginDir, "coordinator.mjs"), coordinatorSource);
}

describe.skipIf(!kerneldExists || !cliExists)("Coordinator -> Coding cross-process contract delegation E2E", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dataDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let host: LocalHostHandle | undefined;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-contract-e2e-"));
    workspaceDir = path.join(tmpDir, "workspace");
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "README.md"),
      "Duya runtime contract delegation verified\n",
    );
    writeMinimalCoordinatorPlugin(dataDir);
    fs.writeFileSync(path.join(dataDir, "plugins.json"), JSON.stringify({ trusted: ["fixture:coordinator"] }));

    mockServer = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> | null }>;
      };
      const toolMessages = body.messages.filter((m) => m.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });

      if (toolMessages.length === 0) {
        const readPath = path.join(workspaceDir, "README.md");
        const sse = [
          `data: ${JSON.stringify({
            id: "cmpl_1",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: "call_read_1",
                  type: "function",
                  function: { name: "read", arguments: JSON.stringify({ path: readPath }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "cmpl_1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        res.end(sse);
        return;
      }

      const toolText = typeof toolMessages[0]?.content === "string"
        ? toolMessages[0].content
        : JSON.stringify(toolMessages[0]?.content ?? "");
      const summary = toolText.includes("Duya runtime contract delegation verified")
        ? "Verified README: Duya runtime contract delegation verified"
        : `Unexpected file content: ${toolText}`;
      const payload = JSON.stringify({
        summary,
        changed_files: [],
        verification: ["read README.md"],
        artifacts: [],
        open_questions: [],
      });
      const sse = [
        `data: ${JSON.stringify({
          id: "cmpl_2",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: payload }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "cmpl_2",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 16, total_tokens: 28 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      res.end(sse);
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock model server");
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await host?.dispose();
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it(
    "delegates from a minimal Coordinator to a real Coding Actor and enforces Kernel slot ceilings and anti-bypass",
    async () => {
      const dist = await resolveCliDistribution("auto-approve", { dataDir });
      expect(dist.contractResolution.diagnostics).toEqual([]);
      expect(dist.harnesses.map((h) => h.name)).toEqual([
        "duya-coding",
        "duya-coordinator",
        "fixture-coordinator",
        "duya-coordinator-worker",
        "duya-cli-worker",
      ]);
      const coordGrants = dist.harnessGrants["fixture-coordinator"];
      expect(coordGrants).toBeDefined();

      const profile = {
        id: "default", protocol: "openai" as const,
        upstreamModel: "gpt-4o", baseUrl: mockBaseUrl, apiKey: "test-key",
      };
      fs.writeFileSync(path.join(dataDir, "models.json"), JSON.stringify({ profiles: [profile] }));
      host = await ensureLocalHost({
        dataDir,
        ephemeral: true,
        sandbox: "enforce",
        harnesses: dist.harnesses,
        defaultHarnessName: dist.defaultHarnessName,
        profiles: [profile],
      });

      const cliOpts = { env: { ...process.env, DUYA_DATA_DIR: dataDir }, timeout: 15_000 };
      await expect(execCli(process.execPath, [cliPath, "session", "new", "--harness", "not-registered"], cliOpts))
        .rejects.toThrow(/is not active/);
      const { stdout } = await execCli(process.execPath, [
        cliPath, "session", "new", "--harness", "fixture-coordinator",
        "--profile", "workspace", "--cwd", workspaceDir, "--permissions", "auto-approve",
      ], cliOpts);
      const coordinatorId = stdout.trim();
      const { actor: coordinator } = await host.client.actors.get(coordinatorId);
      expect(coordinator.harness_spec).toEqual({ type: "template", name: "fixture-coordinator" });
      expect(coordinator.metadata).toMatchObject({ protocol: "fixture.coordinator/v1" });

      // 1. Real delegation: Coordinator -> Coding Actor via `kernel.actors.delegate("coding", ...)`.
      await host.client.channels.send({
        actor_id: coordinatorId,
        payload: {
          kind: "delegate_task",
          task_id: "task_readme_1",
          task: "Read README.md in the workspace and summarize it as JSON.",
        },
        priority: "normal",
        idempotency_key: "msg-delegate-1",
      });

      const resultEntry = await waitFor(async () => {
        const { entries } = await host!.client.actors.entries({ actor_id: coordinatorId, limit: 50 });
        return entries.find((e) => e.kind === "coordinator.result");
      }, "coordinator.result entry", 15_000);

      const resultData = resultEntry.data as {
        slot: string;
        childActorId: string;
        capability: string;
        harnessTemplate: string;
        receipt: { task_id: string; status: string; summary: string };
      };
      expect(resultData.slot).toBe("coding");
      expect(resultData.harnessTemplate).toBe("duya-coding");
      expect(resultData.capability).toBe("duya.harness.worker/v1");
      expect(resultData.receipt).toMatchObject({
        task_id: "task_readme_1",
        status: "completed",
        summary: "Verified README: Duya runtime contract delegation verified",
      });

      // Verify the spawned real Coding child actor received Kernel-attenuated read-only workspace and maxGrants.
      const { actor: childActor } = await host.client.actors.get(resultData.childActorId);
      expect(childActor.parent_actor_id).toBe(coordinatorId);
      expect(childActor.harness_spec).toEqual({ type: "template", name: "duya-coding" });
      expect(childActor.environment?.workspace.roots.every((r) => r.mode === "read_only")).toBe(true);
      expect(childActor.budget.max_spawn_depth).toBe(2);
      const { grants: childGrants } = await host.client.resources.grants(resultData.childActorId);
      expect(childGrants.some((g) => g.resource_pattern === "/fs" && g.actions.includes("write"))).toBe(false);
      expect(childGrants.some((g) => g.resource_pattern === "/process")).toBe(false);

      // 2. Kernel security enforcement: anti-bypass & slot authority ceilings.
      await host.client.channels.send({
        actor_id: coordinatorId,
        payload: { kind: "security_probe" },
        priority: "normal",
        idempotency_key: "msg-security-probe-1",
      });

      const reportEntry = await waitFor(async () => {
        const { entries } = await host!.client.actors.entries({ actor_id: coordinatorId, limit: 50 });
        return entries.find((e) => e.kind === "coordinator.security_report");
      }, "coordinator.security_report entry", 15_000);

      const report = reportEntry.data as Record<string, { ok: boolean; code: string | null; message: string | null }>;
      expect(report.directSpawnBypass).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });
      expect(report.grantCeilingEscalation).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });
      expect(report.workspaceCeilingEscalation).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });
      expect(report.depthCeilingEscalation).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });
    },
    35_000,
  );
});
