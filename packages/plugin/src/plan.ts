import { z } from "zod";
import {
  ClientTargetSchema,
  PluginBindingsSchema,
  ThemeTokensFileSchema,
  type ClientTarget,
  type PluginBindings,
  type PluginManifest,
  type PluginUserConfig,
  type ThemeTokensFile,
  type TrustTier,
} from "./manifest.js";

export interface ClientActivationTheme {
  readonly pluginId: string;
  readonly version: string;
  readonly themeId?: string;
  readonly tokensPath: string;
}

export interface ClientActivationUiExtension {
  readonly pluginId: string;
  readonly version: string;
  readonly trustTier: Exclude<TrustTier, "kernel-provider">;
  readonly entry: string;
  readonly integrity?: string;
}

export interface ClientActivationHarness {
  readonly pluginId: string;
  readonly version: string;
  readonly harnessId: string;
  readonly entry: string;
  readonly program?: string;
  readonly args?: ReadonlyArray<string>;
  readonly protocol?: string;
  readonly traits?: ReadonlyArray<string>;
  readonly integrity?: string;
}

export interface ClientActivationPlan {
  readonly target: ClientTarget;
  readonly activeShell?: string;
  readonly bindings?: PluginBindings;
  readonly themes?: ReadonlyArray<ClientActivationTheme>;
  readonly uiExtensions?: ReadonlyArray<ClientActivationUiExtension>;
  readonly harnesses?: ReadonlyArray<ClientActivationHarness>;
}

export interface ActivationDiagnostic {
  readonly level: "warn" | "error";
  readonly pluginId?: string;
  readonly code: string;
  readonly message: string;
}

export interface DiscoveredPlugin {
  readonly pluginDir: string;
  readonly source: string;
  readonly manifest: PluginManifest;
}

export interface ActivationPlanResult {
  readonly plan: ClientActivationPlan;
  readonly diagnostics: ReadonlyArray<ActivationDiagnostic>;
}

export interface ResolveClientActivationPlanParams {
  readonly target: ClientTarget;
  readonly plugins: ReadonlyArray<DiscoveredPlugin>;
  readonly config?: PluginUserConfig;
  readonly resolveEntryPath: (pluginDir: string, relPath: string) => string | null;
  readonly computeIntegrity?: (absPath: string) => string | undefined;
  readonly allowUntrustedInProcess?: boolean;
  readonly trustedSources?: ReadonlyArray<string>;
}

/**
 * Pure ClientActivationPlan resolver (browser-safe: delegates FS checks to `resolveEntryPath`).
 * Enforces plugin deduplication, enabled/disabled filtering, path containment, and TrustTier gates.
 */
export function resolveClientActivationPlan(
  params: ResolveClientActivationPlanParams,
): ActivationPlanResult {
  const diagnostics: ActivationDiagnostic[] = [];
  const deduped = new Map<string, DiscoveredPlugin>();

  for (const plugin of params.plugins) {
    const id = plugin.manifest.id;
    const prev = deduped.get(id);
    if (prev) {
      diagnostics.push({
        level: "warn",
        pluginId: id,
        code: "DUPLICATE_PLUGIN_ID",
        message: `Plugin "${id}" from ${plugin.source} overrides earlier entry from ${prev.source}.`,
      });
    }
    deduped.set(id, plugin);
  }

  const config = params.config ?? {};
  const disabledSet = new Set(config.disabled ?? []);
  const enabledSet =
    config.enabled && config.enabled.length > 0 ? new Set(config.enabled) : null;
  const trustedSet = new Set(config.trusted ?? []);
  const trustedSources = new Set(params.trustedSources ?? []);

  const themes: ClientActivationTheme[] = [];
  const uiExtensions: ClientActivationUiExtension[] = [];
  const harnesses: ClientActivationHarness[] = [];

  for (const plugin of deduped.values()) {
    const { manifest, pluginDir, source } = plugin;
    if (disabledSet.has(manifest.id)) continue;
    if (enabledSet && !enabledSet.has(manifest.id)) continue;
    const isSourceTrusted = trustedSources.has(source);

    for (const theme of manifest.contributes?.themes ?? []) {
      const tokensPath = params.resolveEntryPath(pluginDir, theme.tokens);
      if (!tokensPath) {
        diagnostics.push({
          level: "warn",
          pluginId: manifest.id,
          code: "INVALID_THEME_PATH",
          message: `Theme "${theme.id}" in plugin "${manifest.id}" references invalid or missing path "${theme.tokens}".`,
        });
        continue;
      }
      themes.push({
        pluginId: manifest.id,
        version: manifest.version,
        themeId: theme.id,
        tokensPath,
      });
    }

    const harnessContrib = manifest.contributes?.harness;
    if (harnessContrib) {
      if (
        harnessContrib.trustTier === "in-process-trusted" &&
        !params.allowUntrustedInProcess &&
        !isSourceTrusted &&
        !trustedSet.has(manifest.id)
      ) {
        diagnostics.push({
          level: "warn",
          pluginId: manifest.id,
          code: "UNTRUSTED_HARNESS",
          message: `Skipped untrusted harness "${manifest.id}". Add its ID to plugins.json "trusted" to enable.`,
        });
      } else {
        const harnessEntry = params.resolveEntryPath(pluginDir, harnessContrib.entry);
        if (!harnessEntry) {
          diagnostics.push({
            level: "warn",
            pluginId: manifest.id,
            code: "INVALID_HARNESS_ENTRY",
            message: `Harness "${manifest.id}" references invalid or missing entry "${harnessContrib.entry}".`,
          });
        } else {
          const integrity = params.computeIntegrity?.(harnessEntry);
          const ids =
            harnessContrib.harnessIds && harnessContrib.harnessIds.length > 0
              ? harnessContrib.harnessIds
              : [manifest.id];
          for (const harnessId of ids) {
            harnesses.push({
              pluginId: manifest.id,
              version: manifest.version,
              harnessId,
              entry: harnessEntry,
              ...(harnessContrib.program ? { program: harnessContrib.program } : {}),
              ...(harnessContrib.args ? { args: harnessContrib.args } : {}),
              ...(harnessContrib.protocol ? { protocol: harnessContrib.protocol } : {}),
              ...(harnessContrib.traits ? { traits: harnessContrib.traits } : {}),
              ...(integrity ? { integrity } : {}),
            });
          }
        }
      }
    }

    const contrib =
      params.target === "tui"
        ? manifest.contributes?.tui
        : manifest.contributes?.ui &&
            manifest.contributes.ui.targets.includes(params.target)
          ? manifest.contributes.ui
          : undefined;
    if (!contrib) continue;

    if (
      contrib.trustTier === "in-process-trusted" &&
      !params.allowUntrustedInProcess &&
      !isSourceTrusted &&
      !trustedSet.has(manifest.id)
    ) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "UNTRUSTED_IN_PROCESS",
        message: `Skipped untrusted in-process extension "${manifest.id}". Add its ID to plugins.json "trusted" to enable.`,
      });
      continue;
    }

    const entryPath = params.resolveEntryPath(pluginDir, contrib.entry);
    if (!entryPath) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "INVALID_ENTRY_PATH",
        message: `Extension "${manifest.id}" references invalid or missing entry "${contrib.entry}".`,
      });
      continue;
    }

    const integrity = params.computeIntegrity?.(entryPath);
    uiExtensions.push({
      pluginId: manifest.id,
      version: manifest.version,
      trustTier: contrib.trustTier,
      entry: entryPath,
      ...(integrity ? { integrity } : {}),
    });
  }

  return {
    plan: {
      target: params.target,
      ...(config.activeShell ? { activeShell: config.activeShell } : {}),
      ...(config.bindings ? { bindings: config.bindings } : {}),
      themes,
      uiExtensions,
      ...(harnesses.length > 0 ? { harnesses } : {}),
    },
    diagnostics,
  };
}

