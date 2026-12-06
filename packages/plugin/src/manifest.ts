import { z } from "zod";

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
});
export type AgentResourceRequirement = z.infer<typeof AgentResourceRequirementSchema>;

/**
 * One provided contract. `kind` is open so a harness can advertise several
 * ids today and a later non-harness contract can use another kind without a
 * schema break. Harness entries name the spawn template in `harnessName`.
 */
export const ContractProvideSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  priority: z.number().int().optional(),
  trustTier: TrustTierSchema.optional(),
});
export type ContractProvide = z.infer<typeof ContractProvideSchema>;

export const ContractConsumeSchema = z.object({
  slot: z.string().min(1),
  capability: z.string().min(1),
  preferredPlugins: z.array(z.string().min(1)).optional(),
  optional: z.boolean().optional(),
});
export type ContractConsume = z.infer<typeof ContractConsumeSchema>;

export const PluginContractsSchema = z.object({
  provides: z.array(ContractProvideSchema).optional(),
  consumes: z.array(ContractConsumeSchema).optional(),
});
export type PluginContracts = z.infer<typeof PluginContractsSchema>;

export const AgentManifestSchema = z.object({
  name: z.string().min(1),
  harnessName: z.string().min(1).optional(),
  version: z.string().min(1),
  description: z.string().optional(),
  entrypoint: z.object({ program: z.string().min(1), args: z.array(z.string()) }),
  protocol: z.object({ id: z.string().min(1), traits: z.array(z.string().min(1)).optional() }),
  assets: z.object({ skillsDir: z.string().min(1).optional() }).optional(),
  requires: z.object({
    models: z.array(z.string().min(1)).optional(),
    resources: z.array(AgentResourceRequirementSchema).optional(),
  }).optional(),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

export const PluginManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  agent: AgentManifestSchema.optional(),
  contracts: PluginContractsSchema.optional(),
  contributes: z
    .object({
      themes: z.array(PluginThemeContributionSchema).optional(),
      tui: PluginTuiContributionSchema.optional(),
      ui: PluginUiContributionSchema.optional(),
      providers: z.array(PluginProviderContributionSchema).optional(),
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

export const PluginUserConfigSchema = z.object({
  enabled: z.array(z.string().min(1)).optional(),
  disabled: z.array(z.string().min(1)).optional(),
  trusted: z.array(z.string().min(1)).optional(),
  activeShell: z.string().min(1).optional(),
  bindings: PluginBindingsSchema.optional(),
  /**
   * Capability id -> plugin id. A binding that names a missing, disabled, or
   * version-mismatched plugin is skipped at resolve time; it does not reject
   * the rest of the config.
   */
  contractBindings: z.record(z.string().min(1), z.string().min(1)).optional(),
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
