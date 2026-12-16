import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { openIsolatedCodegraph, scopedCodegraphRoot } from "./isolated-codegraph.js";
import type { KernelClient } from "@duya-ai/client-sdk";
import {
  McpManager,
  type McpDescriptorCache,
  type McpLogger,
  type McpManagerOptions,
  type McpRuntimeServerSpec,
  McpError,
  type McpSecretResolver,
  type McpServerSnapshot,
  type McpTrustStore,
} from "@duya/mcp";
import {
  McpKernelMountController,
  startMcpProviderServer,
  type McpProviderServerHandle,
} from "@duya/mcp/kernel";

export interface EnsureMcpProvidersOptions {
  client: KernelClient;
  dataDir: string;
  allowStdio?: boolean;
  /** Enabled only by the lease-owning local Host. */
  enableWorkspaceStdio?: boolean;
  servers?: ReadonlyArray<McpRuntimeServerSpec>;
  socketPath?: string;
  trustStore?: McpTrustStore;
  descriptorCache?: McpDescriptorCache;
  secretResolver?: McpSecretResolver;
  fetchImpl?: typeof fetch;
  oauthFor?: McpManagerOptions["oauthFor"];
  beforeToolCall?: McpManagerOptions["beforeToolCall"];
  logger?: McpLogger;
}

export interface McpHostHandle {
  readonly socketPath: string;
  readonly manager: McpManager;
  readonly mountController: McpKernelMountController;
  listServers(): McpServerSnapshot[];
  replaceSource(sourceKey: string, specs: ReadonlyArray<McpRuntimeServerSpec>): Promise<void>;
  removeSource(sourceKey: string): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Starts the embedded Host MCP supervisor (`McpManager`), binds the single shared
 * Kernel UDS ResourceProvider socket (`<dataDir>/mcp-provider.sock`), and mounts
 * every enabled & trusted MCP server under `/ext/mcp/<serverId>/`.
 *
 * Designed for direct reuse by Desktop Main, ephemeral tests, and the future Plugin Host
 * (including in-process `InMemoryTransport` plugins).
 */
export async function ensureMcpProviders(
  options: EnsureMcpProvidersOptions,
): Promise<McpHostHandle> {
  const socketPath = options.socketPath ?? path.join(options.dataDir, "mcp-provider.sock");
  const scopedWorkspaces = new WeakMap<McpRuntimeServerSpec, { path: string; identity: string }>();
  const identity = async (folder: string) => {
    const info = await stat(folder, { bigint: true });
    return `${info.dev}:${info.ino}`;
  };
  const manager = new McpManager({
    allowStdio: options.allowStdio,
    isolatedStdio: options.enableWorkspaceStdio ? async (spec, signal) => {
      const folder = await scopedCodegraphRoot(options.dataDir, spec);
      const before = await identity(folder);
      const transport = await openIsolatedCodegraph(options.dataDir, spec, signal);
      try {
        if (await identity(folder) !== before) throw new Error("The authorized MCP workspace changed.");
        scopedWorkspaces.set(spec, { path: folder, identity: before });
        return transport;
      } catch (error) { await transport.close(); throw error; }
    } : undefined,
    trustStore: options.trustStore,
    descriptorCache: options.descriptorCache,
    secretResolver: options.secretResolver,
    fetchImpl: options.fetchImpl,
    oauthFor: options.oauthFor,
    beforeToolCall: options.beforeToolCall,
    logger: options.logger,
  });

  const server: McpProviderServerHandle = await startMcpProviderServer({
    socketPath,
    manager,
    authorizeInvocation: (actorId, serverId) => {
      const spec = manager.getServerSpec(serverId);
      if (spec?.transport.type !== "stdio" || spec.transport.workspaceIsolation === undefined) return;
      return (async () => {
        const expected = scopedWorkspaces.get(spec);
        const binding = actorId && (await options.client.actors.get(actorId)).actor.environment;
        const tolerated = new Set(["**/.env", "**/.env.*", options.dataDir, path.join(options.dataDir, "dm")]);
        if (expected && binding && binding.environment.kind === "local" &&
            (binding.profile === "workspace" || binding.profile === "read_only") &&
            binding.workspace.roots.length === 1 && binding.workspace.roots[0]?.path === expected.path &&
            binding.workspace.cwd && binding.overrides.deny_read.every(rule => tolerated.has(rule)) &&
            await realpath(binding.workspace.cwd).catch(() => "") === expected.path &&
            await identity(expected.path).catch(() => "") === expected.identity) return;
        throw new McpError({ code: "invalid_config", serverId, message: "This MCP server is available only to its authorized workspace." });
      })();
    },
  });

  const mountController = new McpKernelMountController({
    client: options.client,
    manager,
    socketPath,
    logger: options.logger,
  });

  try {
    await mountController.start();
    if (options.servers && options.servers.length > 0) {
      await manager.replaceSource("user", options.servers);
      await mountController.flush();
    }
  } catch (err) {
    await mountController.stop().catch(() => {});
    await server.close().catch(() => {});
    await manager.close().catch(() => {});
    throw err;
  }

  return {
    socketPath,
    manager,
    mountController,
    listServers: () => manager.getSnapshots(),
    replaceSource: async (sourceKey, specs) => {
      await manager.replaceSource(sourceKey, specs);
      await mountController.flush();
    },
    removeSource: async (sourceKey) => {
      await manager.removeSource(sourceKey);
      await mountController.flush();
    },
    async stop(): Promise<void> {
      try {
        await mountController.stop();
      } finally {
        await server.close().catch(() => {});
        await manager.close().catch(() => {});
      }
    },
  };
}
