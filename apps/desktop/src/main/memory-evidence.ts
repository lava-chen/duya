import { closeSync, constants, fstatSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActorRecord, StateEntryRecord } from "@duya-ai/protocol";
import type { LocalHostHandle } from "@duya/client/host";
import { adaptSessionEvidence, readSessionEvidence, type EvidenceTurn } from "@duya/agent-dreaming/session-evidence";

export type Admission = {
  actor: string; template: string; workspace: string; profile: "workspace" | "read_only"; harness: string; revision: number; projectGrant?: string;
};
type Projection = { push(entry: StateEntryRecord): void; complete(): EvidenceTurn[] };
const actorId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const leaf = (actor: string) => {
  if (!actorId.test(actor)) throw new Error("Invalid session identifier");
  return actor + ".json";
};

/** The admission database contains only Host-verified identities, never conversation text. */
export function memoryEvidence(directory: string, authorized: (row: Admission) => boolean,
  projections: ReadonlyMap<string, () => Projection>) {
  const filename = (id: string) => join(directory, leaf(id));
  function read(actor: string): Admission | undefined {
    if (!actorId.test(actor) || existsSync(filename(actor) + ".excluded")) return;
    let fd: number;
    try { fd = openSync(filename(actor), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
        throw new Error("Invalid private session admission");
      }
      const row = JSON.parse(readFileSync(fd, "utf8")) as Admission;
      if (row.actor !== actor || !projections.has(row.harness) || !Number.isSafeInteger(row.revision) ||
          !["read_only", "workspace"].includes(row.profile)) throw new Error("Invalid session admission identity");
      return row;
    } finally { closeSync(fd); }
  }
  const current = (row: Admission) => {
    try {
      const admitted = read(row.actor);
      return !!admitted && JSON.stringify(admitted) === JSON.stringify(row) && authorized(row);
    } catch { return false; }
  };
  function* admissions() {
    for (const name of readdirSync(directory).filter(name => name.endsWith(".json")).slice(0, 10000)) {
      const row = read(name.slice(0, -5));
      if (row) yield row;
    }
  }
  function candidates(workspace: string, after?: ReadonlyMap<string, number>) {
    const result = [];
    for (const row of admissions()) {
      if (row.workspace === workspace && authorized(row)) result.push(row);
    }
    return result.sort((a, b) => Number(after?.has(a.actor)) - Number(after?.has(b.actor)) || a.actor.localeCompare(b.actor));
  }
  const snapshot = (actor: ActorRecord, row: Admission, now: number, idle: number) =>
    actor.actor_id === row.actor && actor.harness_spec.type === "template" && actor.harness_spec.name === row.template &&
    actor.parent_actor_id === null && actor.fork_source === null &&
    actor.environment?.environment.kind === "local" && actor.environment.profile === row.profile &&
    actor.environment.workspace.cwd === row.workspace && actor.environment.workspace.roots.length === 1 &&
    actor.environment.workspace.roots[0]?.path === row.workspace &&
    actor.mounts.some(mount => mount.virtual_path === "/workspace" && mount.host_path === row.workspace) &&
    (actor.status === "TERMINATED" || actor.status === "PARKED" && !actor.kill_requested && !actor.pause_requested && actor.wake_at_ms === null) &&
    now - actor.updated_at_ms >= idle;
  return {
    admission(row: Admission) {
      const file = filename(row.actor);
      if (existsSync(file + ".excluded")) return; // An idempotency replay must not restore excluded evidence.
      try { writeFileSync(file, JSON.stringify(row), { flag: "wx", mode: 0o600, flush: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || JSON.stringify(read(row.actor)) !== JSON.stringify(row)) throw error;
      }
    },
    exclude(actor: string, workspace: string) {
      if (read(actor)?.workspace !== workspace) throw new Error("Session does not belong to this workspace");
      const file = filename(actor);
      writeFileSync(file + ".excluded", "", { flag: "wx", mode: 0o600, flush: true });
      unlinkSync(file);
    },
    canReview(actor: string, workspace: string) {
      const row = read(actor);
      return row?.workspace === workspace && authorized(row);
    },
    workspaces: () => new Set([...admissions()].filter(authorized).map(row => row.workspace)),
    // Read access can outlive contribution. Never use these paths as evidence authorization.
    knownProjects: (harness: string) => new Set([...admissions()]
      .filter(row => row.harness === harness && typeof row.projectGrant === "string").map(row => row.workspace)),
    sources: (workspace: string) => candidates(workspace).map(({ actor, harness }) => ({ actor, harness })),
    async export(actors: LocalHostHandle["client"]["actors"], workspace: string, scope: string, after: ReadonlyMap<string, number>,
      idle: number, now: number, used: Set<Admission>, onlyActor?: string) {
      const responses = [];
      const timestamps = new Map<string, string>();
      let bytes = 0;
      const one = onlyActor ? read(onlyActor) : undefined;
      const inputs = onlyActor ? (one?.workspace === workspace && current(one) ? [one] : []) : candidates(workspace, after).slice(0, 30);
      for (const row of inputs) {
        const permitted = () => current(row);
        const collect = async () => {
          const previous = await actors.get(row.actor).catch(error => {
            // A user can delete a saved session. Nothing from it can be exported.
            if (["NOT_FOUND", "ACTOR_NOT_FOUND"].includes(String(error?.code))) return undefined;
            throw error;
          });
          if (!previous) return [];
          const before = previous.actor;
          if (!snapshot(before, row, now, idle)) return [];
          const projection = projections.get(row.harness)!();
          let cursor = after.get(row.actor) ?? 0;
          let head: string | undefined;
          let upper: number | undefined;
          for (let j = 0; j < 100; j++) {
            if (!permitted()) return [];
            const page = await actors.entries({ actor_id: row.actor, after_seq: cursor, limit: 16, ...(head ? { head_entry_id: head } : {}) });
            if (page.actor_id !== row.actor || page.cp_seq !== before.latest_cp_seq) return [];
            head ??= page.head_entry_id ?? undefined;
            upper ??= page.actor_last_entry_seq;
            for (const entry of page.entries) {
              if (entry.actor_id !== row.actor || entry.entry_seq <= cursor || entry.entry_seq > upper) throw new Error("Invalid source entry sequence");
              projection.push(entry);
              cursor = entry.entry_seq;
            }
            if (!page.entries.length || cursor >= upper) break;
          }
          if (!permitted()) return [];
          const { actor: refreshed } = await actors.get(row.actor);
          if (!snapshot(refreshed, row, now, idle) || before.latest_cp_seq !== refreshed.latest_cp_seq ||
              before.last_channel_seq !== refreshed.last_channel_seq || before.updated_at_ms !== refreshed.updated_at_ms) return [];
          const result = projection.complete();
          for (const turn of result) for (const entry of turn.entries) {
            timestamps.set(JSON.stringify([row.actor, entry.entry_id, entry.entry_seq]), new Date(entry.created_at_ms).toISOString());
          }
          return result;
        };
        const item = await readSessionEvidence({ actor: row.actor, harness: row.harness, scope }, after.get(row.actor) ?? 0, permitted, collect);
        if (!item) continue;
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > 1500000) break;
        responses.push(item);
        used.add(row);
        if (responses.length === 10) break;
      }
      return adaptSessionEvidence(scope, responses.filter(response => [...used].some(row => row.actor === response.actor_id && current(row))),
        (actor, entry, seq) => {
          const time = timestamps.get(JSON.stringify([actor, entry, seq]));
          if (!time) throw new Error("Evidence has no verified provenance");
          return time;
        });
    },
    current,
  };
}
