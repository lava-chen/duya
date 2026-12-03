import { z } from "zod";

export const TrustTierSchema = z.enum([
  "declarative",
  "in-process-trusted",
  "sandbox-iframe",
  "kernel-provider",
]);
export type TrustTier = z.infer<typeof TrustTierSchema>;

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
  targets: z.array(z.enum(["web", "desktop"])).default(["web", "desktop"]),
  trustTier: z
    .enum(["declarative", "in-process-trusted", "sandbox-iframe"])
    .default("sandbox-iframe"),
});
export type PluginUiContribution = z.infer<typeof PluginUiContributionSchema>;

export const PluginHarnessContributionSchema = z.object({
  entry: z.string().min(1),
  program: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  harnessIds: z.array(z.string().min(1)).optional(),
  protocol: z.string().min(1).optional(),
  traits: z.array(z.string().min(1)).optional(),
  trustTier: z.literal("in-process-trusted").default("in-process-trusted"),
});
export type PluginHarnessContribution = z.infer<typeof PluginHarnessContributionSchema>;

export const PluginProviderContributionSchema = z.object({
  resource: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  trustTier: z.literal("kernel-provider").default("kernel-provider"),
});
export type PluginProviderContribution = z.infer<typeof PluginProviderContributionSchema>;

export const PluginManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  contributes: z
    .object({
      themes: z.array(PluginThemeContributionSchema).optional(),
      tui: PluginTuiContributionSchema.optional(),
      ui: PluginUiContributionSchema.optional(),
      harness: PluginHarnessContributionSchema.optional(),
      providers: z.array(PluginProviderContributionSchema).optional(),
    })
    .optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginBindingsSchema = z.object({
  shell: z.string().min(1).optional(),
  harness: z.string().min(1).optional(),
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
