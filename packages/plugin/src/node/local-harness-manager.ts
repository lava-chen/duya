import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ContractSlotBindingRecord } from "@duya-ai/protocol";
import { isHarnessTemplateTrustTier, parsePluginUserConfig, type PluginUserConfig } from "../manifest.js";
import type { DiscoveredPlugin } from "../plan.js";
import { discoverPluginsInDir, resolvePluginEntryPath } from "./fs-discovery.js";
import { resolveLocalHarnesses, type ResolvedHarnessCommandSpec } from "./harness.js";
import { inspectLocalHarnessArtifact, localHarnessDirectoryName } from "./harness-artifact.js";

/** Structural Kernel harness registry interface so @duya/plugin stays decoupled from client-sdk. */
export interface HarnessRegistryClient {
  register(
    name: string,
    spec: ResolvedHarnessCommandSpec,
    options?: { contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>> },
  ): Promise<unknown>;
  unregister(name: string): Promise<unknown>;
}

export interface LocalHarnessInspection {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly harnessName: string;
  readonly protocolId: string;
  readonly trustTier: string;
  readonly entrypoint: { readonly program: string; readonly args: readonly string[] };
  readonly requires?: {
    readonly models?: readonly string[];
    readonly resources?: ReadonlyArray<{ readonly resource: string; readonly actions: readonly string[]; readonly reason?: string }>;
  };
  readonly workerCount: number;
  readonly integrity: string;
  readonly approval: string;
  readonly sourceDir: string;
}

export interface LocalHarnessMutationResult {
  readonly id: string;
  readonly message: string;
  readonly registered: readonly string[];
  readonly unregistered: readonly string[];
  readonly version?: string;
  readonly harnessName?: string;
  readonly integrity?: string;
  readonly enabled?: boolean;
}

export interface SyncLocalHarnessesOptions {
  readonly client: HarnessRegistryClient;
  readonly dataDir: string;
  readonly bundledPluginDirs?: readonly string[];
  readonly defaultHarness?: string;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
  readonly previousTemplateNames?: ReadonlySet<string>;
}

export interface SyncLocalHarnessesResult {
  readonly registered: string[];
  readonly unregistered: string[];
  readonly defaultHarnessName: string | null;
  readonly diagnostics: ReturnType<typeof resolveLocalHarnesses>["diagnostics"];
}

export interface InstallLocalHarnessOptions {
  readonly dataDir: string;
  readonly bundledPluginDirs?: readonly string[];
  readonly sourceDir: string;
  readonly trust: boolean;
  /** Pin interactive approval to the exact artifact shown before installation. */
  readonly approvedIntegrity?: string;
  readonly client?: HarnessRegistryClient;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
}

export interface UninstallLocalHarnessOptions {
  readonly dataDir: string;
  readonly bundledPluginDirs?: readonly string[];
  readonly id: string;
  readonly client?: HarnessRegistryClient;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
}

export interface SetLocalHarnessEnabledOptions {
  readonly dataDir: string;
  readonly bundledPluginDirs?: readonly string[];
  readonly id: string;
  readonly enabled: boolean;
  readonly client?: HarnessRegistryClient;
  readonly nodeProgram?: string;
  readonly nodeEnv?: Readonly<Record<string, string>>;
}

const isNotFound = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Inspects and validates an unpacked local harness artifact directory before
 * trust approval or installation.
 */
export function inspectHarnessInstallCandidate(sourceDir: string): LocalHarnessInspection {
  const resolvedSource = path.resolve(sourceDir);
  const { manifest, integrity, approval } = inspectLocalHarnessArtifact(resolvedSource);
  const agent = manifest.agent;
  if (!agent) {
    throw new Error("Harness artifact does not declare an Agent.");
  }
  const providedHarnessTrust = manifest.contracts?.provides?.find(
    offer => offer.kind === "harness" && isHarnessTemplateTrustTier(offer.trustTier),
  )?.trustTier;
  const usableTrust = isHarnessTemplateTrustTier(agent.trustTier) || providedHarnessTrust !== undefined;
  const [entry] = agent.entrypoint.args;
  if (!usableTrust || agent.entrypoint.program !== "node" || !entry || !resolvePluginEntryPath(resolvedSource, entry)) {
    throw new Error("Expected an executable Node Harness with a contained entrypoint and a supported trust tier.");
  }
  const description = manifest.description ?? agent.description;
  const requires = agent.requires
    ? {
      ...(agent.requires.models ? { models: [...agent.requires.models] } : {}),
      ...(agent.requires.resources
        ? {
          resources: agent.requires.resources.map(({ resource, actions, reason }) => ({
            resource,
            actions: [...actions],
            ...(reason !== undefined ? { reason } : {}),
          })),
        }
        : {}),
    }
    : undefined;
  return {
    id: manifest.id,
    name: manifest.name ?? agent.name,
    version: manifest.version,
    ...(description !== undefined ? { description } : {}),
    harnessName: agent.harnessName ?? agent.name,
    protocolId: agent.protocol.id,
    trustTier: agent.trustTier ?? providedHarnessTrust ?? "unset",
    entrypoint: {
      program: agent.entrypoint.program,
      args: [...agent.entrypoint.args],
    },
    ...(requires ? { requires } : {}),
    workerCount: manifest.contributes?.workerHarnesses?.length ?? 0,
    integrity,
    approval,
    sourceDir: resolvedSource,
  };
}

