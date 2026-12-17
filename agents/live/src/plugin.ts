import type { ResourceDescriptor } from "@duya-ai/protocol";

export const LIVE_DESKTOP_PREFIX = "/ext/desktop/";

export interface LiveNativeProviderHandle {
  readonly descriptors: ResourceDescriptor[];
  close(): Promise<void>;
}

/**
 * Host capability interface injected by `packages/client` (following `agents/dreaming/src/plugin.mts`).
 * Keeps `agents/live` decoupled from `@duya/client` and `@duya-ai/client-sdk`.
 */
export interface LivePluginHost {
  startNativeProvider(
    socketPath: string,
    signal: AbortSignal,
  ): Promise<LiveNativeProviderHandle>;
  registerProvider(input: {
    prefix: string;
    endpoint: { type: "unix_socket"; path: string };
    descriptors: ResourceDescriptor[];
    disconnect_with_owner: true;
  }): Promise<unknown>;
  unregisterProvider(prefix: string): Promise<unknown>;
}

export interface ActivateLivePluginOptions {
  readonly prefix?: string;
  readonly socketPath: string;
  readonly signal?: AbortSignal;
}

/** The host owns plugin activation; a manifest declaration is not an authorization. */
export async function activateLivePlugin(
  host: LivePluginHost,
  options: ActivateLivePluginOptions,
): Promise<{ close(): Promise<void> }> {
  const prefix = options.prefix ?? LIVE_DESKTOP_PREFIX;
  if (!prefix.startsWith("/ext/") || !prefix.endsWith("/")) {
    throw new Error(`Invalid Live provider prefix: ${prefix}`);
  }

  const abort = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, abort.signal])
    : abort.signal;
  let provider: LiveNativeProviderHandle | undefined;
  let registered = false;
  let closing: Promise<void> | undefined;

  const onAbort = () => {
    void close().catch(() => {});
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      options.signal?.removeEventListener("abort", onAbort);
      abort.abort();
      if (registered) {
        await host.unregisterProvider(prefix);
        registered = false;
      }
      if (provider) {
        await provider.close();
        provider = undefined;
      }
    })().catch((error) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };

  try {
    signal.throwIfAborted();
    provider = await host.startNativeProvider(options.socketPath, signal);
    signal.throwIfAborted();
    await host.registerProvider({
      prefix,
      endpoint: { type: "unix_socket", path: options.socketPath },
      descriptors: provider.descriptors,
      disconnect_with_owner: true,
    });
    registered = true;
    signal.throwIfAborted();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    return { close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Live plugin activation and cleanup failed",
      );
    }
    throw error;
  }
}
