import type { ContractSlotBindingRecord } from "@duya-ai/protocol";
import type { PluginManifest } from "../manifest.js";
import type { DiscoveredPlugin } from "../plan.js";
import {
  buildHarnessContractEnv,
  toKernelContractSlots,
  type ContractBindingPlan,
  type ContractResolution,
} from "../resolve-contracts.js";
import { resolvePluginEntryPath } from "./fs-discovery.js";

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
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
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
      env: { ...(options.env ?? {}) },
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
   * Optional pre-built registrations for pinned/built-in plugins keyed by plugin id.
   * Built-in registrations still receive the exact same contract binding injection
   * and activation gate as external harnesses.
   */
  readonly baseRegistrations?: Readonly<Record<string, Omit<ResolvedHarnessRegistration, "pluginId">>>;
  readonly nodeProgram?: string;
}

/**
 * Produces Kernel harness command registrations for all active built-in and
 * external agent plugins, uniformly injecting each consumer's versioned
 * `ConsumerBindingPlan` into `spec.env`.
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

  for (const candidate of params.resolution.externalHarnesses) {
    if (!activeSet.has(candidate.pluginId) || registeredPluginIds.has(candidate.pluginId)) {
      continue;
    }
    const plugin = pluginsById.get(candidate.pluginId);
    if (!plugin) continue;
    const command = buildPluginHarnessCommand(plugin.pluginDir, plugin.manifest, {
      harnessName: candidate.harnessName,
      nodeProgram: params.nodeProgram,
    });
    if (!command) continue;
    registeredPluginIds.add(candidate.pluginId);
    registered.push(
      attachContractBindingsToHarness(command, params.resolution.plan, candidate.pluginId),
    );
  }

  return registered;
}

/** Resolve private worker entrypoints without exposing them as interactive Agents. */
export function resolveBundledWorkerHarnesses(
  plugins: readonly DiscoveredPlugin[],
  active: readonly Pick<ResolvedHarnessRegistration, "pluginId" | "name">[],
): ResolvedHarnessRegistration[] {
  const activeIds = new Set(active.map(registration => registration.pluginId));
  const names = new Set(active.map(registration => registration.name));
  const workers: ResolvedHarnessRegistration[] = [];
  for (const plugin of plugins) {
    if (plugin.source !== "bundled" || !activeIds.has(plugin.manifest.id)) continue;
    for (const worker of plugin.manifest.contributes?.workerHarnesses ?? []) {
      const entry = resolvePluginEntryPath(plugin.pluginDir, worker.entry);
      if (!entry || names.has(worker.name)) continue;
      names.add(worker.name);
      workers.push({
        pluginId: plugin.manifest.id,
        name: worker.name,
        spec: { type: "command", program: process.execPath, args: [entry], cwd: null, env: {} },
      });
    }
  }
  return workers;
}