/**
 * Re-resolves active local harnesses and reconciles them against a live Kernel
 * registry, registering all active templates and unregistering stale names.
 */
export async function syncLocalHarnessesToKernel(
  options: SyncLocalHarnessesOptions,
): Promise<SyncLocalHarnessesResult> {
  const resolved = resolveLocalHarnesses({
    dataDir: options.dataDir,
    bundledPluginDirs: options.bundledPluginDirs,
    defaultHarness: options.defaultHarness,
    nodeProgram: options.nodeProgram,
    nodeEnv: options.nodeEnv,
  });
  const active = [...resolved.agents, ...resolved.workers];
  const currentNames = new Set(active.map(item => item.name));
  const registered: string[] = [];
  for (const item of active) {
    await options.client.register(
      item.name,
      item.spec,
      item.contractSlots ? { contractSlots: item.contractSlots } : undefined,
    );
    registered.push(item.name);
  }
  const unregistered: string[] = [];
  for (const name of options.previousTemplateNames ?? []) {
    if (currentNames.has(name)) continue;
    await options.client.unregister(name);
    unregistered.push(name);
  }
  return {
    registered,
    unregistered,
    defaultHarnessName: resolved.defaultHarnessName,
    diagnostics: resolved.diagnostics,
  };
}

interface TransactionContext {
  readonly root: string;
  readonly work: string;
  readonly backup: string;
  readonly prefs: string;
  readonly raw: Record<string, unknown>;
  readonly config: PluginUserConfig;
  readonly inventory: DiscoveredPlugin[];
  readonly previousTemplateNames: Set<string>;
}

interface TransactionResult<T> {
  readonly value: T;
  readonly previousTemplateNames: Set<string>;
}

