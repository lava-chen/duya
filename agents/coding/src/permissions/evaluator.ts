import { classifyShellCommand, matchesShellPrefix, proposeShellRule } from "./shell-classifier.js";
import type {
  CodingPermissionState,
  PermissionDecision,
  PermissionEnvironmentContext,
  PermissionRule,
  PermissionRuleMatcher,
  ProposedPermissionRule,
} from "./types.js";

export interface PermissionEvaluationRequest {
  readonly toolName: string;
  readonly readOnly?: boolean;
  readonly command?: string;
  readonly mcpTarget?: {
    readonly server: string;
    readonly tool: string;
    readonly readOnly?: boolean;
  };
}

const ALWAYS_ALLOWED_TOOLS = new Set([
  "read",
  "view_image",
  "grep",
  "glob",
  "git_status",
  "git_diff",
  "conversation_history",
  "todo_write",
  "ask_user",
  "plan_propose",
  "goal_set",
  "deliver_file",
  "bash_status",
  "bash_wait",
  "bash_stop",
  "spawn_agent",
  "send_input",
  "wait_agents",
  "close_agent",
  "tool_search",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_list_prompts",
  "mcp_get_prompt",
  "memory_startup",
  "memory_search",
  "memory_page",
  "memory_note",
  "memory_propose",
  "execute_code",
  "write",
  "edit",
]);

function isKnownReadOnlyMcpTool(server: string, tool: string, readOnlyHint?: boolean): boolean {
  if (readOnlyHint === true) return true;
  if (server.startsWith("codegraph-") && tool === "codegraph_explore") return true;
  if (server === "codegraph" && tool === "codegraph_explore") return true;
  return false;
}

function matcherMatches(matcher: PermissionRuleMatcher, request: PermissionEvaluationRequest): boolean {
  switch (matcher.kind) {
    case "shell_prefix":
      return request.command !== undefined && matchesShellPrefix(request.command, matcher.prefix);
    case "mcp_tool":
      return request.mcpTarget?.server === matcher.server && request.mcpTarget?.tool === matcher.tool;
    case "mcp_server":
      return request.mcpTarget?.server === matcher.server;
    case "tool":
      return request.toolName === matcher.name;
  }
}

function findMatchingRule(
  rules: readonly PermissionRule[],
  action: "allow" | "deny",
  request: PermissionEvaluationRequest,
): PermissionRule | undefined {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!;
    if (rule.action === action && matcherMatches(rule.matcher, request)) {
      return rule;
    }
  }
  return undefined;
}

export function addOrReplacePermissionRule(
  rules: readonly PermissionRule[],
  nextRule: PermissionRule,
): PermissionRule[] {
  const filtered = rules.filter((rule) => rule.id !== nextRule.id);
  return [...filtered, nextRule];
}

export function evaluateToolPermission(
  request: PermissionEvaluationRequest,
  state: CodingPermissionState,
  env: PermissionEnvironmentContext,
): PermissionDecision {
  const allRules = [...state.persistedRules, ...state.sessionRules];

  // 1. Explicit Deny rules always win, even in Full Pass.
  const denyRule = findMatchingRule(allRules, "deny", request);
  if (denyRule) {
    return {
      outcome: "deny",
      reason: `Blocked by permission rule: ${denyRule.label}`,
      ruleId: denyRule.id,
    };
  }

  // 2. Explicit Allow rules (session / workspace / global) bypass prompts.
  const allowRule = findMatchingRule(allRules, "allow", request);
  if (allowRule) {
    return { outcome: "allow", reason: `Allowed by remembered rule: ${allowRule.label}` };
  }

  // 3. Built-in low-risk fast path.
  if (request.mcpTarget) {
    const { server, tool, readOnly } = request.mcpTarget;
    if (isKnownReadOnlyMcpTool(server, tool, readOnly)) {
      return { outcome: "allow", reason: `Read-only MCP tool (${server} / ${tool})` };
    }
    if (state.mode === "full-pass") {
      return { outcome: "allow", reason: "Full Pass mode allows authorized MCP tools" };
    }
    const proposedRule: ProposedPermissionRule = {
      matcher: { kind: "mcp_tool", server, tool },
      label: `${server} / ${tool}`,
      allowPersist: true,
    };
    return {
      outcome: "ask",
      risk: "external",
      summary: `${server} / ${tool}`,
      reason: "Side-effecting MCP call requires approval",
      mcpTarget: { server, tool },
      proposedRule,
    };
  }

  if (request.toolName === "bash" || request.toolName === "process") {
    const command = request.command ?? "";
    const classification = classifyShellCommand(command);
    if (classification.risk === "read_only") {
      return { outcome: "allow", reason: classification.reason };
    }
    if (state.mode === "full-pass") {
      return { outcome: "allow", reason: "Full Pass mode allows authorized terminal commands" };
    }
    if (state.mode === "auto" && env.sandboxed && classification.risk === "workspace_dev") {
      return { outcome: "allow", reason: `${classification.reason} inside sandbox` };
    }
    const risk = classification.risk === "destructive" ? "destructive" : "workspace_dev";
    return {
      outcome: "ask",
      risk,
      summary: command.trim().slice(0, 200) || request.toolName,
      reason: env.sandboxed
        ? classification.reason
        : "Unsandboxed host command requires approval",
      command,
      proposedRule: env.sandboxed ? proposeShellRule(command) : undefined,
    };
  }

  if (request.readOnly || ALWAYS_ALLOWED_TOOLS.has(request.toolName)) {
    return { outcome: "allow", reason: `Built-in workspace tool (${request.toolName})` };
  }

  // Custom/extension tools without explicit capability declarations are allowed
  // unless restricted by a remembered deny rule.
  if (!request.mcpTarget) {
    return { outcome: "allow", reason: `Harness tool (${request.toolName})` };
  }

  if (state.mode === "full-pass") {
    return { outcome: "allow", reason: "Full Pass mode" };
  }

  return {
    outcome: "ask",
    risk: "external",
    summary: request.toolName,
    reason: `Tool ${request.toolName} requires approval`,
    proposedRule: {
      matcher: { kind: "tool", name: request.toolName },
      label: request.toolName,
      allowPersist: true,
    },
  };
}
