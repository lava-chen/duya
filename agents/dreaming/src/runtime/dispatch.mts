import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, rmSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acceptEntries, runKey, SNAPSHOT_LIMIT, SNAPSHOT_PATH, snapshotFor, type Snapshot } from "../kernel-contract.mts";
import { digest } from "../model.mts";
import { DeterministicExtractor } from "../extract.mts";
import type { MemoryStore } from "../store.mts";
import type { ActorRecord, GrantSpec, HarnessSpec, JournalEvent } from "@duya-ai/protocol";
import type { DreamingClient } from "./port.mts";

export type { DreamingClient } from "./port.mts";
export type Fault = "after-preparing" | "after-spawn-before-ledger" | "after-spawned" | "after-commit";
export const SNAPSHOT_MOUNT = "/dream-input";
const MAX_BUNDLE_BYTES = 96 * 1024;

export function faultPoint(point: Fault) {
  if (process.env.DUYA_DREAMING_TEST_FAULT === point) process.kill(process.pid, "SIGKILL");
}

export function isolatedSpec(source: string, program = realpathSync(process.execPath)): HarnessSpec {
  if (process.platform !== "linux") throw new Error("Dreaming requires isolated_command on Linux with bubblewrap");
  if (!source || source.includes("\0") || Buffer.byteLength(source) > MAX_BUNDLE_BYTES) {
    throw new Error("Isolated Dreaming bundle exceeds the argv allowance");
  }
  // The sandbox mounts only this executable. The program never opens a JS path on the host.
  return { type: "isolated_command", program, args: ["--input-type=module", "--eval", source] };
}

export function dreamingGrant(): GrantSpec {
  return { resource_pattern: "/fs", actions: ["read"], policy: "allow", expires_at_ms: null,
    constraints: { path_prefixes: [SNAPSHOT_PATH], allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: 64 * 1024, allowed_secrets: null, extra: null } };
}

function snapshotRoot(dbPath:string):string {
  return resolve(dirname(dbPath), ".dreaming-snapshots", digest(resolve(dbPath)));
}
export function pruneTerminalSnapshots(store:MemoryStore,dbPath:string) {
  const root=snapshotRoot(dbPath);
  let entries;
  try {entries=readdirSync(root,{withFileTypes:true});} catch(error) {if((error as NodeJS.ErrnoException).code==="ENOENT")return; throw error;}
  for(const entry of entries) {
    if(!entry.isDirectory()||!/^dream-v1-[a-f0-9]{64}$/.test(entry.name)) continue;
    const status=store.lookupRun(entry.name)?.status;
    if(status==="COMPLETED"||status==="FAILED") rmSync(join(root,entry.name),{recursive:true,force:true});
  }
}

