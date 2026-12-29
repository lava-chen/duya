import { z } from "zod";
import { MarketplaceMetadataSchema, MarketplaceConnectorSchema } from "./marketplace.js";

export const TrustTierSchema = z.enum([
  "declarative",
  "in-process-trusted",
  "sandbox-iframe",
  "kernel-provider",
]);
export type TrustTier = z.infer<typeof TrustTierSchema>;

/**
 * External harness processes may be registered only for these trust tiers.
 * `sandbox-iframe` and `declarative` contributions must not become spawnable
 * command templates. A missing tier is not on this list.
 */
export const HARNESS_TEMPLATE_TRUST_ALLOWLIST = ["in-process-trusted", "kernel-provider"] as const;
export type HarnessTemplateTrustTier = (typeof HARNESS_TEMPLATE_TRUST_ALLOWLIST)[number];

export function isHarnessTemplateTrustTier(value: string | undefined): value is HarnessTemplateTrustTier {
  return value === "in-process-trusted" || value === "kernel-provider";
}

export const ClientTargetSchema = z.enum(["tui", "web", "desktop"]);
export type ClientTarget = z.infer<typeof ClientTargetSchema>;

export const PluginThemeContributionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  tokens: z.string().min(1),
});
export type PluginThemeContribution = z.infer<typeof PluginThemeContributionSchema>;

export const PluginTuiContributionSchema = z.object({
  entry: z.string().min(1),
  trustTier: z.enum(["declarative", "in-process-trusted"]).default("in-process-trusted"),
});
export type PluginTuiContribution = z.infer<typeof PluginTuiContributionSchema>;

export const PluginUiContributionSchema = z.object({
  // Trusted bundled UI may contribute only a settings section, without a workbench route.
  settingsOnly: z.literal(true).optional(),
  entry: z.string().min(1),
  icon: z.string().max(512).regex(/^(?:[\w.-]+\/)*[\w.-]+\.png$/i)
    .refine(value => !value.split("/").some(part => part === "." || part === ".."))
    .optional(),
  assets: z.array(z.string().min(1)).max(64).optional(),
  scopes: z.array(z.enum(["session:own", "agent:run", "workspace:read"])).optional(),
  targets: z.array(z.enum(["web", "desktop"])).default(["web", "desktop"]),
  trustTier: z
    .enum(["declarative", "in-process-trusted", "sandbox-iframe"])
    .default("sandbox-iframe"),
}).refine(ui => !ui.settingsOnly || ui.trustTier === "in-process-trusted", {
  path: ["settingsOnly"], message: "Settings-only UI requires a trusted bundled entry",
});
export type PluginUiContribution = z.infer<typeof PluginUiContributionSchema>;

export const PluginProviderContributionSchema = z.object({
  resource: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  trustTier: z.literal("kernel-provider").default("kernel-provider"),
});
export type PluginProviderContribution = z.infer<typeof PluginProviderContributionSchema>;

export const AgentResourceRequirementSchema = z.object({
  resource: z.string().min(1),
  actions: z.array(z.string().min(1)),
  optional: z.boolean().optional(),
  reason: z.string().optional(),
  /**
   * Requested Kernel policy. The host decides which permissions to issue.
   */
  policy: z.enum(["allow", "ask", "deny"]).optional(),
});
export type AgentResourceRequirement = z.infer<typeof AgentResourceRequirementSchema>;

/**
 * Slot-level permission ceiling declared by a contract consumer.
 * Carried into the resolved Binding Plan so host grant derivation and PR3
 * Kernel delegation can enforce least-privilege ceilings per slot.
 */
export const ContractSlotAuthoritySchema = z.object({
  /** Optional maximum resource grants the consumer may delegate through this slot. */
  maxGrants: z.array(AgentResourceRequirementSchema).optional(),
  /** When true, delegated harness actors on this slot cannot exceed read-only workspace mounts. */
  readOnlyWorkspace: z.boolean().optional(),
  /** Optional maximum nested spawn depth allowed through this slot. */
  maxSpawnDepth: z.number().int().min(1).optional(),
  /** Optional subset of actions allowed when invoking a non-harness service/resource slot. */
  allowedActions: z.array(z.string().min(1)).optional(),
});
export type ContractSlotAuthority = z.infer<typeof ContractSlotAuthoritySchema>;

