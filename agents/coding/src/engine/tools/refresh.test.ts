import { expect, it } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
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
    args_schema: { type: "object" }, result_schema: null, side_effect: true, fast_path: false };
  const mcp = await createMcpExtension({ list: async () => granted ? [descriptor] : [] });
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
  // The sent schema is session-stable (append-only): once "write" is granted
  // it stays in the tools prefix so a later revoke does not rewrite the cached
  // prefix. The revoke is communicated by the capability_change notice in the
  // ledger tail instead, and execution is still refused by registry
  // visibility + Kernel enforcement.
  expect(after).toEqual(during);
  expect(before.every((name) => after.includes(name))).toBe(true);
  expect(requests[0]!.system?.[0]).toEqual(requests[1]!.system?.[0]);
  expect(requests[0]!.system?.[0]).toEqual(requests[2]!.system?.[0]);
  expect(requests[1]!.system).toEqual(requests[0]!.system);
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain("capability_change");
  expect(JSON.stringify(requests[1]!.messages.slice(0, -1))).not.toContain("capability_change");
  expect(commits.flatMap((commit) => commit.appendEntries ?? []).some((entry) =>
    entry.kind === "common.system_note" && JSON.stringify(entry.data).includes("capabilities_changed"))).toBe(true);
});
