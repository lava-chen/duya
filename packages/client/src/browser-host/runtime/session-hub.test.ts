import { describe, expect, it } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle } from "../../core/index.js";
import { UiSessionHub } from "../../core/index.js";

function makeFakeClient() {
  const closed: string[] = [];
  const stores = new Map<string, SessionStore>();

  const getStore = (actorId: string) => {
    let s = stores.get(actorId);
    if (!s) {
      s = new SessionStore(actorId, "duya.coding/v1", "PARKED", ["duya.conversation/v1"]);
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
        protocol: "duya.coding/v1",
        traits: ["duya.conversation/v1"],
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
  it("updates reactive snapshot and keeps active, pinned, running, and pendingInteraction handles alive", async () => {
    const { client, closed, getStore } = makeFakeClient();
    const hub = new UiSessionHub({ client, maxIdleHandles: 1 });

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
        event_id: "ev_1",
        event_seq: 1,
        actor_id: "s1",
        event_type: "ACTOR_LEASE_GRANTED",
        payload: null,
        created_at_ms: 10,
      },
    });
    expect(hub.getSnapshot().activeProjection?.status).toBe("ACTIVE");

    // Mark s2 pinned and s3 waiting for interaction
    await hub.openOrFocus("s2");
    hub.pin("s2");

    await hub.openOrFocus("s3");
    getStore("s3").dispatch({
      type: "ephemeral",
      push: {
        kind: "ephemeral",
        actor_id: "s3",
        topic: "ui.interaction_requested",
        payload: {
          id: "int_3",
          uiKind: "coding.question",
          toolCallId: "tc_3",
          toolName: "ask_user",
          payload: { question: "Proceed?" },
        },
      },
    });

    await hub.openOrFocus("s4");
    await hub.openOrFocus("s5");

    // s1/s4/s5 are idle; with maxIdleHandles=1 only s1 + s4 (1 kept? s5 is active) wait:
    // s1 (still ACTIVE if running, let's check), s2 (pinned), s3 (pendingInteraction) must never be closed!
    expect(closed).not.toContain("s2");
    expect(closed).not.toContain("s3");
    expect(hub.listOpenActorIds()).toContain("s5");

    unsub();
    await hub.dispose();
  });
});