export interface ResolvedThemePayload {
  readonly pluginId: string;
  readonly themeId?: string;
  readonly tokens: ThemeTokensFile;
}

export interface ResolvedSandboxPluginPayload {
  readonly pluginId: string;
  readonly title?: string;
  readonly html: string;
  readonly pageId?: string;
}

export interface ResolvedTrustedExtensionPayload {
  readonly pluginId: string;
  readonly version: string;
  readonly entryUrl: string;
  readonly integrity: string;
}

export interface ClientActivationPayload {
  readonly plan: ClientActivationPlan;
  readonly resolvedThemes: ReadonlyArray<ResolvedThemePayload>;
  readonly sandboxPlugins: ReadonlyArray<ResolvedSandboxPluginPayload>;
  readonly trustedExtensions?: ReadonlyArray<ResolvedTrustedExtensionPayload>;
  readonly diagnostics: ReadonlyArray<ActivationDiagnostic>;
}

const ClientActivationThemeSchema = z.object({
  pluginId: z.string().min(1),
  version: z.string().min(1),
  themeId: z.string().min(1).optional(),
  tokensPath: z.string().min(1),
});

const ClientActivationUiExtensionSchema = z.object({
  pluginId: z.string().min(1),
  version: z.string().min(1),
  trustTier: z.enum(["declarative", "in-process-trusted", "sandbox-iframe"]),
  entry: z.string().min(1),
  integrity: z.string().min(1).optional(),
});

const ClientActivationHarnessSchema = z.object({
  pluginId: z.string().min(1),
  version: z.string().min(1),
  harnessId: z.string().min(1),
  entry: z.string().min(1),
  program: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  protocol: z.string().min(1).optional(),
  traits: z.array(z.string().min(1)).optional(),
  integrity: z.string().min(1).optional(),
});

export const ClientActivationPlanSchema = z.object({
  target: ClientTargetSchema,
  activeShell: z.string().min(1).optional(),
  bindings: PluginBindingsSchema.optional(),
  themes: z.array(ClientActivationThemeSchema).optional(),
  uiExtensions: z.array(ClientActivationUiExtensionSchema).optional(),
  harnesses: z.array(ClientActivationHarnessSchema).optional(),
});

const ActivationDiagnosticSchema = z.object({
  level: z.enum(["warn", "error"]),
  pluginId: z.string().min(1).optional(),
  code: z.string().min(1),
  message: z.string(),
});

export const ClientActivationPayloadSchema = z.object({
  plan: ClientActivationPlanSchema,
  resolvedThemes: z.array(
    z.object({
      pluginId: z.string().min(1),
      themeId: z.string().min(1).optional(),
      tokens: ThemeTokensFileSchema,
    }),
  ),
  sandboxPlugins: z.array(
    z.object({
      pluginId: z.string().min(1),
      title: z.string().min(1).optional(),
      html: z.string(),
      pageId: z.string().min(1).optional(),
    }),
  ),
  trustedExtensions: z
    .array(
      z.object({
        pluginId: z.string().min(1),
        version: z.string().min(1),
        entryUrl: z.string().min(1),
        integrity: z.string().min(1),
      }),
    )
    .optional(),
  diagnostics: z.array(ActivationDiagnosticSchema),
});

export function parseClientActivationPayload(raw: unknown): ClientActivationPayload {
  return ClientActivationPayloadSchema.parse(raw);
}
