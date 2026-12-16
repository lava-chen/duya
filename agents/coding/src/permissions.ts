export * from "./permissions/types.js";
export * from "./permissions/shell-classifier.js";
export * from "./permissions/evaluator.js";

import {
  buildContractSlotGrants,
  type ContractBindingPlan,
} from "@duya/plugin";
import type { AgentCommandDescriptor } from "./protocol.js";
import type { CapabilityGrant, GrantPolicy, GrantSpec } from "@duya-ai/protocol";
import {
  normalizePermissionMode,
  type CodingPermissionMode,
  type CodingPermissionPreset,
} from "./permissions/types.js";

function toolApprovalPolicy(
  _mode: CodingPermissionMode,
  _resource: string,
  kernelGrantPolicy?: GrantPolicy,
): GrantPolicy {
  // Coding Harness owns the Ask / Auto / Full Pass policy engine; Kernel ceiling
  // grants default to "allow" unless a caller explicitly requests Kernel-level traps.
  return kernelGrantPolicy ?? "allow";
}

export const codingPermissionCommand = {
  name: "permission",
  description: "Change this session's permission mode",
  argument: "<ask|auto|full-pass>",
  required: true,
  choices: [
    { value: "ask", description: "Ask before write commands or side-effecting tools" },
    { value: "auto", description: "Run safe sandbox commands; ask on high-risk or external actions" },
    { value: "full-pass", description: "Skip prompts within this session's sandbox and grants" },
  ],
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
  /** Optional override for Kernel grant policy on `/process` and `/ext/mcp/*` (defaults to `"allow"`). */
  readonly kernelGrantPolicy?: GrantPolicy;
}

export function buildCodingGrants(
  mode: CodingPermissionMode = "auto",
  options: BuildCodingGrantsOptions = {},
): GrantSpec[] {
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
    grant("/process", ["run"], toolApprovalPolicy(mode, "/process", options.kernelGrantPolicy)),
    grant("/ext/mcp/*", ["*"], toolApprovalPolicy(mode, "/ext/mcp/*", options.kernelGrantPolicy)),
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
  const normalized = normalizePermissionMode(mode) ?? "auto";
  const targetPolicy: GrantPolicy = normalized === "ask" ? "ask" : "allow";
  const rules: Array<{ resource_pattern: string; actions: readonly string[] }> = [
    { resource_pattern: "/process", actions: ["run"] },
    { resource_pattern: "/ext/mcp/*", actions: ["*"] },
  ];
  const changes: Record<string, GrantPolicy> = {};
  for (const rule of rules) {
    const matches = grants.filter((g) =>
      g.resource_pattern === rule.resource_pattern &&
      g.revoked_at_ms === null &&
      g.expires_at_ms === null &&
      (g.policy === "ask" || g.policy === "allow") &&
      Object.values(g.constraints).every((constraint) => constraint === null) &&
      g.actions.length === 1 &&
      (g.actions[0] === rule.actions[0] ||
        // Older Coding sessions use a wildcard for the sole /process action.
        (rule.resource_pattern === "/process" && g.actions[0] === "*"))
    );
    if (matches.length !== 1) {
      throw new Error(`This session does not have a unique Coding Agent grant for ${rule.resource_pattern}`);
    }
    changes[matches[0]!.grant_id] =
      normalized === "auto" && rule.resource_pattern !== "/process" ? "ask" : targetPolicy;
  }
  return changes;
}

type ApprovalState = "not-granted" | "restricted" | GrantPolicy;

/** A display summary, not an authorization decision. The Kernel still evaluates each call. */
export function codingPermissionOverview(grants: readonly CapabilityGrant[], now = Date.now()): {
  standard: boolean; mode: CodingPermissionPreset | null;
  terminal: ApprovalState; mcp: ApprovalState; scopedMcp: boolean; codegraphOnly: boolean;
} {
  const live = grants.filter(rule => rule.revoked_at_ms === null &&
    (rule.expires_at_ms === null || rule.expires_at_ms > now));
  const shell = live.filter(rule => (["/process", "/process/*", "*"].includes(rule.resource_pattern) || rule.resource_pattern.startsWith("/process/")) &&
    rule.actions.some(action => action === "run" || action === "*"));
  const broadMcp = new Set(["*", "/ext/*", "/ext/mcp/*"]);
  const mcp = live.filter(rule => (broadMcp.has(rule.resource_pattern) || rule.resource_pattern.startsWith("/ext/mcp/")) &&
    rule.actions.some(action => action === "call" || action === "*"));
  const summarize = (rows: readonly CapabilityGrant[]): ApprovalState => {
    if (rows.length === 0) return "not-granted";
    if (rows.some(row => row.policy !== rows[0]!.policy ||
      Object.values(row.constraints).some(value => value !== null))) return "restricted";
    return rows[0]!.policy;
  };
  // Only the existing, exact stock rules may be changed. Any additional or
  // conflicting rule keeps the summary visible but the mode controls read-only.
  let standard = false;
  let mode: CodingPermissionPreset | null = null;
  if (shell.length === 1 && mcp.length === 1) {
    try {
      const ids = codingGrantPolicyChanges(live, "ask");
      standard = Object.hasOwn(ids, shell[0]!.grant_id) && Object.hasOwn(ids, mcp[0]!.grant_id);
      if (standard && shell[0]!.policy === "allow") mode = mcp[0]!.policy === "allow" ? "full-pass" : "auto";
      else if (standard && mcp[0]!.policy === "ask") mode = "ask";
    } catch { /* Non-stock permissions stay read-only. */ }
  }
  const scopedMcp = mcp.length > 0 && mcp.every(rule => !broadMcp.has(rule.resource_pattern));
  return { standard, mode, terminal: summarize(shell), mcp: summarize(mcp), scopedMcp,
    codegraphOnly: scopedMcp && mcp.every(rule => rule.resource_pattern.startsWith("/ext/mcp/codegraph-")) };
}
