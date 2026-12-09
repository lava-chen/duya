function trapDecision(client, decision, trapId, opts) {
  const random = () => typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : Date.now() + "-" + Math.random().toString(36).slice(2);
  const idempotencyKey = opts.idempotencyKey ?? "trap-" + decision + ":" + trapId + ":" + random();
  return client.traps.resolve({
    trap_id: trapId,
    decision,
    payload: opts.payload ?? null,
    idempotency_key: idempotencyKey,
  });
}

export function approveTrap(client, trapId, opts = {}) {
  return trapDecision(client, "approve", trapId, opts);
}

export function denyTrap(client, trapId, opts = {}) {
  return trapDecision(client, "deny", trapId, opts);
}

export function actorBudget(actor) {
  return {
    budget: actor.budget,
    usage: actor.usage,
    reservedUsage: actor.reserved_usage,
    createdAtMs: actor.created_at_ms,
    checkpointSeq: actor.latest_cp_seq,
  };
}

const ENTRY_PAGE_LIMIT = 500;

async function readEntriesThroughWatermark(client, actorId, afterSeq) {
  const read = cursor => client.actors.entries({ actor_id: actorId,
    ...(cursor === undefined ? {} : { after_seq: cursor }), limit: ENTRY_PAGE_LIMIT });
  let page = await read(afterSeq);
  // The initial fetch intentionally shows the latest page. Incremental pages
  // instead start at the oldest unseen entry; their watermark is not a cursor.
  if (afterSeq === undefined) return page;
  const entries = [...page.entries];
  const target = page.actor_last_entry_seq;
  let cursor = afterSeq;
  while (page.entries.length === ENTRY_PAGE_LIMIT) {
    const last = page.entries.at(-1).entry_seq;
    if (last >= target) return { ...page, actor_last_entry_seq: last, entries };
    if (last <= cursor) throw new Error("Actor entries cursor did not advance");
    cursor = last;
    page = await read(cursor);
    entries.push(...page.entries);
  }
  return { ...page, entries };
}

export async function readActorSnapshot(client, actorId, afterSeq) {
  // Anchor the journal before fetching state that the watch can replay.
  const { actor } = await client.actors.get(actorId);
  const [entries, { traps }] = await Promise.all([
    readEntriesThroughWatermark(client, actorId, afterSeq),
    client.traps.list(actorId, "OPEN"),
  ]);
  return { actor, entries, traps };
}

export async function observeActor(initialClient, actorId, handlers = {}, options = {}) {
  let client = initialClient;
  let actor;
  let watch;
  let watchGeneration = 0;
  let queue = Promise.resolve();
  let closed = false;
  let entryCursor = 0;
  let journalCursor = 0;
  let snapshotCursor = 0;

  function serialize(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  function setActor(nextActor) {
    if (actor && nextActor.last_journal_seq < actor.last_journal_seq) return;
    actor = nextActor;
    handlers.onActor?.(nextActor);
  }

  function setEntries(entries) {
    entryCursor = Math.max(entryCursor, entries.actor_last_entry_seq);
    handlers.onEntries?.(entries);
  }

  function applySnapshot(snapshot) {
    setActor(snapshot.actor);
    setEntries(snapshot.entries);
    handlers.onTraps?.(snapshot.traps);
    snapshotCursor = snapshot.actor.last_journal_seq;
  }

  async function syncEntries() {
    setEntries(await readEntriesThroughWatermark(client, actorId, entryCursor));
  }

  async function syncTraps() {
    const { traps } = await client.traps.list(actorId, "OPEN");
    handlers.onTraps?.(traps);
  }

  async function syncActor() {
    const { actor: latest } = await client.actors.get(actorId);
    setActor(latest);
  }

  function followJournal(event) {
    if (event.actor_id !== actorId || event.seq <= journalCursor) return;
    journalCursor = event.seq;
    handlers.onEvent?.(event);
    if (event.seq <= snapshotCursor) return;

    const name = event.event_type;
    // Parking commits its checkpoint atomically and can publish entries with only ACTOR_PARKED.
    const refreshEntries = name === "CHECKPOINT_COMMITTED" || name === "ACTOR_PARKED" ||
      name === "ACTOR_TERMINATED";
    const refreshTraps = name === "TRAP_RAISED" || name === "TRAP_RESOLVED";
    const refreshActor = name.startsWith("ACTOR_") || name.startsWith("EFFECT_")
      || name === "BUDGET_EXHAUSTED" || refreshEntries;
    if (!refreshEntries && !refreshTraps && !refreshActor) return;

    const generation = watchGeneration;
    void serialize(async () => {
      if (closed || generation !== watchGeneration) return;
      // Older journal events still reach consumers during replay. The snapshot
      // already includes their durable state.
      const work = [];
      if (refreshActor && event.seq > actor.last_journal_seq) work.push(syncActor());
      if (refreshEntries) work.push(syncEntries());
      if (refreshTraps) work.push(syncTraps());
      for (const result of await Promise.allSettled(work)) {
        if (result.status === "rejected") handlers.onSyncError?.(result.reason);
      }
    }).catch(error => handlers.onSyncError?.(error));
  }

  async function startWatch() {
    const generation = ++watchGeneration;
    const isCurrent = () => !closed && generation === watchGeneration;
    watch = await client.journal.watch({
      actor_id: actorId,
      from_seq: journalCursor,
      include_ephemeral: Boolean(handlers.onDelta || handlers.onEphemeral),
      include_children: false,
    }, {
      onEvent: event => {
        if (isCurrent()) followJournal(event);
      },
      onDelta: push => {
        if (isCurrent() && push.actor_id === actorId) handlers.onDelta?.(push);
      },
      onEphemeral: push => {
        if (isCurrent() && push.actor_id === actorId) handlers.onEphemeral?.(push);
      },
    });
  }

  applySnapshot(options.initial ?? await readActorSnapshot(client, actorId));
  if (!options.replayJournal) journalCursor = actor.last_journal_seq;
  await startWatch();

  return {
    get client() { return client; },
    get actor() { return actor; },
    get budget() { return actorBudget(actor); },
    syncActor: () => serialize(syncActor),
    syncEntries: () => serialize(syncEntries),
    syncTraps: () => serialize(syncTraps),
    cancel: reason => client.actors.signal(actorId, "CANCEL", reason ?? null),
    kill: reason => client.actors.signal(actorId, "KILL", reason ?? null),
    approve: (trapId, opts) => approveTrap(client, trapId, opts),
    deny: (trapId, opts) => denyTrap(client, trapId, opts),
    reconnect(nextClient) {
      return serialize(async () => {
        if (closed) throw new Error("Actor observation is closed");
        watchGeneration++;
        await watch?.unwatch().catch(() => {});
        watch = undefined;
        client = nextClient ?? client;
        const snapshot = await readActorSnapshot(client, actorId, entryCursor);
        handlers.onReconnect?.();
        applySnapshot(snapshot);
        await startWatch();
      });
    },
    close() {
      closed = true;
      watchGeneration++;
      return serialize(async () => {
        const current = watch;
        watch = undefined;
        await current?.unwatch();
      });
    },
  };
}
