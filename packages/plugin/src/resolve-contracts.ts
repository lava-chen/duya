import { z } from "zod";
import type { ContractSlotBindingRecord, GrantPolicy, GrantSpec } from "@duya-ai/protocol";
import {
  ContractSlotAuthoritySchema,
  isHarnessTemplateTrustTier,
  type ContractConsume,
  type ContractSlotAuthority,
  type HarnessTemplateTrustTier,
  type PluginManifest,
  type PluginUserConfig,
} from "./manifest.js";
import type { DiscoveredPlugin } from "./plan.js";

/**
 * Capability ids follow `<namespace>/v<major>` or `<namespace>/v<major>.<minor>`.
 * Major versions must match exactly (`/v2` never satisfies `/v1`). Within the same
 * major version, a higher minor version is backwards-compatible with a lower minor
 * version (`duya.agent.coding/v1.2` satisfies `duya.agent.coding/v1` and `/v1.1`).
 */
const CAPABILITY_ID_RE = /^([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*)\/v([1-9]\d*)(?:\.(\d+))?$/;

export const CONTRACT_BINDING_PLAN_SCHEMA_VERSION = 1 as const;

/**
 * Standard process environment variable carrying a consumer harness's serialized
 * `ConsumerBindingPlan` (schemaVersion 1). Intentionally does not start with
 * `DUYA_` because Kernel strips `DUYA_*` keys from `HarnessSpec::Command` env.
 */
export const HARNESS_CONTRACT_BINDINGS_ENV = "AGENT_CONTRACT_BINDINGS";

export interface ParsedCapabilityId {
  readonly raw: string;
  readonly name: string;
  readonly major: number;
  readonly minor: number;
}

export function parseCapabilityId(raw: string): ParsedCapabilityId | null {
  const match = CAPABILITY_ID_RE.exec(raw);
  if (!match) return null;
  const name = match[1]!;
  const major = Number(match[2]);
  const minor = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || major < 1 || !Number.isSafeInteger(minor) || minor < 0) {
    return null;
  }
  return { raw, name, major, minor };
}

export function formatMajorCapabilityId(parsed: Pick<ParsedCapabilityId, "name" | "major">): string {
  return `${parsed.name}/v${parsed.major}`;
}

export function isCapabilityCompatible(
  provided: ParsedCapabilityId,
  consumed: ParsedCapabilityId,
): boolean {
  return (
    provided.name === consumed.name &&
    provided.major === consumed.major &&
    provided.minor >= consumed.minor
  );
}

export function compareCapabilityVersions(
  a: Pick<ParsedCapabilityId, "major" | "minor">,
  b: Pick<ParsedCapabilityId, "major" | "minor">,
): number {
  return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
}

export interface ContractDiagnostic {
  readonly level: "warn" | "error";
  readonly code: string;
  readonly message: string;
  readonly pluginId?: string;
  readonly consumerPluginId?: string;
  readonly slot?: string;
  readonly capability?: string;
}

export type BindingSelectionSource =
  | "slot_binding"
  | "contract_binding"
  | "preferred"
  | "priority";

export type InactivePluginReason =
  | "disabled"
  | "entrypoint_unresolved"
  | "execution_unauthorized"
  | "harness_name_conflict"
  | "invalid_contract"
  | "required_contract_missing"
  | "dependency_cycle";

export const SlotContractBindingSchema = z.object({
  slot: z.string().min(1),
  capability: z.string().min(1),
  resolvedCapability: z.string().min(1),
  kind: z.string().min(1),
  providerPluginId: z.string().min(1),
  providerVersion: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  resource: z.string().min(1).optional(),
  actions: z.array(z.string().min(1)).optional(),
  optional: z.boolean(),
  authority: ContractSlotAuthoritySchema.optional(),
  source: z.enum(["slot_binding", "contract_binding", "preferred", "priority"]),
});
export type SlotContractBinding = z.infer<typeof SlotContractBindingSchema>;

export const ConsumerBindingPlanSchema = z.object({
  schemaVersion: z.literal(CONTRACT_BINDING_PLAN_SCHEMA_VERSION),
  consumerPluginId: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  slots: z.record(z.string().min(1), SlotContractBindingSchema),
});
export type ConsumerBindingPlan = z.infer<typeof ConsumerBindingPlanSchema>;

export const InactivePluginRecordSchema = z.object({
  pluginId: z.string().min(1),
  reason: z.enum([
    "disabled",
    "entrypoint_unresolved",
    "execution_unauthorized",
    "harness_name_conflict",
    "invalid_contract",
    "required_contract_missing",
    "dependency_cycle",
  ]),
  detail: z.string().optional(),
});
export type InactivePluginRecord = z.infer<typeof InactivePluginRecordSchema>;

export const ContractBindingPlanSchema = z.object({
  schemaVersion: z.literal(CONTRACT_BINDING_PLAN_SCHEMA_VERSION),
  consumers: z.record(z.string().min(1), ConsumerBindingPlanSchema),
  activePluginIds: z.array(z.string().min(1)),
  inactivePlugins: z.array(InactivePluginRecordSchema),
  digest: z.string().min(1),
});
export type ContractBindingPlan = z.infer<typeof ContractBindingPlanSchema>;

export interface ResolvedContractBinding {
  readonly slot: string;
  readonly capability: string;
  readonly resolvedCapability: string;
  readonly kind: string;
  readonly consumerPluginId: string;
  readonly providerPluginId: string;
  readonly providerVersion: string;
  readonly harnessName?: string;
  readonly resource?: string;
  readonly actions?: readonly string[];
  readonly pluginDir: string;
  readonly optional: boolean;
  readonly authority?: ContractSlotAuthority;
  readonly source: BindingSelectionSource;
}

export interface ActivePluginRecord {
  readonly pluginId: string;
  readonly version: string;
  readonly pluginDir: string;
  readonly source: string;
  readonly harnessName?: string;
}

export interface HarnessTemplateCandidate {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly harnessName: string;
  readonly trustTier: HarnessTemplateTrustTier;
}

export interface ContractResolution {
  readonly plan: ContractBindingPlan;
  readonly bindings: readonly ResolvedContractBinding[];
  readonly activePlugins: readonly ActivePluginRecord[];
  readonly inactivePlugins: readonly InactivePluginRecord[];
  readonly diagnostics: readonly ContractDiagnostic[];
  /** Active, trust-allowlisted harness templates contributed by any active plugin. */
  readonly harnessTemplates: readonly HarnessTemplateCandidate[];
}

export interface ResolveContractBindingsParams {
  readonly plugins: readonly DiscoveredPlugin[];
  readonly config?: PluginUserConfig;
  /** Local hosts supply their executable-plugin authorization decision. */
  readonly isExecutionAuthorized?: (plugin: DiscoveredPlugin) => boolean;
  /**
   * Optional entrypoint validator matching `resolveClientActivationPlan`.
   * When provided, agent plugins whose entrypoint is missing or escapes
   * `pluginDir` are marked inactive before contract resolution so consumers
   * never bind to an unstartable harness.
   */
  readonly resolveEntryPath?: (pluginDir: string, relPath: string) => string | null;
}

