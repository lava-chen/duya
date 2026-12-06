import { describe, expect, it } from "vitest";
import { ToolRegistry } from "./registry.js";
import type { ToolDefinition } from "../../extensions/types.js";

function tool(name: string, description = `${name} tool`): ToolDefinition {
  return {
    definition: { name, description, inputSchema: { type: "object", properties: {} } },
    async execute() {
      return { kind: "done", ok: true, output: null };
    },
  };
}

describe("ToolRegistry session-stable tool schema", () => {
  it("freezes the sent tool schema at the first call despite later visibility loss", () => {
    const registry = new ToolRegistry();
    registry.registerAll([tool("read"), tool("edit"), tool("shell")]);
    registry.freezeStaticPrefix();
    registry.setVisibility((t) => t.definition.name !== "shell");
    const first = registry.modelToolDefs();
    expect(first.map((d) => d.name)).toEqual(["read", "edit"]);

    // Approval revoked mid-session: the model still sees the frozen schema so
    // the cached tools prefix survives, but execution stays gated.
    registry.setVisibility((t) => t.definition.name === "read");
    const second = registry.modelToolDefs();
    expect(second.map((d) => d.name)).toEqual(["read", "edit"]);
    expect(second).toEqual(first);
    expect(registry.get("edit")).toBeUndefined();
    expect(registry.get("read")).toBeDefined();
  });

  it("appends newly visible tools at the tail and keeps the static boundary fixed", () => {
    const registry = new ToolRegistry();
    registry.registerAll([tool("read"), tool("edit"), tool("shell")]);
    registry.freezeStaticPrefix();
    registry.setVisibility((t) => t.definition.name !== "shell");
    expect(registry.modelToolDefs().map((d) => d.name)).toEqual(["read", "edit"]);
    expect(registry.staticPrefixEndIndex()).toBe(1);

    registry.setVisibility(() => true);
    expect(registry.modelToolDefs().map((d) => d.name)).toEqual(["read", "edit", "shell"]);
    expect(registry.staticPrefixEndIndex()).toBe(1);
  });

  it("keeps the session-first definition when a tool is redefined", () => {
    const registry = new ToolRegistry();
    registry.registerAll([tool("read", "read v1")]);
    registry.freezeStaticPrefix();
    expect(registry.modelToolDefs()[0]!.description).toBe("read v1");

    registry.activateDeferred([tool("read", "read v2")]);
    expect(registry.modelToolDefs()[0]!.description).toBe("read v1");
  });

  it("reports -1 for the static boundary when no tools are visible at first call", () => {
    const registry = new ToolRegistry();
    registry.registerAll([tool("read")]);
    registry.freezeStaticPrefix();
    registry.setVisibility(() => false);
    expect(registry.modelToolDefs()).toEqual([]);
    expect(registry.staticPrefixEndIndex()).toBe(-1);
  });
});
