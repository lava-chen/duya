import { describe, expect, it } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle } from "../../agent-session.js";
import { codingPresentation } from "@duya/agent-coding/presentation";
import { SessionHub } from "./session-hub.js";

function makeFakeClient() {
  const opened: string[] = [];
  const closed: string[] = [];
  const stores = new Map<string, SessionStore>();

  const getStore = (actorId: string) => {
    let s = stores.get(actorId);
    if (!s) {
      s = new SessionStore(actorId, "duya.coding/v1", "PARKED", ["duya.conversation/v1"], codingPresentation);
      stores.set(actorId, s);
    }
    return s;
  };

  const client = {
    async listSessionSummaries() {
      return [];
    },
    async createSession() {
      return { actor_id: "act_created", status: "CREATED" as const, cp_seq: 0 };
    },
    async openSession(actorId: string): Promise<OpenSessionHandle> {
      opened.push(actorId);
      const store = getStore(actorId);
      return {
        actorId,
        protocol: "duya.coding/v1",
        traits: ["duya.conversation/v1"],
        store,
        async send() {
          return { seq: 1, actor_woken: true };
        },
        async steer() {
          return { seq: 2, actor_woken: false };
        },
        async cancel() {
          return { status: "ACTIVE" as const, cancel_gen: 1 };
        },
        async approveTrap() {
          return { trap_status: "APPROVED" as const };
        },
        async denyTrap() {
          return { trap_status: "DENIED" as const };
        },
        async fork() {
          return { actor_id: `${actorId}_fork`, status: "CREATED" as const, cp_seq: 1 };
        },
        async resync() {},
        async syncEntries() {},
        async syncTraps() {},
        async close() {
          closed.push(actorId);
        },
      };
    },
  } as unknown as DuyaSessionClient;

  return { client, opened, closed, getStore };
}

describe("SessionHub", () => {
  it("reuses open handles across session switches and evicts only LRU idle handles", async () => {
    const fake = makeFakeClient();
    const hub = new SessionHub({ client: fake.client, maxIdleHandles: 1 });

    // Open s1 (running) and s2 (pinned), plus s3 and s4 (idle).
    await hub.openOrFocus("s1");
    fake.getStore("s1").dispatch({
      type: "delta",
      push: { frame: "push", kind: "delta", actor_id: "s1", call_id: "c1", chunk_index: 0, data: { type: "text_delta", text: "hi" } },
    });
    await hub.openOrFocus("s2");
    hub.pin("s2");

    await hub.openOrFocus("s3");
    await new Promise((r) => setTimeout(r, 5));
    await hub.openOrFocus("s4");
    await new Promise((r) => setTimeout(r, 5));
    // Focusing back to s1 leaves s3 and s4 idle; maxIdleHandles=1 keeps s4 and evicts s3.
    await hub.openOrFocus("s1");

    expect(fake.closed).toEqual(["s3"]);
    expect(hub.listOpenActorIds().sort()).toEqual(["s1", "s2", "s4"]);

    // Switching back to s2 reuses its handle without calling openSession again.
    await hub.openOrFocus("s2");
    expect(fake.opened).toEqual(["s1", "s2", "s3", "s4"]);

    await hub.dispose();
    expect(fake.closed).toEqual(["s3", "s1", "s2", "s4"]);
  });
});