interface ContractOffer {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly pluginVersion: string;
  readonly kind: string;
  readonly capabilityId: string;
  readonly parsedCapability: ParsedCapabilityId;
  readonly harnessName?: string;
  readonly resource?: string;
  readonly actions?: readonly string[];
  readonly priority: number;
  readonly trustTier?: string;
  readonly trusted: boolean;
}

interface ValidatedConsume {
  readonly raw: ContractConsume;
  readonly optional: boolean;
  readonly parsedCapability: ParsedCapabilityId;
}

interface IndexedPlugin {
  readonly plugin: DiscoveredPlugin;
  readonly enabled: boolean;
  readonly offers: ContractOffer[];
  readonly consumes: ValidatedConsume[];
  readonly agentTrustTier?: HarnessTemplateTrustTier;
}

interface SlotCandidateSelection {
  readonly binding: ResolvedContractBinding | null;
  readonly diagnostics: ContractDiagnostic[];
  readonly missingRequired: boolean;
}

const FALLBACK = "Falling back to remaining contract binding rules.";

export function formatContractDiagnostic(diagnostic: ContractDiagnostic): string {
  return JSON.stringify({
    level: diagnostic.level,
    code: diagnostic.code,
    ...(diagnostic.consumerPluginId ? { consumerPluginId: diagnostic.consumerPluginId } : {}),
    ...(diagnostic.pluginId ? { pluginId: diagnostic.pluginId } : {}),
    ...(diagnostic.slot ? { slot: diagnostic.slot } : {}),
    ...(diagnostic.capability ? { capability: diagnostic.capability } : {}),
    message: diagnostic.message,
  });
}

export function serializeConsumerBindingPlan(plan: ConsumerBindingPlan): string {
  const sortedSlots: Record<string, SlotContractBinding> = {};
  for (const key of Object.keys(plan.slots).sort((a, b) => a.localeCompare(b))) {
    sortedSlots[key] = plan.slots[key]!;
  }
  return JSON.stringify({
    schemaVersion: plan.schemaVersion,
    consumerPluginId: plan.consumerPluginId,
    ...(plan.harnessName ? { harnessName: plan.harnessName } : {}),
    slots: sortedSlots,
  });
}

export function parseConsumerBindingPlan(raw: unknown): ConsumerBindingPlan {
  return ConsumerBindingPlanSchema.parse(raw);
}

export function parseContractBindingPlan(raw: unknown): ContractBindingPlan {
  return ContractBindingPlanSchema.parse(raw);
}

