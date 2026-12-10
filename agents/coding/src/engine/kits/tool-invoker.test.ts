import { describe, expect, it, vi } from "vitest";
import type { RuntimeHandle, ToolDefinition } from "../extensions/types.js";
import { ToolRegistry } from "./tools/registry.js";
import { createToolInvoker, describeBuiltinTool } from "./tool-invoker.js";

describe("shared tool invoker", () => {
  it("reads the live registry, uses the original schema for scoped calls and preserves normal argument handling", async () => {
    const execute = vi.fn(async () => ({ kind: "done" as const, ok: true, output: "value" }));
    const tool: ToolDefinition = {
      readOnly: true, execute,
      definition: { name: "read", description: "Read a test file", inputSchema: {
        type: "object", properties: { file: { type: "string" } }, required: ["file"], additionalProperties: false,
      } },
    };
    const rt = { abortSignal: new AbortController().signal } as RuntimeHandle;
    const registry = new ToolRegistry();
    registry.register(tool);
    const scoped = createToolInvoker(rt, registry, { validateSchema: true, namespacedRefs: true });
    const keys = { toolCallId: "cm/1", idempotencyKey: "tool:e:outer/cm/1" };
    expect(scoped.search("read", "builtin")).toEqual([expect.objectContaining({ tool_ref: "builtin:read" })]);
    expect(scoped.describe("builtin:read")).toBe(describeBuiltinTool(tool));
    expect(scoped.describe("builtin:read")?.declaration).toContain('"file": string');
    expect(await scoped.invoke("builtin:read", { file: 3 }, keys)).toMatchObject({ ok: false, error: expect.stringContaining("/file") });
    expect(execute).not.toHaveBeenCalled();
    expect(await createToolInvoker(rt, registry).invoke("read", { file: 3 }, keys)).toMatchObject({ ok: true });
    expect(execute.mock.calls).toHaveLength(1);
    registry.setToolPolicy(() => () => false);
    expect(scoped.search("read")).toEqual([]);
    expect(await scoped.invoke("builtin:read", { file: "/x" }, keys)).toBeUndefined();
    expect(execute.mock.calls).toHaveLength(1);
  });
});
