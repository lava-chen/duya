import type { ClientActivationPlan, PluginUserConfig } from "@duya/plugin";
import {
  buildClientActivationPlanFromDisk,
  loadDeclarativeThemeTokens,
  loadTrustedModule,
} from "@duya/plugin/node";
import type { TuiExtension } from "../extensions/types.js";
import type { AnsiPalette, ThemeToken } from "../theme.js";

const VALID_THEME_TOKENS = new Set<ThemeToken>([
  "text",
  "muted",
  "accent",
  "success",
  "error",
  "warning",
  "user",
  "thinking",
  "diffAdd",
  "diffDel",
  "diffAddBg",
  "diffDelBg",
  "promptBg",
  "composerBg",
]);

function toAnsiTokenValue(token: ThemeToken, raw: string | number): string | null {
  if (typeof raw === "string") return raw;
  if (Number.isInteger(raw) && raw >= 0 && raw <= 255) {
    return token.endsWith("Bg") ? `\x1b[48;5;${raw}m` : `\x1b[38;5;${raw}m`;
  }
  return null;
}

function isTuiExtension(value: unknown): value is TuiExtension {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.name === "string" && typeof candidate.register === "function";
}

function extractTuiExtension(mod: Record<string, unknown>): TuiExtension | null {
  if (isTuiExtension(mod.default)) return mod.default;
  if (typeof mod.default === "function") {
    const built = (mod.default as () => unknown)();
    if (isTuiExtension(built)) return built;
  }
  if (isTuiExtension(mod.extension)) return mod.extension;
  if (typeof mod.createExtension === "function") {
    const built = (mod.createExtension as () => unknown)();
    if (isTuiExtension(built)) return built;
  }
  return null;
}

export interface LoadedTuiPlugins {
  readonly plan: ClientActivationPlan;
  readonly extensions: ReadonlyArray<TuiExtension>;
  readonly diagnostics: ReadonlyArray<string>;
}

/**
 * Loads declarative theme files and integrity-checked `in-process-trusted` TUI
 * extensions referenced by a `ClientActivationPlan`.
 */
export async function loadTuiExtensionsFromPlan(
  plan: ClientActivationPlan,
): Promise<{ extensions: TuiExtension[]; diagnostics: string[] }> {
  const extensions: TuiExtension[] = [];
  const diagnostics: string[] = [];
  const themeBinding = plan.bindings?.theme;

  for (const themeRef of plan.themes ?? []) {
    if (
      themeBinding &&
      themeRef.themeId !== themeBinding &&
      themeRef.pluginId !== themeBinding
    ) {
      continue;
    }
    try {
      const rawTokens = loadDeclarativeThemeTokens(themeRef.tokensPath);
      const override: Partial<Record<ThemeToken, string>> = {};
      for (const [key, val] of Object.entries(rawTokens)) {
        if (!VALID_THEME_TOKENS.has(key as ThemeToken)) continue;
        const tokenKey = key as ThemeToken;
        const encoded = toAnsiTokenValue(tokenKey, val);
        if (encoded !== null) override[tokenKey] = encoded;
      }
      const themePalette: Partial<AnsiPalette> = override;
      extensions.push({
        name: `${themeRef.pluginId}:theme:${themeRef.themeId ?? "default"}`,
        order: 50,
        theme: themePalette,
        register(api) {
          api.registerTheme(themePalette);
        },
      });
    } catch (error) {
      diagnostics.push(
        `Failed to load theme for "${themeRef.pluginId}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const extRef of plan.uiExtensions ?? []) {
    if (extRef.trustTier !== "in-process-trusted") {
      if (extRef.trustTier !== "declarative") {
        diagnostics.push(
          `Skipped TUI extension "${extRef.pluginId}": unsupported trustTier "${extRef.trustTier}".`,
        );
      }
      continue;
    }
    try {
      const mod = await loadTrustedModule(extRef.entry, extRef.integrity);
      const ext = extractTuiExtension(mod);
      if (!ext) {
        diagnostics.push(
          `Plugin "${extRef.pluginId}" entry did not export a valid TuiExtension.`,
        );
        continue;
      }
      extensions.push(ext);
    } catch (error) {
      diagnostics.push(
        `Failed to load TUI extension "${extRef.pluginId}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { extensions, diagnostics };
}

export interface LoadTuiPluginsFromDiskOptions {
  readonly dataDir?: string;
  readonly cwd?: string;
  readonly bundledPluginDirs?: ReadonlyArray<string>;
  readonly pluginDirs?: ReadonlyArray<{ readonly dir: string; readonly source: string }>;
  readonly configPaths?: ReadonlyArray<string>;
  readonly configOverride?: PluginUserConfig;
  readonly planOverride?: Partial<ClientActivationPlan>;
  readonly allowUntrustedInProcess?: boolean;
}

export async function loadTuiPluginsFromDisk(
  options: LoadTuiPluginsFromDiskOptions,
): Promise<LoadedTuiPlugins> {
  const discovered = buildClientActivationPlanFromDisk({
    target: "tui",
    dataDir: options.dataDir,
    cwd: options.cwd,
    bundledPluginDirs: options.bundledPluginDirs,
    pluginDirs: options.pluginDirs,
    configPaths: options.configPaths,
    configOverride: options.configOverride,
    allowUntrustedInProcess: options.allowUntrustedInProcess,
  });

  const mergedPlan: ClientActivationPlan = {
    ...discovered.plan,
    ...options.planOverride,
    bindings:
      discovered.plan.bindings || options.planOverride?.bindings
        ? { ...discovered.plan.bindings, ...options.planOverride?.bindings }
        : undefined,
  };

  const loaded = await loadTuiExtensionsFromPlan(mergedPlan);
  return {
    plan: mergedPlan,
    extensions: loaded.extensions,
    diagnostics: [
      ...discovered.diagnostics.map((d) => d.message),
      ...loaded.diagnostics,
    ],
  };
}
