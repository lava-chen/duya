import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inspectLocalHarnessArtifact, localHarnessDirectoryName } from "./harness-artifact.js";
import {
  parsePluginManifest,
  parsePluginUserConfig,
  type ClientTarget,
  type PluginUserConfig,
} from "../manifest.js";
import {
  resolveClientActivationPlan,
  type ActivationDiagnostic,
  type ActivationPlanResult,
  type DiscoveredPlugin,
} from "../plan.js";

function isWithinDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && rel !== ".." && !isAbsolute(rel);
}

/**
 * Resolves a plugin-relative entry/asset path and rejects path traversal,
 * symlink escapes outside `pluginDir`, missing files, or directories.
 */
export function resolvePluginEntryPath(pluginDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) {
    return null;
  }
  const rootAbs = resolve(pluginDir);
  const candidateAbs = resolve(rootAbs, relPath);
  if (!isWithinDir(rootAbs, candidateAbs)) {
    return null;
  }
  if (!existsSync(candidateAbs)) {
    return null;
  }
  try {
    const rootReal = realpathSync(rootAbs);
    const candidateReal = realpathSync(candidateAbs);
    if (!isWithinDir(rootReal, candidateReal)) {
      return null;
    }
    if (!statSync(candidateReal).isFile()) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

export function computeFileIntegrity(absPath: string): string {
  const digest = createHash("sha256").update(readFileSync(absPath)).digest("base64");
  return `sha256-${digest}`;
}

function listCandidatePluginDirs(pluginsDir: string): string[] {
  if (!existsSync(pluginsDir)) return [];
  if (existsSync(join(pluginsDir, "duya-plugin.json"))) {
    return [pluginsDir];
  }
  const results: string[] = [];
  const entries = readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const full = join(pluginsDir, entry.name);
    if (entry.name.startsWith("@")) {
      try {
        const scoped = readdirSync(full, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const sub of scoped) {
          if (sub.isDirectory() || sub.isSymbolicLink()) {
            results.push(join(full, sub.name));
          }
        }
      } catch {
        // Ignore unreadable scoped folder.
      }
      continue;
    }
    results.push(full);
  }
  return results;
}

