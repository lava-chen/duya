import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle, type SessionSummary } from "@duya/client";
import { HostModelRegistryService } from "@duya/client/host";
import { ARTIFACTS_TRAIT_ID, CONVERSATION_TRAIT_ID, INTERACTION_TRAIT_ID } from "@duya/harness/protocol";
import { buildSessionGrants } from "../../../grants.js";
import { TuiController } from "./controller.js";
import { SessionShell } from "./session-shell.js";

const TEST_PROTOCOL_ID = "duya.test-session/v1";
const TEST_TRAITS = [CONVERSATION_TRAIT_ID, ARTIFACTS_TRAIT_ID, INTERACTION_TRAIT_ID] as const;

function makeFakeSessionClient() {
  const calls: string[] = [];
  const stores = new Map<string, SessionStore>();
  const summaries: SessionSummary[] = [
    {
      actorId: "actor_main",
      protocol: TEST_PROTOCOL_ID,
      traits: [...TEST_TRAITS],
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
      s = new SessionStore(id, TEST_PROTOCOL_ID, "ACTIVE", [...TEST_TRAITS]);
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
        protocol: TEST_PROTOCOL_ID,
        traits: [...TEST_TRAITS],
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
        protocol: TEST_PROTOCOL_ID,
        traits: [...TEST_TRAITS],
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
            protocol: TEST_PROTOCOL_ID,
            traits: [...TEST_TRAITS],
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

  return { client, calls, summaries, getStore };
}

describe("TuiController", () => {
  it("discovers the active harness commands, completes aliases, and sends structured messages", async () => {
    const fake = makeFakeSessionClient();
    const controller = new TuiController({ sessions: fake.client, harnessName: "custom-harness", cwd: "/tmp/ws", grants: [] });
    await controller.init();
    const store = controller.getActiveSession()!.store;
    const publish = (seq: number, commands: unknown[]) => store.dispatch({ type: "entries_synced", reply: {
      cp_seq: seq, head_entry_id: `commands_${seq}`, actor_last_entry_seq: seq,
      entries: [{ actor_id: "actor_main", entry_id: `commands_${seq}`, parent_id: null, entry_seq: seq,
        kind: "common.commands", data: { kind: "common.commands", commands }, created_at_ms: seq }],
    } } as Parameters<typeof store.dispatch>[0]);
    publish(1, [
      { name: "summarize", aliases: ["sum"], description: "Custom summary", argument: "<topic>", required: true },
      { name: "quit", description: "Must not shadow UI" },
    ]);
    controller.insertText("/sum");
    expect(controller.getSlashMenu()?.items.map((c) => c.id)).toEqual(["summarize"]);
    await controller.chooseSlashCommand("summarize");
    expect(controller.getUiState().input).toBe("/summarize ");
    await controller.handleInputLine("/sum topic");
    expect(fake.calls).toContain('send:actor_main:{"kind":"agent_command","command":"summarize","argument":"topic"}');
    await controller.handleInputLine("/summarize");
    expect(controller.getUiState().notice).toBe("Usage: /summarize <topic>");
    await controller.handleInputLine("/new");
    await controller.handleInputLine("/sum topic");
    expect(controller.getUiState().notice).toContain("Unknown command");
    await controller.handleInputLine("/switch actor_main");
    await controller.handleInputLine("/sum again");
    expect(fake.calls).toContain('send:actor_main:{"kind":"agent_command","command":"summarize","argument":"again"}');
    publish(2, []);
    await controller.handleInputLine("/sum topic");
    expect(controller.getUiState().notice).toContain("Unknown command");
    await controller.dispose();
  });

  it("filters slash commands, fills arguments, and only sends plain messages to the actor", async () => {
    const fake = makeFakeSessionClient();
    const controller = new TuiController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: buildSessionGrants(),
    });
    await controller.init();

    controller.insertText("/");
    expect(controller.getSlashMenu()?.items[0]?.id).toBe("settings");
    await controller.handleKey({ name: "return" });
    expect(controller.getSlashMenu()?.path).toEqual(["settings"]);
    expect(controller.getSlashMenu()?.items[0]?.id).toBe("theme");
    await controller.handleKey({ name: "escape" });
    expect(controller.getSlashMenu()?.path).toEqual([]);
    await controller.handleKey({ name: "return" });
    await controller.handleKey({ name: "return" });
    expect(controller.getSlashMenu()?.path).toEqual(["settings", "theme"]);
    expect(controller.getSlashMenu()?.items.map((item) => item.id)).toEqual(["dark", "light"]);
    await controller.handleKey({ name: "down" });
    await controller.handleKey({ name: "return" });
    expect(controller.getUiState().theme).toBe("light");

    controller.insertText("/");
    await controller.handleKey({ name: "down" });
    expect(controller.getSlashMenu()?.selected).toBe(1);
    await controller.handleKey({ name: "escape" });
    expect(controller.getSlashMenu()).toBeUndefined();
    expect(controller.getUiState().input).toBe("/");

    controller.insertText("switch actor_main");
    await controller.handleKey({ name: "return" });
    expect(controller.getUiState().notice).toBe("Switched to actor_main");
    expect(fake.calls.some((call) => call.startsWith("send:"))).toBe(false);

    controller.insertText("/unknown");
    expect(controller.getSlashMenu()?.items).toEqual([]);
    await controller.handleKey({ name: "return" });
    expect(fake.calls.some((call) => call.startsWith("send:") && call.includes("/unknown"))).toBe(false);
    expect(controller.getUiState().notice).toContain("Unknown command");
    await controller.dispose();
  });

  it("fills the fullscreen viewport and puts the slash choices above the input", async () => {
    const fake = makeFakeSessionClient();
    const controller = new TuiController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: buildSessionGrants(),
    });
    await controller.init();
    fake.getStore("actor_main").dispatch({
      type: "entries_synced",
      reply: {
        actor_id: "actor_main", cp_seq: 20, head_entry_id: "e20", base_entry_id: null, actor_last_entry_seq: 20,
        entries: Array.from({ length: 20 }, (_, index) => ({
          actor_id: "actor_main", entry_id: `e${index + 1}`, entry_seq: index + 1, parent_id: null,
          kind: "conversation.user_msg",
          data: { kind: "conversation.user_msg", content: [{ type: "text", text: `message-${index + 1}` }] },
          created_at_ms: index,
        })),
      },
    });
    const shell = new SessionShell(controller);
    const transcript = () => shell.render(80, 16, true, true).lines.flatMap((line) => line.spans.map((span) => span.text));
    expect(transcript()).toContain(" message-20 ");
    await controller.handleKey({ name: "pageup" });
    expect(transcript()).toContain(" message-15 ");
    expect(transcript()).not.toContain(" message-20 ");
    await controller.handleKey({ name: "pagedown" });
    expect(transcript()).toContain(" message-20 ");
    controller.insertText("/se");
    const { lines, history } = shell.render(80, 16, true, true);
    expect(lines).toHaveLength(16);
    expect(lines[0].spans.some((span) => span.text.includes("actor_main"))).toBe(true);
    expect(lines[15].spans.some((span) => span.text.includes("Esc Close"))).toBe(true);
    expect(lines[14].spans.map((span) => span.text).join("")).toContain("/se");
    expect(lines.find((line) => line.hit?.data === "sessions")?.hit).toMatchObject({ id: "slash" });
    expect(history).toEqual([]);
    expect(new SessionShell(controller).render(80, 16, true, false).history.length).toBeGreaterThan(0);
    await controller.dispose();
  });

  it("handles send vs steer, cancel on Esc, trap y/n, session picker, and /fork", async () => {
    const fake = makeFakeSessionClient();
    const controller = new TuiController({
      sessions: fake.client,
      harnessName: "test-harness",
      cwd: "/tmp/ws",
      grants: buildSessionGrants(),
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

    // 7. /model all opens full preloaded catalog, filters, and selects a model
    await controller.handleInputLine("/model all anthropic:");
    expect(controller.getUiState().view).toBe("models");
    expect(controller.getUiState().modelScope).toBe("all");
    expect(controller.getModels().length).toBeGreaterThan(5);
    expect(controller.render(80, 24)).toContain("Models (");
    await controller.handleKey({ name: "down" });
    await controller.handleKey({ name: "return" });
    expect(controller.getUiState().view).toBe("session");
    expect(controller.getModels().some((model) => `${model.providerId}:${model.modelId}` === controller.getUiState().activeModel)).toBe(true);

    await controller.dispose();
  });

  it("handles /login, /register, and /logout end-to-end in TUI", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-reg-"));
    try {
      const fake = makeFakeSessionClient();
      const registry = new HostModelRegistryService({ dataDir: tempDir });
      const controller = new TuiController({
        sessions: fake.client,
        harnessName: "test-harness",
        cwd: "/tmp/ws",
        grants: buildSessionGrants(),
        registry,
      });
      await controller.init("actor_main");

      // /model defaults to ready providers (empty before /login)
      await controller.handleInputLine("/model");
      expect(controller.getUiState().view).toBe("models");
      expect(controller.getUiState().modelScope).toBe("ready");
      expect(controller.getModels()).toHaveLength(0);
      expect(controller.render(80, 24)).toContain("[ready]");

      // Pressing 'f' toggles to 'all'
      await controller.handleKey({ sequence: "f" });
      expect(controller.getUiState().modelScope).toBe("all");
      expect(controller.getModels().length).toBeGreaterThan(1000);
      await controller.handleKey({ name: "escape" });

      // /login without args opens interactive Providers view
      await controller.handleInputLine("/login");
      expect(controller.getUiState().view).toBe("providers");
      expect(controller.getProviders().length).toBeGreaterThanOrEqual(40);
      expect(controller.render(80, 24)).toContain("Providers & Auth");

      // API key login -> /model ready now shows only anthropic models
      await controller.handleInputLine("/login anthropic sk-ant-test-key");
      expect(await registry.listAccounts()).toHaveLength(1);
      await controller.handleInputLine("/model");
      expect(controller.getUiState().modelScope).toBe("ready");
      expect(controller.getModels().length).toBeGreaterThan(5);
      expect(controller.getModels().every((m) => m.providerId === "anthropic")).toBe(true);

      await controller.handleInputLine("/register anthropic:claude-sonnet-4-5-20250929 my-claude");
      expect(controller.getUiState().view).toBe("session");
      expect(controller.getUiState().activeModel).toBe("anthropic:claude-sonnet-4-5-20250929");
      expect(registry.listRegisteredProfiles().map((p) => p.id)).toContain("my-claude");

      // /logout clears stored credential and ready model list
      await controller.handleInputLine("/logout anthropic");
      expect(await registry.listAccounts()).toHaveLength(0);
      await controller.handleInputLine("/model");
      expect(controller.getModels()).toHaveLength(0);

      await controller.dispose();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips FAILED and TERMINATED sessions on init and starts a new session when sending on a terminal actor", async () => {
    const fake = makeFakeSessionClient();
    fake.summaries.splice(0, fake.summaries.length, {
      actorId: "actor_failed",
      protocol: TEST_PROTOCOL_ID,
      traits: [...TEST_TRAITS],
      status: "FAILED",
      title: null,
      workspace: "/tmp/ws",
      cpSeq: 1,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: 100,
      updatedAtMs: 200,
    });
    fake.getStore("actor_failed").dispatch({
      type: "journal_event",
      event: {
        actor_id: "actor_failed",
        seq: 1,
        epoch: 1,
        event_type: "ACTOR_FAILED",
        correlation_id: null,
        causation_ref: null,
        payload: {},
        created_at_ms: 200,
      },
    });

    const controller = new TuiController({
      sessions: fake.client,
      harnessName: "test-harness",
      cwd: "/tmp/ws",
      grants: buildSessionGrants(),
    });

    // When only FAILED/TERMINATED sessions exist, init creates a fresh ready session
    await controller.init();
    const initialActor = controller.getActiveProjection().actorId;
    expect(initialActor).not.toBe("actor_failed");

    // If user switches to the old FAILED session and sends a prompt, TUI continues in a new session
    await controller.switchSession("actor_failed");
    expect(controller.getActiveProjection().status).toBe("FAILED");
    await controller.handleInputLine("continue please");
    const continuedActor = controller.getActiveProjection().actorId;
    expect(continuedActor).not.toBe("actor_failed");
    expect(fake.calls).toContain(
      `send:${continuedActor}:{"kind":"user_msg","content":[{"type":"text","text":"continue please"}]}`,
    );
    expect(controller.getUiState().notice).toContain("Previous session failed; continued in");

    await controller.dispose();
  });
});
