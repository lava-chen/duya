import type { RegisterProviderRequest } from "@duya-ai/protocol";
import type { McpManager, McpManagerEvent } from "../manager.js";
import { buildMcpServerPrefix } from "../schema/uri.js";
import type { McpLogger } from "../transports/types.js";
import { buildServerDescriptors } from "./descriptors.js";

export interface McpKernelMountControllerOptions {
  client: {
    resources: {
      registerProvider(request: RegisterProviderRequest): Promise<unknown>;
      unregisterProvider(prefix: string): Promise<unknown>;
    };
  };
  manager: McpManager;
  socketPath: string;
  logger?: McpLogger;
}

/**
 * Synchronizes `McpManager` server catalogs with `duya-kerneld`'s `ProviderRegistry`
 * using per-server prefixes (`/ext/mcp/<serverId>/`) over a single shared UDS socket.
 *
 * Per-server operations are serialized via a mutex chain so hot reloads (`list_changed`,
 * plugin enable/disable) only touch the affected server prefix and never disturb other servers.
 */
export class McpKernelMountController {
  private readonly mountedPrefixes = new Map<string, string>();
  private readonly serverChains = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(private readonly options: McpKernelMountControllerOptions) {}

  /** Starts watching `McpManager` events and mounts all currently ready/idle servers. */
  async start(): Promise<void> {
    if (this.unsubscribe) return;
    this.unsubscribe = this.options.manager.subscribe((event) => {
      this.handleEvent(event);
    });
    await this.syncAll();
  }

  /** Syncs all currently active servers from `McpManager` into Kernel. */
  async syncAll(): Promise<void> {
    const snapshots = this.options.manager.getSnapshots();
    await Promise.all(
      snapshots.map((snap) => {
        if (snap.state === "ready" || snap.state === "idle") {
          return this.enqueueServerOp(snap.id, () => this.remountServer(snap.id));
        }
        return Promise.resolve();
      }),
    );
  }

  /** Waits for all in-flight mount/unmount operations to settle. */
  async flush(): Promise<void> {
    await Promise.all([...this.serverChains.values()]);
  }

  getMountedPrefixes(): ReadonlyMap<string, string> {
    return new Map(this.mountedPrefixes);
  }

  /** Stops watching events and unmounts all MCP prefixes from Kernel. */
  async stop(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.flush();
    const serverIds = [...this.mountedPrefixes.keys()];
    await Promise.all(
      serverIds.map((id) => this.unmountServer(id).catch(() => {})),
    );
  }

  private handleEvent(event: McpManagerEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "catalog_changed":
        void this.enqueueServerOp(event.serverId, () => this.remountServer(event.serverId));
        break;
      case "server_removed":
        void this.enqueueServerOp(event.serverId, () => this.unmountServer(event.serverId));
        break;
      case "server_state_changed":
        if (event.state === "stopped" || event.state === "untrusted" || event.state === "failed") {
          void this.enqueueServerOp(event.serverId, () => this.unmountServer(event.serverId));
        }
        break;
    }
  }

  private enqueueServerOp(serverId: string, op: () => Promise<void>): Promise<void> {
    const prev = this.serverChains.get(serverId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(op)
      .catch((err) => {
        this.options.logger?.warn?.("MCP Kernel mount operation failed", {
          serverId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    this.serverChains.set(serverId, next);
    return next;
  }

  private async remountServer(serverId: string): Promise<void> {
    if (this.disposed) return;
    const catalog = this.options.manager.getCatalog(serverId);
    const spec = this.options.manager.getServerSpec(serverId);
    if (!catalog || !spec || !spec.enabled) {
      await this.unmountServer(serverId);
      return;
    }

    const prefix = buildMcpServerPrefix(serverId);
    const descriptors = buildServerDescriptors(serverId, catalog, spec, (name) =>
      this.options.manager.getToolBinding(serverId, name),
    );

    // Kernel's ProviderRegistry rejects overlapping prefixes without an atomic replace API yet;
    // unregistering does not kill in-flight UDS streams, so we unregister then immediately register.
    if (this.mountedPrefixes.has(serverId)) {
      await this.options.client.resources.unregisterProvider(prefix).catch(() => {});
      this.mountedPrefixes.delete(serverId);
    }

    await this.options.client.resources.registerProvider({
      prefix,
      endpoint: { type: "unix_socket", path: this.options.socketPath },
      descriptors,
    });
    this.mountedPrefixes.set(serverId, prefix);
  }

  private async unmountServer(serverId: string): Promise<void> {
    const prefix = this.mountedPrefixes.get(serverId);
    if (!prefix) return;
    this.mountedPrefixes.delete(serverId);
    await this.options.client.resources.unregisterProvider(prefix).catch(() => {});
  }
}
