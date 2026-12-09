import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { connectClient } from "@duya-ai/client-sdk";
import { isHarnessTemplateTrustTier, parsePluginUserConfig } from "@duya/plugin";
import {
  discoverPluginsInDir, inspectLocalHarnessArtifact, localHarnessDirectoryName, resolveLocalHarnesses, resolvePluginEntryPath,
} from "@duya/plugin/node";

interface LocalHarnessOptions {
  dataDir: string;
  bundledPluginDirs: readonly string[];
}

const actions = ["install-local", "enable", "disable", "uninstall"];
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function isLocalHarnessCommand(action?: string): boolean {
  return action !== undefined && actions.includes(action);
}

export async function runLocalHarnessCommand({ dataDir, bundledPluginDirs }: LocalHarnessOptions, argv: string[]) {
  const [action, argument, option, ...extra] = argv;
  if (!argument || extra.length || (action === "install-local" ? option !== "--trust" : option !== undefined)) {
    throw new Error("Usage: duya plugin install-local <artifact-directory> --trust | enable <id> | disable <id> | uninstall <id>");
  }
  if (process.env.DUYA_KERNEL_WS_URL?.trim()) throw new Error("Local Harness management requires a local Kernel.");

  const root = path.join(dataDir, "plugins");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = path.join(dataDir, "local-harness.lock");
  await mkdir(lock, { mode: 0o700 });
  try {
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
      let id = argument;
      let placed = false;
      let retired = false;
      const backup = path.join(work, "previous");
      let destination: string | undefined;
      let message: string;
      try {
        if (action === "install-local") {
          const source = path.resolve(argument);
          const original = inspectLocalHarnessArtifact(source);
          const staged = path.join(work, "artifact");
          await cp(source, staged, { recursive: true, force: false, errorOnExist: true });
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
          if (inventory.some(plugin => plugin.manifest.id === id && plugin.pluginDir !== destination)) {
            throw new Error(`Another installation already declares plugin "${id}".`);
          }
          await rename(destination, backup).then(() => { retired = true; }).catch(error => {
            if (!missing(error)) throw error;
          });
          await rename(staged, destination);
          placed = true;
          config.trusted = [...(config.trusted ?? []).filter(value => !value.startsWith(`${id}@sha256-`)), approval];
          message = `Installed ${id} ${manifest.version} (${integrity}).`;
        } else if (action === "uninstall") {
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
          if (action === "disable") config.disabled.push(id);
          if (action === "enable" && config.enabled?.length && !config.enabled.includes(id)) config.enabled.push(id);
          message = `${action === "enable" ? "Enabled" : "Disabled"} ${id}.`;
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
      if (removed.length) {
        const socket = process.env.DUYA_KERNEL_SOCKET || path.join(dataDir, "kernel.sock");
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
      process.stdout.write(message + "\n");
    } finally {
      if (!preserveBackup) await rm(work, { recursive: true, force: true });
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
