import { describe, expect, it, vi } from "vitest";
import type { BootstrapReply, CapabilityGrant, ChannelMessage, ResourceDescriptor } from "@duya-ai/protocol";
import type { HarnessConnection, ResourceDiscoveryClient } from "@duya-ai/harness-sdk";
import { MCP_BINDING_ARG, MCP_BINDING_SCHEMA_KEY } from "@duya/mcp/helpers";
import { createCodingAgentDefinition } from "./index.js";
import { createMcpExtension } from "./kits/mcp.js";
import { invokeModel } from "./kits/model.js";
import { createCodingActor } from "./loop/actor.js";
import { runHarnessShell } from "./runtime/shell.js";
import { searchWorkspace } from "./tools/grep.js";
import { createWorkspaceScan, walkWorkspaceFiles } from "./tools/workspace-walk.js";
import { getReasoningEffort, getSessionModelProfile } from "../presentation/commands.js";
import type { ToolInvokeContext } from "./extensions/types.js";

describe("Phase 3 cold-start & waterfall optimizations", () => {
  it("defers initial MCP discovery when deferInitialDiscovery is true and caches compiled validators", async () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { id: { type: "string", pattern: "^ITEM-[0-9]+$" } },
      required: ["id"],
      additionalProperties: false,
      [MCP_BINDING_SCHEMA_KEY]: "a".repeat(64),
    };
    const descriptor: ResourceDescriptor = {
      resource: "/ext/mcp/tracker/tools/get",
      action: "call",
      description: "Get item",
      args_schema: schema,
      result_schema: null,
      side_effect: false,
      fast_path: false,
    };
    const list = vi.fn(async () => [descriptor]);
    const invoke = vi.fn(async () => ({ call_id: "c1", output: { content: [{ type: "text", text: "ok" }] } }));
    const grant: CapabilityGrant = {
      grant_id: "g1", actor_id: "a", resource_pattern: "/ext/mcp/*", actions: ["call"], policy: "allow",
      constraints: {
        path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
        allowed_harnesses: null, allowed_secrets: null, max_timeout_ms: null, max_bytes: null, extra: null,
      },
      created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
    };
    const ctx = {
      kernel: { invoke, actors: { capabilities: async () => [grant] } },
      idempotencyKey: "k1",
    } as unknown as ToolInvokeContext;

    const ext = await createMcpExtension({ list } as ResourceDiscoveryClient, {
      disclosure: "hybrid",
      deferInitialDiscovery: true,
    });
    expect(list).not.toHaveBeenCalled();

    await ext.refresh([grant]);
    expect(list).toHaveBeenCalledOnce();
    const searchRes = await ext.tools![0]!.execute({ namespace: "tracker" }, ctx);
    expect(searchRes).toMatchObject({ kind: "done", ok: true });
    const toolRef = (searchRes as { output: { matched: Array<{ tool_ref: string }> } }).output.matched[0]!.tool_ref;

    const call1 = await ext.tools![1]!.execute({ tool_ref: toolRef, arguments: { id: "ITEM-1" } }, ctx);
    const call2 = await ext.tools![1]!.execute({ tool_ref: toolRef, arguments: { id: "ITEM-2" } }, ctx);
    const callBad = await ext.tools![1]!.execute({ tool_ref: toolRef, arguments: { id: "BAD" } }, ctx);
    expect(call1).toMatchObject({ kind: "done", ok: true, output: "ok" });
    expect(call2).toMatchObject({ kind: "done", ok: true, output: "ok" });
    expect(callBad).toMatchObject({ kind: "done", ok: false, error: expect.stringContaining("schema") });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith(
      "/ext/mcp/tracker/tools/get",
      "call",
      { id: "ITEM-1", [MCP_BINDING_ARG]: "a".repeat(64) },
      expect.anything(),
    );
  });

  it("seeds initial model, reasoning effort, permissions, idleParkMs, and presentation fallbacks", async () => {
    const list = vi.fn(async () => []);
    const def = await createCodingAgentDefinition({
      actorId: "a1",
      config: {
        modelProfile: "claude-sonnet-4",
        reasoningEffort: "high",
        initialPermissions: {
          mode: "ask",
          persistedRules: [
            {
              id: "allow:tool:write",
              action: "allow",
              matcher: { kind: "tool", name: "write" },
              scope: "workspace",
              label: "Allow write",
              createdAtMs: 1,
            },
            { invalid: true },
          ],
        },
      },
      fs: {} as never,
      resources: { list },
      mounts: [],
      workspace: null,
      initialState: null,
    });

    // MCP discovery must be deferred in setup.
    expect(list).not.toHaveBeenCalled();
    expect(def.idleParkMs).toBe(300_000);
    const init = def.strategy.initialState();
    expect(init.modelProfile).toBe("claude-sonnet-4");
    expect(init.reasoningEffort).toBe("high");
    expect(init.permissions).toEqual({
      mode: "ask",
      sessionRules: [],
      persistedRules: [
        expect.objectContaining({ id: "allow:tool:write", action: "allow", scope: "workspace" }),
      ],
    });

    // Read-only one-shot memory reader keeps 250ms idleParkMs cap.
    const readerDef = await createCodingAgentDefinition({
      actorId: "reader",
      config: {},
      fs: {} as never,
      resources: { list },
      mounts: [],
      workspace: { cwd: "/workspace", roots: [{ path: "/workspace", mode: "read_only" }] },
      startupGrants: [{
        grant_id: "g", actor_id: "reader",
        resource_pattern: `/ext/memory-${"a".repeat(32)}/project`,
        actions: ["startup"], policy: "allow",
        constraints: {
          path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
          allowed_harnesses: null, allowed_secrets: null, max_timeout_ms: null, max_bytes: null, extra: null,
        },
        created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
      }],
      initialState: null,
    });
    expect(readerDef.idleParkMs).toBe(250);

    // Presentation falls back to actor.metadata when no durable entries override it.
    expect(getSessionModelProfile({ entries: [], actor: { metadata: { modelProfile: "gpt-5" } } })).toBe("gpt-5");
    expect(getReasoningEffort({ entries: [], actor: { metadata: { reasoningEffort: "xhigh" } } })).toBe("xhigh");
    expect(getReasoningEffort({ entries: [], actor: { metadata: { reasoningEffort: "bogus" } } })).toBe("default");
    expect(getSessionModelProfile({
      entries: [{
        actor_id: "a1", entry_id: "e1", entry_seq: 1, parent_id: null,
        kind: "coding.model_profile", data: { kind: "coding.model_profile", profileId: "opus", reasoningReset: true }, created_at_ms: 1,
      }],
      actor: { metadata: { modelProfile: "gpt-5", reasoningEffort: "high" } },
    })).toBe("opus");
    expect(getReasoningEffort({
      entries: [{
        actor_id: "a1", entry_id: "e1", entry_seq: 1, parent_id: null,
        kind: "coding.model_profile", data: { kind: "coding.model_profile", profileId: "opus", reasoningReset: true }, created_at_ms: 1,
      }],
      actor: { metadata: { modelProfile: "gpt-5", reasoningEffort: "high" } },
    })).toBe("default");
  });

  it("defers command catalog commit until first turn commit and collapses pre-LLM commits", async () => {
    const commits: Array<{ appendEntries?: Array<{ kind: string; data: unknown }>; controlState?: unknown }> = [];
    const listResources = vi.fn(async () => []);
    let commitsBeforeFirstReceive = -1;
    let sent = false;

    const kernel = {
      actorId: "coding",
      abortSignal: new AbortController().signal,
      actors: { async capabilities() { return []; } },
      listResources,
      async bootstrap() {
        return {
          checkpoint: null, entries: [], unresolved_effects: [], pending_traps: [], mounts: [], grants: [],
        } as unknown as BootstrapReply;
      },
      async pollSteer() { return []; },
      async receive() {
        if (commitsBeforeFirstReceive < 0) commitsBeforeFirstReceive = commits.length;
        if (sent) return null;
        sent = true;
        return {
          seq: 1, priority: "normal", sender: { kind: "client", id: "test" },
          payload: { kind: "user_msg", content: [{ type: "text", text: "hello" }] },
        } as ChannelMessage;
      },
      async invoke() {
        return {
          call_id: "m1",
          output: { content: [{ type: "text", text: "hi" }], stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 }, model: "test" },
        };
      },
      async commit(input: typeof commits[number]) {
        commits.push(input);
        return { cp_seq: commits.length, journal_seq: commits.length };
      },
      async park() { return { parked: true, cp_seq: commits.length + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(
      kernel,
      createCodingActor({
        runtimeNotices: () => ["today"],
        tools: [],
        loadProjectRules: async () => ({ text: "rules", paths: ["/workspace/AGENTS.md"] }),
        loadPromptSkills: async () => [{ name: "s", description: "d", location: "/workspace/s/SKILL.md" }],
      }),
      {
        idleTimeoutMs: 1,
        commands: [{ name: "effort", description: "effort", async execute() { return "ok"; } }],
      },
    );

    // Zero extra commit before receive().
    expect(commitsBeforeFirstReceive).toBe(0);
    // Commit 1: user message admission (with prepended common.commands).
    expect(commits[0]!.appendEntries!.map((e) => e.kind)).toEqual([
      "common.commands",
      "coding.turn_state",
      "conversation.user_msg",
    ]);
    // Commit 2: single collapsed pre-LLM commit with MODEL_REQUEST last.
    expect(commits[1]!.appendEntries!.at(-1)?.kind).toBe("coding.model_request");
    expect(commits[1]!.appendEntries!.map((e) => e.kind)).toContain("coding.skill_catalog_window");
    expect(commits[1]!.appendEntries!.map((e) => e.kind)).toContain("coding.runtime_context");
    // Commit 3: assistant turn.
    expect(commits).toHaveLength(3);
    // listResources called once pre-LLM (shared by modelBinding + resolveProfileBudget) + once post-commit.
    expect(listResources).toHaveBeenCalledTimes(2);
  });

  it("coalesces consecutive matching model.delta events after immediate first delta", async () => {
    const emitted: unknown[] = [];
    const rawSeen: unknown[] = [];
    const rt = {
      actorId: "a",
      abortSignal: new AbortController().signal,
      state: {},
      kernel: {
        actors: { async capabilities() { return []; } },
        async invoke(
          _resource: string,
          _action: string,
          _args: unknown,
          opts: { onStart?: (id: string) => void; onDelta?: (data: unknown, idx: number) => void },
        ) {
          opts.onStart?.("call-1");
          opts.onDelta?.({ type: "text_delta", text: "A" }, 0);
          opts.onDelta?.({ type: "text_delta", text: "B" }, 1);
          opts.onDelta?.({ type: "text_delta", text: "C" }, 2);
          opts.onDelta?.({ type: "tool_call_delta", toolCallId: "t1", name: "read", argsDelta: "{\"pa" }, 3);
          opts.onDelta?.({ type: "tool_call_delta", toolCallId: "t1", argsDelta: "th\":\"x\"}" }, 4);
          return { call_id: "call-1", output: { content: [], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, model: "m" } };
        },
      },
      async emit(event: { topic: string; payload: unknown }) {
        emitted.push(event.payload);
      },
    } as unknown as Parameters<typeof invokeModel>[0];

    await invokeModel(rt, "default", { messages: [] }, {
      onDelta: (data) => rawSeen.push(data),
    });

    expect(rawSeen).toHaveLength(5);
    expect(emitted).toEqual([
      { type: "text_delta", text: "A" },
      { type: "text_delta", text: "BC" },
      { type: "tool_call_delta", toolCallId: "t1", name: "read", argsDelta: "{\"path\":\"x\"}" },
    ]);
  });

  it("bounds readdir and read concurrency to 12 while preserving deterministic order", async () => {
    const dirEntries: Record<string, Array<{ name: string; kind: string }>> = {
      "/workspace": Array.from({ length: 20 }, (_, i) => ({ name: `d${String(i).padStart(2, "0")}`, kind: "dir" })),
    };
    const fileContents: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      const dir = `/workspace/d${String(i).padStart(2, "0")}`;
      dirEntries[dir] = [{ name: "file.ts", kind: "file" }];
      fileContents[`${dir}/file.ts`] = `needle ${i}\n`;
    }

    let inFlightReaddir = 0;
    let peakReaddir = 0;
    let inFlightRead = 0;
    let peakRead = 0;
    const kernel = {
      async invoke(resource: string, action: string, args: { path: string }) {
        expect(resource).toBe("/fs");
        if (action === "readdir") {
          inFlightReaddir++;
          peakReaddir = Math.max(peakReaddir, inFlightReaddir);
          await new Promise((r) => setTimeout(r, 4));
          inFlightReaddir--;
          return { output: { entries: dirEntries[args.path] ?? [], scan_version: "v1", next_cursor: null } };
        }
        inFlightRead++;
        peakRead = Math.max(peakRead, inFlightRead);
        await new Promise((r) => setTimeout(r, 4));
        inFlightRead--;
        return {
          output: {
            kind: "text_page", mode: "byte", encoding: "utf8",
            data: fileContents[args.path] ?? "", eof: true, offset: 0,
            version: "v1", scanned_bytes: (fileContents[args.path] ?? "").length,
          },
        };
      },
    };

    const visited: string[] = [];
    await walkWorkspaceFiles("/workspace", createWorkspaceScan(kernel, {}), {
      visit: (p) => { visited.push(p); },
      shouldStop: () => false,
      onPartial: () => {},
    });
    expect(visited).toHaveLength(20);
    expect(visited[0]).toBe("/workspace/d00/file.ts");
    expect(visited[19]).toBe("/workspace/d19/file.ts");
    expect(peakReaddir).toBeGreaterThan(1);
    expect(peakReaddir).toBeLessThanOrEqual(12);

    peakReaddir = 0;
    peakRead = 0;
    const res = await searchWorkspace(kernel, { query: "needle", maxMatches: 15 });
    expect(peakReaddir).toBeGreaterThan(1);
    expect(peakReaddir).toBeLessThanOrEqual(12);
    expect(peakRead).toBeGreaterThan(1);
    expect(peakRead).toBeLessThanOrEqual(12);
    expect(res.partial).toBe(true);
    expect(res.reasons).toEqual(["match_limit"]);
    expect(res.matches).toHaveLength(15);
    expect(res.matches.map((m) => m.path)).toEqual(
      Array.from({ length: 15 }, (_, i) => `/workspace/d${String(i).padStart(2, "0")}/file.ts`),
    );
  });
});