export function readConsumerBindingPlanFromEnv(
  env?: Readonly<Record<string, string | undefined>>,
): ConsumerBindingPlan | null {
  const source = env ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const raw = source?.[HARNESS_CONTRACT_BINDINGS_ENV];
  if (!raw || !raw.trim()) return null;
  try {
    return parseConsumerBindingPlan(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function buildHarnessContractEnv(
  plan: ContractBindingPlan,
  consumerPluginId: string,
): Record<string, string> {
  const consumerPlan = plan.consumers[consumerPluginId];
  if (!consumerPlan) return {};
  return {
    [HARNESS_CONTRACT_BINDINGS_ENV]: serializeConsumerBindingPlan(consumerPlan),
  };
}

export function extractBoundHarnessNames(
  plan: ContractBindingPlan,
  consumerPluginId: string,
  options: { includeSelf?: boolean; selfHarnessName?: string } = {},
): string[] {
  const consumerPlan = plan.consumers[consumerPluginId];
  if (!consumerPlan) return [];
  const names: string[] = [];
  for (const slot of Object.values(consumerPlan.slots)) {
    if (slot.kind !== "harness" || !slot.harnessName) continue;
    if (!options.includeSelf && options.selfHarnessName && slot.harnessName === options.selfHarnessName) {
      continue;
    }
    if (!names.includes(slot.harnessName)) names.push(slot.harnessName);
  }
  return names;
}

function emptyGrantConstraints(): GrantSpec["constraints"] {
  return {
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
}

/**
 * Derives Kernel capability grants for a consumer's resolved contract slots:
 * - Constrained `/actors` `spawn` grant with `allowed_harnesses` for harness slots
 *   (union of `baseAllowedHarnesses` and bound harness slot targets).
 * - Resource/service grants only when a trusted caller explicitly supplies a
 *   policy, attenuated by `slot.authority.allowedActions` when declared.
 */
export function buildContractSlotGrants(
  plan: ContractBindingPlan,
  consumerPluginId: string,
  options: {
    baseAllowedHarnesses?: readonly string[];
    serviceGrantPolicy?: GrantPolicy;
  } = {},
): GrantSpec[] {
  const grants: GrantSpec[] = [];
  const consumerPlan = plan.consumers[consumerPluginId];

  const allowedHarnesses: string[] = [];
  for (const raw of [
    ...(options.baseAllowedHarnesses ?? []),
    ...extractBoundHarnessNames(plan, consumerPluginId, { includeSelf: true }),
  ]) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !allowedHarnesses.includes(trimmed)) {
      allowedHarnesses.push(trimmed);
    }
  }
  // The Kernel treats this as a set, so sort it to keep the grant — and the
  // binding plan digest — independent of plugin discovery order.
  allowedHarnesses.sort((a, b) => a.localeCompare(b));
  if (allowedHarnesses.length > 0) {
    grants.push({
      resource_pattern: "/actors",
      actions: ["spawn"],
      policy: "allow",
      constraints: {
        ...emptyGrantConstraints(),
        allowed_harnesses: allowedHarnesses,
      },
      expires_at_ms: null,
    });
  }

  if (consumerPlan && options.serviceGrantPolicy !== undefined) {
    const policy = options.serviceGrantPolicy;
    for (const slotKey of Object.keys(consumerPlan.slots).sort((a, b) => a.localeCompare(b))) {
      const slot = consumerPlan.slots[slotKey]!;
      if (slot.kind === "harness" || !slot.resource) continue;
      const effectiveActions = withoutUnscopedActorSpawn(
        slot.resource,
        computeEffectiveSlotActions(slot.actions, slot.authority?.allowedActions),
      );
      if (effectiveActions.length === 0) continue;
      grants.push({
        resource_pattern: slot.resource,
        actions: effectiveActions,
        policy,
        constraints: emptyGrantConstraints(),
        expires_at_ms: null,
      });
    }
  }

  return grants;
}

/**
 * Converts a consumer's resolved `ConsumerBindingPlan` into the Kernel wire
 * representation passed to `harnesses.register(..., { contractSlots })`.
 */
export function toKernelContractSlots(
  plan: ContractBindingPlan,
  consumerPluginId: string,
): Record<string, ContractSlotBindingRecord> {
  const consumerPlan = plan.consumers[consumerPluginId];
  if (!consumerPlan) return {};
  const result: Record<string, ContractSlotBindingRecord> = {};
  for (const slotKey of Object.keys(consumerPlan.slots).sort((a, b) => a.localeCompare(b))) {
    const slot = consumerPlan.slots[slotKey]!;
    result[slotKey] = {
      slot: slot.slot,
      capability: slot.capability,
      resolved_capability: slot.resolvedCapability,
      kind: slot.kind,
      provider_plugin_id: slot.providerPluginId,
      ...(slot.harnessName ? { harness_template: slot.harnessName } : {}),
      ...(slot.resource ? { resource: slot.resource } : {}),
      ...(slot.actions ? { actions: [...slot.actions] } : {}),
      optional: slot.optional,
      ...(slot.authority
        ? {
            authority: {
              ...(slot.authority.maxGrants
                ? {
                    max_grants: slot.authority.maxGrants.map((rule) => ({
                      resource_pattern: rule.resource,
                      actions: [...rule.actions],
                    })),
                  }
                : {}),
              read_only_workspace: slot.authority.readOnlyWorkspace === true,
              ...(slot.authority.maxSpawnDepth !== undefined
                ? { max_spawn_depth: slot.authority.maxSpawnDepth }
                : {}),
              ...(slot.authority.allowedActions
                ? { allowed_actions: [...slot.authority.allowedActions] }
                : {}),
            },
          }
        : {}),
    };
  }
  return result;
}

function withoutUnscopedActorSpawn(resource: string, actions: string[]): string[] {
  // Actor spawn allowlists come only from bound slots and registered private workers.
  if (!["*", "/*", "/actors", "/actors/*"].includes(resource)) return actions;
  return actions.filter(action => action !== "spawn" && action !== "*");
}

export interface BuildAgentSessionGrantsOptions {
  /** Default policy for `agent.requires.resources` entries (default `"allow"`). */
  readonly defaultResourcePolicy?: GrantPolicy;
  /** Optional per-resource policy overrides keyed by resource pattern (e.g. `"/process": "ask"`). */
  readonly resourcePolicies?: Readonly<Record<string, GrantPolicy>>;
  /**
   * Host decision applied to resources the manifest marks `policy: "ask"`.
   *
   * A manifest baseline can only ever *narrow* — it declares that a resource is
   * approval-gated by default. The host and the user still own the actual
   * authorization, so a host running in auto-approve may grant these outright.
   * When unset, the manifest baseline is used unchanged.
   */
  readonly approvalGatedPolicy?: GrantPolicy;
  /** Explicit host policy for service grants; omitted means no service grants. */
  readonly serviceGrantPolicy?: GrantPolicy;
  /** The caller's registered private workers, alongside bound contract slots. */
  readonly baseAllowedHarnesses?: readonly string[];
}

/**
 * Generic Kernel session grant builder for any Agent plugin manifest + resolved
 * `ContractBindingPlan`. Derives model grants, declared resource grants, slot-scoped
 * harness spawn allowlists, actor supervision grants, and attenuated service grants.
 */
export function buildAgentSessionGrants(
  manifest: PluginManifest,
  plan: ContractBindingPlan,
  options: BuildAgentSessionGrantsOptions = {},
): GrantSpec[] {
  const grants: GrantSpec[] = [];
  const defaultPolicy = options.defaultResourcePolicy ?? "allow";

  const models = manifest.agent?.requires?.models ?? [];
  if (models.includes("*")) {
    grants.push({
      resource_pattern: "/models/*",
      actions: ["*"],
      policy: "allow",
      constraints: emptyGrantConstraints(),
      expires_at_ms: null,
    });
  } else {
    for (const profile of new Set(models)) {
      const trimmed = profile.trim();
      if (!trimmed) continue;
      grants.push({
        resource_pattern: `/models/${trimmed}`,
        actions: ["*"],
        policy: "allow",
        constraints: emptyGrantConstraints(),
        expires_at_ms: null,
      });
    }
  }

  for (const requirement of manifest.agent?.requires?.resources ?? []) {
    const actions = withoutUnscopedActorSpawn(
      requirement.resource,
      [...new Set(requirement.actions.map((a) => a.trim()).filter(Boolean))],
    );
    if (actions.length === 0) continue;
    const hostPolicy = options.resourcePolicies?.[requirement.resource] ?? defaultPolicy;
    const policy = requirement.policy === "deny" || hostPolicy === "deny" ? "deny"
      : requirement.policy === "ask" ? options.approvalGatedPolicy ?? "ask"
      : hostPolicy;
    grants.push({
      resource_pattern: requirement.resource,
      actions,
      policy,
      constraints: emptyGrantConstraints(),
      expires_at_ms: null,
    });
  }

  const slotGrants = buildContractSlotGrants(plan, manifest.id, {
    baseAllowedHarnesses: options.baseAllowedHarnesses,
    serviceGrantPolicy: options.serviceGrantPolicy,
  });
  const hasSpawnGrant = slotGrants.some(
    (rule) => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"),
  );
  grants.push(...slotGrants);

  if (hasSpawnGrant) {
    grants.push(
      {
        resource_pattern: "/actors",
        actions: ["list"],
        policy: "allow",
        constraints: emptyGrantConstraints(),
        expires_at_ms: null,
      },
      {
        resource_pattern: "/actors/*",
        actions: ["send", "wait", "cancel", "kill", "read_entries"],
        policy: "allow",
        constraints: emptyGrantConstraints(),
        expires_at_ms: null,
      },
    );
  }

  return grants;
}

function computeEffectiveSlotActions(
  providerActions?: readonly string[],
  allowedActions?: readonly string[],
): string[] {
  const clean = (items?: readonly string[]) =>
    [...new Set((items ?? []).map((item) => item.trim()).filter((item) => item.length > 0))];
  const provided = clean(providerActions);
  const ceiling = clean(allowedActions);
  if (provided.length > 0 && ceiling.length > 0) {
    const ceilingSet = new Set(ceiling);
    return provided.filter((action) => ceilingSet.has(action));
  }
  if (ceiling.length > 0) return ceiling;
  return provided;
}

/**
 * Late-binds `contracts.consumes` across all discovered plugins using fixed-point
 * dependency resolution:
 * - Validates versioned capability ids (`<name>/v<major>[.<minor>]`)
 * - Supports consumer+slot overrides (`slotBindings`) and global overrides (`contractBindings`)
 * - Blocks activation of plugins whose required dependencies are missing, unavailable, or cyclic
 * - Propagates deactivation transitively and emits a stable versioned `ContractBindingPlan`
 */
export function resolveContractBindings(params: ResolveContractBindingsParams): ContractResolution {
  const diagnostics: ContractDiagnostic[] = [];
  const seenDiagnostics = new Set<string>();
  const recordDiagnostic = (diagnostic: ContractDiagnostic) => {
    const key = [
      diagnostic.code,
      diagnostic.consumerPluginId ?? "",
      diagnostic.pluginId ?? "",
      diagnostic.capability ?? "",
      diagnostic.slot ?? "",
      diagnostic.message,
    ].join("\0");
    if (seenDiagnostics.has(key)) return;
    seenDiagnostics.add(key);
    diagnostics.push(diagnostic);
  };

  const config = params.config ?? {};
  const disabled = new Set(config.disabled ?? []);
  const enabledAllow = config.enabled && config.enabled.length > 0 ? new Set(config.enabled) : null;
  const isEnabled = (id: string) => !disabled.has(id) && (!enabledAllow || enabledAllow.has(id));

  // 1. Deduplicate discovered plugins (later source wins, preserving warning).
  const deduped = new Map<string, DiscoveredPlugin>();
  for (const plugin of params.plugins) {
    const prev = deduped.get(plugin.manifest.id);
    if (prev) {
      recordDiagnostic({
        level: "warn",
        code: "DUPLICATE_PLUGIN_ID",
        pluginId: plugin.manifest.id,
        message: `Plugin "${plugin.manifest.id}" from ${plugin.source} overrides an earlier manifest from ${prev.source}.`,
      });
    }
    deduped.set(plugin.manifest.id, plugin);
  }

  // Sort plugin ids deterministically for stable diagnostics, conflicts, and plan output.
  const sortedIds = [...deduped.keys()].sort((a, b) => a.localeCompare(b));
  const inactiveReasons = new Map<string, InactivePluginRecord>();
  const indexed = new Map<string, IndexedPlugin>();

  const deactivate = (pluginId: string, reason: InactivePluginReason, detail?: string) => {
    if (!inactiveReasons.has(pluginId)) {
      inactiveReasons.set(pluginId, { pluginId, reason, ...(detail ? { detail } : {}) });
    }
  };

  // 2. Index offers, consumes, entrypoint availability, and harness name ownership.
  for (const id of sortedIds) {
    const plugin = deduped.get(id)!;
    const enabled = isEnabled(id);
    if (!enabled) {
      deactivate(id, "disabled", "Plugin is disabled by configuration.");
    }
    if (enabled && plugin.manifest.agent && params.isExecutionAuthorized?.(plugin) === false) {
      deactivate(id, "execution_unauthorized", "Plugin execution has not been authorized by the host.");
      recordDiagnostic({
        level: "warn", code: "HARNESS_EXECUTION_UNAUTHORIZED", pluginId: id,
        message: `Plugin "${id}" requires host authorization before its Harness can run.`,
      });
    }

    let entrypointValid = true;
    if (enabled && params.resolveEntryPath && plugin.manifest.agent) {
      entrypointValid = validateAgentEntrypoint(plugin, params.resolveEntryPath);
      if (!entrypointValid) {
        const harnessName = plugin.manifest.agent.harnessName ?? plugin.manifest.agent.name;
        recordDiagnostic({
          level: "warn",
          code: "HARNESS_ENTRY_UNRESOLVED",
          pluginId: id,
          message: `Plugin "${id}" was not activated as harness "${harnessName}" because its entrypoint is missing or leaves the plugin directory.`,
        });
        deactivate(id, "entrypoint_unresolved", `Entrypoint for harness "${harnessName}" could not be resolved.`);
      }
    }

    const offers = indexOffers(plugin, enabled && entrypointValid, recordDiagnostic);
    const { consumes, invalidRequiredDetail } = validateConsumes(plugin, enabled, recordDiagnostic);
    if (enabled && invalidRequiredDetail) {
      deactivate(id, "invalid_contract", invalidRequiredDetail);
    }

    const agentTrust = plugin.manifest.agent?.trustTier;
    const agentTrustTier = isHarnessTemplateTrustTier(agentTrust) ? agentTrust : undefined;
    if (enabled && agentTrust && !agentTrustTier && offers.every((offer) => offer.kind !== "harness")) {
      recordDiagnostic({
        level: "warn",
        code: "HARNESS_TRUST_REJECTED",
        pluginId: id,
        message: `Agent "${id}" uses trust tier "${agentTrust}", which cannot register a harness template.`,
      });
    }

    indexed.set(id, {
      plugin,
      enabled,
      offers,
      consumes,
      agentTrustTier,
    });
  }

  // Harness template names are owned by the first plugin that declares them in
  // discovery order, so no plugin can impersonate another plugin's harness.
  resolveHarnessNameConflicts([...deduped.keys()], indexed, inactiveReasons, deactivate, recordDiagnostic, params.resolveEntryPath);

  // 3. Fixed-point dependency resolution with transitive deactivation and required cycle rejection.
  const activeIds = new Set<string>(sortedIds.filter((id) => !inactiveReasons.has(id)));
  let finalBindingsByConsumer = new Map<string, ResolvedContractBinding[]>();
  let finalSlotDiagnostics: ContractDiagnostic[] = [];

  for (let iteration = 0; iteration <= sortedIds.length + 1; iteration++) {
    const tentativeBindings = new Map<string, ResolvedContractBinding[]>();
    const passDiagnostics: ContractDiagnostic[] = [];
    const newlyDeactivated: Array<{
      pluginId: string;
      reason: InactivePluginReason;
      detail: string;
      diagnostics: ContractDiagnostic[];
    }> = [];

    for (const id of sortedIds) {
      if (!activeIds.has(id)) continue;
      const consumer = indexed.get(id)!;
      const consumerBindings: ResolvedContractBinding[] = [];
      const missingDiagnostics: ContractDiagnostic[] = [];
      let missingDetail: string | undefined;

      for (const consume of consumer.consumes) {
        const result = selectSlotBinding(
          consumer,
          consume,
          indexed,
          activeIds,
          inactiveReasons,
          config,
        );
        if (result.binding) {
          consumerBindings.push(result.binding);
        }
        if (result.missingRequired) {
          missingDiagnostics.push(...result.diagnostics);
          missingDetail ??= `Required slot "${consume.raw.slot}" (${consume.raw.capability}) has no active compatible provider.`;
        } else {
          passDiagnostics.push(...result.diagnostics);
        }
      }

      if (missingDetail) {
        newlyDeactivated.push({
          pluginId: id,
          reason: "required_contract_missing",
          detail: missingDetail,
          diagnostics: missingDiagnostics,
        });
      } else {
        tentativeBindings.set(id, consumerBindings);
      }
    }

    if (newlyDeactivated.length > 0) {
      for (const failed of newlyDeactivated) {
        activeIds.delete(failed.pluginId);
        deactivate(failed.pluginId, failed.reason, failed.detail);
        for (const diag of failed.diagnostics) recordDiagnostic(diag);
      }
      continue;
    }

    // Check cycles across required non-self dependencies (`consumer !== provider`).
    const requiredCycleGroups = findNonTrivialSccs(
      activeIds,
      collectNonSelfEdges(tentativeBindings, (binding) => !binding.optional),
    );
    if (requiredCycleGroups.length > 0) {
      for (const group of requiredCycleGroups) {
        const members = [...group].sort((a, b) => a.localeCompare(b));
        const chain = [...members, members[0]!].join(" -> ");
        for (const memberId of members) {
          activeIds.delete(memberId);
          deactivate(memberId, "dependency_cycle", `Circular required contract dependency: ${chain}`);
          recordDiagnostic({
            level: "error",
            code: "CONTRACT_DEPENDENCY_CYCLE",
            pluginId: memberId,
            consumerPluginId: memberId,
            message: `Plugin "${memberId}" cannot activate because of a circular required contract dependency: ${chain}.`,
          });
        }
      }
      continue;
    }

    finalBindingsByConsumer = tentativeBindings;
    finalSlotDiagnostics = passDiagnostics;
    break;
  }

  // 4. Break any remaining non-self cycles involving optional edges so the final graph is a DAG.
  breakOptionalDependencyCycles(activeIds, finalBindingsByConsumer, recordDiagnostic);

  // Record converged diagnostics for active plugins.
  for (const diag of finalSlotDiagnostics) {
    recordDiagnostic(diag);
  }

  // Warn on slotBindings entries targeting unknown slots on active consumers.
  for (const [consumerId, slotMap] of Object.entries(config.slotBindings ?? {})) {
    if (!activeIds.has(consumerId)) continue;
    const consumer = indexed.get(consumerId)!;
    const declaredSlots = new Set(consumer.plugin.manifest.contracts?.consumes?.map((c) => c.slot) ?? []);
    for (const slot of Object.keys(slotMap).sort((a, b) => a.localeCompare(b))) {
      if (!declaredSlots.has(slot)) {
        recordDiagnostic({
          level: "warn",
          code: "CONTRACT_SLOT_BINDING_UNKNOWN_SLOT",
          consumerPluginId: consumerId,
          slot,
          message: `Slot binding "${consumerId}.${slot}" does not match any consumed contract slot on "${consumerId}".`,
        });
      }
    }
  }

  // 5. Build deterministic outputs & stable versioned Binding Plan.
  const bindings: ResolvedContractBinding[] = [];
  const activePlugins: ActivePluginRecord[] = [];
  const consumers: Record<string, ConsumerBindingPlan> = {};

  for (const id of sortedIds) {
    if (!activeIds.has(id)) continue;
    const entry = indexed.get(id)!;
    const harnessName = entry.plugin.manifest.agent?.harnessName;
    activePlugins.push({
      pluginId: id,
      version: entry.plugin.manifest.version,
      pluginDir: entry.plugin.pluginDir,
      source: entry.plugin.source,
      ...(harnessName ? { harnessName } : {}),
    });

    const consumerBindings = [...(finalBindingsByConsumer.get(id) ?? [])].sort((a, b) =>
      a.slot.localeCompare(b.slot),
    );
    bindings.push(...consumerBindings);

    if (entry.plugin.manifest.contracts?.consumes && entry.plugin.manifest.contracts.consumes.length > 0) {
      const slots: Record<string, SlotContractBinding> = {};
      for (const binding of consumerBindings) {
        slots[binding.slot] = {
          slot: binding.slot,
          capability: binding.capability,
          resolvedCapability: binding.resolvedCapability,
          kind: binding.kind,
          providerPluginId: binding.providerPluginId,
          providerVersion: binding.providerVersion,
          ...(binding.harnessName ? { harnessName: binding.harnessName } : {}),
          ...(binding.resource ? { resource: binding.resource } : {}),
          ...(binding.actions ? { actions: [...binding.actions] } : {}),
          optional: binding.optional,
          ...(binding.authority ? { authority: binding.authority } : {}),
          source: binding.source,
        };
      }
      consumers[id] = {
        schemaVersion: CONTRACT_BINDING_PLAN_SCHEMA_VERSION,
        consumerPluginId: id,
        ...(harnessName ? { harnessName } : {}),
        slots,
      };
    }
  }

  const inactivePlugins = sortedIds
    .filter((id) => inactiveReasons.has(id))
    .map((id) => inactiveReasons.get(id)!);
  const activePluginIds = activePlugins.map((entry) => entry.pluginId);

  const planWithoutDigest = {
    schemaVersion: CONTRACT_BINDING_PLAN_SCHEMA_VERSION,
    consumers,
    activePluginIds,
    inactivePlugins,
  };
  const plan: ContractBindingPlan = {
    ...planWithoutDigest,
    digest: `sha256-${sha256Hex(JSON.stringify(planWithoutDigest))}`,
  };

  const harnessTemplates = collectHarnessTemplates(sortedIds, indexed, activeIds);
  return {
    plan,
    bindings,
    activePlugins,
    inactivePlugins,
    diagnostics,
    harnessTemplates,
  };
}

function validateAgentEntrypoint(
  plugin: DiscoveredPlugin,
  resolveEntryPath: (pluginDir: string, relPath: string) => string | null,
): boolean {
  const entry = plugin.manifest.agent?.entrypoint;
  if (!entry || entry.args.length === 0) return false;
  for (const arg of entry.args) {
    if (arg.startsWith("./") || arg.startsWith("../")) {
      if (!resolveEntryPath(plugin.pluginDir, arg)) return false;
    }
  }
  return true;
}

function indexOffers(
  plugin: DiscoveredPlugin,
  emitTrustWarnings: boolean,
  recordDiagnostic: (diagnostic: ContractDiagnostic) => void,
): ContractOffer[] {
  const offers: ContractOffer[] = [];
  const manifest = plugin.manifest;
  const declaredHarness = manifest.agent?.harnessName;

  for (const provide of manifest.contracts?.provides ?? []) {
    const parsedCapability = parseCapabilityId(provide.id);
    if (!parsedCapability) {
      if (emitTrustWarnings) {
        recordDiagnostic({
          level: "warn",
          code: "CONTRACT_CAPABILITY_INVALID",
          pluginId: manifest.id,
          capability: provide.id,
          message: `Provided contract "${provide.id}" on "${manifest.id}" must use "<name>/v<major>[.<minor>]" syntax.`,
        });
      }
      continue;
    }

    if (provide.kind === "harness") {
      if (!provide.harnessName || !declaredHarness || provide.harnessName !== declaredHarness) {
        if (emitTrustWarnings) {
          recordDiagnostic({
            level: "warn",
            code: "CONTRACT_PROVIDER_INVALID",
            pluginId: manifest.id,
            capability: provide.id,
            message: `Harness contract "${provide.id}" on "${manifest.id}" must set harnessName to the plugin agent harnessName.`,
          });
        }
        continue;
      }
      const trusted = isHarnessTemplateTrustTier(provide.trustTier);
      if (emitTrustWarnings && !trusted) {
        recordDiagnostic({
          level: "warn",
          code: "HARNESS_TRUST_REJECTED",
          pluginId: manifest.id,
          capability: provide.id,
          message: `Harness contract "${provide.id}" on "${manifest.id}" uses trust tier "${provide.trustTier ?? "unset"}", which cannot register a harness template.`,
        });
      }
      offers.push({
        pluginId: manifest.id,
        pluginDir: plugin.pluginDir,
        pluginVersion: manifest.version,
        kind: provide.kind,
        capabilityId: provide.id,
        parsedCapability,
        harnessName: provide.harnessName,
        priority: provide.priority ?? 0,
        trustTier: provide.trustTier,
        trusted,
      });
      continue;
    }

    // Non-harness contracts (e.g. "resource", "service") participate in discovery
    // and versioned slot binding without registering a spawnable harness template.
    offers.push({
      pluginId: manifest.id,
      pluginDir: plugin.pluginDir,
      pluginVersion: manifest.version,
      kind: provide.kind,
      capabilityId: provide.id,
      parsedCapability,
      ...(provide.resource ? { resource: provide.resource } : {}),
      ...(provide.actions ? { actions: [...provide.actions] } : {}),
      priority: provide.priority ?? 0,
      trustTier: provide.trustTier,
      trusted: true,
    });
  }

  return offers;
}

function validateConsumes(
  plugin: DiscoveredPlugin,
  enabled: boolean,
  recordDiagnostic: (diagnostic: ContractDiagnostic) => void,
): { consumes: ValidatedConsume[]; invalidRequiredDetail?: string } {
  const consumes: ValidatedConsume[] = [];
  const seenSlots = new Map<string, boolean>();
  let invalidRequiredDetail: string | undefined;

  for (const consume of plugin.manifest.contracts?.consumes ?? []) {
    const optional = consume.optional === true;
    const prevOptional = seenSlots.get(consume.slot);
    if (prevOptional !== undefined) {
      const blocksActivation = !optional || !prevOptional;
      if (enabled) {
        recordDiagnostic({
          level: blocksActivation ? "error" : "warn",
          code: "CONTRACT_DUPLICATE_SLOT",
          pluginId: plugin.manifest.id,
          consumerPluginId: plugin.manifest.id,
          slot: consume.slot,
          capability: consume.capability,
          message: `Plugin "${plugin.manifest.id}" declares duplicate contract slot "${consume.slot}".`,
        });
      }
      if (blocksActivation) {
        invalidRequiredDetail ??= `Duplicate required contract slot "${consume.slot}".`;
      }
      continue;
    }
    seenSlots.set(consume.slot, optional);

    const parsedCapability = parseCapabilityId(consume.capability);
    if (!parsedCapability) {
      if (enabled) {
        recordDiagnostic({
          level: optional ? "warn" : "error",
          code: "CONTRACT_CAPABILITY_INVALID",
          pluginId: plugin.manifest.id,
          consumerPluginId: plugin.manifest.id,
          slot: consume.slot,
          capability: consume.capability,
          message: `Consumed contract "${consume.capability}" for slot "${consume.slot}" on "${plugin.manifest.id}" must use "<name>/v<major>[.<minor>]" syntax.`,
        });
      }
      if (!optional) {
        invalidRequiredDetail ??= `Invalid capability syntax "${consume.capability}" on required slot "${consume.slot}".`;
      }
      continue;
    }

    consumes.push({ raw: consume, optional, parsedCapability });
  }

  return { consumes, invalidRequiredDetail };
}

/**
 * Assigns each declared harness template name to exactly one plugin.
 *
 * Ownership follows discovery order, so a plugin discovered later can never
 * impersonate a template already claimed by an earlier plugin. Distribution
 * ordering decides who comes first; it grants no activation privilege.
 */
function resolveHarnessNameConflicts(
  discoveryOrder: readonly string[],
  indexed: ReadonlyMap<string, IndexedPlugin>,
  inactiveReasons: ReadonlyMap<string, InactivePluginRecord>,
  deactivate: (id: string, reason: InactivePluginReason, detail: string) => void,
  recordDiagnostic: (diagnostic: ContractDiagnostic) => void,
  resolveEntryPath: ResolveContractBindingsParams["resolveEntryPath"],
): void {
  const ownerByHarness = new Map<string, string>();

  for (const id of discoveryOrder) {
    if (inactiveReasons.has(id)) continue;
    const entry = indexed.get(id)!;

    const { manifest, pluginDir } = entry.plugin;
    const declaredHarness = manifest.agent?.harnessName ?? manifest.agent?.name;
    const hasTrustedHarness =
      entry.offers.some((offer) => offer.kind === "harness" && offer.trusted) ||
      Boolean(declaredHarness && entry.agentTrustTier);
    if (!hasTrustedHarness || !declaredHarness) continue;

    const existingOwner = ownerByHarness.get(declaredHarness);
    if (existingOwner && existingOwner !== id) {
      const detail = `Harness template "${declaredHarness}" from "${id}" is already owned by "${existingOwner}".`;
      recordDiagnostic({
        level: "warn",
        code: "HARNESS_NAME_CONFLICT",
        pluginId: id,
        message: detail,
      });
      deactivate(id, "harness_name_conflict", detail);
      continue;
    }
    ownerByHarness.set(declaredHarness, id);
    if (!entry.agentTrustTier) continue;
    for (const worker of manifest.contributes?.workerHarnesses ?? []) {
      if (ownerByHarness.has(worker.name)) continue;
      if (resolveEntryPath && !resolveEntryPath(pluginDir, worker.entry)) continue;
      ownerByHarness.set(worker.name, id);
    }
  }
}

function selectSlotBinding(
  consumer: IndexedPlugin,
  consume: ValidatedConsume,
  indexed: ReadonlyMap<string, IndexedPlugin>,
  activeIds: ReadonlySet<string>,
  inactiveReasons: ReadonlyMap<string, InactivePluginRecord>,
  config: PluginUserConfig,
): SlotCandidateSelection {
  const diagnostics: ContractDiagnostic[] = [];
  const consumerId = consumer.plugin.manifest.id;
  const slotName = consume.raw.slot;
  const capability = consume.raw.capability;
  const requiredKind = consume.raw.kind;
  const slotOverrideId = config.slotBindings?.[consumerId]?.[slotName];
  const globalOverrideId =
    config.contractBindings?.[capability] ??
    (consume.parsedCapability.minor > 0
      ? config.contractBindings?.[formatMajorCapabilityId(consume.parsedCapability)]
      : undefined);

  let selected: ContractOffer | undefined;
  let source: BindingSelectionSource | undefined;

  const tryExplicitTarget = (targetId: string, candidateSource: "slot_binding" | "contract_binding") => {
    const target = indexed.get(targetId);
    const scopeLabel =
      candidateSource === "slot_binding"
        ? `Slot binding "${consumerId}.${slotName}" (${capability})`
        : `Contract binding for ${capability}`;
    const baseDiag = { consumerPluginId: consumerId, slot: slotName, capability };

    if (!target) {
      diagnostics.push({
        level: "warn",
        code: "CONTRACT_BINDING_MISSING",
        pluginId: targetId,
        ...baseDiag,
        message: `${scopeLabel} points at "${targetId}", which is not installed. ${FALLBACK}`,
      });
      return;
    }
    if (!target.enabled) {
      diagnostics.push({
        level: "warn",
        code: "CONTRACT_BINDING_DISABLED",
        pluginId: targetId,
        ...baseDiag,
        message: `${scopeLabel} points at "${targetId}", which is disabled. ${FALLBACK}`,
      });
      return;
    }
    if (!activeIds.has(targetId)) {
      const inactive = inactiveReasons.get(targetId);
      diagnostics.push({
        level: "warn",
        code: "CONTRACT_BINDING_INACTIVE",
        pluginId: targetId,
        ...baseDiag,
        message: `${scopeLabel} points at "${targetId}", which could not activate (${inactive?.reason ?? "unavailable"}). ${FALLBACK}`,
      });
      return;
    }

    const kindFiltered = requiredKind
      ? target.offers.filter((offer) => offer.kind === requiredKind)
      : target.offers;
    const sameNameOffers = kindFiltered.filter(
      (offer) => offer.parsedCapability.name === consume.parsedCapability.name,
    );
    const compatibleOffers = sameNameOffers.filter((offer) =>
      isCapabilityCompatible(offer.parsedCapability, consume.parsedCapability),
    );

    if (compatibleOffers.length === 0) {
      if (sameNameOffers.length > 0) {
        const offered = sameNameOffers.map((offer) => offer.capabilityId).join(", ");
        diagnostics.push({
          level: "warn",
          code: "CONTRACT_BINDING_VERSION_MISMATCH",
          pluginId: targetId,
          ...baseDiag,
          message: `Plugin "${targetId}" provides ${offered}, which is not compatible with ${capability}. ${FALLBACK}`,
        });
      } else {
        diagnostics.push({
          level: "warn",
          code: "CONTRACT_BINDING_CAPABILITY_MISMATCH",
          pluginId: targetId,
          ...baseDiag,
          message: `Plugin "${targetId}" does not provide ${capability}${requiredKind ? ` (kind "${requiredKind}")` : ""}. ${FALLBACK}`,
        });
      }
      return;
    }

    const trustedOffers = compatibleOffers.filter((offer) => offer.trusted);
    if (trustedOffers.length === 0) {
      // Trust rejection was already recorded while indexing the provider.
      return;
    }

    selected = bestOffer(trustedOffers);
    source = candidateSource;
  };

  if (slotOverrideId) {
    tryExplicitTarget(slotOverrideId, "slot_binding");
  }
  if (!selected && globalOverrideId && globalOverrideId !== slotOverrideId) {
    tryExplicitTarget(globalOverrideId, "contract_binding");
  }

  if (!selected) {
    const candidates = candidatesFor(consume.parsedCapability, requiredKind, indexed, activeIds);
    for (const preferredId of consume.raw.preferredPlugins ?? []) {
      const preferred = candidates.find((offer) => offer.pluginId === preferredId);
      if (preferred) {
        selected = preferred;
        source = "preferred";
        break;
      }
    }
    if (!selected && candidates.length > 0) {
      selected = sortOffers(candidates)[0];
      source = "priority";
    }
  }

  if (!selected || !source) {
    const inactiveCandidate = findInactiveProviderHint(
      consume.parsedCapability,
      requiredKind,
      indexed,
      inactiveReasons,
    );
    const hint = inactiveCandidate
      ? ` Candidate provider "${inactiveCandidate.pluginId}" is inactive (${inactiveCandidate.reason}).`
      : "";
    diagnostics.push({
      level: consume.optional ? "warn" : "error",
      code: consume.optional ? "CONTRACT_UNBOUND" : "CONTRACT_REQUIRED_MISSING",
      pluginId: consumerId,
      consumerPluginId: consumerId,
      slot: slotName,
      capability,
      message: consume.optional
        ? `Optional slot "${slotName}" (${capability}) on "${consumerId}" has no active provider.${hint}`
        : `Required slot "${slotName}" (${capability}) on "${consumerId}" has no active provider; plugin activation blocked.${hint}`,
    });
    return {
      binding: null,
      diagnostics,
      missingRequired: !consume.optional,
    };
  }

  return {
    binding: {
      slot: slotName,
      capability,
      resolvedCapability: selected.capabilityId,
      kind: selected.kind,
      consumerPluginId: consumerId,
      providerPluginId: selected.pluginId,
      providerVersion: selected.pluginVersion,
      ...(selected.harnessName ? { harnessName: selected.harnessName } : {}),
      ...(selected.resource ? { resource: selected.resource } : {}),
      ...(selected.actions ? { actions: selected.actions } : {}),
      pluginDir: selected.pluginDir,
      optional: consume.optional,
      ...(consume.raw.authority ? { authority: consume.raw.authority } : {}),
      source,
    },
    diagnostics,
    missingRequired: false,
  };
}

function findInactiveProviderHint(
  consumed: ParsedCapabilityId,
  requiredKind: string | undefined,
  indexed: ReadonlyMap<string, IndexedPlugin>,
  inactiveReasons: ReadonlyMap<string, InactivePluginRecord>,
): InactivePluginRecord | undefined {
  for (const [pluginId, reason] of inactiveReasons.entries()) {
    const entry = indexed.get(pluginId);
    if (!entry) continue;
    const matched = entry.offers.some(
      (offer) =>
        offer.trusted &&
        (!requiredKind || offer.kind === requiredKind) &&
        isCapabilityCompatible(offer.parsedCapability, consumed),
    );
    if (matched) return reason;
  }
  return undefined;
}

function candidatesFor(
  consumed: ParsedCapabilityId,
  requiredKind: string | undefined,
  indexed: ReadonlyMap<string, IndexedPlugin>,
  activeIds: ReadonlySet<string>,
): ContractOffer[] {
  const offers: ContractOffer[] = [];
  for (const [id, entry] of indexed.entries()) {
    if (!activeIds.has(id)) continue;
    const match = bestOffer(
      entry.offers.filter(
        (offer) =>
          offer.trusted &&
          (!requiredKind || offer.kind === requiredKind) &&
          isCapabilityCompatible(offer.parsedCapability, consumed),
      ),
    );
    if (match) offers.push(match);
  }
  return offers;
}

function sortOffers(offers: readonly ContractOffer[]): ContractOffer[] {
  return [...offers].sort(
    (a, b) =>
      b.priority - a.priority ||
      compareCapabilityVersions(b.parsedCapability, a.parsedCapability) ||
      a.pluginId.localeCompare(b.pluginId) ||
      (a.harnessName ?? "").localeCompare(b.harnessName ?? ""),
  );
}

function bestOffer(offers: readonly ContractOffer[]): ContractOffer | undefined {
  return sortOffers(offers)[0];
}

function collectNonSelfEdges(
  bindingsByConsumer: ReadonlyMap<string, readonly ResolvedContractBinding[]>,
  predicate: (binding: ResolvedContractBinding) => boolean,
): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>();
  for (const [consumerId, list] of bindingsByConsumer.entries()) {
    for (const binding of list) {
      if (binding.providerPluginId === consumerId) continue;
      if (!predicate(binding)) continue;
      let targets = edges.get(consumerId);
      if (!targets) {
        targets = new Set<string>();
        edges.set(consumerId, targets);
      }
      targets.add(binding.providerPluginId);
    }
  }
  return edges;
}

/**
 * Tarjan's strongly connected components algorithm. Returns all non-trivial SCCs
 * (`size >= 2`), representing multi-plugin dependency cycles.
 */
function findNonTrivialSccs(
  nodes: ReadonlySet<string>,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const sortedNodes = [...nodes].sort((a, b) => a.localeCompare(b));

  function strongConnect(node: string): void {
    indices.set(node, nextIndex);
    lowlink.set(node, nextIndex);
    nextIndex++;
    stack.push(node);
    onStack.add(node);

    const neighbors = [...(edges.get(node) ?? [])].sort((a, b) => a.localeCompare(b));
    for (const neighbor of neighbors) {
      if (!nodes.has(neighbor)) continue;
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(neighbor)!));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(neighbor)!));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === node) break;
      }
      if (scc.length >= 2) {
        cycles.push(scc.sort((a, b) => a.localeCompare(b)));
      }
    }
  }

  for (const node of sortedNodes) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

