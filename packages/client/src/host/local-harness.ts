import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { connectClient } from "@duya-ai/client-sdk";
import { PluginAppContributionSchema, isHarnessTemplateTrustTier, parsePluginUserConfig } from "@duya/plugin";
import {
  discoverPluginsInDir, inspectLocalHarnessArtifact, localHarnessDirectoryName, resolveLocalHarnesses, resolvePluginEntryPath,
} from "@duya/plugin/node";

export interface LocalHarnessServiceOptions {
  dataDir: string;
  bundledPluginDirs: readonly string[];
  socketPath?: string;
  /** Main-owned verified Kernel session/generation identity; never from UI. */
  kernelEpoch?: string;
  reservedPluginIds?: readonly string[];
  /**
   * Desktop/app routes do not replace/delete code behind existing CLI actors.
   * The standalone plugin CLI retains its existing explicit mutation behavior.
   */
  mutationPolicy?: "fresh-only";
}
export class LocalHarnessMutationBlocked extends Error {
  readonly code = "LOCAL_HARNESS_VERSION_IN_USE_UNVERIFIED";
  constructor() {
    super("Cannot prove existing sessions are safe to update or uninstall. No Harness code was replaced or removed.");
    this.name = "LocalHarnessMutationBlocked";
  }
}

export type LocalHarnessMutation =
  | { kind: "install"; directory: string; approvedIntegrity: string }
  | { kind: "enable" | "disable" | "uninstall"; id: string };

