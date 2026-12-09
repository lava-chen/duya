import { codingPresentation, encodeCodingInput, readSubmittedTurn, readTurnCompletion } from "@duya/agent-coding/presentation";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import codingPluginJson from "@duya/agent-coding/duya-plugin.json" with { type: "json" };
import { codingAgentManifest, resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import {
  buildCodingGrants,
  codingGrantPolicyChanges,
  codingPermissionCommand,
  type CodingPermissionMode,
} from "@duya/agent-coding/permissions";
import type { HarnessCommandRegistration, LocalHostHandle } from "@duya/client/host";
import type { AgentCommandDescriptor } from "@duya/agent-coding/presentation";
import type { GrantSpec } from "@duya-ai/protocol";
import {
  buildAgentSessionGrants,
  formatContractDiagnostic,
  parsePluginManifest,
  resolveContractBindings,
  type ContractBindingPlan,
  type ContractDiagnostic,
  type ContractResolution,
  type DiscoveredPlugin,
  type PluginUserConfig,
} from "@duya/plugin";
import {
  buildPluginHarnessCommand,
  discoverPluginsInDir,
  loadPluginUserConfig,
  mergePluginUserConfigs,
  resolveActiveHarnessRegistrations,
  resolveBundledWorkerHarnesses,
  resolvePluginEntryPath,
} from "@duya/plugin/node";
import type { TuiAgentClientAction } from "./tui/extensions/types.js";
import pkg from "../package.json" with { type: "json" };

const require = createRequire(import.meta.url);
const CLI_PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

interface CliDistributionManifest {
  readonly duya?: {
    readonly bundledPlugins?: ReadonlyArray<string>;
  };
}

/**
 * Resolves bundled plugin directories from:
 * 1. `DUYA_BUNDLED_PLUGINS_DIR` env override (empty string disables bundled plugins),
 * 2. `<cliRoot>/bundled-plugins` (standalone packaged layout), and
 * 3. `package.json` `duya.bundledPlugins` package names resolved via Node module resolution.
 */
export function resolveBundledPluginDirs(): string[] {
  const envOverride = process.env.DUYA_BUNDLED_PLUGINS_DIR;
  if (envOverride !== undefined) {
    return envOverride
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  const dirs: string[] = [];
  const staticBundledDir = path.join(CLI_PACKAGE_ROOT, "bundled-plugins");
  if (existsSync(staticBundledDir)) {
    dirs.push(staticBundledDir);
  }

  const manifest = pkg as CliDistributionManifest;
  for (const pkgName of manifest.duya?.bundledPlugins ?? []) {
    try {
      const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
      dirs.push(path.dirname(pkgJsonPath));
      continue;
    } catch {
      // Fallback for packages that export `./duya-plugin.json` without `./package.json`.
    }
    try {
      const pluginJsonPath = require.resolve(`${pkgName}/duya-plugin.json`);
      dirs.push(path.dirname(pluginJsonPath));
    } catch {
      // Distribution plugin package not installed; omit cleanly so core degrades gracefully.
    }
  }

  return [...new Set(dirs)];
}

export interface CliDistributionContext {
  readonly presentation: typeof codingPresentation;
  readonly codec: { encodeInput: typeof encodeCodingInput; turnCompletion: typeof readTurnCompletion; submittedTurn: typeof readSubmittedTurn };
  readonly bundledPluginDirs: ReadonlyArray<string>;
  readonly harnesses: HarnessCommandRegistration[];
  readonly grants: GrantSpec[];
  /** Per-harness Kernel session grants derived for every active registered harness (built-in and external). */
  readonly harnessGrants: Readonly<Record<string, GrantSpec[]>>;
  readonly harnessProtocols: ReadonlyMap<string, { id: string; traits?: ReadonlyArray<string> }>;
  readonly agentClientCommands: ReadonlyArray<AgentCommandDescriptor>;
  readonly defaultHarnessName: string;
  readonly defaultProtocol: string;
  readonly defaultTraits: ReadonlyArray<string>;
  readonly bindingPlan: ContractBindingPlan;
  readonly contractResolution: ContractResolution;
}

export interface ResolveCliDistributionOptions {
  enableMcpInstall?: boolean;
  /** When set, `<dataDir>/plugins` and `plugins.json` join contract resolution. */
  dataDir?: string;
  /** When set, `<cwd>/.duya/plugins` and `plugins.json` join contract resolution. */
  cwd?: string;
}

const codingPluginManifest = parsePluginManifest(codingPluginJson);
const codingPluginDir = path.dirname(require.resolve("@duya/agent-coding/duya-plugin.json"));

export function resolveCliDistribution(
  permissionMode: CodingPermissionMode = "ask",
  options: ResolveCliDistributionOptions = {},
): CliDistributionContext {
  const bundledPluginDirs = resolveBundledPluginDirs();
  const bundled = bundledPluginDirs.flatMap(dir => discoverPluginsInDir(dir, "bundled").plugins);
  const bundledById = new Map(bundled.map(plugin => [plugin.manifest.id, plugin]));
  // The stock Coding product adapter is the default; all other entries are
  // described by their plugin manifests, not by CLI module imports.
  bundledById.set(codingPluginManifest.id, { pluginDir: codingPluginDir, source: "bundled", manifest: codingPluginManifest });
  const loaded = loadContractPlugins(options, new Set(bundledById.keys()));
  const activeBundled = [...bundledById.values()].filter(({ manifest }) =>
    manifest.id === codingPluginManifest.id || (
      !(loaded.config.disabled ?? []).includes(manifest.id) &&
      (!loaded.config.enabled?.length || loaded.config.enabled.includes(manifest.id))
    ));
  const reservedWorkers = new Set(activeBundled.flatMap(plugin =>
    (plugin.manifest.contributes?.workerHarnesses ?? []).map(worker => worker.name)));
  const external = loaded.plugins.filter(({ manifest }) => {
    const name = manifest.agent?.harnessName ?? manifest.agent?.name;
    const conflict = (name && reservedWorkers.has(name)) || manifest.contracts?.provides?.some(offer =>
      offer.kind === "harness" && offer.harnessName && reservedWorkers.has(offer.harnessName));
    if (conflict) loaded.diagnostics.push({
      level: "warn", code: "HARNESS_NAME_CONFLICT", pluginId: manifest.id,
      message: `Plugin "${manifest.id}" cannot claim a distribution-owned worker template.`,
    });
    return !conflict;
  });
  const plugins: DiscoveredPlugin[] = [...activeBundled, ...external];
  const contractResolution = resolveContractBindings({
    plugins,
    config: loaded.config,
    pinnedPluginIds: activeBundled.map(plugin => plugin.manifest.id),
    resolveEntryPath: resolvePluginEntryPath,
  });
  const diagnostics = [...loaded.diagnostics, ...contractResolution.diagnostics];
  const defaultHarness = resolveCodingAgentHarness({
    enableMcpInstall: options.enableMcpInstall,
  });
  const baseRegistrations = Object.fromEntries(activeBundled.flatMap<readonly [string, Omit<NonNullable<ReturnType<typeof buildPluginHarnessCommand>>, "pluginId">]>(plugin => {
    const { manifest, pluginDir } = plugin;
    if (manifest.id === codingPluginManifest.id) return [[manifest.id, defaultHarness] as const];
    const reg = buildPluginHarnessCommand(pluginDir, manifest);
    return reg ? [[manifest.id, reg] as const] : [];
  }));
  const resolved = resolveActiveHarnessRegistrations({
    plugins,
    resolution: contractResolution,
    baseRegistrations,
  });
  const workers = resolveBundledWorkerHarnesses(activeBundled, resolved);
  const workerOwners = new Map(workers.map(({ name, pluginId }) => [name, pluginId]));
  const activeRegistrations = resolved;
  const harnesses: HarnessCommandRegistration[] = [
    ...activeRegistrations.map(({ name, spec, contractSlots }) => ({
      name, spec, ...(contractSlots ? { contractSlots } : {}),
    })),
    ...workers.map(({ name, spec }) => ({ name, spec })),
  ];
  const codingGrants = buildCodingGrants(permissionMode, {
    contractPlan: contractResolution.plan,
    consumerPluginId: codingPluginManifest.id,
  });
  const pluginsById = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]));
  const defaultResourcePolicy = permissionMode === "auto-approve" ? "allow" : "ask";
  const harnessGrants: Record<string, GrantSpec[]> = Object.create(null);
  const harnessProtocols = new Map<string, { id: string; traits?: ReadonlyArray<string> }>();
  for (const reg of activeRegistrations) {
    if (reg.pluginId === codingPluginManifest.id) {
      harnessGrants[reg.name] = codingGrants;
      harnessProtocols.set(reg.name, codingAgentManifest.protocol);
      continue;
    }
    const plugin = pluginsById.get(reg.pluginId);
    if (!plugin?.manifest.agent) continue;
    harnessProtocols.set(reg.name, plugin.manifest.agent.protocol);
    harnessGrants[reg.name] = buildAgentSessionGrants(
      plugin.manifest,
      contractResolution.plan,
      {
        defaultResourcePolicy,
        resourcePolicies: { "/fs": "allow" },
        baseAllowedHarnesses: [...workerOwners].filter(([, owner]) => owner === reg.pluginId).map(([name]) => name),
      },
    );
  }
  return {
    presentation: codingPresentation,
    codec: { encodeInput: encodeCodingInput, turnCompletion: readTurnCompletion, submittedTurn: readSubmittedTurn },
    bundledPluginDirs,
    harnesses,
    grants: codingGrants,
    harnessGrants,
    harnessProtocols,
    agentClientCommands: [codingPermissionCommand],
    defaultHarnessName: defaultHarness.name,
    defaultProtocol: codingAgentManifest.protocol.id,
    defaultTraits: codingAgentManifest.protocol.traits ?? [],
    bindingPlan: contractResolution.plan,
    contractResolution: { ...contractResolution, diagnostics },
  };
}

