import { describe, expect, it } from "vitest";
import type { CapabilityGrant, ChannelMessage } from "@duya-ai/protocol";
import { createProjectControlState, markTaskSpawning, attachChildActorId } from "./state.js";
import { sha256Hex } from "./protocol.js";
import { renderStatusMarkdown } from "./projection.js";
import { runVerificationGate } from "./verify.js";
import {
  CodingAgentWorkerAdapter,
  EMPTY_GRANT_CONSTRAINTS,
  normalizeWorkerReceiptMessage,
} from "./workers/adapter.js";
import {
  buildIsolatedChildMounts,
  sanitizeWorktreeSlug,
  worktreeVirtualPath,
} from "./worktree.js";

describe("Worktree path helpers & ChildMountSpec containment", () => {
  it("sanitizes task IDs without collisions and keeps mounts strictly inside /workspace", () => {
    const slugA = sanitizeWorktreeSlug("feat/auth:login", 1);
    const slugB = sanitizeWorktreeSlug("feat_auth-login", 1);
    expect(slugA).not.toBe(slugB);
    expect(slugA).toMatch(/^feat-auth-login-[0-9a-f]{8}-a1$/);

    const wtPath = worktreeVirtualPath("task-1", 2);
    expect(wtPath).toMatch(/^\/workspace\/\.duya\/worktrees\/task-1-[0-9a-f]{8}-a2$/);

    const mounts = buildIsolatedChildMounts(wtPath);
    expect(mounts).toEqual([
      { virtual_path: "/workspace", from_parent_path: wtPath, mode: "read_write" },
      { virtual_path: "/memory", from_parent_path: "/workspace/coordinator/memory", mode: "read_only" },
    ]);

    expect(() => buildIsolatedChildMounts("/etc/passwd")).toThrow(/must stay inside \/workspace/);
  });

  it("verifies worktree files by mapping /workspace/* rule paths onto task.worktree_path", async () => {
    const wtPath = worktreeVirtualPath("edit-a", 1);
    const expected = "export const alpha = 1;\n";
    const files = new Map<string, string>([[`${wtPath}/src/alpha.ts`, expected]]);
    const mockFs = {
      stat: async (p: string) => ({
        exists: files.has(p),
        kind: files.has(p) ? ("file" as const) : null,
        size: files.get(p)?.length ?? null,
        mtimeMs: null,
        etag: null,
      }),
      readText: async (p: string) => files.get(p) ?? null,
    };

    let state = createProjectControlState("p1", "Parallel edit", [
      {
        id: "edit-a",
        title: "Edit alpha",
        worker_template: "duya-coding",
        verify_rules: [
          { kind: "file_sha256", path: "/workspace/src/alpha.ts", expected_sha256: sha256Hex(expected) },
          { kind: "file_contains", path: "/workspace/src/alpha.ts", expected_substring: "alpha = 1" },
        ],
      },
    ]);
    state = markTaskSpawning(state, "edit-a", {}, wtPath);

    const res = await runVerificationGate(mockFs, state.tasks["edit-a"], ["/workspace/src/alpha.ts"]);
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
  });
});

