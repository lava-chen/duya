import { describe, expect, it } from "vitest";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { CodingControlState } from "../../protocol.js";
import type { RuntimeHandle, ToolExecResult } from "./types.js";
import { createRunawayGuardExtension } from "./runaway-guard.js";

function makeRuntime(turnId: string | null, toolInput: Record<string, unknown> = { path: "/a.ts" }) {
  const state = {
    activeTurnId: turnId,
    pendingToolCalls: [{ toolCallId: "tc-1", toolName: "read", input: toolInput }],
  } as unknown as CodingControlState;
  const entries: unknown[] = [];
  const rt = {
    state,
    entries,
  } as unknown as RuntimeHandle<CodingControlState>;
  return { rt, state, entries };
}

function makeRequest(text = "Continue"): ModelCompleteRequest {
  return {
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

function fail(toolCallId = "tc-1", toolName = "read", error = "ENOENT"): ToolExecResult {
  return { toolCallId, toolName, ok: false, output: null, error };
}

function ok(toolCallId = "tc-1", toolName = "read", output: unknown = "same"): ToolExecResult {
  return { toolCallId, toolName, ok: true, output };
}

describe("createRunawayGuardExtension", () => {
  it("injects a single reminder after identical failure streak without mutating entries", async () => {
    const ext = createRunawayGuardExtension();
    const { rt, entries } = makeRuntime("turn-1");
    for (let i = 0; i < 3; i++) {
      await ext.hooks!.afterToolResult!(fail(), rt);
    }
    const req = makeRequest();
    const next = await ext.hooks!.beforeModelCall!(req, rt);
    expect(next).not.toBe(req);
    expect(entries).toHaveLength(0);
    expect(JSON.stringify(next.messages)).toContain("<runtime-guard>");
    expect(JSON.stringify(next.messages)).toContain("failed 3 consecutive times");
    expect(JSON.stringify(req.messages)).not.toContain("<runtime-guard>");

    // Same streak does not spam duplicate reminders.
    await ext.hooks!.afterToolResult!(fail(), rt);
    const second = await ext.hooks!.beforeModelCall!(makeRequest(), rt);
    expect(JSON.stringify(second.messages)).not.toContain("<runtime-guard>");
  });

  it("detects identical no-progress successful tool loops", async () => {
    const ext = createRunawayGuardExtension();
    const { rt } = makeRuntime("turn-1");
    for (let i = 0; i < 4; i++) {
      await ext.hooks!.afterToolResult!(ok(), rt);
    }
    const next = await ext.hooks!.beforeModelCall!(makeRequest(), rt);
    expect(JSON.stringify(next.messages)).toContain("exact same output 4 consecutive times");
  });

  it("detects consecutive errors across different tools and resets on success", async () => {
    const ext = createRunawayGuardExtension();
    const { rt } = makeRuntime("turn-1");
    for (let i = 0; i < 4; i++) {
      await ext.hooks!.afterToolResult!(fail("tc-1", `tool_${i}`, `err_${i}`), rt);
    }
    await ext.hooks!.afterToolResult!(ok("tc-1", "read", "ok!"), rt);
    await ext.hooks!.afterToolResult!(fail("tc-1", "tool_x", "err_x"), rt);
    expect(JSON.stringify((await ext.hooks!.beforeModelCall!(makeRequest(), rt)).messages)).not.toContain(
      "<runtime-guard>",
    );

    for (let i = 0; i < 4; i++) {
      await ext.hooks!.afterToolResult!(fail("tc-1", `tool_y_${i}`, `err_y_${i}`), rt);
    }
    const next = await ext.hooks!.beforeModelCall!(makeRequest(), rt);
    expect(JSON.stringify(next.messages)).toContain("last 5 tool calls all returned errors");
  });

  it("resets guard state when activeTurnId changes", async () => {
    const ext = createRunawayGuardExtension();
    const { rt, state } = makeRuntime("turn-1");
    await ext.hooks!.afterToolResult!(fail(), rt);
    await ext.hooks!.afterToolResult!(fail(), rt);
    state.activeTurnId = "turn-2";
    await ext.hooks!.afterToolResult!(fail(), rt);
    const next = await ext.hooks!.beforeModelCall!(makeRequest(), rt);
    expect(JSON.stringify(next.messages)).not.toContain("<runtime-guard>");
  });
});
