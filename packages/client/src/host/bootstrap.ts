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
import { InfrastructureServices, type InfrastructureServiceFactory } from "@duya/plugin/node";
import { DuyaSessionClient } from "../core/session.js";
import {
  defaultDataDir,
  loadMcpServers,
  loadModelProfiles,
  type RegisteredModelProfile,
} from "./config.js";
import { ensureKernelDaemon } from "./daemon.js";
import type { McpHostHandle } from "./mcp.js";
import { hasProtectedMcpOwner, startOwnedMcp } from "./mcp-owner.js";
import { isWorkspaceCodegraph } from "./isolated-codegraph.js";
import { acquireMcpExecutionLease } from "./mcp-execution-lease.js";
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
  /** Keep Host-spawned MCP processes out of protected local sessions. */
  allowStdioMcp?: boolean;
  /** Desktop owns Codegraph activation after the user has trusted a workspace. */
  deferWorkspaceCodegraph?: boolean;
  mcpTrustStore?: McpTrustStore;
  mcpDescriptorCache?: McpDescriptorCache;
  mcpSecretResolver?: McpSecretResolver;
  /** Trusted product-owned service factories and the resolved activation plan. */
  infrastructure?: {
    activePluginIds: readonly string[];
    factories: ReadonlyMap<string, (context: { client: KernelClient; dataDir: string; socketPath: string },
      signal: AbortSignal) => Promise<{ close(): Promise<void> }>>;
  };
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
  reconcileInfrastructure?(activePluginIds: readonly string[]): Promise<void>;
  infrastructureService?(pluginId: string): unknown;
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
  const currentMcpSpecs = () => (options.mcpServers ?? loadMcpServers(dataDir))
    .filter(server => !options.deferWorkspaceCodegraph || !isWorkspaceCodegraph(server));
  const startMcp = (servers: ReadonlyArray<McpRuntimeServerSpec>) => startOwnedMcp({
    client, dataDir, servers,
    allowStdio: options.allowStdioMcp,
    trustStore: options.mcpTrustStore,
    descriptorCache: options.mcpDescriptorCache,
    secretResolver: options.mcpSecretResolver,
    fetchImpl: options.fetchImpl,
  });
  const mcpServers = currentMcpSpecs();
  const protectedMcp = options.allowStdioMcp === false;
  let releaseProtection: (() => void) | undefined;
  // Protection belongs to this client, even when a different compatible client owns the provider.
  // Otherwise the first owner's shutdown could let stdio start under a surviving protected client.
  let mcp: McpHostHandle | null = null;
  let providers: Awaited<ReturnType<typeof ensureModelProviders>> | undefined;

  async function cleanupOnStartupError(
    initialFailures: unknown[],
    infrastructure?: InfrastructureServices,
  ): Promise<never> {
    const failures = [...initialFailures];
    if (infrastructure) {
      try { await infrastructure.close(); } catch (failure) { failures.push(failure); }
    }
    try { await mcp?.stop(); } catch (failure) { failures.push(failure); }
    try { if (options.ephemeral && providers) await providers.stop(); } catch (failure) { failures.push(failure); }
    releaseProtection?.();
    client.close();
    try { if (options.ephemeral) await daemon.stop(); } catch (failure) { failures.push(failure); }
    if (failures.length > 1) throw new AggregateError(failures, "Host service activation and cleanup failed");
    throw failures[0];
  }

  const startMcpPhase = async (): Promise<void> => {
    if (protectedMcp) releaseProtection = acquireMcpExecutionLease(dataDir, "protected");
    if (protectedMcp || options.enableMcp === true || mcpServers.length > 0) {
      mcp = await startMcp(mcpServers);
    }
    if (protectedMcp && !mcp) {
      // Another protected client may still be binding the shared UDS; use fast exponential backoff within the 450ms budget.
      const retryDeadline = Date.now() + 450;
      let retryMs = 5;
      while (!mcp && Date.now() < retryDeadline && !await hasProtectedMcpOwner(dataDir)) {
        const remaining = retryDeadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(retryMs, remaining)));
        retryMs = Math.min(retryMs * 2, 45);
        mcp = await startMcp(mcpServers);
      }
    }
    if (protectedMcp && !mcp && !await hasProtectedMcpOwner(dataDir)) {
      throw new Error("Cannot verify isolation for the existing local MCP Host. Close the other Duya Host and retry.");
    }
  };

  const startProvidersPhase = async () => ensureModelProviders({
    client, dataDir, profiles, runtime: options.runtime,
    ephemeral: options.ephemeral, fetchImpl: options.fetchImpl,
  });

  const registerHarnessesPhase = async (): Promise<void> => {
    await Promise.all(orderedHarnesses.map((registration) => {
      const spec = !options.ephemeral &&
        registration.spec.type === "command" &&
        registration.spec.program === process.execPath &&
        registration.spec.env.DUYA_HARNESS_WARM_POOL === undefined
        ? {
          ...registration.spec,
          env: { ...registration.spec.env, DUYA_HARNESS_WARM_POOL: "1" },
        }
        : registration.spec;
      return client.harnesses.register(
        registration.name,
        spec,
        registration.contractSlots ? { contractSlots: registration.contractSlots } : undefined,
      );
    }));
  };

  // Run MCP startup, model provider setup, and harness template registration concurrently
  // so cold-start latency is bounded by the slowest independent step.
  const [mcpResult, providersResult, harnessesResult] = await Promise.allSettled([
    startMcpPhase(),
    startProvidersPhase(),
    registerHarnessesPhase(),
  ]);
  const startupFailures: unknown[] = [];
  if (mcpResult.status === "rejected") {
    startupFailures.push(mcpResult.reason);
  }
  if (providersResult.status === "rejected") {
    startupFailures.push(providersResult.reason);
  } else {
    providers = providersResult.value;
  }
  if (harnessesResult.status === "rejected") {
    startupFailures.push(harnessesResult.reason);
  }
  if (startupFailures.length > 0 || providersResult.status !== "fulfilled") {
    return await cleanupOnStartupError(startupFailures);
  }
  const activeProviders = providersResult.value;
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


  const registeredHarnesses = orderedHarnesses.map((r) => r.name);
  const defaultHarnessName =
    options.defaultHarnessName && registeredHarnesses.includes(options.defaultHarnessName)
      ? options.defaultHarnessName
      : (registeredHarnesses[0] ?? null);

  const infrastructure = new InfrastructureServices(new Map([...options.infrastructure?.factories ?? []].map(([id, factory]) =>
    [id, ((signal: AbortSignal) => factory({ client, dataDir, socketPath: daemon.socketPath }, signal)) satisfies InfrastructureServiceFactory])));
  try {
    await infrastructure.reconcile(options.infrastructure?.activePluginIds ?? []);
  } catch (error) {
    return await cleanupOnStartupError([error], infrastructure);
  }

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
    reconcileInfrastructure: activePluginIds => infrastructure.reconcile(activePluginIds),
    infrastructureService: pluginId => infrastructure.get(pluginId),
    async dispose(): Promise<void> {
      disposed = true;
      await mcpOps;
      try {
        try { await infrastructure.close(); }
        finally {
          try { if (mcp) await mcp.stop(); }
          finally { if (options.ephemeral) await activeProviders.stop(); }
        }
      } finally {
        releaseProtection?.();
        client.close();
        if (options.ephemeral) {
          await daemon.stop();
        }
      }
    },
  };
}
