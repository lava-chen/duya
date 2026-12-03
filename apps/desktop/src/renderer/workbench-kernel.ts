import { DuyaSessionClient } from '@duya/client';
import type { KernelClient, KernelDeltaPush, KernelEphemeralPush, WatchJournalArgs } from '@duya/client-sdk/ws';
import type { JournalEvent } from '@duya/protocol';
import type { WorkbenchKernelAPI } from '../contracts/workbench-kernel';

type Handlers = { onEvent?: (event: JournalEvent) => void; onDelta?: (event: KernelDeltaPush) => void; onEphemeral?: (event: KernelEphemeralPush) => void };
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Adapts the limited preload port to the session client's Kernel operations. */
export async function connectDesktopWorkbenchKernel(api: WorkbenchKernelAPI) {
  const id = await api.connect();
  const listeners = new Map<string, Handlers>();
  const off = api.onEvent((value) => {
    if (!record(value) || value.id !== id || typeof value.key !== 'string') return;
    const handler = listeners.get(value.key);
    if (!handler) return;
    if (value.type === 'event') handler.onEvent?.(value.data as JournalEvent);
    else if (value.type === 'delta') handler.onDelta?.(value.data as KernelDeltaPush);
    else if (value.type === 'ephemeral') handler.onEphemeral?.(value.data as KernelEphemeralPush);
  });
  const call = (op: string, payload: unknown = {}) => api.call(id, op, payload);
  const kernel = {
    actors: {
      list: (input: unknown = {}) => call('actors.list', input),
      get: (actorId: string) => call('actors.get', { actor_id: actorId }),
      entries: (input: unknown) => call('actors.entries', input),
      signal: (actorId: string, signal: string, reason?: string | null) => call('actors.signal', { actor_id: actorId, signal, reason: reason ?? null }),
    },
    channels: { send: (input: unknown) => call('channels.send', input) },
    traps: {
      list: (actorId?: string | null, status?: string | null) => call('traps.list', { ...(actorId ? { actor_id: actorId } : {}), ...(status ? { status } : {}) }),
      resolve: (input: unknown) => call('traps.resolve', input),
    },
    journal: {
      watch: async (request: WatchJournalArgs, handlers: Handlers = {}) => {
        const key = crypto.randomUUID();
        listeners.set(key, handlers);
        try { await api.watch(id, key, request); } catch (error) { listeners.delete(key); throw error; }
        return { subscriptionId: key, unwatch: async () => { listeners.delete(key); await api.unwatch(id, key); } };
      },
    },
  } as unknown as KernelClient;
  let closed = false;
  return {
    client: new DuyaSessionClient(kernel),
    close() {
      if (closed) return;
      closed = true; listeners.clear(); off();
      void api.close(id).catch(() => {});
    },
  };
}
