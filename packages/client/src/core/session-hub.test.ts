import { describe, expect, it } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle } from "./index.js";
import { UiSessionHub } from "./index.js";

function makeFakeClient() {
  const closed: string[] = [];
  const stores = new Map<string, SessionStore>();

  const getStore = (actorId: string) => {
    let s = stores.get(actorId);
    if (!s) {
      s = new SessionStore(actorId, "mock.session/v1", "PARKED", ["mock.sample/v1"]);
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
      const store = getStore(actorId);
      return {
        actorId,
        protocol: "mock.session/v1",
        traits: ["mock.sample/v1"],
        store,
        async send() {
          return { seq: 1, actor_woken: true };
        },
        async steer() {
          return { seq: 2, actor_woken: false };
        },
        async respondInteraction() {
          return { seq: 3, actor_woken: true };
        },
        async cancel() {
          return { status: "ACTIVE" as const, cancel_gen: 1 };
        },
        async kill() {
          return { status: "TERMINATED" as const, cancel_gen: 1 };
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

  return { client, closed, getStore };
}

describe("UiSessionHub", () => {
  it("updates reactive snapshot and keeps active, pinned, and plugin-retained handles alive", async () => {
    const { client, closed, getStore } = makeFakeClient();
    const hub = new UiSessionHub({ client, maxIdleHandles: 1, keepAlive: state => state.actorId === "s3" });

    let notifications = 0;
    const unsub = hub.subscribe(() => {
      notifications += 1;
    });

    await hub.openOrFocus("s1");
    expect(hub.getSnapshot().activeActorId).toBe("s1");
    expect(notifications).toBeGreaterThan(0);

    getStore("s1").dispatch({
      type: "journal_event",
      event: {
        seq: 1,
        epoch: 1,
        actor_id: "s1",
        event_type: "ACTOR_LEASE_GRANTED",
        correlation_id: null,
        causation_ref: null,
        payload: null,
        created_at_ms: 10,
      },
    });
    expect(hub.getSnapshot().activeProjection?.lastJournalSeq).toBe(1);

    // Mark s2 pinned and s3 waiting for interaction
    await hub.openOrFocus("s2");
    hub.pin("s2");

    await hub.openOrFocus("s3");
    await hub.openOrFocus("s4");
    await hub.openOrFocus("s5");

    expect(closed).not.toContain("s2");
    expect(closed).not.toContain("s3");
    expect(hub.listOpenActorIds()).toContain("s5");

    unsub();
    await hub.dispose();
  });
});
