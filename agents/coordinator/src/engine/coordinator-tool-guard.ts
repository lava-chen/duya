import path from "node:path";
import type { CodingTool } from "@duya/agent-coding";

/**
 * Direct subagent primitives bypass Coordinator's project ledger, job tracking,
 * and worktree lifecycle rules, so they are blocked on the executor side.
 */
export const COORDINATOR_BLOCKED_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "spawn_agent",
  "send_input",
  "wait_agents",
  "close_agent",
]);

/**
 * Coordinator tools that mutate workspace files and must respect active
 * read-only project constraints when enforcement is enabled.
 */
export const COORDINATOR_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_agent_worktree",
]);

const READ_ONLY_CONSTRAINT_PATTERN = /\bread[- ]?only\b/i;
const WORKSPACE_ROOT = "/workspace";

export interface CoordinatorToolGuardOptions {
  readonly blockedTools?: ReadonlySet<string>;
  readonly writeTools?: ReadonlySet<string>;
  readonly activeConstraints?: readonly { key: string; scope: string; text: string }[];
  readonly enforceReadOnlyConstraints?: boolean;
  readonly targetPath?: string;
}

export type CoordinatorToolGuardDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: "COORDINATOR_TOOL_BLOCKED" | "PROJECT_CONSTRAINT_READ_ONLY";
      readonly reason: string;
    };

function normalizeWorkspacePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate =
    trimmed === "."
      ? WORKSPACE_ROOT
      : trimmed.startsWith("/")
        ? trimmed
        : `${WORKSPACE_ROOT}/${trimmed}`;
  const normalized = path.posix.normalize(candidate);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function scopesOverlap(constraintScope: string, targetPath: string): boolean {
  const scope = normalizeWorkspacePath(constraintScope);
  const target = normalizeWorkspacePath(targetPath);
  if (!scope || !target) return false;
  if (scope === target || scope === "/" || target === "/") return true;
  // Require a path separator boundary so "/workspace/docs" does not match "/workspace/docs2".
  return target.startsWith(`${scope}/`) || scope.startsWith(`${target}/`);
}

/**
 * Evaluate whether a Coordinator tool call should proceed given direct-tool
 * blocking and optional read-only project constraint enforcement.
 */
export function evaluateCoordinatorToolCall(
  toolName: string,
  options?: CoordinatorToolGuardOptions,
): CoordinatorToolGuardDecision {
  const blockedTools = options?.blockedTools ?? COORDINATOR_BLOCKED_DIRECT_TOOLS;
  if (blockedTools.has(toolName)) {
    return {
      allowed: false,
      code: "COORDINATOR_TOOL_BLOCKED",
      reason: `Direct tool "${toolName}" is blocked in Coordinator; delegate through Coordinator project tools to preserve project ledger and worktree rules.`,
    };
  }

  const writeTools = options?.writeTools ?? COORDINATOR_WRITE_TOOLS;
  if (options?.enforceReadOnlyConstraints && writeTools.has(toolName)) {
    const constraints = options.activeConstraints ?? [];
    for (const constraint of constraints) {
      if (!READ_ONLY_CONSTRAINT_PATTERN.test(constraint.text)) continue;
      const matchesScope =
        constraint.scope === "project" ||
        (options.targetPath !== undefined && scopesOverlap(constraint.scope, options.targetPath));
      if (matchesScope) {
        return {
          allowed: false,
          code: "PROJECT_CONSTRAINT_READ_ONLY",
          reason: `Tool "${toolName}" is blocked by active read-only constraint "${constraint.key}" (scope: ${constraint.scope}).`,
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Wrap a CodingTool so executor-side Coordinator guards run before `execute`,
 * while preserving the original `tool.definition` reference for schema stability.
 */
export function guardCoordinatorTool<T extends CodingTool>(
  tool: T,
  getOptions: (input: Record<string, unknown>) => CoordinatorToolGuardOptions,
): T {
  return {
    ...tool,
    async execute(input, ctx) {
      const decision = evaluateCoordinatorToolCall(tool.definition.name, getOptions(input));
      if (!decision.allowed) {
        return {
          kind: "done",
          ok: false,
          output: null,
          error: decision.reason,
        };
      }
      return tool.execute(input, ctx);
    },
  };
}
