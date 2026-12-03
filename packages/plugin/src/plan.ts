import type {
  ClientTarget,
  PluginBindings,
  PluginManifest,
  PluginUserConfig,
  TrustTier,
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

export interface ClientActivationPlan {
  readonly target: ClientTarget;
  readonly activeShell?: string;
  readonly bindings?: PluginBindings;
  readonly themes?: ReadonlyArray<ClientActivationTheme>;
  readonly uiExtensions?: ReadonlyArray<ClientActivationUiExtension>;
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

  const themes: ClientActivationTheme[] = [];
  const uiExtensions: ClientActivationUiExtension[] = [];

  for (const plugin of deduped.values()) {
    const { manifest, pluginDir } = plugin;
    if (disabledSet.has(manifest.id)) continue;
    if (enabledSet && !enabledSet.has(manifest.id)) continue;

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
    },
    diagnostics,
  };
}