export { formatContractDiagnostic };

/** Fail closed when plugin preferences cannot be read during automatic work. */
export function dreamingPluginActive(dataDir: string, cwd: string): boolean {
  try {
    const resolved = resolveCliDistribution("ask", { dataDir, cwd });
    return !resolved.contractResolution.diagnostics.some(diagnostic => diagnostic.code === "INVALID_PLUGIN_CONFIG") &&
      resolved.bindingPlan.activePluginIds.includes("builtin:duya-dreaming");
  } catch {
    return false;
  }
}

function loadContractPlugins(options: ResolveCliDistributionOptions, reservedIds: ReadonlySet<string>): {
  plugins: DiscoveredPlugin[];
  config: PluginUserConfig;
  diagnostics: ContractDiagnostic[];
} {
  const diagnostics: ContractDiagnostic[] = [];
  const plugins: DiscoveredPlugin[] = [];
  let config: PluginUserConfig = {};
  const roots: Array<{ dir: string; source: string; configPath: string }> = [];
  if (options.dataDir) {
    roots.push({
      dir: path.join(options.dataDir, "plugins"),
      source: "user",
      configPath: path.join(options.dataDir, "plugins.json"),
    });
  }
  if (options.cwd) {
    roots.push({
      dir: path.join(options.cwd, ".duya", "plugins"),
      source: "workspace",
      configPath: path.join(options.cwd, ".duya", "plugins.json"),
    });
  }
  for (const root of roots) {
    const loaded = loadPluginUserConfig(root.configPath);
    diagnostics.push(...loaded.diagnostics);
    config = mergePluginUserConfigs(config, loaded.config);
    const discovered = discoverPluginsInDir(root.dir, root.source);
    diagnostics.push(...discovered.diagnostics);
    for (const plugin of discovered.plugins) {
      if (reservedIds.has(plugin.manifest.id)) {
        diagnostics.push({
          level: "warn",
          code: "PINNED_PLUGIN_OVERRIDE_IGNORED",
          pluginId: plugin.manifest.id,
          message: `Ignored "${plugin.manifest.id}" from ${plugin.source}; the built-in manifest stays pinned.`,
        });
        continue;
      }
      plugins.push(plugin);
    }
  }
  return { plugins, config, diagnostics };
}

export function bindCliAgentClientAction(host: LocalHostHandle): TuiAgentClientAction {
  return async (action, session, argument) => {
    if (action !== codingPermissionCommand.clientAction ||
      session.store.getSnapshot().protocol !== codingAgentManifest.protocol.id) {
      throw new Error("This Agent client action is unavailable");
    }
    if (argument !== "ask" && argument !== "auto-approve") {
      throw new Error("Usage: /permission <ask|auto-approve>");
    }
    if (session.environment?.environment.kind === "managed_container") {
      throw new Error("Auto sessions keep isolated workspace operations automatic and require separate approval for host operations.");
    }
    const { grants } = await host.client.resources.grants(session.actorId);
    await host.client.resources.setGrantPolicies(session.actorId, codingGrantPolicyChanges(grants, argument));
    return `Permissions set to ${argument}`;
  };
}
