import { randomUUID } from 'node:crypto';
import { connectClient, type KernelClient, type WatchHandle } from '@duya/client-sdk';

interface Sender {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
}
interface Connection {
  readonly owner: Sender;
  readonly client: KernelClient;
  readonly watches: Map<string, WatchHandle | null>;
  readonly onDestroyed: () => void;
}
const ALLOWED = new Set(['actors.list', 'actors.get', 'actors.entries', 'channels.send', 'traps.list', 'traps.resolve']);
const MAX_PAYLOAD_BYTES = 1024 * 1024;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function boundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/** Connections and watches belong to the renderer that opened them. */
export function createWorkbenchKernelBridge(socketPath: string, connect: typeof connectClient = connectClient) {
  const connections = new Map<string, Connection>();
  function owned(sender: Sender, id: unknown): Connection {
    if (!boundedId(id)) throw new Error('Invalid connection');
    const connection = connections.get(id);
    if (!connection || connection.owner.id !== sender.id || sender.isDestroyed()) throw new Error('Kernel connection unavailable');
    return connection;
  }
  function close(sender: Sender, id: unknown): void {
    const connection = owned(sender, id);
    connections.delete(id as string);
    connection.owner.removeListener('destroyed', connection.onDestroyed);
    connection.client.close();
  }
  return {
    async connect(sender: Sender): Promise<string> {
      if (sender.isDestroyed()) throw new Error('Renderer unavailable');
      const client = await connect(socketPath);
      if (sender.isDestroyed()) { client.close(); throw new Error('Renderer unavailable'); }
      const id = randomUUID();
      const onDestroyed = () => { connections.delete(id); client.close(); };
      connections.set(id, { owner: sender, client, watches: new Map(), onDestroyed });
      sender.once('destroyed', onDestroyed);
      return id;
    },
    async call(sender: Sender, id: unknown, op: unknown, payload: unknown): Promise<unknown> {
      const connection = owned(sender, id);
      if (typeof op !== 'string' || !record(payload)) throw new Error('Invalid operation');
      if (!ALLOWED.has(op) && !(op === 'actors.signal' && payload.signal === 'CANCEL')) throw new Error('Unsupported operation');
      if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) throw new Error('Request too large');
      return connection.client.call(op, payload);
    },
    async watch(sender: Sender, id: unknown, key: unknown, input: unknown): Promise<void> {
      const connection = owned(sender, id);
      if (!boundedId(key) || connection.watches.has(key) || !record(input) || !boundedId(input.actor_id) ||
          !Number.isSafeInteger(input.from_seq) || (input.from_seq as number) < 0 ||
          typeof input.include_ephemeral !== 'boolean' || input.include_children !== false) throw new Error('Invalid watch');
      connection.watches.set(key, null);
      const push = (type: string, data: unknown) => {
        if (!sender.isDestroyed() && connections.get(id as string) === connection) sender.send('workbench-kernel:event', { id, key, type, data });
      };
      try {
        const handle = await connection.client.journal.watch({ actor_id: input.actor_id, from_seq: input.from_seq as number, include_ephemeral: input.include_ephemeral, include_children: false }, {
          onEvent: (data) => push('event', data), onDelta: (data) => push('delta', data), onEphemeral: (data) => push('ephemeral', data),
        });
        if (connections.get(id as string) !== connection || !connection.watches.has(key)) { await handle.unwatch().catch(() => {}); return; }
        connection.watches.set(key, handle);
      } catch (error) { connection.watches.delete(key); throw error; }
    },
    async unwatch(sender: Sender, id: unknown, key: unknown): Promise<void> {
      const connection = owned(sender, id);
      if (!boundedId(key)) throw new Error('Invalid watch');
      const handle = connection.watches.get(key);
      connection.watches.delete(key);
      if (handle) await handle.unwatch();
    },
    close,
  };
}