/**
 * One provided contract. `kind` is open so a harness can advertise several
 * ids today and non-harness contracts (`resource`, `service`, etc.) share the
 * same discovery and binding pipeline without registering a spawnable harness.
 */
export const ContractProvideSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  /** Optional Kernel resource path/prefix for non-harness providers (e.g. "/ext/memory/dreaming"). */
  resource: z.string().min(1).optional(),
  /** Optional actions advertised by a non-harness resource/service provider. */
  actions: z.array(z.string().min(1)).optional(),
  priority: z.number().int().optional(),
  trustTier: TrustTierSchema.optional(),
});
export type ContractProvide = z.infer<typeof ContractProvideSchema>;

export const ContractConsumeSchema = z.object({
  slot: z.string().min(1),
  capability: z.string().min(1),
  /** Optional contract kind filter (e.g. "harness" or "resource"). */
  kind: z.string().min(1).optional(),
  preferredPlugins: z.array(z.string().min(1)).optional(),
  /** Defaults to false (required): an unresolved required slot blocks plugin activation. */
  optional: z.boolean().optional(),
  /** Optional slot-level permission ceiling carried into the Binding Plan. */
  authority: ContractSlotAuthoritySchema.optional(),
});
export type ContractConsume = z.infer<typeof ContractConsumeSchema>;

export const PluginContractsSchema = z.object({
  provides: z.array(ContractProvideSchema).optional(),
  consumes: z.array(ContractConsumeSchema).optional(),
});
export type PluginContracts = z.infer<typeof PluginContractsSchema>;

export const AgentCommandDescriptorSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  argument: z.string().optional(),
  required: z.boolean().optional(),
  choices: z.array(z.object({
    value: z.string().min(1),
    description: z.string().min(1),
  })).optional(),
  /**
   * Host-implemented action id. The host decides which actions exist; a plugin
   * can only reference one, never supply its own handler.
   */
  clientAction: z.string().min(1).optional(),
});
// The wire contract lives in `agent-commands.ts`; this schema only validates it
// at the manifest boundary, so the two can never drift apart.
export type { AgentCommandDescriptor } from "./agent-commands.js";