describe("CodingAgentWorkerAdapter", () => {
  it("constructs duya-coding delegated initial_message, attenuated model/fs/send grants, and isolated mounts", () => {
    const adapter = new CodingAgentWorkerAdapter();
    expect(adapter.requiresWorktree).toBe(true);

    const state = createProjectControlState("proj-coding", "Parallel features", [
      {
        id: "feat-a",
        title: "Implement feature A",
        prompt: "Create src/a.ts exporting a = 1",
        worker_template: "duya-coding",
        allow_process: true,
      },
    ]);

    const parentGrants: CapabilityGrant[] = [
      {
        grant_id: "g1",
        actor_id: "act_coord",
        resource_pattern: "/models/default",
        actions: ["complete"],
        policy: "allow",
        constraints: EMPTY_GRANT_CONSTRAINTS,
        expires_at_ms: null,
        revoked_at_ms: null,
        created_at_ms: 1,
      },
    ];

    const wtPath = worktreeVirtualPath("feat-a", 1);
    const req = adapter.buildSpawnRequest({
      coordinatorActorId: "act_coord",
      projectId: "proj-coding",
      task: state.tasks["feat-a"],
      worktreePath: wtPath,
      parentGrants,
    });

    expect(req.harness_template).toBe("duya-coding");
    expect(req.idempotency_key).toBe("spawn:proj-coding:feat-a:a1");
    expect(req.mounts).toEqual([
      { virtual_path: "/workspace", from_parent_path: wtPath, mode: "read_write" },
      { virtual_path: "/memory", from_parent_path: "/workspace/coordinator/memory", mode: "read_only" },
    ]);

    const grantResources = req.grants.map((g) => g.resource_pattern);
    expect(grantResources).toContain("/fs");
    expect(grantResources).toContain("/actors/act_coord");
    expect(grantResources).toContain("/models/default");
    expect(grantResources).toContain("/process");

    const init = req.initial_message as Record<string, unknown>;
    expect(init.kind).toBe("user_msg");
    expect(init.delegation).toEqual({ task_id: "task:feat-a:a1", mode: "one_shot" });
    const text = ((init.content as Array<{ text: string }>)[0]).text;
    expect(text).toContain("/memory/context.md");
    expect(text).toContain("Create src/a.ts exporting a = 1");

    // When a ConsumerBindingPlan binds `coding_worker` to a custom provider with readOnlyWorkspace,
    // the adapter honors both the bound harnessName and authority ceiling.
    const slotReq = adapter.buildSpawnRequest({
      coordinatorActorId: "act_coord",
      projectId: "proj-coding",
      task: state.tasks["feat-a"],
      worktreePath: wtPath,
      parentGrants,
      contractPlan: {
        schemaVersion: 1,
        consumerPluginId: "builtin:duya-coordinator",
        harnessName: "duya-coordinator",
        slots: {
          coding_worker: {
            slot: "coding_worker",
            capability: "duya.harness.worker/v1",
            resolvedCapability: "duya.harness.worker/v1",
            kind: "harness",
            providerPluginId: "fixture:alt-worker",
            providerVersion: "1.0.0",
            harnessName: "alt-worker",
            optional: true,
            authority: { readOnlyWorkspace: true },
            source: "slot_binding",
          },
        },
      },
    });
    expect(slotReq.harness_template).toBe("alt-worker");
    expect(slotReq.slot).toBeUndefined();
    expect(slotReq.mounts[0]).toEqual({
      virtual_path: "/workspace",
      from_parent_path: wtPath,
      mode: "read_only",
    });

    // When PR #693 Kernel-trusted contract_slots are provided, they take precedence over env
    // and stamp `slot: "coding_worker"` on the spawn request for Kernel enforcement.
    const trustedReq = adapter.buildSpawnRequest({
      coordinatorActorId: "act_coord",
      projectId: "proj-coding",
      task: state.tasks["feat-a"],
      worktreePath: wtPath,
      parentGrants,
      trustedContractSlots: {
        coding_worker: {
          slot: "coding_worker",
          capability: "duya.harness.worker/v1",
          resolved_capability: "duya.harness.worker/v1",
          kind: "harness",
          provider_plugin_id: "builtin:duya-coding",
          harness_template: "duya-coding",
          optional: true,
          authority: { read_only_workspace: false, max_spawn_depth: 3 },
        },
      },
    });
    expect(trustedReq.harness_template).toBe("duya-coding");
    expect(trustedReq.slot).toBe("coding_worker");
  });

  it("normalizes coding.subagent_result into fenced task.result and renders diff summary in status.md", () => {
    let state = createProjectControlState("proj-coding", "Parallel features", [
      { id: "feat-a", title: "Feature A", worker_template: "duya-coding" },
    ]);
    state = markTaskSpawning(state, "feat-a", {}, "/workspace/.duya/worktrees/feat-a-12345678-a1");
    state = attachChildActorId(state, "feat-a", "act_child_coding");

    const msg: ChannelMessage = {
      actor_id: "act_coord",
      seq: 5,
      idempotency_key: "subagent-result:task:feat-a:a1",
      priority: "normal",
      sender: { kind: "actor", id: "act_child_coding" },
      correlation_id: "task:feat-a:a1",
      causation_ref: null,
      stage: "admitted",
      created_at_ms: 10,
      payload: {
        kind: "coding.subagent_result",
        result: {
          task_id: "task:feat-a:a1",
          status: "completed",
          summary: "Added src/a.ts",
          changed_files: ["src/a.ts"],
          verification: ["checked"],
          artifacts: [],
          open_questions: [],
        },
      },
    };

    const receipt = normalizeWorkerReceiptMessage(msg, state);
    expect(receipt).not.toBeNull();
    expect(receipt?.task_id).toBe("feat-a");
    expect(receipt?.attempt).toBe(1);
    expect(receipt?.status).toBe("completed");
    expect(receipt?.modified_paths).toEqual(["/workspace/src/a.ts"]);

    state.tasks["feat-a"].diff_summary = {
      worktree_path: "/workspace/.duya/worktrees/feat-a-12345678-a1",
      changed_files: ["src/a.ts"],
      diff_stat: "src/a.ts | 1 +",
      diff_summary: "+export const a = 1;",
    };
    const md = renderStatusMarkdown(state);
    expect(md).toContain("Worktree Diff Summaries (Pending Human Review)");
    expect(md).toContain("src/a.ts");
    expect(md).toContain("+export const a = 1;");
  });
});