/**
 * After required cycles have been deactivated, breaks any remaining multi-plugin
 * mixed cycles (containing at least one required edge plus optional back-edges)
 * by dropping the optional edges in each such SCC with a structured warning.
 *
 * Purely optional SCCs (every intra-SCC edge is `optional: true`) represent
 * mutual peer-delegation slots between independently activatable plugins (e.g.
 * Coordinator <-> Coding) and are preserved without startup cycle errors;
 * runtime recursion is bounded by Kernel actor supervision and budget attenuation.
 */
function breakOptionalDependencyCycles(
  activeIds: ReadonlySet<string>,
  bindingsByConsumer: Map<string, ResolvedContractBinding[]>,
  recordDiagnostic: (diagnostic: ContractDiagnostic) => void,
): void {
  for (let guard = 0; guard <= activeIds.size + 1; guard++) {
    const sccs = findNonTrivialSccs(
      activeIds,
      collectNonSelfEdges(bindingsByConsumer, () => true),
    );
    if (sccs.length === 0) return;

    let droppedAny = false;
    for (const group of sccs) {
      const groupSet = new Set(group);
      const hasRequiredEdge = group.some((consumerId) =>
        (bindingsByConsumer.get(consumerId) ?? []).some(
          (binding) =>
            !binding.optional &&
            binding.providerPluginId !== consumerId &&
            groupSet.has(binding.providerPluginId),
        ),
      );
      if (!hasRequiredEdge) {
        continue;
      }
      const chain = [...group, group[0]!].join(" -> ");
      for (const consumerId of group) {
        const current = bindingsByConsumer.get(consumerId) ?? [];
        const kept: ResolvedContractBinding[] = [];
        for (const binding of current) {
          if (
            binding.optional &&
            binding.providerPluginId !== consumerId &&
            groupSet.has(binding.providerPluginId)
          ) {
            droppedAny = true;
            recordDiagnostic({
              level: "warn",
              code: "CONTRACT_DEPENDENCY_CYCLE",
              consumerPluginId: consumerId,
              pluginId: binding.providerPluginId,
              slot: binding.slot,
              capability: binding.capability,
              message: `Dropped optional slot "${binding.slot}" (${binding.capability}) on "${consumerId}" to break circular dependency: ${chain}.`,
            });
            continue;
          }
          kept.push(binding);
        }
        bindingsByConsumer.set(consumerId, kept);
      }
    }
    if (!droppedAny) return;
  }
}

