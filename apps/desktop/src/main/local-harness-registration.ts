import { connectClient, type KernelClient } from "@duya-ai/client-sdk";
import { PROTOCOL_VERSION } from "@duya-ai/protocol";
import { listManagedLocalHarnesses, resolveHostLocalHarnesses, type LocalHarnessServiceOptions } from "@duya/client/host";
import { isHarnessTemplateTrustTier, parsePluginUserConfig, type PluginManifest } from "@duya/plugin";
import { inspectLocalHarnessArtifact, localHarnessDirectoryName, readInstalledAppPreferences, resolvePluginEntryPath } from "@duya/plugin/node";
import path from "node:path";

export type LaunchStatus =
  | { ok: true; harnessName: string; protocol: string }
  | { ok: false; reason: string };

export type ManagedLocalHarnessStatus = {
  id: string;
  name: string;
  version: string;
  harnessName: string;
  active: boolean;
  launchStatus: LaunchStatus;
};

export interface LocalRegistrationScope extends LocalHarnessServiceOptions {
  socketPath: string;
}

/**
 * Harness manifests that declare `entrypoint.program: "node"` resolve to the
 * host executable. In the packaged Desktop that executable is Electron, so it
 * must be launched in Node mode just like the bundled Harnesses.
 */
export function withDesktopHarnessRuntime<T extends { spec: { program: string; env: Record<string, string> } }>(
  row: T, nodeProgram: string, isElectron: boolean,
): T {
  if (!isElectron || row.spec.program !== nodeProgram) return row;
  return { ...row, spec: { ...row.spec, env: { ...row.spec.env, ELECTRON_RUN_AS_NODE: "1" } } };
}

export function checkHarnessCompatibility(
  manifest: PluginManifest,
  directory: string,
  config: Partial<ReturnType<typeof parsePluginUserConfig>>,
  kernelProtocolVersion: string = PROTOCOL_VERSION,
): { ok: true; harnessName: string; protocol: string } | { ok: false; reason: string } {
  const agent = manifest.agent;
  if (!agent) return { ok: false, reason: "Harness does not declare an Agent." };
  const required = agent.minKernelProtocolVersion;
  if (required) {
    const supported = Number.parseInt(kernelProtocolVersion, 10);
    if (Number.parseInt(required, 10) > supported) {
      return { ok: false, reason: `Harness requires Kernel protocol version ${required}; this Kernel supports ${kernelProtocolVersion}.` };
    }
  }
  if (config.disabled?.includes(manifest.id)) return { ok: false, reason: `Harness ${manifest.id} is disabled in preferences.` };
  if (config.enabled?.length && !config.enabled.includes(manifest.id)) {
    return { ok: false, reason: `Harness ${manifest.id} is not enabled in preferences.` };
  }
  const usableTrust = isHarnessTemplateTrustTier(agent.trustTier)
    || manifest.contracts?.provides?.some(offer => offer.kind === "harness" && isHarnessTemplateTrustTier(offer.trustTier));
  if (!usableTrust) return { ok: false, reason: "Harness trust tier is not allowed to register executable templates." };
  const [entry] = agent.entrypoint.args;
  if (agent.entrypoint.program !== "node" || !entry || !resolvePluginEntryPath(directory, entry)) {
    return { ok: false, reason: "Harness requires a contained Node entrypoint." };
  }
  return { ok: true, harnessName: agent.harnessName ?? agent.name, protocol: agent.protocol.id };
}

/**
 * Desktop main owns the Kernel template registration for locally approved
 * Harnesses. It uses the same trust and contract resolution as the CLI, never
 * an arbitrary command or path from the renderer.
 */
