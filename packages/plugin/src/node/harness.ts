import type { ContractSlotBindingRecord } from "@duya-ai/protocol";
import { isHarnessTemplateTrustTier, type PluginManifest } from "../manifest.js";
import type { DiscoveredPlugin } from "../plan.js";
import {
  buildHarnessContractEnv,
  resolveContractBindings,
  toKernelContractSlots,
  type ContractBindingPlan,
  type ContractDiagnostic,
  type ContractResolution,
} from "../resolve-contracts.js";
import { canExecuteLocalPlugin, discoverLocalPlugins, resolvePluginEntryPath, type DiscoverLocalPluginsOptions } from "./fs-discovery.js";

export function resolveLocalHarnesses(options: DiscoverLocalPluginsOptions & {
  readonly defaultHarness?: string;
  readonly enableOptionalArgs?: readonly string[];
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
}) {
  const { plugins, config, diagnostics } = discoverLocalPlugins(options);
  const resolution = resolveContractBindings({
    plugins, config, resolveEntryPath: resolvePluginEntryPath,
    isExecutionAuthorized: plugin => canExecuteLocalPlugin(plugin, config),
  });
  const agents = resolveActiveHarnessRegistrations({
    plugins,
    resolution,
    enableOptionalArgs: options.enableOptionalArgs,
    nodeProgram: options.nodeProgram,
    nodeEnv: options.nodeEnv,
  });
  const { workers, diagnostics: workerDiagnostics } = resolveWorkerHarnesses(plugins, agents, {
    nodeProgram: options.nodeProgram,
    nodeEnv: options.nodeEnv,
  });
  const defaultHarnessName = [config.defaultHarness, options.defaultHarness]
    .find(candidate => agents.some(agent => agent.name === candidate)) ?? agents[0]?.name ?? null;
  return {
    plugins: [...new Map(plugins.map(plugin => [plugin.manifest.id, plugin])).values()],
    agents, workers, defaultHarnessName, resolution,
    diagnostics: [...diagnostics, ...resolution.diagnostics, ...workerDiagnostics],
  };
}

export interface ResolvedHarnessCommandSpec {
  readonly type: "command";
  readonly program: string;
  readonly args: string[];
  readonly cwd: string | null;
  readonly env: Record<string, string>;
}

export interface ResolvedHarnessRegistration {
  readonly pluginId: string;
  readonly name: string;
  readonly spec: ResolvedHarnessCommandSpec;
  /** Kernel-trusted contract slot bindings registered via `harnesses.register`. */
  readonly contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>>;
}

export interface BuildPluginHarnessCommandOptions {
  readonly harnessName?: string;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Names of `agent.entrypoint.optionalArgs` groups the host wants enabled.
   * Unknown group names are ignored so a host feature can target several
   * agents without knowing which of them implement it.
   */
  readonly enableOptionalArgs?: readonly string[];
}

/**
 * Resolves a plugin's `agent.entrypoint` into a Kernel command harness registration,
 * verifying that every relative path argument stays inside `pluginDir`.
 */
