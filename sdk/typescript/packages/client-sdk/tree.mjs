import { approveTrap, denyTrap } from "./observe.mjs";

const fields = ["input_tokens", "output_tokens", "cost_micros_usd", "invocations", "read_bytes"];
const zero = () => Object.fromEntries(fields.map(field => [field, 0]));
function add(target, usage) {
  for (const field of fields) target[field] += usage[field];
}

/** Observe actor records and open traps without reading descendant state entries. */
export async function observeActorTree(initialClient, rootId, handlers = {}) {
  let client = initialClient;
  let closed = false;
  let generation = 0;
  let queue = Promise.resolve();
  const watches = new Map();
  let snapshot;
  const serial = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  async function reconcile() {
    if (closed) return;
    const currentGeneration = generation;
    const nodes = new Map();
    const pending = [rootId];
    while (pending.length) {
      const id = pending.shift();
      if (nodes.has(id)) continue;
      const { actor } = await client.actors.get(id);
      if (!watches.has(id)) {
        const watch = await client.journal.watch({ actor_id: id, from_seq: actor.last_journal_seq, include_children: false }, {
          onEvent: () => {
            if (!closed && currentGeneration === generation) {
              void serial(reconcile).catch(error => handlers.onError?.(error));
            }
          },
        });
        watches.set(id, watch);
      }
      const { traps } = await client.traps.list(id, "OPEN");
      const actors = [];
      let cursor;
      do {
        const page = (await client.actors.list({ parent_actor_id: id, limit: 500, ...cursor })).actors;
        if (cursor && page.some(actor => actors.some(previous => previous.actor_id === actor.actor_id))) {
          throw new Error("Kernel does not support actor list pagination");
        }
        actors.push(...page);
        const last = page.at(-1);
        cursor = page.length === 500 && last ? { before_created_at_ms: last.created_at_ms, before_actor_id: last.actor_id } : undefined;
      } while (cursor);
      nodes.set(id, { actor, traps, children: actors.map(child => child.actor_id) });
      pending.push(...actors.map(child => child.actor_id));
    }
    for (const [id, watch] of watches) {
      if (!nodes.has(id)) {
        watches.delete(id);
        await watch.unwatch().catch(() => {});
      }
    }
    const usage = zero();
    const reservedUsage = zero();
    const pendingTraps = [];
    for (const node of nodes.values()) {
      add(usage, node.actor.usage);
      add(reservedUsage, node.actor.reserved_usage);
      pendingTraps.push(...node.traps);
    }
    snapshot = { rootId, nodes: Object.fromEntries(nodes), budget: nodes.get(rootId).actor.budget, usage, reservedUsage, pendingTraps };
    handlers.onSnapshot?.(snapshot);
  }

  try {
    await serial(reconcile);
  } catch (error) {
    closed = true;
    await Promise.all([...watches.values()].map(watch => watch.unwatch().catch(() => {})));
    throw error;
  }
  return {
    get snapshot() { return snapshot; },
    sync: () => serial(reconcile),
    approve: (trapId, opts) => approveTrap(client, trapId, opts),
    deny: (trapId, opts) => denyTrap(client, trapId, opts),
    reconnect(nextClient) {
      return serial(async () => {
        generation++;
        await Promise.all([...watches.values()].map(watch => watch.unwatch().catch(() => {})));
        watches.clear();
        client = nextClient ?? client;
        await reconcile();
      });
    },
    close() {
      closed = true;
      generation++;
      return serial(async () => {
        await Promise.all([...watches.values()].map(watch => watch.unwatch().catch(() => {})));
        watches.clear();
      });
    },
  };
}