async function withLocalHarnessTransaction<T>(
  dataDir: string,
  bundledPluginDirs: readonly string[],
  mutate: (ctx: TransactionContext) => Promise<{
    value: T;
    destination?: string;
    placed?: boolean;
    retired?: boolean;
  }>,
): Promise<TransactionResult<T>> {
  const root = path.join(dataDir, "plugins");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = path.join(dataDir, "local-harness.lock");
  await mkdir(lock, { mode: 0o700 });
  try {
    const work = await mkdtemp(path.join(dataDir, ".local-harness-"));
    let preserveBackup = false;
    try {
      const prefs = path.join(dataDir, "plugins.json");
      const rawValue: unknown = await readFile(prefs, "utf8").then(JSON.parse).catch(error => {
        if (isNotFound(error)) return {};
        throw error;
      });
      const config = parsePluginUserConfig(rawValue);
      const raw = rawValue as Record<string, unknown>;
      const inventory = discoverPluginsInDir(root, "user").plugins;
      const before = resolveLocalHarnesses({ dataDir, bundledPluginDirs });
      const previousTemplateNames = new Set([...before.agents, ...before.workers].map(plugin => plugin.name));
      const backup = path.join(work, "previous");
      let destination: string | undefined;
      let placed = false;
      let retired = false;
      let value: T;
      try {
        const outcome = await mutate({
          root,
          work,
          backup,
          prefs,
          raw,
          config,
          inventory,
          previousTemplateNames,
        });
        destination = outcome.destination;
        placed = outcome.placed ?? false;
        retired = outcome.retired ?? false;
        value = outcome.value;
        // Preserve unknown keys in plugins.json so unrelated client preferences survive mutations.
        const stagedPrefs = path.join(work, "plugins.json");
        await writeFile(stagedPrefs, JSON.stringify({ ...raw, ...config }, null, 2) + "\n", { mode: 0o600 });
        await rename(stagedPrefs, prefs);
      } catch (error) {
        try {
          if (destination && placed) await rm(destination, { recursive: true });
          if (destination && retired) await rename(backup, destination);
        } catch (rollbackError) {
          preserveBackup = retired;
          throw new AggregateError([error, rollbackError], `Harness transaction rollback failed. Inspect ${work}.`);
        }
        throw error;
      }
      return { value, previousTemplateNames };
    } finally {
      if (!preserveBackup) await rm(work, { recursive: true, force: true });
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function installLocalHarness(
  options: InstallLocalHarnessOptions,
): Promise<LocalHarnessMutationResult> {
  if (options.trust !== true) {
    throw new Error("Installing a local Harness requires explicit trust approval.");
  }
  const bundledPluginDirs = options.bundledPluginDirs ?? [];
  const { value: verified, previousTemplateNames } = await withLocalHarnessTransaction(
    options.dataDir,
    bundledPluginDirs,
    async ({ root, work, backup, config, inventory }) => {
      const original = inspectHarnessInstallCandidate(options.sourceDir);
      if (options.approvedIntegrity !== undefined && options.approvedIntegrity !== original.integrity) {
        throw new Error("Harness changed after review. Select the folder again to review the new version.");
      }
      const staged = path.join(work, "artifact");
      await cp(original.sourceDir, staged, { recursive: true, force: false, errorOnExist: true });
      const candidate = inspectHarnessInstallCandidate(staged);
      if (candidate.integrity !== original.integrity) {
        throw new Error("Harness artifact changed during installation.");
      }
      const id = candidate.id;
      const destination = path.join(root, localHarnessDirectoryName(id));
      if (inventory.some(plugin => plugin.manifest.id === id && plugin.pluginDir !== destination)) {
        throw new Error(`Another installation already declares plugin "${id}".`);
      }
      let retired = false;
      let placed = false;
      try {
        await rename(destination, backup).then(() => { retired = true; }).catch(error => {
          if (!isNotFound(error)) throw error;
        });
        await rename(staged, destination);
        placed = true;
      } catch (error) {
        // Restore any displaced previous install if staging failed before mutate returned.
        if (placed) await rm(destination, { recursive: true }).catch(() => undefined);
        if (retired) await rename(backup, destination);
        throw error;
      }
      config.trusted = [...(config.trusted ?? []).filter(value => !value.startsWith(`${id}@sha256-`)), candidate.approval];
      if (config.disabled?.includes(id)) {
        config.disabled = config.disabled.filter(value => value !== id);
      }
      if (config.enabled?.length && !config.enabled.includes(id)) {
        config.enabled = [...config.enabled, id];
      }
      return { value: candidate, destination, placed, retired };
    },
  );
  const sync = options.client
    ? await syncLocalHarnessesToKernel({
      client: options.client,
      dataDir: options.dataDir,
      bundledPluginDirs,
      nodeProgram: options.nodeProgram,
      nodeEnv: options.nodeEnv,
      previousTemplateNames,
    })
    : undefined;
  return {
    id: verified.id,
    version: verified.version,
    harnessName: verified.harnessName,
    integrity: verified.integrity,
    enabled: true,
    registered: sync?.registered ?? [],
    unregistered: sync?.unregistered ?? [],
    message: `Installed ${verified.id} ${verified.version} (${verified.integrity}).`,
  };
}

export async function uninstallLocalHarness(
  options: UninstallLocalHarnessOptions,
): Promise<LocalHarnessMutationResult> {
  const bundledPluginDirs = options.bundledPluginDirs ?? [];
  const { previousTemplateNames } = await withLocalHarnessTransaction(
    options.dataDir,
    bundledPluginDirs,
    async ({ root, backup, config, inventory }) => {
      const destination = path.join(root, localHarnessDirectoryName(options.id));
      if (!inventory.some(plugin => plugin.manifest.id === options.id && plugin.pluginDir === destination)) {
        throw new Error(`No managed local Harness "${options.id}" is installed.`);
      }
      await rename(destination, backup);
      config.trusted = config.trusted?.filter(value => !value.startsWith(`${options.id}@sha256-`));
      return { value: undefined, destination, retired: true };
    },
  );
  const sync = options.client
    ? await syncLocalHarnessesToKernel({
      client: options.client,
      dataDir: options.dataDir,
      bundledPluginDirs,
      nodeProgram: options.nodeProgram,
      nodeEnv: options.nodeEnv,
      previousTemplateNames,
    })
    : undefined;
  return {
    id: options.id,
    registered: sync?.registered ?? [],
    unregistered: sync?.unregistered ?? [],
    message: `Uninstalled ${options.id}.`,
  };
}

export async function setLocalHarnessEnabled(
  options: SetLocalHarnessEnabledOptions,
): Promise<LocalHarnessMutationResult> {
  const bundledPluginDirs = options.bundledPluginDirs ?? [];
  const { previousTemplateNames } = await withLocalHarnessTransaction(
    options.dataDir,
    bundledPluginDirs,
    async ({ config, inventory }) => {
      const known = inventory.some(plugin => plugin.manifest.id === options.id && plugin.manifest.agent)
        || bundledPluginDirs.some(dir =>
          discoverPluginsInDir(dir, "bundled").plugins.some(plugin => plugin.manifest.id === options.id && plugin.manifest.agent),
        );
      if (!known) {
        throw new Error(`No Harness plugin "${options.id}" was found.`);
      }
      config.disabled = (config.disabled ?? []).filter(value => value !== options.id);
      if (!options.enabled) {
        config.disabled.push(options.id);
      } else if (config.enabled?.length && !config.enabled.includes(options.id)) {
        config.enabled = [...config.enabled, options.id];
      }
      return { value: undefined };
    },
  );
  const sync = options.client
    ? await syncLocalHarnessesToKernel({
      client: options.client,
      dataDir: options.dataDir,
      bundledPluginDirs,
      nodeProgram: options.nodeProgram,
      nodeEnv: options.nodeEnv,
      previousTemplateNames,
    })
    : undefined;
  return {
    id: options.id,
    enabled: options.enabled,
    registered: sync?.registered ?? [],
    unregistered: sync?.unregistered ?? [],
    message: `${options.enabled ? "Enabled" : "Disabled"} ${options.id}.`,
  };
}
