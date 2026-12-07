import type { ModelRuntime } from "@duya/ai";
import { connectClient, type KernelClient } from "@duya-ai/client-sdk";
import type { ContractSlotBindingRecord } from "@duya-ai/protocol";
import type {
  McpDescriptorCache,
  McpRuntimeServerSpec,
  McpSecretResolver,
  McpTrustStore,
} from "@duya/mcp";
import {
  assertPluginDependencies,
  type PluginDependencyResolution,
  type PluginManifest,
} from "@duya/plugin";
import { DuyaSessionClient } from "../core/session.js";
import {
  defaultDataDir,
  loadMcpServers,
  loadModelProfiles,
  type RegisteredModelProfile,
} from "./config.js";
import { ensureKernelDaemon } from "./daemon.js";
import type { McpHostHandle } from "./mcp.js";
import { startOwnedMcp } from "./mcp-owner.js";
import { ensureModelProviders, mountPersistedModelProfile } from "./providers.js";

export interface HarnessCommandRegistration {
  readonly name: string;
  readonly pluginId?: string;
  readonly spec: {
    readonly type: "command";
    readonly program: string;
    readonly args: string[];
    readonly cwd: string | null;
    readonly env: Record<string, string>;
  };
  /** Optional Kernel-trusted contract slot bindings registered alongside this harness template. */
  readonly contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>>;
}

export interface EnsureLocalHostOptions {
  dataDir?: string;
  socketPath?: string;
  wsListen?: string;
  sandbox?: "enforce" | "best-effort" | "disabled";
  durability?: "full" | "normal";
  profiles?: RegisteredModelProfile[];
  runtime?: ModelRuntime;
  /** Plugin manifests used to validate Mod-style dependencies and derive allowed_harnesses. */
  plugins?: ReadonlyArray<PluginManifest>;
  /** Harness templates to register on the local Kernel (injected by the composition root). */
  harnesses?: HarnessCommandRegistration[];
  /** Preferred default harness name among `harnesses`; defaults to `registeredHarnesses[0] ?? null`. */
  defaultHarnessName?: string | null;
  /** Isolated test mode: tears down spawned daemon & providers on `dispose()`. */
  ephemeral?: boolean;
  fetchImpl?: typeof fetch;
  /** Optional MCP servers to mount under `/ext/mcp/<serverId>/` (overrides `<dataDir>/mcp.json`). */
  mcpServers?: ReadonlyArray<McpRuntimeServerSpec>;
  /** Start the embedded MCP provider even when no initial servers are configured (e.g. for dynamic plugins). */
  enableMcp?: boolean;
  mcpTrustStore?: McpTrustStore;
  mcpDescriptorCache?: McpDescriptorCache;
  mcpSecretResolver?: McpSecretResolver;
}

