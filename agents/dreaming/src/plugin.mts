import type { ResourceDescriptor } from "@duya-ai/protocol";
import { startContractMemoryProvider, type ContractMemoryBinding } from "./contract-provider.mts";

export interface DreamingPluginHost {
  registerProvider(input: { prefix: string; endpoint: { type: "unix_socket"; path: string };
    descriptors: ResourceDescriptor[]; disconnect_with_owner: true }): Promise<unknown>;
  unregisterProvider(prefix: string): Promise<unknown>;
  /** Register the reflection runtime and start only host-authorized scheduling. */
  startServices(signal: AbortSignal): Promise<() => Promise<void>>;
  /** Close host-owned stores after services have stopped. Never delete them. */
  closeStores(): Promise<void>;
}

/** The host owns plugin activation; a contract declaration is not an authorization. */
export async function activateDreamingPlugin(host: DreamingPluginHost, options: {
  prefix: string; resource: string; socketPath: string;
  bindings: ReadonlyMap<string, ReadonlyMap<string, ContractMemoryBinding>>;
  signal?: AbortSignal;
}) {
  if (!options.prefix.startsWith("/ext/") || !options.prefix.endsWith("/") ||
      !options.resource.startsWith(options.prefix)) throw new Error("Invalid Dreaming provider resource");
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  let provider: Awaited<ReturnType<typeof startContractMemoryProvider>> | undefined;
  let registered = false;
  let storesClosed = false;
  let stopServices: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const onAbort = () => {
    // Explicit close still reports failures and retries teardown to the Host.
    void close().catch(() => {});
  };
  const close = () => closing ??= (async () => {
    options.signal?.removeEventListener("abort", onAbort);
    abort.abort();
    if (stopServices) { await stopServices(); stopServices = undefined; }
    if (registered) { await host.unregisterProvider(options.prefix); registered = false; }
    if (provider) { await provider.close(); provider = undefined; }
    if (!storesClosed) { await host.closeStores(); storesClosed = true; }
  })().catch(error => { closing = undefined; throw error; });
  try {
    signal.throwIfAborted();
    provider = await startContractMemoryProvider(options.socketPath, options.resource, options.bindings, signal);
    signal.throwIfAborted();
    await host.registerProvider({ prefix: options.prefix, endpoint: { type: "unix_socket", path: options.socketPath },
      descriptors: provider.descriptors, disconnect_with_owner: true });
    registered = true;
    signal.throwIfAborted();
    stopServices = await host.startServices(signal);
    signal.throwIfAborted();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    return { close };
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Dreaming plugin activation and cleanup failed");
    }
    throw error;
  }
}
