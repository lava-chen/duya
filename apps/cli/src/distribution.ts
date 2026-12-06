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
import type { GrantSpec } from "@duya/protocol";
import {
  formatContractDiagnostic,
  parsePluginManifest,
  resolveContractBindings,
  type ContractDiagnostic,
  type ContractResolution,
  type DiscoveredPlugin,
  type PluginManifest,
  type PluginUserConfig,
} from "@duya/plugin";
import {
  discoverPluginsInDir,
  loadPluginUserConfig,
  mergePluginUserConfigs,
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
  readonly defaultTuiExtension: typeof loadBundledAgentTuiExtension;
  readonly presentation: typeof codingPresentation;
  readonly codec: { encodeInput: typeof encodeCodingInput; turnCompletion: typeof readTurnCompletion; submittedTurn: typeof readSubmittedTurn };
  readonly bundledPluginDirs: ReadonlyArray<string>;
  readonly harnesses: HarnessCommandRegistration[];
  readonly grants: GrantSpec[];
  readonly agentClientCommands: ReadonlyArray<AgentCommandDescriptor>;
  readonly defaultHarnessName: string;
  readonly defaultProtocol: string;
  readonly defaultTraits: ReadonlyArray<string>;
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
  const loaded = loadContractPlugins(options);
  const contractResolution = resolveContractBindings({
    plugins: [
      { pluginDir: codingPluginDir, source: "builtin", manifest: codingPluginManifest },
      ...loaded.plugins,
    ],
    config: loaded.config,
    pinnedPluginIds: [codingPluginManifest.id],
  });
  const diagnostics = [...loaded.diagnostics, ...contractResolution.diagnostics];
  const external = registerExternalHarnesses(loaded.plugins, contractResolution, diagnostics);
  // Bound external templates are appended. The built-in name stays in the
  // spawn grant so explorer, reviewer, and worker can still target it.
  const delegateHarnesses = delegateHarnessNames(codingPluginManifest.id, contractResolution, external);
  const defaultHarness = resolveCodingAgentHarness({
    enableMcpInstall: options.enableMcpInstall,
    delegateHarnesses,
  });
  return {
    defaultTuiExtension: loadBundledAgentTuiExtension,
    presentation: codingPresentation,
    codec: { encodeInput: encodeCodingInput, turnCompletion: readTurnCompletion, submittedTurn: readSubmittedTurn },
    bundledPluginDirs: resolveBundledPluginDirs(),
    harnesses: [defaultHarness, ...external],
    grants: buildCodingGrants(permissionMode, { extraHarnesses: delegateHarnesses }),
    agentClientCommands: [codingPermissionCommand],
    defaultHarnessName: defaultHarness.name,
    defaultProtocol: codingAgentManifest.protocol.id,
    defaultTraits: codingAgentManifest.protocol.traits ?? [],
    contractResolution: { ...contractResolution, diagnostics },
  };
}

export { formatContractDiagnostic };

function loadContractPlugins(options: ResolveCliDistributionOptions): {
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
      if (plugin.manifest.id === codingPluginManifest.id) {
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

/**
 * Registration follows the trust allowlist, not the selected binding.
 * A trusted `/v2` provider is still registered; Coding's spawn grant only
 * gains templates that won a `/v1` slot. Sandbox and iframe tiers never
 * reach this list.
 */
function registerExternalHarnesses(
  plugins: readonly DiscoveredPlugin[],
  resolution: ContractResolution,
  diagnostics: ContractDiagnostic[],
): HarnessCommandRegistration[] {
  const byId = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]));
  const registered: HarnessCommandRegistration[] = [];
  for (const candidate of resolution.externalHarnesses) {
    const plugin = byId.get(candidate.pluginId);
    const command = plugin
      ? externalHarnessCommand(plugin.pluginDir, plugin.manifest, candidate.harnessName)
      : null;
    if (!command) {
      diagnostics.push({
        level: "warn",
        code: "HARNESS_ENTRY_UNRESOLVED",
        pluginId: candidate.pluginId,
        message: `Plugin "${candidate.pluginId}" was not registered as harness "${candidate.harnessName}" because its entrypoint is missing or leaves the plugin directory.`,
      });
      continue;
    }
    registered.push(command);
  }
  return registered;
}

function externalHarnessCommand(
  pluginDir: string,
  manifest: PluginManifest,
  harnessName: string,
): HarnessCommandRegistration | null {
  const entry = manifest.agent?.entrypoint;
  if (!entry || entry.args.length === 0) return null;
  const args: string[] = [];
  for (const arg of entry.args) {
    if (arg.startsWith("./") || arg.startsWith("../")) {
      const resolved = resolvePluginEntryPath(pluginDir, arg);
      if (!resolved) return null;
      args.push(resolved);
    } else {
      args.push(arg);
    }
  }
  return {
    name: harnessName,
    spec: {
      type: "command",
      program: entry.program === "node" ? process.execPath : entry.program,
      args,
      cwd: null,
      env: {},
    },
  };
}

function delegateHarnessNames(
  consumerPluginId: string,
  resolution: ContractResolution,
  registered: readonly HarnessCommandRegistration[],
): string[] {
  const names = new Set(registered.map((entry) => entry.name));
  const extras: string[] = [];
  for (const binding of resolution.bindings) {
    if (binding.consumerPluginId !== consumerPluginId) continue;
    if (binding.harnessName === codingPluginManifest.agent?.harnessName) continue;
    if (!names.has(binding.harnessName) || extras.includes(binding.harnessName)) continue;
    extras.push(binding.harnessName);
  }
  return extras;
}

export async function loadBundledAgentTuiExtension() {
  const { createCodingTuiExtension } = await import("@duya/agent-coding/tui-extension");
  return createCodingTuiExtension();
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
