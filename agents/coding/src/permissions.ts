import {
  buildContractSlotGrants,
  type ContractBindingPlan,
} from "@duya/plugin";
import type { AgentCommandDescriptor } from "./protocol.js";
import type { CapabilityGrant, GrantPolicy, GrantSpec } from "@duya-ai/protocol";

export type CodingPermissionMode = "ask" | "auto-approve";

export const codingPermissionCommand = {
  name: "permission",
  description: "Change this session's permissions",
  argument: "<ask|auto-approve>",
  required: true,
  choices: [
    { value: "ask", description: "Ask before running Shell or MCP tools" },
    { value: "auto-approve", description: "Run Shell and MCP tools without approval" },
  ],
  clientAction: "coding-permission",
} satisfies AgentCommandDescriptor;

function grant(resource: string, actions: string[], policy: GrantPolicy): GrantSpec {
  return {
    resource_pattern: resource,
    actions,
    policy,
    constraints: {
      path_prefixes: null,
      allowed_hosts: null,
      allowed_methods: null,
      allowed_programs: null,
      allowed_harnesses: null,
      max_timeout_ms: null,
      max_bytes: null,
      allowed_secrets: null,
      extra: null,
    },
    expires_at_ms: null,
  };
}

/**
 * Built-in template shared by explorer, reviewer, and worker.
 * External contract bindings are appended; they never replace this name.
 * Dropping it would make those roles fail the Kernel spawn check.
 */
export const CODING_SPAWN_TEMPLATE = "duya-coding";
export const CODING_PLUGIN_ID = "builtin:duya-coding";

export function codingAllowedHarnesses(extraHarnesses: readonly string[] = []): string[] {
  const names: string[] = [];
  for (const name of [CODING_SPAWN_TEMPLATE, ...extraHarnesses]) {
    const trimmed = name.trim();
    if (trimmed.length > 0 && !names.includes(trimmed)) names.push(trimmed);
  }
  return names;
}

export interface BuildCodingGrantsOptions {
  /** Additional harness templates allowed alongside `duya-coding`. */
  readonly extraHarnesses?: readonly string[];
  /** Resolved contract binding plan used to derive slot-scoped spawn and service grants. */
  readonly contractPlan?: ContractBindingPlan;
  /** Consumer plugin id inside `contractPlan` (defaults to `"builtin:duya-coding"`). */
  readonly consumerPluginId?: string;
}

export function buildCodingGrants(
  mode: CodingPermissionMode = "ask",
  options: BuildCodingGrantsOptions = {},
): GrantSpec[] {
  const toolPolicy = mode === "auto-approve" ? "allow" : "ask";
  const baseHarnesses = codingAllowedHarnesses(options.extraHarnesses);
  const slotGrants = options.contractPlan
    ? buildContractSlotGrants(
        options.contractPlan,
        options.consumerPluginId ?? CODING_PLUGIN_ID,
        { baseAllowedHarnesses: baseHarnesses },
      )
    : [
        {
          ...grant("/actors", ["spawn"], "allow"),
          constraints: {
            ...grant("/actors", ["spawn"], "allow").constraints,
            allowed_harnesses: baseHarnesses,
          },
        },
      ];
  const spawnGrant = slotGrants.find(
    (rule) => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"),
  );
  const extraServiceGrants = slotGrants.filter((rule) => rule !== spawnGrant);

  return [
    grant("/models/*", ["*"], "allow"),
    ...(spawnGrant ? [spawnGrant] : []),
    grant("/actors/*", ["wait"], "allow"),
    grant("/fs", ["*"], "allow"),
    grant("/process", ["run"], toolPolicy),
    grant("/ext/mcp/*", ["*"], toolPolicy),
    // Keep `/actors` `list` separate so `spawn` stays constrained by `allowed_harnesses`.
    grant("/actors", ["list"], "allow"),
    grant("/actors/*", ["send", "wait", "cancel", "kill", "read_entries"], "allow"),
    ...extraServiceGrants,
  ];
}

export function codingGrantPolicyChanges(
  grants: ReadonlyArray<CapabilityGrant>,
  mode: CodingPermissionMode,
): Record<string, GrantPolicy> {
  const approvalGrants = buildCodingGrants().filter((grant) => grant.policy === "ask");
  const policy = mode === "ask" ? "ask" : "allow";
  return Object.fromEntries(approvalGrants.map((rule) => {
    const matches = grants.filter((grant) =>
      grant.resource_pattern === rule.resource_pattern &&
      grant.revoked_at_ms === null &&
      grant.expires_at_ms === null &&
      (grant.policy === "ask" || grant.policy === "allow") &&
      Object.values(grant.constraints).every((constraint) => constraint === null) &&
      grant.actions.length === 1 &&
      (grant.actions[0] === rule.actions[0] ||
        // Older Coding sessions use a wildcard for the sole /process action.
        (rule.resource_pattern === "/process" && grant.actions[0] === "*"))
    );
    if (matches.length !== 1) {
      throw new Error(`This session does not have a unique Coding Agent grant for ${rule.resource_pattern}`);
    }
    return [matches[0]!.grant_id, policy];
  }));
}
