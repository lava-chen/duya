import { describe, expect, it } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle, type SessionSummary } from "@duya/client";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "@duya/harness/agents/coding/protocol";
import { buildCodingGrants } from "../grants.js";
import { TuiController } from "./controller.js";

function makeFakeSessionClient() {
  const calls: string[] = [];
  const stores = new Map<string, SessionStore>();
  const summaries: SessionSummary[] = [
    {
      actorId: "actor_main",
      protocol: CODING_PROTOCOL_ID,
      traits: [...CODING_TRAITS],
      status: "PARKED",
      title: null,
      workspace: "/tmp/ws",
      cpSeq: 1,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: 100,
      updatedAtMs: 200,
    },
  ];

  const getStore = (id: string) => {
    let s = stores.get(id);
    if (!s) {
      s = new SessionStore(id, CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
      stores.set(id, s);
    }
    return s;
  };

  const client = {
    async listSessionSummaries() {
      return [...summaries];
    },
    async createSession() {
      const id = `actor_new_${summaries.length + 1}`;
      summaries.unshift({
        actorId: id,
        protocol: CODING_PROTOCOL_ID,
        traits: [...CODING_TRAITS],
        status: "CREATED",
        title: null,
        workspace: "/tmp/ws",
        cpSeq: 0,
        parentActorId: null,
        forkedFromActorId: null,
        createdAtMs: 300,
        updatedAtMs: 300,
      });
      return { actor_id: id, status: "CREATED" as const, cp_seq: 0 };
    },
    async openSession(actorId: string): Promise<OpenSessionHandle> {
      const store = getStore(actorId);
      return {
        actorId,
        protocol: CODING_PROTOCOL_ID,
        traits: [...CODING_TRAITS],
        store,
        async send(payload) {
          calls.push(`send:${actorId}:${JSON.stringify(payload)}`);
          return { seq: 1, actor_woken: true };
        },
        async steer(payload) {
          calls.push(`steer:${actorId}:${JSON.stringify(payload)}`);
          return { seq: 2, actor_woken: false };
        },
        async cancel(reason) {
          calls.push(`cancel:${actorId}:${reason}`);
          return { status: "ACTIVE" as const, cancel_gen: 1 };
        },
        async approveTrap(trapId) {
          calls.push(`approve:${trapId}`);
          return { trap_status: "APPROVED" as const };
        },
        async denyTrap(trapId) {
          calls.push(`deny:${trapId}`);
          return { trap_status: "DENIED" as const };
        },
        async fork(opts) {
          const forkId = `${actorId}_fork`;
          summaries.unshift({
            actorId: forkId,
            protocol: CODING_PROTOCOL_ID,
            traits: [...CODING_TRAITS],
            status: "CREATED",
            title: null,
            workspace: "/tmp/ws",
            cpSeq: opts?.atCpSeq ?? 1,
            parentActorId: null,
            forkedFromActorId: actorId,
            createdAtMs: 400,
            updatedAtMs: 400,
          });
          calls.push(`fork:${actorId}:${opts?.atCpSeq ?? "head"}`);
          return { actor_id: forkId, status: "CREATED" as const, cp_seq: 1 };
        },
        async resync() {},
        async syncEntries() {},
        async syncTraps() {},
        async close() {
          calls.push(`close:${actorId}`);
        },
      };
    },
  } as unknown as DuyaSessionClient;

  return { client, calls, getStore };
}

describe("TuiController", () => {
  it("handles send vs steer, cancel on Esc, trap y/n, session picker, and /fork", async () => {
    const fake = makeFakeSessionClient();
    const controller = new TuiController({
      sessions: fake.client,
      harnessName: "duya-coding",
      cwd: "/tmp/ws",
      grants: buildCodingGrants(),
      theme: "dark",
    });

    await controller.init();
    expect(controller.getActiveProjection().actorId).toBe("actor_main");

    // 1. Idle -> send
    await controller.handleInputLine("hello");
    expect(fake.calls).toContain(
      'send:actor_main:{"kind":"user_msg","content":[{"type":"text","text":"hello"}]}',
    );

    // 2. Running -> steer + Esc cancel
    const store = fake.getStore("actor_main");
    store.dispatch({
      type: "journal_event",
      event: {
        actor_id: "actor_main",
        seq: 1,
        epoch: 1,
        event_type: "MSG_ADMITTED",
        correlation_id: null,
        causation_ref: null,
        payload: {},
        created_at_ms: 100,
      },
    });
    await controller.handleInputLine("hurry up");
    expect(fake.calls).toContain(
      'steer:actor_main:{"kind":"steer","content":[{"type":"text","text":"hurry up"}]}',
    );
    await controller.handleKey({ name: "escape" });
    expect(fake.calls).toContain("cancel:actor_main:user_cancelled");

    // 3. Pending trap -> 'y' approves when input empty
    store.dispatch({
      type: "traps_synced",
      traps: [
        {
          trap_id: "tr_1",
          actor_id: "actor_main",
          epoch: 1,
          effect_key: "k",
          request_hash: "h",
          kind: "capability",
          resource: "/process",
          action: "run",
          prompt: {},
          status: "OPEN",
          decision: null,
          resolved_by: null,
          created_at_ms: 100,
          resolved_at_ms: null,
          consumed_at_ms: null,
        },
      ],
    });
    await controller.handleKey({ sequence: "y" });
    expect(fake.calls).toContain("approve:tr_1");

    // 4. /fork switches to child session
    await controller.handleInputLine("/fork");
    expect(fake.calls).toContain("fork:actor_main:head");
    expect(controller.getActiveProjection().actorId).toBe("actor_main_fork");

    // 5. /sessions opens overlay and Enter switches back
    await controller.handleInputLine("/sessions");
    expect(controller.getUiState().view).toBe("sessions");
    await controller.handleKey({ name: "down" });
    await controller.handleKey({ name: "return" });
    expect(controller.getActiveProjection().actorId).toBe("actor_main");

    // 6. /settings and /theme toggle dark <-> light
    await controller.handleInputLine("/settings");
    expect(controller.getUiState().view).toBe("settings");
    expect(controller.getUiState().theme).toBe("dark");
    await controller.handleKey({ sequence: "t" });
    expect(controller.getUiState().theme).toBe("light");
    await controller.handleKey({ name: "escape" });
    expect(controller.getUiState().view).toBe("session");

    await controller.dispose();
  });
});