export const AgentManifestSchema = z.object({
  name: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  version: z.string().min(1),
  description: z.string().optional(),
  trustTier: TrustTierSchema.optional(),
  entrypoint: z.object({
    program: z.string().min(1),
    args: z.array(z.string()),
    /**
     * Named argument groups the host may append when the matching host feature
     * is enabled. Keeps host-owned flags declarative instead of host-side
     * hardcoded per-agent flag names.
     */
    optionalArgs: z.record(z.string().min(1), z.array(z.string())).optional(),
  }),
  protocol: z.object({ id: z.string().min(1), traits: z.array(z.string().min(1)).optional() }),
  /** Minimum Kernel wire protocol major version required by this Harness. */
  minKernelProtocolVersion: z.string().regex(/^[1-9]\d*$/).optional(),
  /**
   * Optional trusted in-process module exporting this agent's host-side
   * `presentation` and `codec`. Loaded with the same integrity and trust gate
   * as `contributes.tui`, so the host never imports an agent package directly.
   */
  client: z.object({
    entry: z.string().min(1),
    trustTier: z.literal("in-process-trusted").default("in-process-trusted"),
  }).optional(),
  assets: z.object({ skillsDir: z.string().min(1).optional() }).optional(),
  /** Opt into host-managed personal skill mounts when the host permits them. */
  usesLocalSkills: z.literal(true).optional(),
  requires: z.object({
    models: z.array(z.string().min(1)).optional(),
    resources: z.array(AgentResourceRequirementSchema).optional(),
  }).optional(),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

export const PluginDependencySchema = z.object({
  pluginId: z.string().min(1),
  harnesses: z.array(z.string().min(1)).optional(),
  reason: z.string().optional(),
});
export type PluginDependency = z.infer<typeof PluginDependencySchema>;

const AppWireName = z.string().min(1).max(64).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
const AppWireNames = z.array(AppWireName).min(1).max(32)
  .refine(values => new Set(values).size === values.length, "App operations must be unique");
export const PluginAppContributionSchema = z.object({
  protocol: z.literal("duya.app/v1"),
  commands: AppWireNames,
  events: AppWireNames,
}).strict();

export const PluginManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  dependencies: z.array(PluginDependencySchema).optional(),
  optionalDependencies: z.array(PluginDependencySchema).optional(),
  marketplace: MarketplaceMetadataSchema.optional(),
  assets: z.object({ skillsDir: z.string().min(1).optional() }).optional(),
  agent: AgentManifestSchema.optional(),
  contracts: PluginContractsSchema.optional(),
  contributes: z
    .object({
      themes: z.array(PluginThemeContributionSchema).optional(),
      tui: PluginTuiContributionSchema.optional(),
      // Legacy plug-ins may carry unrelated metadata here; only App Host admission parses it.
      app: z.unknown().optional(),
      ui: PluginUiContributionSchema.optional(),
      providers: z.array(PluginProviderContributionSchema).optional(),
      // Old catalogs use an ID reference; verified modern packages provide public metadata.
      connector: z.union([z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u), MarketplaceConnectorSchema]).optional(),
      // Slash commands this agent contributes to the host composer.
      agentCommands: z.array(AgentCommandDescriptorSchema).max(32).optional(),
      // Private child templates; registered only for trust-allowlisted active plugins.
      workerHarnesses: z.array(z.object({
        name: z.string().min(1),
        entry: z.string().startsWith("./"),
      })).max(32).optional(),
    })
    .optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginBindingsSchema = z.object({
  shell: z.string().min(1).optional(),
  theme: z.string().min(1).optional(),
  editor: z.string().min(1).optional(),
  markdown: z.string().min(1).optional(),
  image: z.string().min(1).optional(),
});
export type PluginBindings = z.infer<typeof PluginBindingsSchema>;

export const PluginContractSlotBindingsSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), z.string().min(1)),
);
export type PluginContractSlotBindings = z.infer<typeof PluginContractSlotBindingsSchema>;

export const PluginUserConfigSchema = z.object({
  enabled: z.array(z.string().min(1)).optional(),
  disabled: z.array(z.string().min(1)).optional(),
  trusted: z.array(z.string().min(1)).optional(),
  activeShell: z.string().min(1).optional(),
  /**
   * Harness template name the host should use when the user does not pick one.
   * Distribution defaults may seed it, but it never overrides an explicit user
   * choice and never activates a disabled plugin.
   */
  defaultHarness: z.string().min(1).optional(),
  bindings: PluginBindingsSchema.optional(),
  /**
   * Global capability id -> provider plugin id. A binding that names a missing,
   * disabled, inactive, or version-mismatched plugin warns and falls through;
   * it does not reject the rest of the config.
   */
  contractBindings: z.record(z.string().min(1), z.string().min(1)).optional(),
  /**
   * Consumer + slot scoped overrides: consumer plugin id -> { slot -> provider plugin id }.
   * Takes precedence over global `contractBindings` for that specific consumer slot.
   */
  slotBindings: PluginContractSlotBindingsSchema.optional(),
});
export type PluginUserConfig = z.infer<typeof PluginUserConfigSchema>;

export const ThemeTokensFileSchema = z.record(
  z.string(),
  z.union([z.string(), z.number()]),
);
export type ThemeTokensFile = z.infer<typeof ThemeTokensFileSchema>;

export function parsePluginManifest(raw: unknown): PluginManifest {
  return PluginManifestSchema.parse(raw);
}

export function parsePluginUserConfig(raw: unknown): PluginUserConfig {
  return PluginUserConfigSchema.parse(raw);
}