export function desktopLocalHarnessRegistration() {
  const registered = new Set<string>();
  let socket: string | undefined;
  let pending: Promise<unknown> | undefined;

  const connect = async (socketPath: string): Promise<KernelClient> => {
    if (pending) await pending;
    return connectClient(socketPath);
  };

  async function withClient<T>(fn: (client: KernelClient, kernelProtocolVersion: string) => Promise<T>): Promise<T> {
    if (!socket) throw new Error("No verified local Kernel is available.");
    const client = await connect(socket);
    try {
      const health = await client.health().catch(() => ({ protocol_version: PROTOCOL_VERSION }));
      return await fn(client, health.protocol_version || PROTOCOL_VERSION);
    } finally {
      client.close();
    }
  }

  function listStatus(scope: LocalRegistrationScope, kernelProtocolVersion = PROTOCOL_VERSION): ManagedLocalHarnessStatus[] {
    // A fresh Host has no preferences file until the first plug-in or Harness
    // mutation; treat that absence as an empty configuration, not as failure.
    let rawPreferences: unknown = {};
    try { rawPreferences = readInstalledAppPreferences(scope.dataDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const config = parsePluginUserConfig(rawPreferences);
    return listManagedLocalHarnesses({ dataDir: scope.dataDir, bundledPluginDirs: scope.bundledPluginDirs ?? [] }).map(item => {
      const directory = path.join(scope.dataDir, "plugins", localHarnessDirectoryName(item.id));
      let launchStatus: LaunchStatus;
      try {
        const inspected = inspectLocalHarnessArtifact(directory);
        if (!config.trusted?.includes(inspected.approval)) {
          launchStatus = { ok: false, reason: "Harness bytes changed after trust approval or are no longer trusted." };
        } else {
          launchStatus = checkHarnessCompatibility(inspected.manifest, directory, config, kernelProtocolVersion);
        }
      } catch (error) {
        launchStatus = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      return { ...item, launchStatus };
    });
  }

  const sync = async (scope: LocalRegistrationScope): Promise<{ registered: string[]; unregistered: string[]; rejected: string[] }> => {
    socket = scope.socketPath;
    const operation = (async () => {
      const options: LocalHarnessServiceOptions = { dataDir: scope.dataDir, bundledPluginDirs: scope.bundledPluginDirs ?? [] };
      return withClient(async (client, kernelProtocolVersion) => {
        const resolved = resolveHostLocalHarnesses(options);
        const statuses = new Map(listStatus(scope, kernelProtocolVersion).map(item => [item.id, item.launchStatus]));
        const active = [...resolved.agents, ...resolved.workers]
          .map(registration => withDesktopHarnessRuntime(registration, process.execPath, Boolean(process.versions.electron)))
          .filter(registration => {
          const status = statuses.get(registration.pluginId);
          return !status || status.ok;
        });
        const next = new Set(active.map(registration => registration.name));
        const unregistered: string[] = [];
        for (const name of registered) {
          if (!next.has(name)) {
            await client.harnesses.unregister(name);
            registered.delete(name);
            unregistered.push(name);
          }
        }
        const registeredNames: string[] = [];
        for (const registration of active) {
          await client.harnesses.register(registration.name, registration.spec,
            registration.contractSlots ? { contractSlots: registration.contractSlots } : undefined);
          registered.add(registration.name);
          registeredNames.push(registration.name);
        }
        const rejected = [...statuses.entries()].filter(([, status]) => !status.ok).map(([id]) => id);
        return { registered: registeredNames, unregistered, rejected };
      });
    })();
    pending = operation;
    try { return await operation; }
    finally { if (pending === operation) pending = undefined; }
  };

  const reset = () => { registered.clear(); socket = undefined; };

  const activeActorNames = async (scope: LocalHarnessServiceOptions, harnessName: string): Promise<string[]> => {
    if (!scope.socketPath) throw new Error("The verified local Kernel socket is not available yet.");
    socket = scope.socketPath;
    return withClient(async client => {
      const { actors } = await client.actors.list({ limit: 10000 });
      return actors
        .filter(actor => actor.harness_spec.type === "template" && actor.harness_spec.name === harnessName
          && ["CREATED", "STARTING", "ACTIVE", "PARKED", "STOPPING"].includes(actor.status))
        .map(actor => actor.actor_id);
    });
  };

  return { listStatus, sync, reset, activeActorNames };
}
