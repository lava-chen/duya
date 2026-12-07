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

async function setup(descriptors: ResourceDescriptor[]) {
  let live = descriptors;
  const list = vi.fn(async () => live);
  const resources: ResourceDiscoveryClient = { list };
  const invoke = vi.fn(async (..._args: unknown[]) => ({ call_id: "k1", output: { content: [{ type: "text", text: "ok" }] } }));
  const ctx = { kernel: { invoke }, idempotencyKey: "effect-1" } as unknown as ToolInvokeContext;
  const extension = await createMcpExtension(resources);
  const tools = extension.tools!;
  return {
    extension, resources, invoke, list, ctx, tools,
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

    expect(await h.dispatch(hit[0]!.tool_ref)).toMatchObject({ ok: true, output: "ok" });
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
  await h.extension.refresh([grant]);
  const ref = output(await h.search({ namespace: "work" })).matched[0]!.tool_ref;
  await h.extension.refresh([{ ...grant, constraints: { ...grant.constraints, path_prefixes: ["/other"] } }]);
  expect(output(await h.search({ namespace: "work" })).matched).toHaveLength(0);
  expect(await h.dispatch(ref, { path: "/workspace/a" })).toMatchObject({ ok: false });
  expect(h.invoke).not.toHaveBeenCalled();
});