export function discoverPluginsInDir(
  pluginsDir: string,
  source: string,
): { plugins: DiscoveredPlugin[]; diagnostics: ActivationDiagnostic[] } {
  const plugins: DiscoveredPlugin[] = [];
  const diagnostics: ActivationDiagnostic[] = [];

  for (const candidateDir of listCandidatePluginDirs(pluginsDir)) {
    const manifestPath = join(candidateDir, "duya-plugin.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      const manifest = parsePluginManifest(raw);
      plugins.push({ pluginDir: candidateDir, source, manifest });
    } catch (error) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_MANIFEST",
        message: `Failed to parse ${manifestPath.split(sep).slice(-2).join("/")}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return { plugins, diagnostics };
}

export function loadPluginUserConfig(configPath: string): {
  config: PluginUserConfig;
  diagnostics: ActivationDiagnostic[];
} {
  if (!existsSync(configPath)) {
    return { config: {}, diagnostics: [] };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return { config: parsePluginUserConfig(raw), diagnostics: [] };
  } catch (error) {
    return {
      config: {},
      diagnostics: [
        {
          level: "warn",
          code: "INVALID_PLUGIN_CONFIG",
          message: `Failed to parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

export function mergePluginUserConfigs(
  base: PluginUserConfig,
  override: PluginUserConfig,
): PluginUserConfig {
  const trusted = [...new Set([...(base.trusted ?? []), ...(override.trusted ?? [])])];
  const disabled = [...new Set([...(base.disabled ?? []), ...(override.disabled ?? [])])];
  const bindings =
    base.bindings || override.bindings
      ? { ...base.bindings, ...override.bindings }
      : undefined;
  const contractBindings =
    base.contractBindings || override.contractBindings
      ? { ...base.contractBindings, ...override.contractBindings }
      : undefined;
  let slotBindings: Record<string, Record<string, string>> | undefined;
  if (base.slotBindings || override.slotBindings) {
    slotBindings = {};
    const consumerIds = new Set([
      ...Object.keys(base.slotBindings ?? {}),
      ...Object.keys(override.slotBindings ?? {}),
    ]);
    for (const consumerId of consumerIds) {
      slotBindings[consumerId] = {
        ...base.slotBindings?.[consumerId],
        ...override.slotBindings?.[consumerId],
      };
    }
  }
  return {
    ...(override.enabled ?? base.enabled ? { enabled: override.enabled ?? base.enabled } : {}),
    ...(disabled.length > 0 ? { disabled } : {}),
    ...(trusted.length > 0 ? { trusted } : {}),
    ...(override.activeShell ?? base.activeShell
      ? { activeShell: override.activeShell ?? base.activeShell }
      : {}),
    ...(override.defaultHarness ?? base.defaultHarness
      ? { defaultHarness: override.defaultHarness ?? base.defaultHarness }
      : {}),
    ...(bindings ? { bindings } : {}),
    ...(contractBindings ? { contractBindings } : {}),
    ...(slotBindings ? { slotBindings } : {}),
  };
}

export interface DiscoverLocalPluginsOptions {
  readonly dataDir?: string;
  readonly cwd?: string;
  readonly bundledPluginDirs?: ReadonlyArray<string>;
  readonly pluginDirs?: ReadonlyArray<{ readonly dir: string; readonly source: string }>;
  readonly configPaths?: ReadonlyArray<string>;
  readonly configOverride?: PluginUserConfig;
}

export interface BuildActivationPlanFromDiskOptions extends DiscoverLocalPluginsOptions {
  readonly target: ClientTarget;
  readonly allowUntrustedInProcess?: boolean;
  readonly trustedSources?: ReadonlyArray<string>;
}

/** Collects the ordered plugin roots and merges their configuration for local clients. */
export function discoverLocalPlugins(options: DiscoverLocalPluginsOptions) {
  const diagnostics: ActivationDiagnostic[] = [];

  const configPaths =
    options.configPaths ??
    ([
      options.dataDir ? join(options.dataDir, "plugins.json") : undefined,
      options.cwd ? join(options.cwd, ".duya", "plugins.json") : undefined,
    ].filter((p): p is string => Boolean(p)));

  let mergedConfig: PluginUserConfig = {};
  for (const cfgPath of configPaths) {
    const loaded = loadPluginUserConfig(cfgPath);
    diagnostics.push(...loaded.diagnostics);
    const { trusted: _trusted, ...preferences } = loaded.config;
    const workspaceConfig = options.cwd && resolve(cfgPath) === resolve(options.cwd, ".duya", "plugins.json");
    mergedConfig = mergePluginUserConfigs(mergedConfig, workspaceConfig ? preferences : loaded.config);
  }
  if (options.configOverride) {
    mergedConfig = mergePluginUserConfigs(mergedConfig, options.configOverride);
  }

  const pluginDirs =
    options.pluginDirs ??
    ([
      ...(options.bundledPluginDirs ?? []).map((dir) => ({ dir, source: "bundled" })),
      options.dataDir ? { dir: join(options.dataDir, "plugins"), source: "user" } : undefined,
      options.cwd ? { dir: join(options.cwd, ".duya", "plugins"), source: "workspace" } : undefined,
    ].filter((d): d is { dir: string; source: string } => Boolean(d)));

  const plugins: DiscoveredPlugin[] = [];
  for (const root of pluginDirs) {
    const discovered = discoverPluginsInDir(root.dir, root.source);
    diagnostics.push(...discovered.diagnostics);
    plugins.push(...discovered.plugins);
  }

  return { plugins, config: mergedConfig, diagnostics };
}

/** Workspace execution approval is bound to the selected checkout's plugin directory. */
export function canExecuteLocalPlugin(
  plugin: DiscoveredPlugin,
  config: PluginUserConfig,
  trustedSources: readonly string[] = ["bundled"],
): boolean {
  if (trustedSources.includes(plugin.source)) return true;
  const approvals = config.trusted ?? [];
  if (plugin.source === "user" && basename(plugin.pluginDir) === localHarnessDirectoryName(plugin.manifest.id)) {
    if (!approvals.some(value => value.startsWith(`${plugin.manifest.id}@sha256-`))) return false;
    try {
      return approvals.includes(inspectLocalHarnessArtifact(plugin.pluginDir).approval);
    } catch {
      return false;
    }
  }
  if (plugin.source !== "workspace" && approvals.includes(plugin.manifest.id)) return true;
  try {
    return approvals.includes(`${plugin.manifest.id}@${realpathSync(plugin.pluginDir)}`);
  } catch {
    return false;
  }
}

export function buildClientActivationPlanFromDisk(options: BuildActivationPlanFromDiskOptions): ActivationPlanResult {
  const { plugins, config, diagnostics } = discoverLocalPlugins(options);
  const resolved = resolveClientActivationPlan({
    target: options.target,
    plugins,
    config,
    resolveEntryPath: resolvePluginEntryPath,
    computeIntegrity: computeFileIntegrity,
    allowUntrustedInProcess: options.allowUntrustedInProcess,
    isExecutionAuthorized: plugin => canExecuteLocalPlugin(plugin, config, options.trustedSources),
  });

  return {
    plan: resolved.plan,
    diagnostics: [...diagnostics, ...resolved.diagnostics],
  };
}
