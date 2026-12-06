import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DeterministicExtractor } from "@duya/agent-dreaming/extract";
import { runKey, snapshotFor } from "@duya/agent-dreaming/kernel-contract";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { dreamingGrant, isTerminalCommit, isolatedSpec, persistSnapshot, runDreaming, type DreamingClient } from "./dispatch.js";

const input = JSON.parse(readFileSync(new URL("../../../../../agents/dreaming/fixtures/pitfall.json", import.meta.url), "utf8"));

it("passes bundled JS to an isolated executable, not an unmounted script path", () => {
  expect(isolatedSpec("void 0")).toMatchObject({ type: "isolated_command", args: ["--input-type=module", "--eval", "void 0"] });
  expect(() => isolatedSpec("x".repeat(100 * 1024))).toThrow(/argv/);
  expect(dreamingGrant()).toMatchObject({ resource_pattern: "/fs", actions: ["read"],
    constraints: { path_prefixes: ["/dream-input/snapshot.json"] } });
});

it("fails closed on a PREPARING intent that cannot be reconciled; never spawns again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dmb-preparing-"));
  const db = join(dir, "memory.sqlite"), socket = join(dir, "k.sock");
  const store = new MemoryStore(db, input.project_id);
  try {
    const snapshot = snapshotFor(store.plan(input, new DeterministicExtractor().version));
    const key = runKey(snapshot);
    store.reserveRun(key, socket, 2_147_483_647);
    const mount = persistSnapshot(db, key, snapshot);
    expect(JSON.parse(readFileSync(join(mount, "snapshot.json"), "utf8"))).toEqual(snapshot);
    let polls = 0;
    const client = {
      close() {}, actors: { async list() { polls++; return { actors: [] }; }, spawn: () => { throw new Error("unexpected spawn"); } },
    } as unknown as DreamingClient & { close(): void };
    await expect(runDreaming(store, input, async () => client, { db, socket, bundle: "void 0" })).rejects.toThrow(/NEEDS_INVESTIGATION/);
    expect(polls).toBe(1);
    expect(store.lookupRun(key)?.status).toBe("NEEDS_INVESTIGATION");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});


it("trusts only the last terminal commit event of this actor, not an older or killed event", () => {
  const actor = { actor_id: "test", last_journal_seq: 9 };
  const completion = { actor_id: "test", seq: 9, epoch: 2, event_type: "ACTOR_TERMINATED",
    correlation_id: null, causation_ref: null, created_at_ms: 0, payload: { reason: "terminal_commit" } };
  expect(isTerminalCommit(actor, completion)).toBe(true);
  expect(isTerminalCommit(actor, { ...completion, seq: 8 })).toBe(false);
  expect(isTerminalCommit(actor, { ...completion, actor_id: "another" })).toBe(false);
  expect(isTerminalCommit(actor, { ...completion, payload: { reason: "killed" } })).toBe(false);
});
