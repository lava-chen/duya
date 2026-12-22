import type { CapabilityGrant, ResourceDescriptor } from "@duya-ai/protocol";
import type { ResourceDiscoveryClient } from "@duya-ai/harness-sdk";
import { MCP_BINDING_ARG, MCP_BINDING_SCHEMA_KEY } from "@duya/mcp/helpers";
import { describe, expect, it, vi } from "vitest";
import type { ToolExecOutcome, ToolInvokeContext } from "../extensions/types.js";
import { createMcpExtension } from "./mcp.js";

function descriptor(namespace: string, binding: string, name = "get%2Eissue"): ResourceDescriptor {
  return {
    resource: `/ext/mcp/${namespace}/tools/${name}`, action: "call",
    description: "Read a tracker issue", result_schema: null, side_effect: false, fast_path: false,
    args_schema: {
      type: "object",
      properties: { id: { $ref: "#/$defs/issueId" } },
      $defs: { issueId: { type: "string", pattern: "^ISSUE-[0-9]+$" } },
      required: ["id"], additionalProperties: false,
      [MCP_BINDING_SCHEMA_KEY]: binding.repeat(64),
    },
  };
}

function output(result: ToolExecOutcome) {
  expect(result).toMatchObject({ kind: "done", ok: true });
  if (result.kind !== "done") throw new Error("Unexpected suspended tool");
  return result.output as {
    matched: Array<{ namespace: string; name: string; tool_ref: string; inputSchema: object }>;
    namespaces: Array<{ namespace: string }>;
  };
}

const broadGrant: CapabilityGrant = {
  grant_id: "g", actor_id: "a", resource_pattern: "/ext/mcp/*", actions: ["call"], policy: "ask",
  constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, allowed_secrets: null, max_timeout_ms: null, max_bytes: null, extra: null },
  created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
};

async function setup(descriptors: ResourceDescriptor[], disclosure: "hybrid" | "search-only" = "search-only") {
  let live = descriptors;
  let grants = [broadGrant];
  const list = vi.fn(async () => live);
  const resources: ResourceDiscoveryClient = { list };
  const invoke = vi.fn(async (..._args: unknown[]) => ({ call_id: "k1", output: { content: [{ type: "text", text: "ok" }] } }));
  const ctx = { kernel: { invoke, actors: { capabilities: async () => grants } }, idempotencyKey: "effect-1" } as unknown as ToolInvokeContext;
  const extension = await createMcpExtension(resources, { disclosure });
  const tools = extension.tools!;
  return {
    extension, resources, invoke, list, ctx, tools,
    setGrants: (values: CapabilityGrant[]) => { grants = values; },
    setLive: (values: ResourceDescriptor[]) => { live = values; },
    search: (input: Record<string, unknown>) => tools[0]!.execute(input, ctx),
    dispatch: (tool_ref: string, args: unknown = { id: "ISSUE-1" }) =>
      tools[1]!.execute({ tool_ref, arguments: args }, ctx),
  };
}