export function inspectLocalHarness(directory: string) {
  const { manifest, integrity } = inspectLocalHarnessArtifact(directory);
  const agent = manifest.agent!;
  const app = PluginAppContributionSchema.safeParse(manifest.contributes?.app).data;
  const usableTrust = isHarnessTemplateTrustTier(agent.trustTier)
    || manifest.contracts?.provides?.some(offer => offer.kind === "harness" && isHarnessTemplateTrustTier(offer.trustTier));
  const [entry] = agent.entrypoint.args;
  if (!usableTrust || agent.entrypoint.program !== "node" || !entry || !resolvePluginEntryPath(directory, entry)) {
    throw new Error("Expected an executable Node Harness with a contained entrypoint and a supported trust tier.");
  }
  return { id: manifest.id, name: manifest.name ?? manifest.id, version: manifest.version, integrity,
    protocol: agent.protocol.id, harnessName: agent.harnessName ?? agent.name,
    minKernelProtocolVersion: agent.minKernelProtocolVersion,
    appCommands: app?.commands ?? [], appEvents: app?.events ?? [],
    models: agent.requires?.models ?? [], resources: agent.requires?.resources?.map(r => r.resource) ?? [] };
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Copy package bytes without following links; only regular files and directories belong in a Harness artifact. */
async function copyArtifactTree(source: string, destination: string, createDestination = true): Promise<void> {
  const root = await lstat(source);
  if (!root.isDirectory()) throw new Error("Harness artifact root must be a directory.");
  if (createDestination) await mkdir(destination, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Harness artifact contains a symbolic link: ${entry.name}`);
    if (entry.isDirectory()) {
      await copyArtifactTree(from, to);
    } else if (entry.isFile()) {
      const info = await lstat(from);
      await writeFile(to, await readFile(from), { flag: "wx", mode: info.mode & 0o777 });
    } else {
      throw new Error(`Harness artifact contains an unsupported file: ${entry.name}`);
    }
  }
}

async function withLocalHarnessLock<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lock = path.join(dataDir, "local-harness.lock");
  await mkdir(lock, { mode: 0o700 });
  try { return await task(); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

export async function mutateLocalHarness({ dataDir, bundledPluginDirs, socketPath, reservedPluginIds = [], mutationPolicy }: LocalHarnessServiceOptions, command: LocalHarnessMutation) {
  const freshOnly = mutationPolicy === "fresh-only";
  if (freshOnly && command.kind === "uninstall") throw new LocalHarnessMutationBlocked();
  return withLocalHarnessLock(dataDir, async () => {
    const root = path.join(dataDir, "plugins");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const work = await mkdtemp(path.join(dataDir, ".local-harness-"));
    let preserveBackup = false;
    try {
      const prefs = path.join(dataDir, "plugins.json");
      const raw: unknown = await readFile(prefs, "utf8").then(JSON.parse).catch(error => {
        if (missing(error)) return {};
        throw error;
      });
      const config = parsePluginUserConfig(raw);
      const inventory = discoverPluginsInDir(root, "user").plugins;
      const before = resolveLocalHarnesses({ dataDir, bundledPluginDirs });
      let id = command.kind === "install" ? "" : command.id;
      let placed = false;
      let retired = false;
      const backup = path.join(work, "previous");
      let destination: string | undefined;
      let message: string;
      try {
        if (command.kind === "install") {
          const source = path.resolve(command.directory);
          const original = inspectLocalHarnessArtifact(source);
          if (original.integrity !== command.approvedIntegrity) throw new Error("Harness artifact changed after trust approval.");
          const staged = path.join(work, "artifact");
          await copyArtifactTree(source, staged);
          const { manifest, integrity, approval } = inspectLocalHarnessArtifact(staged);
          if (integrity !== original.integrity) throw new Error("Harness artifact changed during installation.");
          const agent = manifest.agent!;
          const usableTrust = isHarnessTemplateTrustTier(agent.trustTier)
            || manifest.contracts?.provides?.some(offer => offer.kind === "harness" && isHarnessTemplateTrustTier(offer.trustTier));
          const [entry] = agent.entrypoint.args;
          if (!usableTrust || agent.entrypoint.program !== "node" || !entry || !resolvePluginEntryPath(staged, entry)) {
            throw new Error("Expected an executable Node Harness with a contained entrypoint and a supported trust tier.");
          }
          id = manifest.id;
          destination = path.join(root, localHarnessDirectoryName(id));
          if (reservedPluginIds.includes(id) || inventory.some(plugin => plugin.manifest.id === id && plugin.pluginDir !== destination) || bundledPluginDirs.some(dir => discoverPluginsInDir(dir, "bundled").plugins.some(plugin => plugin.manifest.id === id))) {
            throw new Error(`Another installation already declares plugin "${id}".`);
          }
          if (freshOnly && await lstat(destination).then(() => true).catch(error => {
            if (missing(error)) return false;
            throw error;
          })) {
            // Under the shared lock, replay only the same exact bytes as a
            // no-op. A malformed existing object is not permission to replace it.
            let existingIntegrity: string | undefined;
            try { existingIntegrity = inspectLocalHarnessArtifact(destination).integrity; }
            catch { throw new LocalHarnessMutationBlocked(); }
            if (existingIntegrity !== integrity) throw new LocalHarnessMutationBlocked();
            return { id, message: `Already installed: ${id} ${manifest.version}. No code or trust was changed.` };
          }
          if (freshOnly) {
            // Claim the final directory exclusively before moving staged
            // bytes. rename() alone could clobber an unexpected empty dir.
            await mkdir(destination, { mode: 0o700 });
            placed = true;
            for (const child of await readdir(staged)) {
              const from = path.join(staged, child);
              const to = path.join(destination, child);
              const info = await lstat(from);
              if (info.isDirectory()) await copyArtifactTree(from, to);
              else await writeFile(to, await readFile(from), { flag: "wx", mode: info.mode & 0o777 });
            }
            if (inspectLocalHarnessArtifact(destination).integrity !== integrity) {
              throw new Error("Harness artifact changed while committing installation.");
            }
          } else {
            await rename(destination, backup).then(() => { retired = true; }).catch(error => {
              if (!missing(error)) throw error;
            });
            await rename(staged, destination);
          }
          placed = true;
          config.trusted = [...(config.trusted ?? []).filter(value => !value.startsWith(`${id}@sha256-`)), approval];
          config.disabled = (config.disabled ?? []).filter(value => value !== id);
          if (config.enabled?.length && !config.enabled.includes(id)) config.enabled.push(id);
          message = `Installed ${id} ${manifest.version} (${integrity}).`;
        } else if (command.kind === "uninstall") {
          destination = path.join(root, localHarnessDirectoryName(id));
          if (!inventory.some(plugin => plugin.manifest.id === id && plugin.pluginDir === destination)) {
            throw new Error(`No managed local Harness "${id}" is installed.`);
          }
          await rename(destination, backup);
          retired = true;
          config.trusted = config.trusted?.filter(value => !value.startsWith(`${id}@sha256-`));
          message = `Uninstalled ${id}.`;
        } else {
          const known = inventory.some(plugin => plugin.manifest.id === id && plugin.manifest.agent)
            || bundledPluginDirs.some(dir => discoverPluginsInDir(dir, "bundled").plugins.some(plugin => plugin.manifest.id === id && plugin.manifest.agent));
          if (!known) throw new Error(`No Harness plugin "${id}" was found.`);
          config.disabled = (config.disabled ?? []).filter(value => value !== id);
          if (command.kind === "disable") config.disabled.push(id);
          if (command.kind === "enable" && config.enabled?.length && !config.enabled.includes(id)) config.enabled.push(id);
          message = freshOnly
            ? `Saved ${command.kind} preference for ${id}. Existing sessions were not changed.`
            : `${command.kind === "enable" ? "Enabled" : "Disabled"} ${id}.`;
        }
        const stagedPrefs = path.join(work, "plugins.json");
        await writeFile(stagedPrefs, JSON.stringify({ ...(raw as Record<string, unknown>), ...config }, null, 2) + "\n", { mode: 0o600 });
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
      const after = resolveLocalHarnesses({ dataDir, bundledPluginDirs });
      const current = new Set([...after.agents, ...after.workers].map(plugin => plugin.name));
      const removed = [...before.agents, ...before.workers].map(plugin => plugin.name).filter(name => !current.has(name));
      // Storage commit is already final. If notification fails, report that
      // separately rather than claim a rollback or silently retry a live RPC.
      let runtimeWarning: string | undefined;
      try {
        if (!freshOnly && removed.length) {
          const socket = socketPath ?? path.join(dataDir, "kernel.sock");
          const client = await connectClient(socket).catch(error => {
            if (missing(error) || (error as NodeJS.ErrnoException).code === "ECONNREFUSED") return undefined;
            throw error;
          });
          if (client) {
            try {
              for (const name of removed) await client.harnesses.unregister(name);
            } finally {
              client.close();
            }
          }
        }
      } catch {
        runtimeWarning = "Saved locally, but the running Kernel did not confirm unregistering old templates. Restart it before relying on that change.";
      }
      return { id, message, ...(runtimeWarning ? { runtimeWarning } : {}) };
    } finally {
      if (!preserveBackup) await rm(work, { recursive: true, force: true });
    }
  });
}

/** Displays only installations created by the shared manager, not arbitrary
 * executable plugin roots, and uses the same discovery/trust plan as CLI. */
export function listManagedLocalHarnesses({ dataDir, bundledPluginDirs }: LocalHarnessServiceOptions) {
  const root = path.join(dataDir, "plugins");
  const resolved = resolveLocalHarnesses({ dataDir, bundledPluginDirs });
  return discoverPluginsInDir(root, "user").plugins.flatMap(plugin => {
    const { manifest } = plugin;
    if (!manifest.agent || path.resolve(plugin.pluginDir) !== path.resolve(root, localHarnessDirectoryName(manifest.id))) return [];
    return [{
      id: manifest.id, name: manifest.name ?? manifest.id, version: manifest.version,
      harnessName: manifest.agent.harnessName ?? manifest.agent.name,
      active: resolved.agents.some(agent => agent.pluginId === manifest.id),
    }];
  });
}

/** Every run resolves trust, enablement and active contracts from current
 * shared storage rather than treating an installation receipt as execution. */
export const resolveHostLocalHarnesses = resolveLocalHarnesses;