export function persistSnapshot(dbPath: string, key: string, snapshot: Snapshot): string {
  if (key !== runKey(snapshot)) throw new Error("Invalid Dreaming snapshot key");
  const directory = join(snapshotRoot(dbPath),key);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const bytes = JSON.stringify(snapshot);
  if (Buffer.byteLength(bytes) > SNAPSHOT_LIMIT) throw new Error("Snapshot exceeds byte limit");
  const file = join(directory, "snapshot.json");
  const tmp = join(directory, randomUUID());
  writeFileSync(tmp, bytes, { flag: "wx", mode: 0o400 });
  try {
    try { linkSync(tmp, file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (readFileSync(file, "utf8") !== bytes) throw new Error("Frozen Dreaming snapshot no longer matches");
    }
  } finally { unlinkSync(tmp); }
  return directory;
}

function owns(actor: ActorRecord, key: string, hostPath: string, template: string): boolean {
  const meta = actor.metadata;
  return actor.parent_actor_id === null && actor.fork_source === null && actor.root_correlation_id === key &&
    actor.harness_spec.type === "template" && actor.harness_spec.name === template &&
    meta !== null && typeof meta === "object" && !Array.isArray(meta) && meta.dream_run_key === key &&
    actor.mounts.length === 1 && actor.mounts[0]?.virtual_path === SNAPSHOT_MOUNT &&
    actor.mounts[0].host_path === hostPath && actor.mounts[0].mode === "read_only";
}

async function matchingActors(client: DreamingClient, key: string, hostPath: string, template: string): Promise<string[]> {
  let cursor: { before_created_at_ms?: number; before_actor_id?: string } = {};
  const matches: string[] = [];
  for (;;) {
    const { actors } = await client.actors.list({ ...cursor, limit: 100 });
    for (const actor of actors) if (owns(actor, key, hostPath, template)) matches.push(actor.actor_id);
    const last = actors.at(-1);
    if (!last || actors.length < 100 || matches.length > 1) return matches;
    cursor = { before_created_at_ms: last.created_at_ms, before_actor_id: last.actor_id };
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function isTerminalCommit(actor: Pick<ActorRecord, "actor_id" | "last_journal_seq">, event: JournalEvent): boolean {
  const payload = event.payload;
  return event.actor_id === actor.actor_id && event.seq === actor.last_journal_seq &&
    event.event_type === "ACTOR_TERMINATED" && payload !== null && typeof payload === "object" &&
    !Array.isArray(payload) && payload.reason === "terminal_commit";
}

export async function readTerminalEvent(client: DreamingClient, actor: ActorRecord): Promise<JournalEvent> {
  // Kernel sets kill_requested for cleanup even on success. Only the final authoritative
  // event distinguishes a terminal commit from an external kill or another exit.
  let resolveEvent!: (event: JournalEvent) => void;
  const event = new Promise<JournalEvent>(resolve => { resolveEvent = resolve; });
  const watch = await client.journal.watch({
    actor_id: actor.actor_id, from_seq: Math.max(0, actor.last_journal_seq - 1), include_ephemeral: false,
  }, {
    onEvent: item => {
      if (item.actor_id === actor.actor_id && item.seq === actor.last_journal_seq) resolveEvent(item);
    },
  });
  const timeout = new AbortController();
  try {
    return await Promise.race([
      event,
      sleep(2_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error("Dreaming terminal journal event unavailable; retry collection");
      }),
    ]);
  } finally {
    timeout.abort();
    await watch.unwatch().catch(() => {});
  }
}

export async function runDreaming(
  store: MemoryStore, raw: unknown, clientFactory: () => Promise<DreamingClient & { close(): void }>,
  options: { db: string; socket: string; bundle: string; timeoutMs?: number },
) {
  pruneTerminalSnapshots(store,options.db);
  const plan = store.plan(raw, new DeterministicExtractor().version);
  const snapshot = snapshotFor(plan);
  if (!snapshot.windows.length) return { ...store.finish(plan, []), run_key: null, actor_id: null };
  const key = runKey(snapshot);
  const client = await clientFactory();

  try {
    const spec = isolatedSpec(options.bundle);
    const template = `duya-dreaming-v1-${digest(spec).slice(0, 24)}`;
    const reserved = store.reserveRun(key, options.socket, process.pid);
    const hostPath = persistSnapshot(options.db,key,snapshot);
    let run = reserved.run;
    if (reserved.fresh) {
      faultPoint("after-preparing");
      await client.harnesses.register(template, spec);
      const { actor_id } = await client.actors.spawn({
        harness_spec: { type: "template", name: template },
        mounts: [{ virtual_path: SNAPSHOT_MOUNT, host_path: hostPath, mode: "read_only" }],
        grants: [dreamingGrant()],
        correlation_id: key, idempotency_key: key,
        metadata: { dream_run_key: key, protocol: "duya.dreaming/v1" },
      });
      faultPoint("after-spawn-before-ledger");
      run = store.advanceRun(key, "PREPARING", "SPAWNED", { actorId: actor_id });
      faultPoint("after-spawned");
    } else if (run.status === "PREPARING") {
      if (processAlive(run.owner_pid)) throw new Error("Another runtime process still owns PREPARING; retry after it exits");
      const matches = await matchingActors(client, key, hostPath, template);
      run = matches.length === 1
        ? store.advanceRun(key, "PREPARING", "SPAWNED", { actorId: matches[0] })
        : store.advanceRun(key, "PREPARING", "NEEDS_INVESTIGATION", { failure: "No unique actor for the recorded spawn intent; no retry dispatched" });
    }

    if (run.status === "FAILED" || run.status === "NEEDS_INVESTIGATION" || !run.actor_id) {
      throw new Error(`Dreaming ${run.status}: ${run.failure ?? "missing actor"}`);
    }
    const actorId = run.actor_id;
    let actor = (await client.actors.get(actorId)).actor;
    if (!owns(actor, key, hostPath, template)) throw new Error("Recorded actor does not match the isolated run");
    // Template registration is volatile across daemon restarts; the content-addressed name pins the executable and bundle.
    if (!reserved.fresh && actor.status !== "TERMINATED" && actor.status !== "FAILED") await client.harnesses.register(template, spec);
    if (run.status === "SPAWNED") {
      if (actor.status === "FAILED" || (actor.status !== "TERMINATED" && actor.kill_requested)) {
        store.advanceRun(key, "SPAWNED", "FAILED", { failure: "Known actor failed before dispatch" });
        throw new Error("Known Dreaming actor failed before dispatch");
      }
      await client.channels.send({ actor_id: actorId, payload: { run_key: key }, priority: "normal", idempotency_key: key });
      run = store.advanceRun(key, "SPAWNED", "DISPATCHED");
    }
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    while (actor.status !== "TERMINATED" && actor.status !== "FAILED" && Date.now() < deadline) {
      await sleep(100);
      actor = (await client.actors.get(actorId)).actor;
    }
    if (actor.status !== "TERMINATED" && actor.status !== "FAILED") throw new Error("Dreaming still in progress; rerun to resume collection");

    if (actor.status !== "TERMINATED") {
      store.advanceRun(key, "DISPATCHED", "FAILED", { failure: "Dreaming actor failed" });
      throw new Error("Dreaming actor failed");
    }
    // A lost RPC is not evidence of an invalid result. Leave DISPATCHED so collection can retry.
    const terminal = await readTerminalEvent(client, actor);
    const packet = await client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 2 });
    let results;
    try {
      if (!isTerminalCommit(actor, terminal)) throw new Error("Dreaming actor did not finish with a terminal commit");
      if (packet.actor_id !== actorId || packet.cp_seq !== actor.latest_cp_seq || packet.actor_last_entry_seq !== 1 ||
          packet.entries.length !== 1 || packet.entries[0]?.actor_id !== actorId || packet.entries[0].entry_id !== packet.head_entry_id) {
        throw new Error("Dreaming requires exactly one committed terminal result entry");
      }
      results = acceptEntries(actor.status, packet.entries, key, snapshot.windows);
    } catch (error) {
      store.advanceRun(key, "DISPATCHED", "FAILED", { failure: "Kernel result did not pass validation" });
      throw error;
    }
    // Neither validation nor a Kernel RPC is allowed to run under a SQLite write transaction.
    const candidate = store.finish(plan, results, key);
    return { ...candidate, run_key: key, actor_id: actorId };
  } finally { client.close(); pruneTerminalSnapshots(store,options.db); }
}
