export type CodingPermissionPreset = "ask" | "auto" | "full-pass";
/** Keep the original CLI spelling for scripts and existing sessions. */
export type CodingPermissionMode = CodingPermissionPreset | "auto-approve";

export function normalizePermissionMode(mode: unknown): CodingPermissionPreset | undefined {
  if (mode === "ask" || mode === "auto" || mode === "full-pass") return mode;
  if (mode === "auto-approve") return "full-pass";
  return undefined;
}

export type PermissionRuleScope = "session" | "workspace" | "global";
export type PermissionRuleAction = "allow" | "deny";

export type PermissionRuleMatcher =
  | { readonly kind: "shell_prefix"; readonly prefix: readonly string[] }
  | { readonly kind: "mcp_tool"; readonly server: string; readonly tool: string }
  | { readonly kind: "mcp_server"; readonly server: string }
  | { readonly kind: "tool"; readonly name: string };

export interface PermissionRule {
  readonly id: string;
  readonly action: PermissionRuleAction;
  readonly matcher: PermissionRuleMatcher;
  readonly scope: PermissionRuleScope;
  readonly label: string;
  readonly createdAtMs: number;
}

export interface ProposedPermissionRule {
  readonly matcher: PermissionRuleMatcher;
  readonly label: string;
  readonly allowPersist: boolean;
}

export interface CodingPermissionState {
  readonly mode: CodingPermissionPreset;
  readonly sessionRules: readonly PermissionRule[];
  readonly persistedRules: readonly PermissionRule[];
}

export interface PermissionEnvironmentContext {
  readonly sandboxed: boolean;
  readonly readOnlyWorkspace?: boolean;
}

export type PermissionRiskLevel = "read_only" | "workspace_dev" | "destructive" | "external";

export type PermissionDecision =
  | { readonly outcome: "allow"; readonly reason: string }
  | { readonly outcome: "deny"; readonly reason: string; readonly ruleId?: string }
  | {
      readonly outcome: "ask";
      readonly risk: Exclude<PermissionRiskLevel, "read_only">;
      readonly summary: string;
      readonly reason: string;
      readonly command?: string;
      readonly mcpTarget?: { readonly server: string; readonly tool: string };
      readonly proposedRule?: ProposedPermissionRule;
    };

export const CODING_APPROVAL_UI_KIND = "coding.permission_approval" as const;
export const CODING_PERMISSION_STATE_ENTRY = "coding.permission_state" as const;
export const CODING_SET_MCP_ACCESS = "coding_set_mcp_access" as const;

export function blockedMcpServers(state?: CodingPermissionState): string[] {
  return [...(state?.persistedRules ?? []), ...(state?.sessionRules ?? [])].flatMap(rule =>
    rule.action === "deny" && rule.matcher.kind === "mcp_server" ? [rule.matcher.server] : []);
}

export function setMcpAccess(state: CodingPermissionState, server: unknown, enabled: unknown): CodingPermissionState {
  if (typeof server !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(server) || typeof enabled !== "boolean") return state;
  const id = "session-toggle:" + server;
  const rules = state.sessionRules.filter(rule => rule.id !== id);
  if (!enabled) rules.unshift({ ...createPermissionRule("deny", { kind: "mcp_server", server }, "session", server), id });
  return { ...state, sessionRules: rules };
}

export const CODING_SET_PERMISSION_MODE_MESSAGE = "coding_set_permission_mode" as const;
export const CODING_SYNC_PERMISSIONS_MESSAGE = "coding_sync_permissions" as const;

export type CodingApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export interface CodingApprovalPayload {
  readonly kind: "shell" | "mcp" | "tool";
  readonly title: string;
  readonly summary: string;
  readonly reason: string;
  readonly risk: Exclude<PermissionRiskLevel, "read_only">;
  readonly command?: string;
  readonly mcpTarget?: { readonly server: string; readonly tool: string };
  readonly args?: Record<string, unknown>;
  readonly proposedRule?: ProposedPermissionRule;
}

export interface CodingApprovalResponse {
  readonly decision: CodingApprovalDecision;
  readonly rule?: PermissionRule;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown, maxLen = 256): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

export function buildPermissionRuleId(
  action: PermissionRuleAction,
  matcher: PermissionRuleMatcher,
): string {
  switch (matcher.kind) {
    case "shell_prefix":
      return `${action}:shell:${matcher.prefix.join("\u0000")}`;
    case "mcp_tool":
      return `${action}:mcp_tool:${matcher.server}/${matcher.tool}`;
    case "mcp_server":
      return `${action}:mcp_server:${matcher.server}`;
    case "tool":
      return `${action}:tool:${matcher.name}`;
  }
}

export function createPermissionRule(
  action: PermissionRuleAction,
  matcher: PermissionRuleMatcher,
  scope: PermissionRuleScope,
  label: string,
  now = Date.now(),
): PermissionRule {
  return {
    id: buildPermissionRuleId(action, matcher),
    action,
    matcher,
    scope,
    label,
    createdAtMs: now,
  };
}

