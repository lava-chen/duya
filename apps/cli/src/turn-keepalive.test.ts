import { expect, it, vi } from "vitest";
import { SessionStore, UiSessionHub } from "@duya/client";
import { codingPresentation } from "@duya/agent-coding/presentation";

it("keeps a parked parent open in the background while its turn waits for actors", async () => {
  const stores = new Map<string, SessionStore>();
  const close = vi.fn(async () => {});
  const client = {
    listSessionSummaries: async () => [], createSession: async () => ({}),
    openSession: async (id: string) => {
      const store = new SessionStore(id, "duya.coding/v1", "PARKED", [], codingPresentation);
      stores.set(id, store);
      return { actorId: id, store, close };
    },
  };
  const hub = new UiSessionHub({ client: client as never, maxIdleHandles: 0, keepAlive: codingPresentation.keepAlive });
  await hub.openOrFocus("parent");
  stores.get("parent")!.dispatch({ type: "entries_synced", reply: {
    actor_id: "parent", cp_seq: 1, head_entry_id: "turn", base_entry_id: null, actor_last_entry_seq: 1,
    entries: [{ actor_id: "parent", entry_id: "turn", entry_seq: 1, parent_id: null, created_at_ms: 0,
      kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "t1", status: "waiting_for_actors" } }],
  } });
  await hub.openOrFocus("other");
  expect(hub.listOpenActorIds()).toContain("parent");
  expect(close).not.toHaveBeenCalled();
  await hub.dispose();
});