describe("Coding MCP namespace dispatch", () => {
  it("keeps model tools unchanged across searches, empty catalogs and newly mounted servers", async () => {
    const h = await setup([]);
    const prefix = JSON.stringify(h.tools.map((tool) => tool.definition));
    h.setLive([descriptor("github-work", "a"), descriptor("github-home", "b")]);
    expect(output(await h.search({})).namespaces.map((entry) => entry.namespace))
      .toEqual(["github-home", "github-work"]);
    const hit = output(await h.search({ query: "issue", namespace: "github-work" })).matched;
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ namespace: "github-work", name: "get.issue" });
    expect(hit[0]!.inputSchema).not.toHaveProperty(MCP_BINDING_SCHEMA_KEY);
    expect(await h.search({ namespace: "github-work", server: "github-home" }))
      .toMatchObject({ ok: false, error: "namespace and server must match" });
    expect(JSON.stringify(h.extension.tools!.map((tool) => tool.definition))).toBe(prefix);
    expect(h.invoke).not.toHaveBeenCalled();

    expect(await h.dispatch(hit[0]!.tool_ref)).toMatchObject({
      ok: true, output: "ok", mcpTarget: { server: "github-work", tool: "get.issue" },
    });
    expect(h.invoke).toHaveBeenCalledWith("/ext/mcp/github-work/tools/get%2Eissue", "call",
      { id: "ISSUE-1", [MCP_BINDING_ARG]: "a".repeat(64) },
      expect.objectContaining({ idempotencyKey: "effect-1", onTrap: "return_pending" }),
    );
  });

  it("validates complete schema and rejects withdrawn or rebound references before invoking Kernel", async () => {
    const h = await setup([descriptor("github", "c")]);
    const ref = output(await h.search({ server: "github" })).matched[0]!.tool_ref;
    expect(await h.dispatch(ref, { id: "wrong" })).toMatchObject({ ok: false, error: expect.stringContaining("schema") });
    expect(await h.dispatch(ref, { id: "ISSUE-1", unexpected: true })).toMatchObject({ ok: false });
    expect(await h.dispatch(ref, { id: "ISSUE-1", [MCP_BINDING_ARG]: "injected" })).toMatchObject({ ok: false });
    h.setLive([]);
    expect(await h.dispatch(ref)).toMatchObject({ ok: false });
    h.setLive([descriptor("github", "d")]);
    expect(await h.dispatch(ref)).toMatchObject({ ok: false });
    expect(h.invoke).not.toHaveBeenCalled();
    const newer = output(await h.search({ namespace: "github" })).matched[0]!.tool_ref;
    expect(await h.dispatch(newer)).toMatchObject({ ok: true });
  });

  it("does not route during a discovery failure or reuse refs across worker restart", async () => {
    const h = await setup([descriptor("tracker", "e")]);
    const ref = output(await h.search({ namespace: "tracker" })).matched[0]!.tool_ref;
    h.list.mockRejectedValueOnce(new Error("offline"));
    expect(await h.dispatch(ref)).toMatchObject({ ok: false });
    expect(h.invoke).not.toHaveBeenCalled();

    const rebuilt = await createMcpExtension(h.resources);
    expect(await rebuilt.tools![1]!.execute({ tool_ref: ref, arguments: {} }, h.ctx)).toMatchObject({ ok: false });
    const found = output(await rebuilt.tools![0]!.execute({ namespace: "tracker" }, h.ctx));
    expect(found.matched[0]!.tool_ref).not.toBe(ref);
  });

  it("searches colliding wire aliases without losing original names and forwards Kernel denials", async () => {
    const h = await setup([descriptor("tracker", "a"), descriptor("tracker", "b", "get_issue")]);
    const hits = output(await h.search({ query: "get_issue", namespace: "tracker" })).matched;
    expect(hits.map((hit) => hit.name)).toEqual(["get_issue", "get.issue"]);
    h.invoke.mockRejectedValueOnce(new Error("CapabilityDenied"));
    expect(await h.dispatch(hits[0]!.tool_ref)).toMatchObject({ ok: false, error: "CapabilityDenied" });
    expect(h.invoke.mock.calls[0]?.[0]).toBe("/ext/mcp/tracker/tools/get_issue");
  });
});


it("withdraws bound app tools and issued references when access is switched off", async () => {
  const server = "duya-connection-" + "b".repeat(24);
  const entry = descriptor(server, "a", "get_me");
  entry.resource += "/" + "a".repeat(64);
  entry.description = "[App: GitHub] Current user";
  const h = await setup([entry]);
  const grants = [{ ...broadGrant, resource_pattern: entry.resource }];
  h.setGrants(grants);
  await h.extension.refresh(grants);
  expect(output(await h.search({})).namespaces).toMatchObject([{ namespace: server, app: "GitHub" }]);
  const ref = output(await h.search({ query: "GitHub" })).matched[0]!.tool_ref;
  await h.extension.refresh(grants, [server]);
  expect(output(await h.search({})).namespaces).toEqual([]);
  expect(await h.dispatch(ref, { id: "ISSUE-1" })).toMatchObject({ ok: false });
  expect(h.invoke).not.toHaveBeenCalled();
  await h.extension.refresh(grants, []);
  expect(output(await h.search({ query: "get_me" })).matched).toHaveLength(1);
});

it("keeps the dispatcher but filters search and calls by the newest path grant", async () => {
  const entry = descriptor("work", "d");
  entry.args_schema = {
    type: "object", properties: { path: { type: "string", const: "/workspace/a" } },
    required: ["path"], [MCP_BINDING_SCHEMA_KEY]: "d".repeat(64),
  };
  const h = await setup([entry]);
  const grant: CapabilityGrant = {
    grant_id: "g", actor_id: "actor", resource_pattern: "/ext/mcp/*", actions: ["call"], policy: "ask",
    constraints: {
      path_prefixes: ["/workspace"], allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
    },
    created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
  };
  h.setGrants([grant]);
  await h.extension.refresh([grant]);
  const ref = output(await h.search({ namespace: "work" })).matched[0]!.tool_ref;
  const outOfScope = { ...grant, constraints: { ...grant.constraints, path_prefixes: ["/other"] } };
  h.setGrants([outOfScope]);
  await h.extension.refresh([outOfScope]);
  expect(output(await h.search({ namespace: "work" })).matched).toHaveLength(0);
  expect(await h.dispatch(ref, { path: "/workspace/a" })).toMatchObject({ ok: false });
  expect(h.invoke).not.toHaveBeenCalled();
});

