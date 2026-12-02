import type { HarnessConnection } from "@duya/harness-sdk";
import type { ResourceDescriptor } from "@duya/protocol";
import { describe, expect, it } from "vitest";
import type { ResourceDiscoveryClient } from "../extensions/types.js";
import {
  createMcpExtension,
  discoverMcpCapabilities,
  parseMcpKernelResource,
} from "./mcp.js";

function makeDescriptor(
  resource: string,
  action: string,
  extra: Partial<ResourceDescriptor> = {},
): ResourceDescriptor {
  return {
    resource,
    action,
    description: extra.description ?? `${resource}:${action}`,
    args_schema: extra.args_schema ?? { type: "object", properties: {} },
    result_schema: null,
    side_effect: extra.side_effect ?? true,
    fast_path: extra.fast_path ?? false,
  };
}

describe("@duya/harness/kits/mcp", () => {
  it("parses encoded MCP tool, resource, and prompt URIs safely", () => {
    expect(parseMcpKernelResource("/ext/mcp/github/tools/issue%2Ecreate")).toEqual({
      kind: "tool",
      serverId: "github",
      toolName: "issue.create",
      encodedToolName: "issue%2Ecreate",
    });
    expect(parseMcpKernelResource("/ext/mcp/github/resources")).toEqual({
      kind: "resources",
      serverId: "github",
    });
    expect(parseMcpKernelResource("/ext/mcp/github/prompts")).toEqual({
      kind: "prompts",
      serverId: "github",
    });
    expect(parseMcpKernelResource("/ext/mcp/github/tools/..")).toBeNull();
    expect(parseMcpKernelResource("/models/default")).toBeNull();
  });

  it("discovers MCP tools with collision-free 64-char naming, sanitized schemas, and meta-tools", async () => {
    const descriptors: ResourceDescriptor[] = [
      makeDescriptor("/ext/mcp/srv/tools/get%2Euser", "call", { args_schema: {} }),
      makeDescriptor("/ext/mcp/srv/tools/get_user", "call", {
        args_schema: { properties: { id: { type: "string" } } },
      }),
      makeDescriptor("/ext/mcp/srv/tools/clean", "call"),
      makeDescriptor("/ext/mcp/srv/resources", "list", { side_effect: false, fast_path: true }),
      makeDescriptor("/ext/mcp/srv/resources", "read", { side_effect: false, fast_path: true }),
      makeDescriptor("/ext/mcp/srv/prompts", "list", { side_effect: false, fast_path: true }),
      makeDescriptor("/ext/mcp/srv/prompts", "get", { side_effect: false, fast_path: true }),
    ];

    const resources: ResourceDiscoveryClient = {
      async list() {
        return descriptors;
      },
    };

    const { tools, servers } = await discoverMcpCapabilities(resources);
    expect(servers).toEqual([
      { serverId: "srv", toolCount: 3, hasResources: true, hasPrompts: true },
    ]);

    const toolNames = tools.map((t) => t.definition.name);
    // Both get.user and get_user must be present with distinct hash-suffixed names (zero silent overwrite).
    const colliding = toolNames.filter((n) => n.startsWith("mcp__srv__get_user_"));
    expect(colliding).toHaveLength(2);
    expect(colliding[0]).not.toBe(colliding[1]);
    expect(toolNames).toContain("mcp__srv__clean");
    expect(toolNames).toContain("mcp_list_resources");
    expect(toolNames).toContain("mcp_read_resource");
    expect(toolNames).toContain("mcp_list_prompts");
    expect(toolNames).toContain("mcp_get_prompt");

    // Sanitized schema guarantees type: "object" and properties: {}.
    const getDotTool = tools.find((t) => t.definition.name === colliding[0])!;
    expect(getDotTool.definition.inputSchema).toEqual({ type: "object", properties: {} });
  });

  it("handles execution, MCP isError: true, Trap pause/resume, and cancellation cleanly", async () => {
    const resources: ResourceDiscoveryClient = {
      async list() {
        return [makeDescriptor("/ext/mcp/github/tools/create_issue", "call")];
      },
    };
    const { tools } = await discoverMcpCapabilities(resources);
    const createIssue = tools[0]!;
    expect(createIssue.streamOnTrapResume).toBe(true);

    // 1. Trap pending outcome.
    const trapKernel = {
      async invoke() {
        return {
          call_id: "c_trap",
          effect_status: "trap_pending",
          trap_id: "trap_1",
          usage: null,
          output: null,
        };
      },
    } as unknown as HarnessConnection;

    const trapOutcome = await createIssue.execute(
      { title: "Bug" },
      { kernel: trapKernel, idempotencyKey: "tool:e1:tc1" },
    );
    expect(trapOutcome).toEqual({
      kind: "trap_pending",
      callId: "c_trap",
      trapId: "trap_1",
      idempotencyKey: "tool:e1:tc1",
      resource: "/ext/mcp/github/tools/create_issue",
      action: "call",
      args: { title: "Bug" },
    });

    // 2. normalizeTrapResult honors MCP isError: true and normal results.
    expect(
      createIssue.normalizeTrapResult?.({
        call_id: "c_trap",
        effect_status: "executed",
        trap_id: null,
        usage: null,
        output: {
          isError: true,
          content: [{ type: "text", text: "Repo not found" }],
        },
      }),
    ).toEqual({
      ok: false,
      output: "Repo not found",
      error: "Repo not found",
    });

    // 3. Direct execution with normal output.
    const okKernel = {
      async invoke() {
        return {
          call_id: "c_ok",
          effect_status: "executed",
          trap_id: null,
          usage: null,
          output: {
            isError: false,
            content: [{ type: "text", text: "Created #42" }],
          },
        };
      },
    } as unknown as HarnessConnection;

    const okOutcome = await createIssue.execute(
      { title: "Bug" },
      { kernel: okKernel, idempotencyKey: "tool:e1:tc2" },
    );
    expect(okOutcome).toEqual({
      kind: "done",
      callId: "c_ok",
      ok: true,
      output: "Created #42",
    });

    // 4. CANCELLED errors must rethrow for ReAct cancel cleanup.
    const cancelKernel = {
      async invoke() {
        const err = new Error("cancelled") as Error & { code: string };
        err.code = "CANCELLED";
        throw err;
      },
    } as unknown as HarnessConnection;

    await expect(
      createIssue.execute({ title: "Bug" }, { kernel: cancelKernel, idempotencyKey: "tool:e1:tc3" }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("supports turn-boundary refresh() and KV-cache-friendly pinnedPrefix context slot", async () => {
    let listResult: ResourceDescriptor[] = [
      makeDescriptor("/ext/mcp/docs/tools/search", "call"),
      makeDescriptor("/ext/mcp/docs/resources", "read", { side_effect: false, fast_path: true }),
    ];
    const resources: ResourceDiscoveryClient = {
      async list() {
        return listResult;
      },
    };

    const ext = await createMcpExtension(resources);
    expect(ext.tools?.map((t) => t.definition.name)).toContain("mcp__docs__search");
    const slot = await ext.contextSlots!({
      state: { protocol: "test", schemaVersion: 1 },
      entries: [],
      mounts: [],
    });
    expect(slot.pinnedPrefix?.[0]).toContain("<mcp_servers>");
    expect(slot.pinnedPrefix?.[0]).toContain("- docs: 1 tools, resources");

    // Simulate tools/list_changed and explicit turn-boundary refresh.
    listResult = [
      ...listResult,
      makeDescriptor("/ext/mcp/docs/tools/fetch_page", "call"),
    ];
    await ext.refresh();
    expect(ext.tools?.map((t) => t.definition.name)).toContain("mcp__docs__fetch_page");
  });

  it("keeps eagerServers expanded and defers excess non-eager tools behind tool_search", async () => {
    const descriptors: ResourceDescriptor[] = [
      makeDescriptor("/ext/mcp/duya_app/tools/list_threads", "call", {
        description: "List workspace threads",
      }),
      makeDescriptor("/ext/mcp/github/tools/create_issue", "call", {
        description: "Create a GitHub issue",
      }),
      makeDescriptor("/ext/mcp/github/tools/list_prs", "call", {
        description: "List pull requests",
      }),
      makeDescriptor("/ext/mcp/feishu/tools/send_message", "call", {
        description: "Send a Feishu chat message",
      }),
    ];

    const resources: ResourceDiscoveryClient = {
      async list() {
        return descriptors;
      },
    };

    const activated: string[] = [];
    const ext = await createMcpExtension(resources, {
      eagerServers: ["duya_app"],
      deferThreshold: 2,
    });
    ext.setOnActivateTools((tools) => {
      activated.push(...tools.map((t) => t.definition.name));
    });

    expect(ext.order).toBe(50);
    expect(ext.hasToolSearch).toBe(true);
    expect(ext.deferredCount).toBe(3);
    expect(ext.tools?.map((t) => t.definition.name)).toEqual([
      "mcp__duya_app__list_threads",
      "tool_search",
    ]);

    const slot = await ext.contextSlots!({
      state: { protocol: "test", schemaVersion: 1, phase: "idle", pendingTrap: null },
      entries: [],
      mounts: [],
    });
    expect(slot.pinnedPrefix?.[0]).toContain("- feishu: 1 deferred tools (use tool_search)");
    expect(slot.pinnedPrefix?.[0]).toContain("- github: 2 deferred tools (use tool_search)");
    expect(slot.pinnedPrefix?.[0]).not.toContain("duya_app");

    const searchTool = ext.tools!.find((t) => t.definition.name === "tool_search")!;
    const res1 = await searchTool.execute(
      { query: "github issue", limit: 2 },
      { kernel: {} as HarnessConnection, idempotencyKey: "k1" },
    );
    expect(res1).toMatchObject({
      kind: "done",
      ok: true,
      output: {
        activated: ["mcp__github__create_issue", "mcp__github__list_prs"],
      },
    });
    expect(activated).toEqual(["mcp__github__create_issue", "mcp__github__list_prs"]);

    // Searching the same term again must not re-activate already-active tools.
    const res2 = await searchTool.execute(
      { query: "create_issue" },
      { kernel: {} as HarnessConnection, idempotencyKey: "k2" },
    );
    expect(res2).toMatchObject({
      kind: "done",
      ok: true,
      output: { activated: [] },
    });
    expect(activated).toEqual(["mcp__github__create_issue", "mcp__github__list_prs"]);
  });
});
