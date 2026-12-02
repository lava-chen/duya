import { describe, expect, it } from "vitest";
import type { HarnessConnection } from "@duya/harness-sdk";
import type { ResourceDiscoveryClient } from "../../extensions/types.js";
import { createCodingTools } from "./coding.js";
import { discoverResourceTools, ToolRegistry } from "./registry.js";

describe("kits/tools (coding & registry)", () => {
  it("uses max_bytes for /fs.read and precondition.if_match etag for edit", async () => {
    const calls: Array<{ resource: string; action: string; args: Record<string, unknown> }> = [];
    const kernel = {
      async invoke(resource: string, action: string, args: Record<string, unknown>) {
        calls.push({ resource, action, args });
        if (action === "read") {
          return {
            call_id: "c_1",
            effect_status: "executed",
            trap_id: null,
            usage: null,
            output: {
              data: "const a = 1;\nconst b = 2;\n",
              etag: "sha256:abc",
              bytes_read: 26,
              total_size: 26,
              eof: true,
            },
          };
        }
        return {
          call_id: "c_2",
          effect_status: "executed",
          trap_id: null,
          usage: null,
          output: { etag: "sha256:def", bytes_written: 26 },
        };
      },
    } as unknown as HarnessConnection;

    const tools = createCodingTools();
    const editTool = tools.find((t) => t.definition.name === "edit")!;

    const outcome = await editTool.execute(
      { path: "/workspace/foo.ts", oldText: "const a = 1;", newText: "const a = 42;" },
      { kernel, idempotencyKey: "tool:e1:tc1" },
    );

    expect(outcome.kind).toBe("done");
    if (outcome.kind === "done") {
      expect(outcome.ok).toBe(true);
    }
    expect(calls[0]).toEqual({
      resource: "/fs",
      action: "read",
      args: {
        path: "/workspace/foo.ts",
        offset: null,
        max_bytes: 1_048_576,
        encoding: "utf8",
      },
    });
    expect(calls[1]).toEqual({
      resource: "/fs",
      action: "write",
      args: {
        path: "/workspace/foo.ts",
        data: "const a = 42;\nconst b = 2;\n",
        encoding: "utf8",
        precondition: { mode: "if_match", etag: "sha256:abc" },
        create_parents: false,
      },
    });
  });

  it("refuses edit when /fs.read returns eof=false (truncated large file)", async () => {
    const kernel = {
      async invoke() {
        return {
          call_id: "c_1",
          effect_status: "executed",
          trap_id: null,
          usage: null,
          output: { data: "partial", etag: "sha256:abc", bytes_read: 100, eof: false },
        };
      },
    } as unknown as HarnessConnection;

    const editTool = createCodingTools().find((t) => t.definition.name === "edit")!;
    const outcome = await editTool.execute(
      { path: "/workspace/huge.txt", oldText: "partial", newText: "new" },
      { kernel, idempotencyKey: "tool:e1:tc2" },
    );
    expect(outcome.kind).toBe("done");
    if (outcome.kind === "done") {
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain("exceeds 1 MiB");
    }
  });

  it("normalizes bash trap results without leaking /process checks into strategy", () => {
    const bashTool = createCodingTools().find((t) => t.definition.name === "bash")!;
    expect(bashTool.streamOnTrapResume).toBe(true);
    expect(
      bashTool.normalizeTrapResult?.({
        call_id: "c_1",
        effect_status: "executed",
        trap_id: null,
        usage: null,
        output: { exit_code: 2, stdout: "", stderr: "fail" },
      }),
    ).toEqual({
      ok: false,
      output: { exit_code: 2, stdout: "", stderr: "fail" },
      error: "command exited with code 2",
    });
  });

  it("discovers MCP/external resource tools via resources.list() and registers them", async () => {
    const resources: ResourceDiscoveryClient = {
      async list() {
        return [
          {
            resource: "/fs",
            action: "read",
            description: "fs read",
            args_schema: {},
            result_schema: null,
            side_effect: false,
            fast_path: true,
          },
          {
            resource: "/models/default",
            action: "complete",
            description: "model",
            args_schema: {},
            result_schema: null,
            side_effect: true,
            fast_path: false,
          },
          {
            resource: "/ext/mcp/zotero",
            action: "search",
            description: "Search Zotero papers",
            args_schema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
            result_schema: null,
            side_effect: false,
            fast_path: false,
          },
        ];
      },
    };

    const discovered = await discoverResourceTools(resources);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.definition.name).toBe("ext_mcp_zotero_search");

    const registry = new ToolRegistry();
    registry.registerAll(discovered);
    expect(registry.has("ext_mcp_zotero_search")).toBe(true);

    const kernel = {
      async invoke(resource: string, action: string, args: unknown) {
        return {
          call_id: "c_mcp",
          effect_status: "executed",
          trap_id: null,
          usage: null,
          output: { resource, action, args },
        };
      },
    } as unknown as HarnessConnection;

    const outcome = await registry.get("ext_mcp_zotero_search")!.execute(
      { query: "agents" },
      { kernel, idempotencyKey: "k1" },
    );
    expect(outcome).toEqual({
      kind: "done",
      callId: "c_mcp",
      ok: true,
      output: { resource: "/ext/mcp/zotero", action: "search", args: { query: "agents" } },
    });
  });
});