export function parsePermissionRuleMatcher(raw: unknown): PermissionRuleMatcher | undefined {
  if (!isRecord(raw) || typeof raw.kind !== "string") return undefined;
  switch (raw.kind) {
    case "shell_prefix": {
      if (!Array.isArray(raw.prefix) || raw.prefix.length === 0 || raw.prefix.length > 8) return undefined;
      const prefix: string[] = [];
      for (const token of raw.prefix) {
        if (!nonEmptyString(token, 128) || /\s/.test(token)) return undefined;
        prefix.push(token);
      }
      return { kind: "shell_prefix", prefix };
    }
    case "mcp_tool": {
      if (!nonEmptyString(raw.server, 128) || !nonEmptyString(raw.tool, 128)) return undefined;
      return { kind: "mcp_tool", server: raw.server, tool: raw.tool };
    }
    case "mcp_server": {
      if (!nonEmptyString(raw.server, 128)) return undefined;
      return { kind: "mcp_server", server: raw.server };
    }
    case "tool": {
      if (!nonEmptyString(raw.name, 128)) return undefined;
      return { kind: "tool", name: raw.name };
    }
    default:
      return undefined;
  }
}

export function parsePermissionRule(raw: unknown): PermissionRule | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.action !== "allow" && raw.action !== "deny") return undefined;
  if (raw.scope !== "session" && raw.scope !== "workspace" && raw.scope !== "global") return undefined;
  const matcher = parsePermissionRuleMatcher(raw.matcher);
  if (!matcher) return undefined;
  if (!nonEmptyString(raw.label, 256)) return undefined;
  const createdAtMs = typeof raw.createdAtMs === "number" && Number.isFinite(raw.createdAtMs)
    ? raw.createdAtMs
    : 0;
  return {
    id: nonEmptyString(raw.id, 512) ? raw.id : buildPermissionRuleId(raw.action, matcher),
    action: raw.action,
    matcher,
    scope: raw.scope,
    label: raw.label,
    createdAtMs,
  };
}

export function parsePermissionRuleList(raw: unknown, maxCount = 256): PermissionRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PermissionRule[] = [];
  for (const item of raw) {
    if (out.length >= maxCount) break;
    const parsed = parsePermissionRule(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

export function parseCodingPermissionState(raw: unknown): CodingPermissionState | undefined {
  if (!isRecord(raw)) return undefined;
  const mode = normalizePermissionMode(raw.mode);
  if (!mode) return undefined;
  return {
    mode,
    sessionRules: parsePermissionRuleList(raw.sessionRules),
    persistedRules: parsePermissionRuleList(raw.persistedRules),
  };
}

export function parseProposedPermissionRule(raw: unknown): ProposedPermissionRule | undefined {
  if (!isRecord(raw)) return undefined;
  const matcher = parsePermissionRuleMatcher(raw.matcher);
  if (!matcher || !nonEmptyString(raw.label, 256) || typeof raw.allowPersist !== "boolean") return undefined;
  return {
    matcher,
    label: raw.label,
    allowPersist: raw.allowPersist,
  };
}

export function parseCodingApprovalPayload(raw: unknown): CodingApprovalPayload | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind !== "shell" && raw.kind !== "mcp" && raw.kind !== "tool") return undefined;
  if (!nonEmptyString(raw.title, 256) || !nonEmptyString(raw.summary, 512) || !nonEmptyString(raw.reason, 512)) {
    return undefined;
  }
  if (raw.risk !== "workspace_dev" && raw.risk !== "destructive" && raw.risk !== "external") return undefined;
  const command = typeof raw.command === "string" ? raw.command : undefined;
  let mcpTarget: { server: string; tool: string } | undefined;
  if (isRecord(raw.mcpTarget) && nonEmptyString(raw.mcpTarget.server, 128) && nonEmptyString(raw.mcpTarget.tool, 128)) {
    mcpTarget = { server: raw.mcpTarget.server, tool: raw.mcpTarget.tool };
  }
  const args = isRecord(raw.args) ? raw.args : undefined;
  const proposedRule = parseProposedPermissionRule(raw.proposedRule);
  return {
    kind: raw.kind,
    title: raw.title,
    summary: raw.summary,
    reason: raw.reason,
    risk: raw.risk,
    ...(command !== undefined ? { command } : {}),
    ...(mcpTarget ? { mcpTarget } : {}),
    ...(args ? { args } : {}),
    ...(proposedRule ? { proposedRule } : {}),
  };
}

export function parseCodingApprovalResponse(
  raw: unknown,
  cancelled?: boolean,
): CodingApprovalResponse | undefined {
  if (cancelled) return { decision: "deny" };
  if (!isRecord(raw)) return undefined;
  if (
    raw.decision !== "allow_once" &&
    raw.decision !== "allow_session" &&
    raw.decision !== "allow_always" &&
    raw.decision !== "deny"
  ) {
    return undefined;
  }
  const rule = parsePermissionRule(raw.rule);
  return {
    decision: raw.decision,
    ...(rule ? { rule } : {}),
  };
}
