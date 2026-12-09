import { describe, expect, it, vi } from "vitest";
import type { ChannelMessage, StateEntryRecord } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import { ToolRegistry } from "../kits/tools/registry.js";
import { executeToolBatch } from "../kits/tools.js";
import { createPlanExtension } from "./plan.js";
import type { CommitPatch, RuntimeHandle, ToolDefinition, ToolInvokeContext } from "./types.js";

function fixture() {
  const ext = createPlanExtension();
  let state = { phase: "idle", pendingToolCalls: [], pendingTrap: null } as unknown as CodingControlState;
  const entries: StateEntryRecord[] = [];
  const rt = {
    get state() { return state; },
    readEntries: async () => entries,
    commit: async (patch: CommitPatch<CodingControlState>) => { if (patch.controlState) state = patch.controlState; },
  } as unknown as RuntimeHandle<CodingControlState>;
  const command = (args: string, client = true) =>
    ext.commands![0]!.execute!(args, rt, { sender: { kind: client ? "client" : "actor" } } as ChannelMessage);
  const submit = async (id: string, markdown: string) => {
    const outcome = await ext.tools![0]!.execute({ markdown }, { controlState: state } as ToolInvokeContext);
    if (outcome.kind !== "done" || !outcome.ok) throw new Error("Plan did not stage");
    entries.push({
      entry_id: id, kind: "conversation.tool_result",
      data: { toolName: "submit_plan", ok: true, output: outcome.output },
    } as StateEntryRecord);
  };
  return { ext, rt, command, submit };
}

describe("Plan extension", () => {
  it("narrows the sent schema and rejects stale tool calls before their effect", async () => {
    const { ext, rt, command } = fixture();
    const execute = vi.fn(async () => ({ kind: "done", ok: true, output: null } as const));
    const tool = (name: string, readOnly = false): ToolDefinition =>
      ({ definition: { name, description: name, inputSchema: {} }, readOnly, execute });
    const registry = new ToolRegistry();
    registry.registerAll([tool("read", true), tool("bash"), tool("write"), tool("call_capability", true), ...ext.tools!]);
    registry.setToolPolicy(() => ext.toolPolicy!(rt.state));
    const normal = registry.modelToolDefs();
    await command("");
    expect(registry.modelToolDefs().map(t => t.name)).toEqual(["read", "submit_plan"]);
    expect(registry.staticPrefixEndIndex()).toBe(1);
    const output = await executeToolBatch(rt, ["bash", "write", "call_capability"].map(name =>
      ({ toolName: name, toolCallId: name, input: {} })), registry, { assistantEntryId: "plan" });
    expect(output.completed.map(item => item.ok)).toEqual([false, false, false]);
    expect(execute).not.toHaveBeenCalled();
    await command("off");
    expect(registry.modelToolDefs()).toEqual(normal);
  });

  it("only lets clients approve the latest revision from the active plan", async () => {
    const { rt, command, submit } = fixture();
    await expect(command("on", false)).rejects.toThrow("Only a client");
    await command("on");
    await submit("plan-v1", "First draft");
    await submit("plan-v2", "Revised draft");
    expect(await command("status")).toContain("/plan approve plan-v2");
    await expect(command("approve plan-v1")).rejects.toThrow("revision changed");
    expect(await command("approve plan-v2")).toContain("Plan approved");
    expect(rt.state.extensionState?.["coding.plan"]).toEqual({ approved: "Revised draft", revision: "plan-v2" });
    expect(await command("approve plan-v2")).toContain("already approved");
    await command("on");
    await expect(command("approve plan-v2")).rejects.toThrow("No plan to approve");
  });
});
