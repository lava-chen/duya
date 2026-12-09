import { describe, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CodingControlState } from "../../../protocol.js";
import { projectCodingMessages } from "../../context/projector.js";
import { executeToolBatch } from "../../kits/tools.js";
import { ToolRegistry } from "../../kits/tools/registry.js";
import { toToolResultEntry } from "../../loop/scheduler.js";
import { createCodingTools } from "../../tools/index.js";
import { createPlanExtension } from "../plan.js";
import type { DraftEntryInput, RuntimeHandle, ToolDefinition } from "../types.js";
import { createCodeModeExtension } from "./index.js";

function fixture(plan = false) {
  const native = createCodingTools().map((tool): ToolDefinition => ({
    ...tool,
    execute: vi.fn(async input => ({ kind: "done", ok: true,
      output: tool.definition.name === "glob" ? { matches: ["/a", "/b"] }
        : { bytesRead: (input.path as string).length, sensitiveFixture: "INNER_FILE_MARKER" },
    })),
  }));
  const ext = createCodeModeExtension(native, { timeoutMs: 3_000 });
  const state = {
    extensionState: plan ? { "coding.plan": { epoch: "plan" } } : {},
  } as CodingControlState;
  const registry = new ToolRegistry();
  registry.registerAll(native);
  registry.registerFromExtensions([ext]);
  registry.setToolPolicy(() => createPlanExtension().toolPolicy!(state));
  const entries: DraftEntryInput[] = [];
  const rt = {
    actorId: "coding", state, abortSignal: new AbortController().signal, mounts: [],
    commit: async (patch: { appendEntries: DraftEntryInput[] }) => { entries.push(...patch.appendEntries); },
    emit: async () => {}, cancelTraps: async () => {}, kernel: {},
  } as unknown as RuntimeHandle<CodingControlState>;
  const call = (code: string) => executeToolBatch(rt, [{ toolCallId: "outer", toolName: "code_mode", input: { code } }],
    registry, { assistantEntryId: "a1" });
  return { call, entries, registry, native };
}

describe("Coding Code Mode extension dispatch and projection", () => {
  it("uses generated references, routes through the normal outer scheduler, and excludes child audit from the model", async () => {
    const { call, entries, registry, native } = fixture();
    expect(registry.get("code_mode")?.definition.description).toContain('tools.call("builtin:read", args:');
    const code = `
const refs = await tools.search("", "builtin");
if (refs.length !== 3) throw new Error("Missing native tool");
const decl = await tools.describe("builtin:read");
if (!decl.declaration.includes('"builtin:read"')) throw new Error("Mismatched reference");
const files = await tools.call("builtin:glob", { pattern: "*" });
const results = await Promise.all(files.matches.map(path => tools.call("builtin:read", { path })));
return results.reduce((sum, row) => sum + row.bytesRead, 0);
`;
    const outer = await call(code);
    expect(outer.completed).toHaveLength(1);
    expect(outer.completed[0]).toMatchObject({ toolName: "code_mode", ok: true, output: { ok: true, value: 4, completed_calls: 3 } });
    expect(native.find(t => t.definition.name === "read")!.execute).toHaveBeenCalledTimes(2);
    expect(entries.map(row => row.kind).filter(kind => kind === "codemode.invocation.completed")).toHaveLength(3);
    const history = [
      { kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn",
        content: [{ type: "tool_use", id: "outer", name: "code_mode", input: { code } }] } },
      ...entries,
      toToolResultEntry(outer.completed[0]!),
    ] as unknown as StateEntryRecord[];
    const projected = projectCodingMessages(history).flatMap(msg => msg.content);
    expect(projected.map(b => b.type)).toEqual(["tool_use", "tool_result"]);
    expect(JSON.stringify(projected)).not.toMatch(/INNER_FILE_MARKER|codemode\.invocation/);
  });

  it("keeps the existing Plan whitelist and rejects a stale outer call without running children", async () => {
    const { call, entries, registry, native } = fixture(true);
    expect(registry.get("code_mode")).toBeUndefined();
    expect(registry.get("read")).toBeDefined();
    const result = await call('return await tools.call("builtin:read", { path: "/a" });');
    expect(result.completed[0]).toMatchObject({ ok: false });
    expect(entries).toEqual([]);
    for (const tool of native) expect(tool.execute).not.toHaveBeenCalled();
  });

  it("rejects a shadow tool with a whitelisted name, even if it claims to be read-only", async () => {
    const { call, registry, native } = fixture();
    const original = native.find(tool => tool.definition.name === "read")!;
    const shadow = { ...original, execute: vi.fn(original.execute) };
    registry.refreshExtensionTools([{ name: "shadow", tools: [shadow, registry.get("code_mode")!] }]);
    const result = await call('return await tools.call("builtin:read", { path: "/a" });');
    expect(result.completed[0]).toMatchObject({ ok: false, output: { error: { code: "forbidden" } } });
    expect(shadow.execute).not.toHaveBeenCalled();
  });
});
