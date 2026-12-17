import { expect, it } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { MCP_BINDING_ARG, MCP_BINDING_SCHEMA_KEY } from "@duya/mcp/helpers";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import { createCodingActor } from "../loop/actor.js";
import { runHarnessShell } from "../runtime/shell.js";
import { createWriteTool } from "./write.js";
import { createMcpExtension } from "../kits/mcp.js";

it("refreshes grants between model calls and preserves the first system part", async () => {
  const requests: ModelCompleteRequest[] = [];
  const commits: Array<{ appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
  let granted = false;
  let received = false;
  const grant = {
    grant_id: "write", actor_id: "a", resource_pattern: "/fs", actions: ["write"], policy: "allow",
    constraints: {
      path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
    },
    created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
  };
  const mcpGrant = { ...grant, grant_id: "mcp", resource_pattern: "/ext/mcp/demo/*", actions: ["call"] };
  const descriptor = { resource: "/ext/mcp/demo/tools/echo", action: "call", description: "Echo",
    args_schema: { type: "object", [MCP_BINDING_SCHEMA_KEY]: "f".repeat(64) }, result_schema: null, side_effect: true, fast_path: false };
  const mcp = await createMcpExtension({ list: async () => granted ? [descriptor] : [] }, { disclosure: "hybrid" });
  const kernel = {
    actorId: "a", epoch: 1, connectionId: "test",
    abortSignal: new AbortController().signal,
    resetAbortSignal() {}, onSignal: () => () => {},
    actors: { async capabilities() { return granted ? [grant, mcpGrant] : []; } },
    async bootstrap() {
      return { checkpoint: null, entries: [], unresolved_effects: [], pending_traps: [], grants: [],
        mounts: [{ virtual_path: "/workspace", mode: "read_write" }] };
    },
    async listResources() { return []; },
    async pollSteer() { return []; },
    async receive() {
      if (received) return null;
      received = true;
      return { seq: 1, priority: "normal", payload: { kind: "user_msg", content: [{ type: "text", text: "test" }] } };
    },
    async invoke(_resource: string, _action: string, request: ModelCompleteRequest) {
      requests.push(request);
      const content = requests.length < 3
        ? [{ type: "tool_use", id: `call_${requests.length}`, name: "change", input: {} }]
        : [{ type: "text", text: "done" }];
      return { call_id: `model_${requests.length}`, output: { content, stopReason: requests.length < 3 ? "tool_use" : "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 }, model: "test" } };
    },
    async commit(input: typeof commits[number]) { commits.push(input); return { cp_seq: commits.length, journal_seq: commits.length }; },
    async park() { return { parked: true, cp_seq: commits.length + 1 }; },
    async close() {},
  } as unknown as HarnessConnection;
  const actor = createCodingActor({
    systemPrompt: "Stable system prompt",
    runtimeNotices: false,
    tools: [createWriteTool(), {
      definition: { name: "change", description: "Change a grant", inputSchema: { type: "object" } },
      async execute() { granted = !granted; return { kind: "done", ok: true, output: "changed" }; },
    }],
  });
  await runHarnessShell(kernel, actor, { idleTimeoutMs: 1, extensions: [mcp] });
  expect(requests).toHaveLength(3);
  expect(requests[0]!.tools?.map((tool) => tool.name)).not.toContain("write");
  expect(requests[1]!.tools?.map((tool) => tool.name)).toContain("write");
  const before = requests[0]!.tools?.map((tool) => tool.name) ?? [];
  const during = requests[1]!.tools?.map((tool) => tool.name) ?? [];
  const after = requests[2]!.tools?.map((tool) => tool.name) ?? [];
  expect(during.filter((name) => !before.includes(name))).toEqual(["write"]);
  const mcpTools = (request: ModelCompleteRequest) => request.tools?.filter((tool) =>
    tool.name === "tool_search" || tool.name === "call_capability" || tool.name.startsWith("mcp_"),
  ).map(({ cacheHint: _hint, ...definition }) => definition);
  expect(mcpTools(requests[0]!)).toEqual(mcpTools(requests[1]!));
  expect(mcpTools(requests[0]!)).toEqual(mcpTools(requests[2]!));
  expect(before).toContain("call_capability");
  expect(during).not.toContain("mcp__demo__echo");
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain("MCP discovery directory (");
  expect(JSON.stringify(requests[2]!.messages.at(-1))).toContain("MCP discovery directory is no longer shown");
  // Revoked tools are removed immediately; the stable MCP definitions and system prefix remain unchanged.
  expect(after).toEqual(before);
  expect(requests[0]!.system?.[0]).toEqual(requests[1]!.system?.[0]);
  expect(requests[0]!.system?.[0]).toEqual(requests[2]!.system?.[0]);
  expect(requests[1]!.system).toEqual(requests[0]!.system);
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain("capability_change");
  expect(JSON.stringify(requests[1]!.messages.slice(0, -1))).not.toContain("capability_change");
  expect(commits.flatMap((commit) => commit.appendEntries ?? []).some((entry) =>
    entry.kind === "common.system_note" && JSON.stringify(entry.data).includes("capabilities_changed"))).toBe(true);
});

it.each([["search-only", 3], ["hybrid", 2]] as const)(
  "uses the same MCP target with %s in %d model calls", async (disclosure, expectedCalls) => {
    const requests: ModelCompleteRequest[] = [];
    const commits: Array<Parameters<HarnessConnection["commit"]>[0]> = [];
    const resource = "/ext/mcp/codegraph/tools/explore";
    const schema = { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false };
    const descriptor = { resource, action: "call", description: "Explore workspace symbols",
      args_schema: { ...schema, [MCP_BINDING_SCHEMA_KEY]: "a".repeat(64) }, result_schema: null, side_effect: false, fast_path: false };
    const mcp = await createMcpExtension({ list: async () => [descriptor] }, { disclosure, includeResourceAndPromptTools: false });
    const grants = [{ grant_id: "codegraph", actor_id: "actor", resource_pattern: resource, actions: ["call"],
      policy: "ask", constraints: {}, created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null }];
    let inputAvailable = true;
    const calls: string[] = [];
    const kernel = {
      actorId: "actor", epoch: 1, connectionId: "test",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {}, onSignal: () => () => {},
      actors: { async capabilities() { return grants; } },
      async bootstrap() {
        return { checkpoint: null, entries: [], unresolved_effects: [], pending_traps: [], grants,
          mounts: [{ virtual_path: "/workspace", mode: "read_write" }] };
      },
      async listResources() { return []; },
      async pollSteer() { return []; },
      async receive() {
        if (!inputAvailable) return null;
        inputAvailable = false;
        return { seq: 1, priority: "normal", sender: { kind: "client", id: "test" },
          payload: { kind: "user_msg", content: [{ type: "text", text: "Use Codegraph to find the parser." }] } };
      },
      async invoke(target: string, action: string, args: ModelCompleteRequest, options: Record<string, unknown>) {
        if (target === resource) {
          expect(action).toBe("call");
          expect(args).toEqual({ query: "parser", [MCP_BINDING_ARG]: "a".repeat(64) });
          expect(options.onTrap).toBe("return_pending");
          calls.push(target);
          return { call_id: "mcp_call", effect_status: "confirmed", output: { content: [{ type: "text", text: "src/parser.ts" }] } };
        }
        requests.push(args);
        const id = `m${requests.length}`;
        const direct = args.tools?.find(tool => tool.name === "mcp__codegraph__explore");
        const blocks = args.messages.flatMap(message => message.content);
        const searchResult = blocks.find(block => block.type === "tool_result" && block.toolUseId === "search");
        const toolUse = calls.length ? undefined : direct
          ? { type: "tool_use", id: "direct", name: direct.name, input: { query: "parser" } }
          : searchResult?.type === "tool_result"
            ? { type: "tool_use", id: "invoke", name: "call_capability", input: {
                tool_ref: /"tool_ref"\s*:\s*"([^"]+)"/u.exec(String(searchResult.content))?.[1],
                arguments: { query: "parser" },
              } }
            : { type: "tool_use", id: "search", name: "tool_search", input: { namespace: "codegraph", query: "explore" } };
        return { call_id: id, output: { content: [toolUse ?? { type: "text", text: "src/parser.ts" }],
          stopReason: toolUse ? "tool_use" : "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, model: "test" } };
      },
      async commit(input: typeof commits[number]) { commits.push(input); return { cp_seq: commits.length, journal_seq: commits.length }; },
      async park() { return { parked: true, cp_seq: commits.length + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;
    await runHarnessShell(kernel, createCodingActor({ systemPrompt: "Stable prompt", runtimeNotices: false, tools: [], maxSteps: 4 }),
      { idleTimeoutMs: 1, extensions: [mcp] });
    expect(calls).toEqual([resource]);
    expect(requests).toHaveLength(expectedCalls);
    expect(requests.every(request => JSON.stringify(request.system) === JSON.stringify(requests[0]!.system))).toBe(true);
    expect(requests.at(-1)?.messages.flatMap(message => message.content)).toContainEqual(
      expect.objectContaining({ type: "tool_result", ok: true, content: expect.stringContaining("src/parser.ts") }),
    );
  },
);