/**
 * Collects every active plugin's trust-allowlisted harness template.
 *
 * Distribution origin carries no privilege here: an external plugin that
 * declares `agent.trustTier` or a trusted harness offer is collected exactly
 * like a pre-installed one.
 */
function collectHarnessTemplates(
  sortedIds: readonly string[],
  indexed: ReadonlyMap<string, IndexedPlugin>,
  activeIds: ReadonlySet<string>,
): HarnessTemplateCandidate[] {
  const byName = new Map<string, HarnessTemplateCandidate>();
  for (const id of sortedIds) {
    if (!activeIds.has(id)) continue;
    const entry = indexed.get(id)!;
    const trustedOffer = entry.offers.find(
      (offer) => offer.kind === "harness" && offer.trusted && offer.harnessName && isHarnessTemplateTrustTier(offer.trustTier),
    );
    if (trustedOffer && trustedOffer.harnessName && isHarnessTemplateTrustTier(trustedOffer.trustTier)) {
      if (!byName.has(trustedOffer.harnessName)) {
        byName.set(trustedOffer.harnessName, {
          pluginId: id,
          pluginDir: entry.plugin.pluginDir,
          harnessName: trustedOffer.harnessName,
          trustTier: trustedOffer.trustTier,
        });
      }
      continue;
    }

    // Consumer-only agents (e.g. a Coordinator declaring `agent.trustTier` and
    // `contracts.consumes` without `contracts.provides`) are still allowlisted.
    const agent = entry.plugin.manifest.agent;
    const declaredHarness = agent?.harnessName ?? agent?.name;
    if (declaredHarness && entry.agentTrustTier && !byName.has(declaredHarness)) {
      byName.set(declaredHarness, {
        pluginId: id,
        pluginDir: entry.plugin.pluginDir,
        harnessName: declaredHarness,
        trustTier: entry.agentTrustTier,
      });
    }
  }
  return [...byName.values()];
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** Pure browser-safe SHA-256 hex digest for stable `ContractBindingPlan.digest`. */
function sha256Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const paddedLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const bytes = new Uint8Array(paddedLen);
  bytes.set(utf8);
  bytes[utf8.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Int32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}