export interface LocalHostHandle {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly client: KernelClient;
  readonly sessions: DuyaSessionClient;
  readonly profiles: RegisteredModelProfile[];
  readonly defaultHarnessName: string | null;
  readonly registeredHarnesses: readonly string[];
  readonly pluginResolution: PluginDependencyResolution | null;
  readonly allowedHarnessesByPlugin: Readonly<Record<string, readonly string[]>>;
  readonly mcp: McpHostHandle | null;
  refreshUserMcp?(id: string): Promise<boolean>;
  mountModelProfile?(id: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Resolves Mod-style plugin dependencies and orders harness registrations
 * topologically (dependencies before dependents) while deriving each plugin's
 * `allowed_harnesses` from loaded dependencies.
 */
export function orderHarnessesByPluginDependencies(
  harnesses: ReadonlyArray<HarnessCommandRegistration>,
  plugins: ReadonlyArray<PluginManifest>,
): {
  orderedHarnesses: HarnessCommandRegistration[];
  pluginResolution: PluginDependencyResolution | null;
  allowedHarnessesByPlugin: Readonly<Record<string, readonly string[]>>;
} {
  if (plugins.length === 0) {
    return {
      orderedHarnesses: [...harnesses],
      pluginResolution: null,
      allowedHarnessesByPlugin: {},
    };
  }
  const resolution = assertPluginDependencies(plugins);
  const rankByPluginId = new Map<string, number>();
  const pluginIdByHarness = new Map<string, string>();
  resolution.order.forEach((pluginId, index) => {
    rankByPluginId.set(pluginId, index);
    const manifest = resolution.manifestsById[pluginId];
    const harnessName = manifest?.agent?.harnessName ?? manifest?.agent?.name;
    if (harnessName) {
      pluginIdByHarness.set(harnessName, pluginId);
    }
  });

  const indexed = harnesses.map((registration, originalIndex) => {
    const pluginId = registration.pluginId ?? pluginIdByHarness.get(registration.name);
    const rank = pluginId !== undefined ? (rankByPluginId.get(pluginId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    return { registration, rank, originalIndex };
  });
  indexed.sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex);

  return {
    orderedHarnesses: indexed.map((entry) => entry.registration),
    pluginResolution: resolution,
    allowedHarnessesByPlugin: resolution.allowedHarnessesByPlugin,
  };
}

/**
 * Ensures the local `duya-kerneld` daemon, shared `@duya/ai/provider`, optional MCP
 * providers, and caller-supplied harness templates are running and registered (R6).
 */
export async function ensureLocalHost(
  options: EnsureLocalHostOptions = {},
): Promise<LocalHostHandle> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const profiles = options.profiles ?? loadModelProfiles(dataDir);
  const { orderedHarnesses, pluginResolution, allowedHarnessesByPlugin } =
    orderHarnessesByPluginDependencies(options.harnesses ?? [], options.plugins ?? []);
  const daemon = await ensureKernelDaemon({
    dataDir,
    socketPath: options.socketPath,
    wsListen: options.wsListen,
    sandbox: options.sandbox,
    durability: options.durability,
    ephemeral: options.ephemeral,
  });

  const client = await connectClient(daemon.socketPath);
  const providers = await ensureModelProviders({
    client,
    dataDir,
    profiles,
    runtime: options.runtime,
    ephemeral: options.ephemeral,
    fetchImpl: options.fetchImpl,
  });

  const currentMcpSpecs = () => options.mcpServers ?? loadMcpServers(dataDir);
  const startMcp = (servers: ReadonlyArray<McpRuntimeServerSpec>) => startOwnedMcp({
    client, dataDir, servers,
    trustStore: options.mcpTrustStore,
    descriptorCache: options.mcpDescriptorCache,
    secretResolver: options.mcpSecretResolver,
    fetchImpl: options.fetchImpl,
  });
  const mcpServers = currentMcpSpecs();
  let mcp = (options.enableMcp === true || mcpServers.length > 0) ? await startMcp(mcpServers) : null;
  let mcpOps: Promise<unknown> = Promise.resolve();
  let disposed = false;
  function refreshUserMcp(id: string): Promise<boolean> {
    const operation = mcpOps.then(async () => {
      if (disposed || options.mcpServers !== undefined) return false;
      const servers = currentMcpSpecs();
      if (mcp) await mcp.replaceSource("user", servers);
      else mcp = await startMcp(servers);
      return mcp?.mountController.getMountedPrefixes().has(id) ?? false;
    });
    mcpOps = operation.catch(() => {});
    return operation;
  }

  for (const registration of orderedHarnesses) {
    await client.harnesses.register(
      registration.name,
      registration.spec,
      registration.contractSlots ? { contractSlots: registration.contractSlots } : undefined,
    );
  }

  const registeredHarnesses = orderedHarnesses.map((r) => r.name);
  const defaultHarnessName =
    options.defaultHarnessName && registeredHarnesses.includes(options.defaultHarnessName)
      ? options.defaultHarnessName
      : (registeredHarnesses[0] ?? null);

  return {
    dataDir,
    socketPath: daemon.socketPath,
    client,
    sessions: new DuyaSessionClient(client),
    profiles,
    defaultHarnessName,
    registeredHarnesses,
    pluginResolution,
    allowedHarnessesByPlugin,
    get mcp() { return mcp; },
    refreshUserMcp,
    mountModelProfile: id => mountPersistedModelProfile(client, dataDir, id, options.runtime),
    async dispose(): Promise<void> {
      disposed = true;
      await mcpOps;
      try {
        if (mcp) {
          await mcp.stop();
        }
        if (options.ephemeral) {
          await providers.stop();
        }
      } finally {
        client.close();
        if (options.ephemeral) {
          await daemon.stop();
        }
      }
    },
  };
}
