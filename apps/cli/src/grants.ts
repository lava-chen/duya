import type { GrantSpec } from "@duya/protocol";

const EMPTY_CONSTRAINTS: GrantSpec["constraints"] = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

export interface BuildMcpGrantsOptions {
  /** Default policy for MCP tool calls (`"ask"` recommended; `"allow"` for `--yolo`). */
  policy?: "allow" | "ask" | "deny";
  /** Optional list of specific server IDs to scope grants to; defaults to `/ext/mcp/*`. */
  serverIds?: ReadonlyArray<string>;
}

/**
 * Builds Kernel `GrantSpec[]` for MCP capabilities under `/ext/mcp/`.
 * Defaults to `"ask"` so every MCP tool call is governed by Kernel's Trap Manager.
 */
export function buildMcpGrants(opts: BuildMcpGrantsOptions = {}): GrantSpec[] {
  const policy = opts.policy ?? "ask";
  if (opts.serverIds && opts.serverIds.length > 0) {
    return opts.serverIds.map((id) => ({
      resource_pattern: `/ext/mcp/${id}/*`,
      actions: ["*"],
      policy,
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    }));
  }
  return [
    {
      resource_pattern: "/ext/mcp/*",
      actions: ["*"],
      policy,
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
  ];
}

export function buildSessionGrants(
  opts: { autoApproveProcess?: boolean; mcpPolicy?: "allow" | "ask" | "deny" } = {},
): GrantSpec[] {
  return [
    {
      resource_pattern: "/models/*",
      actions: ["*"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/fs",
      actions: ["*"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/process",
      actions: ["*"],
      policy: opts.autoApproveProcess ? "allow" : "ask",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    ...(opts.mcpPolicy
      ? buildMcpGrants({ policy: opts.mcpPolicy })
      : buildMcpGrants({ policy: opts.autoApproveProcess ? "allow" : "ask" })),
  ];
}
