import { describe, expect, it } from "vitest";
import { evaluateToolPermission } from "./evaluator.js";
import { createPermissionRule, type CodingPermissionState } from "./types.js";

const baseState = (mode: CodingPermissionState["mode"] = "auto"): CodingPermissionState => ({
  mode,
  sessionRules: [],
  persistedRules: [],
});

describe("evaluateToolPermission", () => {
  it("allows read-only shell and read-only MCP even in ask mode", () => {
    expect(
      evaluateToolPermission({ toolName: "bash", command: "git status" }, baseState("ask"), { sandboxed: true }).outcome,
    ).toBe("allow");
    expect(
      evaluateToolPermission(
        { toolName: "mcp__codegraph-abc__codegraph_explore", mcpTarget: { server: "codegraph-abc", tool: "codegraph_explore", readOnly: true } },
        baseState("ask"),
        { sandboxed: true },
      ).outcome,
    ).toBe("allow");
    expect(
      evaluateToolPermission(
        { toolName: "mcp__codegraph-abc__codegraph_explore", mcpTarget: { server: "codegraph-abc", tool: "codegraph_explore" } },
        baseState("ask"),
        { sandboxed: true },
      ).outcome,
    ).toBe("allow");
  });

  it("distinguishes ask, auto, and full-pass for workspace_dev, destructive, and MCP tools", () => {
    const devCmd = { toolName: "bash", command: "cargo test" };
    const destructiveCmd = { toolName: "bash", command: "rm -rf dist" };
    const writeMcp = {
      toolName: "mcp__github__create_issue",
      mcpTarget: { server: "github", tool: "create_issue", readOnly: false },
    };

    expect(evaluateToolPermission(devCmd, baseState("ask"), { sandboxed: true }).outcome).toBe("ask");
    expect(evaluateToolPermission(devCmd, baseState("auto"), { sandboxed: true }).outcome).toBe("allow");
    expect(evaluateToolPermission(devCmd, baseState("auto"), { sandboxed: false }).outcome).toBe("ask");
    expect(evaluateToolPermission(devCmd, baseState("full-pass"), { sandboxed: true }).outcome).toBe("allow");

    expect(evaluateToolPermission(destructiveCmd, baseState("ask"), { sandboxed: true }).outcome).toBe("ask");
    expect(evaluateToolPermission(destructiveCmd, baseState("auto"), { sandboxed: true }).outcome).toBe("ask");
    expect(evaluateToolPermission(destructiveCmd, baseState("full-pass"), { sandboxed: true }).outcome).toBe("allow");

    expect(evaluateToolPermission(writeMcp, baseState("ask"), { sandboxed: true }).outcome).toBe("ask");
    expect(evaluateToolPermission(writeMcp, baseState("auto"), { sandboxed: true }).outcome).toBe("ask");
    expect(evaluateToolPermission(writeMcp, baseState("full-pass"), { sandboxed: true }).outcome).toBe("allow");
  });

  it("honors remembered allow and deny rules with deny > allow precedence", () => {
    const allowCargo = createPermissionRule("allow", { kind: "shell_prefix", prefix: ["cargo", "test"] }, "session", "cargo test *");
    const denyCargo = createPermissionRule("deny", { kind: "shell_prefix", prefix: ["cargo", "test"] }, "global", "cargo test *");
    const allowMcp = createPermissionRule("allow", { kind: "mcp_tool", server: "github", tool: "create_issue" }, "workspace", "github / create_issue");

    expect(
      evaluateToolPermission(
        { toolName: "bash", command: "cargo test --lib" },
        { mode: "ask", sessionRules: [allowCargo], persistedRules: [] },
        { sandboxed: true },
      ).outcome,
    ).toBe("allow");

    expect(
      evaluateToolPermission(
        { toolName: "bash", command: "cargo test --lib" },
        { mode: "full-pass", sessionRules: [allowCargo], persistedRules: [denyCargo] },
        { sandboxed: true },
      ).outcome,
    ).toBe("deny");

    expect(
      evaluateToolPermission(
        { toolName: "mcp__github__create_issue", mcpTarget: { server: "github", tool: "create_issue", readOnly: false } },
        { mode: "auto", sessionRules: [], persistedRules: [allowMcp] },
        { sandboxed: true },
      ).outcome,
    ).toBe("allow");
  });
});
