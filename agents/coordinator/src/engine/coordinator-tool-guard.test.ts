import type { CodingTool } from "@duya/agent-coding";
import { describe, expect, it, vi } from "vitest";
import {
  COORDINATOR_BLOCKED_DIRECT_TOOLS,
  COORDINATOR_WRITE_TOOLS,
  evaluateCoordinatorToolCall,
  guardCoordinatorTool,
} from "./coordinator-tool-guard.js";

function createMockTool(name: string, executeImpl?: CodingTool["execute"]): CodingTool {
  const execute =
    executeImpl ??
    vi.fn(async () => ({
      kind: "done" as const,
      ok: true,
      output: { executed: name },
    }));
  return {
    definition: {
      name,
      description: `Mock ${name} tool`,
      parameters: { type: "object", properties: {} },
    },
    readOnly: name === "read",
    execute,
  };
}

describe("coordinator-tool-guard", () => {
  it("blocks all direct subagent primitives by default", () => {
    expect([...COORDINATOR_BLOCKED_DIRECT_TOOLS]).toEqual([
      "spawn_agent",
      "send_input",
      "wait_agents",
      "close_agent",
    ]);
    for (const toolName of COORDINATOR_BLOCKED_DIRECT_TOOLS) {
      const decision = evaluateCoordinatorToolCall(toolName);
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) {
        expect(decision.code).toBe("COORDINATOR_TOOL_BLOCKED");
        expect(decision.reason).toContain(toolName);
      }
    }
  });

  it("allows unrelated tools and supports custom blockedTools overrides", () => {
    expect(evaluateCoordinatorToolCall("read")).toEqual({ allowed: true });
    expect(evaluateCoordinatorToolCall("write")).toEqual({ allowed: true });

    const custom = evaluateCoordinatorToolCall("spawn_agent", {
      blockedTools: new Set(["custom_block"]),
    });
    expect(custom).toEqual({ allowed: true });

    const blockedCustom = evaluateCoordinatorToolCall("custom_block", {
      blockedTools: new Set(["custom_block"]),
    });
    expect(blockedCustom.allowed).toBe(false);
    if (!blockedCustom.allowed) {
      expect(blockedCustom.code).toBe("COORDINATOR_TOOL_BLOCKED");
    }
  });

  it("does not enforce read-only constraints unless enforceReadOnlyConstraints is true", () => {
    const constraints = [{ key: "ro", scope: "project", text: "Keep repo read-only." }];
    expect(evaluateCoordinatorToolCall("write", { activeConstraints: constraints })).toEqual({
      allowed: true,
    });
    expect(
      evaluateCoordinatorToolCall("write", {
        activeConstraints: constraints,
        enforceReadOnlyConstraints: false,
      }),
    ).toEqual({ allowed: true });
  });

  it("blocks write tools for project-scoped read-only constraints matching varied wording", () => {
    expect([...COORDINATOR_WRITE_TOOLS]).toEqual(["write", "edit", "apply_agent_worktree"]);

    for (const text of [
      "Repo is read-only",
      "Keep files READ ONLY during audit",
      "Mode: readonly",
    ]) {
      for (const toolName of COORDINATOR_WRITE_TOOLS) {
        const decision = evaluateCoordinatorToolCall(toolName, {
          activeConstraints: [{ key: "freeze", scope: "project", text }],
          enforceReadOnlyConstraints: true,
        });
        expect(decision.allowed).toBe(false);
        if (!decision.allowed) {
          expect(decision.code).toBe("PROJECT_CONSTRAINT_READ_ONLY");
          expect(decision.reason).toContain("freeze");
          expect(decision.reason).toContain("project");
        }
      }
    }

    // Non-write tools remain allowed even under a project-wide read-only constraint.
    expect(
      evaluateCoordinatorToolCall("read", {
        activeConstraints: [{ key: "freeze", scope: "project", text: "Keep repo read-only." }],
        enforceReadOnlyConstraints: true,
      }),
    ).toEqual({ allowed: true });

    // Non-read-only constraints do not block writes.
    expect(
      evaluateCoordinatorToolCall("write", {
        activeConstraints: [{ key: "style", scope: "project", text: "Use single quotes." }],
        enforceReadOnlyConstraints: true,
      }),
    ).toEqual({ allowed: true });
  });

  it("checks normalized directory prefix overlap for scoped read-only constraints", () => {
    const constraints = [
      { key: "docs_ro", scope: "/workspace/docs", text: "docs are read-only" },
    ];
    const evaluate = (targetPath?: string, scope = "/workspace/docs") =>
      evaluateCoordinatorToolCall("edit", {
        activeConstraints: [{ ...constraints[0]!, scope }],
        enforceReadOnlyConstraints: true,
        targetPath,
      });

    // Matching paths (exact, trailing slash, nested, relative, parent directory)
    expect(evaluate("/workspace/docs").allowed).toBe(false);
    expect(evaluate("/workspace/docs/").allowed).toBe(false);
    expect(evaluate("/workspace/docs/a.md").allowed).toBe(false);
    expect(evaluate("/workspace/docs/sub/b.md").allowed).toBe(false);
    expect(evaluate("docs/a.md").allowed).toBe(false);
    expect(evaluate("./docs/a.md").allowed).toBe(false);
    expect(evaluate("/workspace/docs/a.md", "/workspace/docs/").allowed).toBe(false);
    expect(evaluate("/workspace").allowed).toBe(false);

    // Non-matching paths (prefix collision, sibling, traversal out of scope, omitted)
    expect(evaluate("/workspace/docs2/a.md")).toEqual({ allowed: true });
    expect(evaluate("/workspace/src/index.ts")).toEqual({ allowed: true });
    expect(evaluate("/workspace/docs/../docs2/a.md")).toEqual({ allowed: true });
    expect(evaluate(undefined)).toEqual({ allowed: true });
    expect(evaluate("   ")).toEqual({ allowed: true });
  });

  it("supports custom writeTools overrides", () => {
    const decision = evaluateCoordinatorToolCall("custom_write", {
      writeTools: new Set(["custom_write"]),
      activeConstraints: [{ key: "ro", scope: "project", text: "read-only" }],
      enforceReadOnlyConstraints: true,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe("PROJECT_CONSTRAINT_READ_ONLY");
    }

    expect(
      evaluateCoordinatorToolCall("write", {
        writeTools: new Set(["custom_write"]),
        activeConstraints: [{ key: "ro", scope: "project", text: "read-only" }],
        enforceReadOnlyConstraints: true,
      }),
    ).toEqual({ allowed: true });
  });

  it("wraps tools while preserving definition identity and skipping execute when blocked", async () => {
    const ctx = {} as Parameters<CodingTool["execute"]>[1];

    const blockedExecute = vi.fn(async () => ({
      kind: "done" as const,
      ok: true,
      output: "should not run",
    }));
    const blockedTool = createMockTool("spawn_agent", blockedExecute);
    const guardedBlocked = guardCoordinatorTool(blockedTool, () => ({}));

    expect(guardedBlocked.definition).toBe(blockedTool.definition);
    const blockedOutcome = await guardedBlocked.execute({}, ctx);
    expect(blockedOutcome.kind).toBe("done");
    if (blockedOutcome.kind === "done") {
      expect(blockedOutcome.ok).toBe(false);
      expect(blockedOutcome.output).toBeNull();
      expect(blockedOutcome.error).toContain("spawn_agent");
    }
    expect(blockedExecute).not.toHaveBeenCalled();

    const writeExecute = vi.fn(async () => ({
      kind: "done" as const,
      ok: true,
      output: "wrote",
    }));
    const writeTool = createMockTool("write", writeExecute);
    const guardedWrite = guardCoordinatorTool(writeTool, (input) => ({
      activeConstraints: [{ key: "docs_ro", scope: "/workspace/docs", text: "Read-only" }],
      enforceReadOnlyConstraints: true,
      targetPath: typeof input.path === "string" ? input.path : undefined,
    }));

    expect(guardedWrite.definition).toBe(writeTool.definition);

    const deniedWrite = await guardedWrite.execute({ path: "/workspace/docs/spec.md" }, ctx);
    expect(deniedWrite.kind).toBe("done");
    if (deniedWrite.kind === "done") {
      expect(deniedWrite.ok).toBe(false);
      expect(deniedWrite.output).toBeNull();
      expect(deniedWrite.error).toContain("docs_ro");
    }
    expect(writeExecute).not.toHaveBeenCalled();

    const allowedWrite = await guardedWrite.execute({ path: "/workspace/src/app.ts" }, ctx);
    expect(allowedWrite).toEqual({ kind: "done", ok: true, output: "wrote" });
    expect(writeExecute).toHaveBeenCalledTimes(1);
    expect(writeExecute).toHaveBeenCalledWith({ path: "/workspace/src/app.ts" }, ctx);
  });
});