describe("hybrid disclosure", () => {
  const inlineTools = (h: Awaited<ReturnType<typeof setup>>) =>
    h.extension.tools!.filter(tool => tool.definition.name.startsWith("mcp__"));

  it("skips even the grant lookup for an already cancelled search", async () => {
    const h = await setup([]);
    const capabilities = vi.spyOn(h.ctx.kernel.actors, "capabilities");
    await expect(h.tools[0]!.execute({}, { ...h.ctx, abortSignal: AbortSignal.abort() }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(capabilities).not.toHaveBeenCalled();
  });

  it.each(["tool_search", "call_capability", "inline", "mcp_list_resources"])(
    "stops %s when cancelled during live discovery",
    async (name) => {
      const tool = descriptor("work", "a");
      const inventory = [tool, { ...tool, resource: "/ext/mcp/work/resources", action: "list" }];
      const h = await setup(inventory, "hybrid");
      const grants = [{ ...broadGrant, actions: ["call", "list"] }];
      h.setGrants(grants);
      await h.extension.refresh(grants);
      h.extension.prepareWindow(null);
      const ref = output(await h.search({ server: "work" })).matched[0]!.tool_ref;
      const target = name === "inline" ? inlineTools(h)[0]! : h.tools.find(t => t.definition.name === name)!;
      const args = name === "inline" ? { id: "ISSUE-1" } : name === "call_capability"
        ? { tool_ref: ref, arguments: { id: "ISSUE-1" } } : { server: "work" };
      const controller = new AbortController();
      h.list.mockImplementationOnce(async () => {
        controller.abort();
        return inventory;
      });
      await expect(target.execute(args, { ...h.ctx, abortSignal: controller.signal }))
        .rejects.toMatchObject({ name: "AbortError" });
      expect(h.invoke).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["mcp_list_resources", "resources", "list"],
    ["mcp_read_resource", "resources", "read"],
    ["mcp_list_prompts", "prompts", "list"],
    ["mcp_get_prompt", "prompts", "get"],
  ])("forwards the live cancellation signal for %s", async (name, path, action) => {
    const h = await setup([{ ...descriptor("work", "a"), resource: `/ext/mcp/work/${path}`, action }]);
    h.setGrants([{ ...broadGrant, actions: [action] }]);
    const signal = new AbortController().signal;
    const target = h.tools.find(t => t.definition.name === name)!;
    await target.execute({ server: "work", uri: "file:///test", name: "test" }, { ...h.ctx, abortSignal: signal });
    expect(h.invoke).toHaveBeenCalledOnce();
    expect((h.invoke.mock.calls[0]![3] as { signal?: AbortSignal }).signal).toBe(signal);
  });

  it("admits a small set deterministically with complete Schema and keeps approval on Kernel", async () => {
    const a = descriptor("b", "a");
    const b = descriptor("a", "b");
    const h = await setup([a, b], "hybrid");
    await h.extension.refresh([broadGrant]);
    const window = h.extension.prepareWindow(null)!;
    expect(window.inline.map(entry => entry.resource)).toEqual([b.resource, a.resource]);
    expect(h.extension.catalogNotice()).toBeUndefined();
    const direct = inlineTools(h)[0]!;
    expect(direct.definition.inputSchema).toHaveProperty("$defs");
    expect(direct.definition.inputSchema).not.toHaveProperty(MCP_BINDING_SCHEMA_KEY);
    expect(await direct.execute({ id: "wrong" }, h.ctx)).toMatchObject({ ok: false, error: expect.stringContaining("schema") });
    expect(await direct.execute({ id: "ISSUE-1", [MCP_BINDING_ARG]: "fake" }, h.ctx)).toMatchObject({ ok: false });
    expect(h.invoke).not.toHaveBeenCalled();
    h.invoke.mockResolvedValueOnce({ call_id: "ask", effect_status: "trap_pending", trap_id: "approval" } as never);
    expect(await direct.execute({ id: "ISSUE-1" }, h.ctx)).toMatchObject({
      kind: "trap_pending", trapId: "approval", idempotencyKey: h.ctx.idempotencyKey,
    });
    expect(h.invoke).toHaveBeenCalledWith(b.resource, "call", { id: "ISSUE-1", [MCP_BINDING_ARG]: "b".repeat(64) },
      expect.objectContaining({ onTrap: "return_pending" }));
    h.setGrants([]);
    expect(await direct.execute({ id: "ISSUE-1" }, h.ctx)).toMatchObject({ ok: false });
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await h.extension.refresh([]);
    expect(h.extension.prepareWindow(null, window)).toBe(window);
    expect(inlineTools(h)).toEqual([]);
  });

  it("defers large pools or large schemas and gives bounded zero-hit guidance", async () => {
    const many = Array.from({ length: 5 }, (_, i) => descriptor("bulk", "e", "get_" + i));
    const h = await setup(many, "hybrid");
    await h.extension.refresh([broadGrant]);
    expect(h.extension.prepareWindow(null)?.inline).toEqual([]);
    expect(inlineTools(h)).toEqual([]);
    expect(h.extension.catalogNotice()).toContain('"namespace":"bulk","count":5');
    expect(output(await h.search({ query: "not found", namespace: "bulk" }))).toMatchObject({
      matched: [], guidance: expect.stringContaining("exact names"),
      examples: expect.arrayContaining([{ namespace: "bulk", name: "get_0" }]),
    });
    const huge = { ...many[0]!, description: "x".repeat(4500) };
    const single = await setup([huge], "hybrid");
    await single.extension.refresh([broadGrant]);
    expect(single.extension.prepareWindow(null)?.inline).toEqual([]);
  });

  it("does not promote new or changed definitions in a live window, including after restart", async () => {
    const first = descriptor("work", "a");
    const second = descriptor("new", "b");
    const h = await setup([first], "hybrid");
    await h.extension.refresh([broadGrant]);
    const window = JSON.parse(JSON.stringify(h.extension.prepareWindow(null)));
    const direct = inlineTools(h)[0]!;
    const oldRef = output(await h.search({ namespace: "work" })).matched[0]!.tool_ref;
    const changed = { ...first, description: "New revision" };
    h.setLive([changed, second]);
    expect(await direct.execute({ id: "ISSUE-1" }, h.ctx)).toMatchObject({ ok: false });
    expect(await h.dispatch(oldRef)).toMatchObject({ ok: false });
    expect(h.invoke).not.toHaveBeenCalled();
    const rebuilt = await createMcpExtension(h.resources, { disclosure: "hybrid" });
    await rebuilt.refresh([broadGrant]);
    expect(rebuilt.prepareWindow(null, window)).toBe(window);
    expect(rebuilt.tools!.some(tool => tool.definition.name.startsWith("mcp__"))).toBe(false);
    expect(rebuilt.catalogNotice()).toContain('"namespace":"new"');
    expect(rebuilt.prepareWindow("committed-compaction", window)?.inline).toHaveLength(2);
  });

  it("does not snapshot an initial discovery outage as an empty window", async () => {
    const h = await setup([descriptor("work", "a")], "hybrid");
    h.list.mockRejectedValueOnce(new Error("offline"));
    await h.extension.refresh([broadGrant]);
    expect(h.extension.prepareWindow(null)).toBeUndefined();
    expect(inlineTools(h)).toEqual([]);
    await h.extension.refresh([broadGrant]);
    expect(h.extension.prepareWindow(null)?.inline).toHaveLength(1);
  });

  it("coalesces concurrent live lookups per kernel without cancelling sibling callers", async () => {
    const item = descriptor("work", "a");
    const h = await setup([item], "hybrid");
    const capabilities = vi.spyOn(h.ctx.kernel.actors, "capabilities");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.list.mockClear();
    capabilities.mockClear();
    h.list.mockImplementationOnce(async () => {
      await gate;
      return [item];
    });
    const controller = new AbortController();
    const abortedCall = h.tools[0]!.execute({ namespace: "work" }, { ...h.ctx, abortSignal: controller.signal });
    const liveCall = h.tools[0]!.execute({ namespace: "work" }, h.ctx);
    controller.abort();
    await expect(abortedCall).rejects.toMatchObject({ name: "AbortError" });
    release();
    expect(output(await liveCall).matched).toHaveLength(1);
    expect(capabilities).toHaveBeenCalledTimes(1);
    expect(h.list).toHaveBeenCalledTimes(1);

    // After settling, a subsequent call performs a fresh live check and catches re-binding immediately.
    h.setLive([descriptor("work", "b")]);
    const ref = output(await liveCall).matched[0]!.tool_ref;
    expect(await h.dispatch(ref)).toMatchObject({ ok: false });
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(h.list).toHaveBeenCalledTimes(2);
  });
});
