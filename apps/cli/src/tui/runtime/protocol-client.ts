import type { KernelClient } from "@duya-ai/client-sdk";
import type { TuiConnectionState, TuiProtocolHostClient } from "../extensions/types.js";

/**
 * Adapts a `@duya-ai/client-sdk` `KernelClient` into the protocol-agnostic
 * `TuiProtocolHostClient` contract consumed by `TuiProtocolExtension`.
 */
export function createProtocolHostClient(
  getClient: () => KernelClient,
  options?: {
    onReconnect?: () => Promise<KernelClient>;
  },
): TuiProtocolHostClient {
  const connectionListeners = new Set<(state: TuiConnectionState) => void>();
  let currentClient = getClient();
  let unbindClose: (() => void) | undefined;

  const emitConn = (state: TuiConnectionState) => {
    for (const listener of connectionListeners) listener(state);
  };

  const bindClose = (client: KernelClient) => {
    unbindClose?.();
    unbindClose = client.onClose(() => {
      emitConn("reconnecting");
    });
  };
  bindClose(currentClient);

  return {
    getActor: (actorId) => currentClient.actors.get(actorId),
    getEntries: (args) => currentClient.actors.entries(args),
    listActors: (opts) => currentClient.actors.list(opts),
    listTraps: (actorId, status) => currentClient.traps.list(actorId ?? null, status ?? null),
    resolveTrap: (req) => currentClient.traps.resolve({ ...req, payload: req.payload ?? null }),
    sendChannel: (req) => currentClient.channels.send(req),
    signalActor: (actorId, signal, reason) => currentClient.actors.signal(actorId, signal, reason ?? null),
    watchJournal: (args, handlers) => currentClient.journal.watch(args, handlers),
    readWorkspaceFile: async (actorId, path) => {
      const res = (await currentClient.call("workspace.files.read", {
        actor_id: actorId,
        path,
      })) as { content: string };
      return res.content;
    },
    listWorkspaceReview: async (actorId, query = {}) =>
      (await currentClient.call("workspace.review.list", {
        actor_id: actorId,
        base: query.base ?? null,
        ignore_whitespace: query.ignoreWhitespace ?? false,
      })) as ReturnType<NonNullable<TuiProtocolHostClient["listWorkspaceReview"]>> extends Promise<infer T>
        ? T
        : never,
    readWorkspaceReview: async (actorId, path, query = {}) =>
      (await currentClient.call("workspace.review.diff", {
        actor_id: actorId,
        path,
        base: query.base ?? null,
        ignore_whitespace: query.ignoreWhitespace ?? false,
      })) as ReturnType<NonNullable<TuiProtocolHostClient["readWorkspaceReview"]>> extends Promise<infer T>
        ? T
        : never,
    onConnectionStateChange: (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    reconnect: options?.onReconnect
      ? async () => {
          emitConn("reconnecting");
          try {
            currentClient = await options.onReconnect!();
            bindClose(currentClient);
            emitConn("connected");
          } catch (err) {
            emitConn("disconnected");
            throw err;
          }
        }
      : undefined,
  };
}