export function buildPluginHarnessCommand(
  pluginDir: string,
  manifest: PluginManifest,
  options: BuildPluginHarnessCommandOptions = {},
): ResolvedHarnessRegistration | null {
  const entry = manifest.agent?.entrypoint;
  const harnessName = options.harnessName ?? manifest.agent?.harnessName ?? manifest.agent?.name;
  if (!entry || !harnessName || entry.args.length === 0) return null;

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
  for (const group of options.enableOptionalArgs ?? []) {
    const groupArgs = entry.optionalArgs?.[group];
    if (groupArgs) args.push(...groupArgs);
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  return {
    pluginId: manifest.id,
    name: harnessName,
    spec: {
      type: "command",
      program: entry.program === "node" ? (options.nodeProgram ?? process.execPath) : entry.program,
      args,
      cwd: null,
      // Apply nodeEnv only for Node entrypoints and let explicit options.env override it.
      env: { ...(entry.program === "node" ? options.nodeEnv : undefined), ...(options.env ?? {}) },
    },
  };
}

/**
 * Attaches a consumer plugin's resolved `ConsumerBindingPlan` to any harness
 * command registration via both Kernel-trusted `contractSlots` and `AGENT_CONTRACT_BINDINGS`.
 */
export function attachContractBindingsToHarness<
  T extends {
    readonly name: string;
    readonly spec: ResolvedHarnessCommandSpec;
    readonly contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>>;
  },
>(
  registration: T,
  plan: ContractBindingPlan,
  consumerPluginId: string,
): T {
  const contractEnv = buildHarnessContractEnv(plan, consumerPluginId);
  const kernelSlots = toKernelContractSlots(plan, consumerPluginId);
  const hasEnv = Object.keys(contractEnv).length > 0;
  const hasSlots = Object.keys(kernelSlots).length > 0;
  if (!hasEnv && !hasSlots) return registration;
  return {
    ...registration,
    spec: {
      ...registration.spec,
      env: {
        ...registration.spec.env,
        ...contractEnv,
      },
    },
    ...(hasSlots ? { contractSlots: kernelSlots } : {}),
  };
}

export interface ResolveActiveHarnessRegistrationsParams {
  readonly plugins: readonly DiscoveredPlugin[];
  readonly resolution: ContractResolution;
  /**
   * Optional pre-built registrations keyed by plugin id for hosts that must
   * override the manifest-declared command (e.g. injecting host-owned flags).
   * Overrides receive the exact same contract binding injection and activation
   * gate as manifest-derived registrations.
   */
  readonly baseRegistrations?: Readonly<Record<string, Omit<ResolvedHarnessRegistration, "pluginId">>>;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
  readonly enableOptionalArgs?: readonly string[];
}

/**
 * Produces Kernel harness command registrations for all active agent plugins,
 * uniformly injecting each consumer's versioned `ConsumerBindingPlan` into
 * `spec.env`. Distribution origin grants no privilege: a plugin only needs an
 * active, trust-allowlisted harness template to be registered.
 */
export function resolveActiveHarnessRegistrations(
  params: ResolveActiveHarnessRegistrationsParams,
): ResolvedHarnessRegistration[] {
  const activeSet = new Set(params.resolution.plan.activePluginIds);
  const pluginsById = new Map<string, DiscoveredPlugin>();
  for (const plugin of params.plugins) {
    pluginsById.set(plugin.manifest.id, plugin);
  }

  const registered: ResolvedHarnessRegistration[] = [];
  const registeredPluginIds = new Set<string>();

  for (const [pluginId, base] of Object.entries(params.baseRegistrations ?? {})) {
    if (!activeSet.has(pluginId)) continue;
    registeredPluginIds.add(pluginId);
    registered.push(
      attachContractBindingsToHarness(
        { pluginId, name: base.name, spec: base.spec },
        params.resolution.plan,
        pluginId,
      ),
    );
  }

  for (const candidate of params.resolution.harnessTemplates) {
    if (!activeSet.has(candidate.pluginId) || registeredPluginIds.has(candidate.pluginId)) {
      continue;
    }
    const plugin = pluginsById.get(candidate.pluginId);
    if (!plugin) continue;
    const command = buildPluginHarnessCommand(plugin.pluginDir, plugin.manifest, {
      harnessName: candidate.harnessName,
      nodeProgram: params.nodeProgram,
      nodeEnv: params.nodeEnv,
      enableOptionalArgs: params.enableOptionalArgs,
    });
    if (!command) continue;
    registeredPluginIds.add(candidate.pluginId);
    registered.push(
      attachContractBindingsToHarness(command, params.resolution.plan, candidate.pluginId),
    );
  }

  return registered;
}

export interface ResolveWorkerHarnessesOptions {
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
}

export interface ResolveWorkerHarnessesResult {
  readonly workers: ResolvedHarnessRegistration[];
  readonly diagnostics: ContractDiagnostic[];
}

/**
 * Resolves private worker entrypoints contributed by any active plugin whose
 * agent trust tier allows harness templates.
 *
 * Workers stay private: they are never exposed as interactive Agents, and a
 * plugin can never claim a worker name already owned by another plugin or by an
 * interactive harness. Declaring a worker grants no extra permission; spawn
 * rights still come from Contract Slot authority and Kernel grants.
 */
export function resolveWorkerHarnesses(
  plugins: readonly DiscoveredPlugin[],
  active: readonly Pick<ResolvedHarnessRegistration, "pluginId" | "name">[],
  options: ResolveWorkerHarnessesOptions = {},
): ResolveWorkerHarnessesResult {
  const activeIds = new Set(active.map(registration => registration.pluginId));
  const names = new Set(active.map(registration => registration.name));
  const workers: ResolvedHarnessRegistration[] = [];
  const diagnostics: ContractDiagnostic[] = [];

  const pluginsById = new Map(plugins.map(plugin => [plugin.manifest.id, plugin]));
  for (const plugin of pluginsById.values()) {
    const { manifest, pluginDir } = plugin;
    const declared = manifest.contributes?.workerHarnesses ?? [];
    if (declared.length === 0) continue;

    if (!activeIds.has(manifest.id)) {
      diagnostics.push({
        level: "warn",
        code: "WORKER_HARNESS_SKIPPED",
        pluginId: manifest.id,
        message: `Skipped ${declared.length} worker template(s) from "${manifest.id}" because the plugin is not active.`,
      });
      continue;
    }
    if (!isHarnessTemplateTrustTier(manifest.agent?.trustTier)) {
      diagnostics.push({
        level: "warn",
        code: "WORKER_HARNESS_TRUST_REJECTED",
        pluginId: manifest.id,
        message: `Skipped worker templates from "${manifest.id}": agent trust tier "${manifest.agent?.trustTier ?? "unset"}" cannot register harness templates.`,
      });
      continue;
    }
    for (const worker of declared) {
      if (names.has(worker.name)) {
        diagnostics.push({
          level: "warn",
          code: "WORKER_HARNESS_NAME_CONFLICT",
          pluginId: manifest.id,
          message: `Worker template "${worker.name}" from "${manifest.id}" is already registered by another plugin or harness.`,
        });
        continue;
      }
      const entry = resolvePluginEntryPath(pluginDir, worker.entry);
      if (!entry) {
        diagnostics.push({
          level: "warn",
          code: "WORKER_HARNESS_ENTRY_UNRESOLVED",
          pluginId: manifest.id,
          message: `Worker template "${worker.name}" from "${manifest.id}" has a missing or escaping entry "${worker.entry}".`,
        });
        continue;
      }
      names.add(worker.name);
      workers.push({
        pluginId: manifest.id,
        name: worker.name,
        spec: {
          type: "command",
          program: options.nodeProgram ?? process.execPath,
          args: [entry],
          cwd: null,
          env: { ...(options.nodeEnv ?? {}) },
        },
      });
    }
  }

  return { workers, diagnostics };
}
