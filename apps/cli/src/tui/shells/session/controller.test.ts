import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStore, type DuyaSessionClient, type OpenSessionHandle } from "../../../agent-session.js";
import { createLocalWorkspaceBinding, type SessionSummary } from "@duya/client";
import { HostModelRegistryService } from "@duya/client/host";
import { AGENT_COMMAND_RESULT_ENTRY, CODING_MODEL_PROFILE_ENTRY, ARTIFACTS_TRAIT_ID, CONVERSATION_TRAIT_ID, INTERACTION_TRAIT_ID } from "../../../../../../agents/coding/src/protocol.js";
import { codingPresentation } from "@duya/agent-coding/presentation";
import { createCodingTuiExtension } from "@duya/agent-coding/tui-extension";
import { activateTui } from "../../runtime/activation.js";
import { TuiController, type TuiControllerOptions } from "./controller.js";
import { InputParser } from "../../engine/terminal/input-parser.js";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { SessionShell } from "./session-shell.js";

const TEST_PROTOCOL_ID = "duya.test-session/v1";
const TEST_TRAITS = [CONVERSATION_TRAIT_ID, ARTIFACTS_TRAIT_ID, INTERACTION_TRAIT_ID] as const;

const { registry: agentExtensions } = activateTui({
  extraExtensions: [createCodingTuiExtension()], capabilities: { images: null, hyperlinks: false },
});
function createController(options: TuiControllerOptions) {
  return new TuiController({
    resolveComposerInput: () => agentExtensions.resolveComposerInput("duya.coding/v1"),
    resolveSessionCapability: (_, id) => agentExtensions.resolveSessionCapability("duya.coding/v1", id),
    ...options,
  });
}

function makeFakeSessionClient(processJobs?: OpenSessionHandle["processJobs"]) {
  const calls: string[] = [];
  const stores = new Map<string, SessionStore>();
  const created: Parameters<DuyaSessionClient["createSession"]>[0][] = [];
  const environments = new Map<string, NonNullable<OpenSessionHandle["environment"]>>();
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
      s = new SessionStore(id, TEST_PROTOCOL_ID, summaries.find(summary => summary.actorId === id)?.status ?? "ACTIVE", [...TEST_TRAITS], codingPresentation);
      stores.set(id, s);
    }
    return s;
  };

  const client = {
    async listSessionSummaries() {
      return [...summaries];
    },
    async createSession(input: Parameters<DuyaSessionClient["createSession"]>[0]) {
      const id = `actor_new_${summaries.length + 1}`;
      created.push(input);
      if (input.environment) environments.set(id, input.environment);
      summaries.unshift({
        actorId: id,
        harnessName: input.harnessSpec.type === "template" ? input.harnessSpec.name : undefined,
        protocol: input.protocol ?? TEST_PROTOCOL_ID,
        traits: input.traits ?? [...TEST_TRAITS],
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
        get environment() { return environments.get(actorId) ?? null; },
        store,
        ...(processJobs ? { processJobs } : {}),
        async send(payload) {
          calls.push(`send:${actorId}:${JSON.stringify(payload)}`);
          return { seq: 1, actor_woken: true };
        },
        async steer(payload) {
          calls.push(`steer:${actorId}:${JSON.stringify(payload)}`);
          return { seq: 2, actor_woken: false };
        },
        async respondInteraction(id, value, cancelled) {
          calls.push(`answer:${actorId}:${id}:${JSON.stringify(value)}:${Boolean(cancelled)}`);
          return { seq: 3, actor_woken: true };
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

  return { client, calls, summaries, getStore, created, environments };
}

function bashJob(
  entrySeq: number,
  jobId: string,
  status: string,
  detached = false,
  actorId = "actor_main",
): StateEntryRecord {
  return {
    actor_id: actorId,
    entry_id: `e_bash_${entrySeq}`,
    parent_id: null,
    entry_seq: entrySeq,
    kind: "coding.inbox.item",
    data: { source: "bash", id: `bash:${jobId}`, jobId, status, detached },
    created_at_ms: entrySeq,
  };
}

function syncJobEntries(store: SessionStore, entries: StateEntryRecord[]): void {
  const last = entries.at(-1)!;
  store.dispatch({
    type: "entries_synced",
    reply: {
      cp_seq: last.entry_seq,
      head_entry_id: last.entry_id,
      actor_last_entry_seq: last.entry_seq,
      entries,
    },
  });
}

describe("TuiController", () => {
  it("opens an empty installation without spawning an Actor", async () => {
    const fake = makeFakeSessionClient();
    fake.summaries.length = 0;
    const controller = new TuiController({ sessions: fake.client, harnessName: "", cwd: "/tmp/ws", grants: [] });
    await controller.init();
    try {
      expect(fake.created).toEqual([]);
      expect(controller.getActiveSession()).toBeNull();
      expect(controller.render(80, 20)).toContain("duya plugin install-local");
    } finally {
      await controller.dispose();
    }
  });

  it("lists apps by provider and routes per-account access changes to Coding", async () => {
    const fake = makeFakeSessionClient();
    const account = "duya-connection-" + "a".repeat(24);
    const controller = createController({ sessions: fake.client, harnessName: "coding", cwd: "/tmp/ws", grants: [],
      listComposerResources: async () => [{ resource: "/ext/mcp/" + account + "/tools/get_me/" + "b".repeat(64),
        description: "[App: GitHub] Current user" }] });
    try {
      await controller.init();
      await controller.handleInputLine("/apps");
      expect(controller.getUiState().notice).toContain("GitHub · aaaaaa");
      await controller.handleInputLine("/apps github off");
      expect(fake.calls).toContain("send:actor_main:" + JSON.stringify({ kind: "coding_set_mcp_access", server: account, enabled: false }));
    } finally { await controller.dispose(); }
  });

  it("creates a blank session on a single Enter and preserves the active workspace and isolation", async () => {
    const fake = makeFakeSessionClient();
    const inherited = createLocalWorkspaceBinding("/tmp/current", "read_only", ["/tmp/reference"]);
    inherited.workspace.roots[1]!.mode = "read_only";
    fake.environments.set("actor_main", inherited);
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/launch", grants: [],
    });
    await controller.init("actor_main");
    try {
      controller.insertText("/new");
      await controller.handleKey({ name: "return" });
      expect(controller.getActiveSession()?.actorId).not.toBe("actor_main");
      expect(controller.getUiState()).toMatchObject({ view: "session", input: "" });
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0]?.environment).toEqual(inherited);
      expect(fake.calls.some((call) => /^(send|cancel):/.test(call))).toBe(false);

      await controller.handleInputLine("/new not-a-profile");
      expect(controller.getUiState().notice).toContain("Expected a security profile");
      expect(fake.created).toHaveLength(1);
      await controller.handleInputLine("/new strict");
      expect(fake.created[1]?.environment).toEqual({ ...inherited, profile: "strict" });
      await controller.handleInputLine("/switch actor_main");
      expect(controller.getActiveSession()?.actorId).toBe("actor_main");
    } finally {
      await controller.dispose();
    }
  });

  it("switches Harness filters separately from creating sessions", async () => {
    const fake = makeFakeSessionClient();
    const grants = [{
      resource_pattern: "/models/default", actions: ["complete"], policy: "allow" as const,
      constraints: { allowed_harnesses: null, max_budget: null, path_prefixes: null },
      expires_at_ms: null,
    }] as unknown as import("@duya-ai/protocol").GrantSpec[];
    const controller = createController({
      sessions: fake.client, harnessName: "coding", cwd: "/tmp/ws", grants: [],
      harnessChoices: [
        { name: "coding", protocol: TEST_PROTOCOL_ID, traits: [], grants: [] },
        { name: "external-example", protocol: "external.example/v1", traits: ["duya.artifacts/v1"], grants },
      ],
    });
    try {
      await controller.init("actor_main");
      controller.insertText("draft");
      await controller.handleKey({ name: "left" });
      expect(controller.getUiState().view).toBe("session");
      expect(controller.editor.cursor).toBe(4);
      controller.editor.text = "";
      await controller.handleKey({ name: "left" });
      expect(controller.getUiState().view).toBe("sessions");
      expect(controller.getSessionOverview().current).toBe("coding");
      await controller.handleKey({ name: "right" });
      expect(controller.getSessionOverview()).toMatchObject({ current: "external-example", sessions: [] });
      await controller.handleKey({ name: "return" });
      expect(fake.created).toHaveLength(0);
      await controller.handleKey({ sequence: "n" });
      expect(fake.created[0]).toMatchObject({
        harnessSpec: { type: "template", name: "external-example" },
        protocol: "external.example/v1", traits: ["duya.artifacts/v1"], grants,
      });
      await controller.handleInputLine("/sessions");
      expect(controller.getSessionOverview().sessions.map(session => session.harnessName)).toEqual(["external-example"]);
      await controller.handleKey({ name: "left" });
      expect(controller.getSessionOverview().sessions.map(session => session.actorId)).toEqual(["actor_main"]);
      await controller.handleKey({ name: "return" });
      expect(controller.getActiveSession()?.actorId).toBe("actor_main");
      expect(fake.created).toHaveLength(1);
    } finally {
      await controller.dispose();
    }
  });

  it("warns before creating an unsandboxed Host session and never silently inherits Host", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/launch", grants: [],
    });
    await controller.init("actor_main");
    try {
      await controller.handleInputLine("/new host");
      expect(controller.getUiState().notice).toContain("no OS sandbox");
      expect(fake.created).toHaveLength(0);
      await controller.handleInputLine("/new host CONFIRM");
      expect(fake.created[0]?.environment?.profile).toBe("host");
      await controller.handleInputLine("/new");
      expect(fake.created).toHaveLength(1);
      expect(controller.getUiState().notice).toContain("/new host CONFIRM");
    } finally {
      await controller.dispose();
    }
  });

  it("removes old network and write exceptions when explicitly choosing inspect", async () => {
    const fake = makeFakeSessionClient();
    const environment = createLocalWorkspaceBinding("/tmp/current", "workspace");
    environment.overrides.network = "allow";
    environment.overrides.write_roots = ["/tmp/extra-write"];
    environment.overrides.deny_read = ["**/.env", "/private"];
    fake.environments.set("actor_main", environment);
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/launch", grants: [],
    });
    await controller.init("actor_main");
    try {
      await controller.handleInputLine("/new inspect");
      expect(fake.created[0]?.environment).toMatchObject({
        environment: environment.environment,
        workspace: environment.workspace,
        profile: "read_only",
        overrides: { network: null, write_roots: [], deny_read: ["**/.env", "/private"] },
      });
    } finally {
      await controller.dispose();
    }
  });

  it("handles terminal Ctrl+B by detaching the current foreground Bash without cancelling or editing", async () => {
    const jobs: string[] = [];
    let detached = false;
    const processJobs: OpenSessionHandle["processJobs"] = {
      async read(id) {
        jobs.push(`read:${id}`);
        return { status: "running", detached, next_seq: 0, chunks: [] };
      },
      async detach(id) {
        jobs.push(`detach:${id}`);
        detached = true;
      },
      async cancel(id) {
        jobs.push(`cancel:${id}`);
      },
    };
    const fake = makeFakeSessionClient(processJobs);
    const controller = createController({ sessions: fake.client, harnessName: "coding", cwd: "/tmp/ws", grants: [] });
    await controller.init();
    const store = fake.getStore("actor_main");
    syncJobEntries(store, [
      bashJob(1, "foreground", "running"),
      bashJob(2, "done", "succeeded"),
      bashJob(3, "background", "running", true),
      bashJob(4, "other-actor", "running", false, "other_actor"),
    ]);
    controller.insertText("keep this draft");
    const [event] = new InputParser().feed("\x02");
    expect(event).toMatchObject({ type: "key", name: "b", ctrl: true });
    if (!event || event.type !== "key") throw new Error("Expected Ctrl+B");
    await controller.handleKey(event);
    expect(jobs).toEqual(["read:foreground", "detach:foreground"]);
    expect(fake.calls).toEqual([]);
    expect(controller.getUiState()).toMatchObject({
      input: "keep this draft",
      notice: "Bash moved to the background. Use /jobs to check it.",
    });

    await controller.handleKey(event);
    expect(jobs).toEqual(["read:foreground", "detach:foreground", "read:foreground"]);
    expect(controller.getUiState().notice).toContain("already in the background");

    await controller.handleInputLine("/jobs");
    expect(controller.getUiState().notice).toContain("foreground: running (background)");
    expect(controller.getUiState().notice).not.toContain("other-actor");
    await controller.dispose();
  });

  it("does not detach superseded records or a foreground job that exited before the keypress", async () => {
    const jobs: string[] = [];
    const fake = makeFakeSessionClient({
      async read(id) {
        jobs.push(`read:${id}`);
        return { status: "succeeded", detached: false, next_seq: 0, chunks: [] };
      },
      async detach(id) { jobs.push(`detach:${id}`); },
      async cancel(id) { jobs.push(`cancel:${id}`); },
    });
    const controller = createController({ sessions: fake.client, harnessName: "coding", cwd: "/tmp/ws", grants: [] });
    await controller.init();
    const store = fake.getStore("actor_main");
    const key = { name: "b", sequence: "\x02", ctrl: true };
    syncJobEntries(store, [bashJob(2, "done", "succeeded"), bashJob(1, "done", "running")]);
    await controller.handleKey(key);
    expect(jobs).toEqual([]);
    syncJobEntries(store, [bashJob(3, "stale", "running")]);
    await controller.handleKey(key);
    expect(jobs).toEqual(["read:stale"]);
    expect(controller.getUiState().notice).toContain("no longer running");
    expect(fake.calls).toEqual([]);
    await controller.dispose();
  });

  it("reports an unavailable or rejected detach without sending any other session action", async () => {
    const key = { name: "b", sequence: "\x02", ctrl: true };
    const detached: string[] = [];
    const processJobs: OpenSessionHandle["processJobs"] = {
      async read() { return { status: "running", detached: false, next_seq: 0, chunks: [] }; },
      async detach(id) { detached.push(id); throw new Error("Process exited"); },
      async cancel() { throw new Error("Detach must not cancel"); },
    };
    for (const jobs of [undefined, processJobs]) {
      const fake = makeFakeSessionClient(jobs);
      const controller = createController({ sessions: fake.client, harnessName: "coding", cwd: "/tmp/ws", grants: [] });
      await controller.init();
      syncJobEntries(fake.getStore("actor_main"), [bashJob(1, "foreground", "running")]);
      await controller.handleKey(key);
      expect(controller.getUiState().notice).toContain("Use /jobs");
      expect(fake.calls).toEqual([]);
      await controller.dispose();
    }
    expect(detached).toEqual(["foreground"]);
  });

  it("discovers the active harness commands, completes aliases, and sends structured messages", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({ sessions: fake.client, harnessName: "custom-harness", cwd: "/tmp/ws", grants: [] });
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

  it("switches to a supervised Actor outside the current session-list page", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({ sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: [] });
    await controller.init();
    try {
      const store = controller.getActiveSession()!.store;
      store.dispatch({ type: "actor_tree_synced", tree: {
        rootId: "actor_main", pendingTraps: [], nodes: { actor_child_finished: {}, actor_child_second: {} },
      } } as unknown as Parameters<typeof store.dispatch>[0]);
      await controller.handleInputLine("/switch actor_child");
      expect(controller.getUiState().notice).toMatch(/More than one session/);
      expect(controller.getActiveSession()?.actorId).toBe("actor_main");
      await controller.handleInputLine("/switch actor_child_finished");
      expect(controller.getActiveSession()?.actorId).toBe("actor_child_finished");
    } finally { await controller.dispose(); }
  });

  it("filters slash commands, fills arguments, and only sends plain messages to the actor", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: [],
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
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: [],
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

  it("keeps ordinary TUI input separate from a background question", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: [], theme: "dark",
    });
    await controller.init();
    try {
      fake.getStore("actor_main").dispatch({
        type: "entries_synced",
        reply: { actor_id: "actor_main", cp_seq: 1, head_entry_id: "question", base_entry_id: null,
          actor_last_entry_seq: 1, entries: [{ actor_id: "actor_main", entry_id: "question", entry_seq: 1,
            parent_id: null, kind: "interaction.requested", created_at_ms: 100,
            data: { kind: "interaction.requested", background: true, id: "q_background", uiKind: "coding.question",
              toolCallId: "tool", toolName: "ask_user", payload: { questions: [{ id: "scope", question: "Which scope?" }] } },
          }] },
      });
      await controller.handleInputLine("new task");
      expect(fake.calls).toContain(
        'send:actor_main:{"kind":"user_msg","content":[{"type":"text","text":"new task"}]}',
      );
      expect(fake.calls.some(call => call.startsWith("answer:"))).toBe(false);
      await controller.handleInputLine("/answer yes");
      expect(fake.calls).toContain('answer:actor_main:q_background:"yes":false');
      await controller.handleInputLine("/answer --dismiss");
      expect(fake.calls).toContain("answer:actor_main:q_background:null:true");
    } finally { await controller.dispose(); }
  });

  it("opens Marketplace as a host overlay without sending its keys to the Agent", async () => {
    const fake = makeFakeSessionClient();
    const listing = { id: "com.duya.documents", version: "0.2.0", name: "Documents", publisher: "Duya",
      description: "Create Word documents", kind: "skill-pack" as const, availability: "installable" as const };
    const marketplace = { list: vi.fn(async () => [listing]), install: vi.fn(async () => {}) };
    const controller = createController({
      sessions: fake.client, harnessName: "test-harness", cwd: "/tmp/ws", grants: [], marketplace,
    });
    await controller.init();
    try {
      await controller.handleInputLine("/marketplace word");
      expect(controller.getUiState().view).toBe("marketplace");
      await vi.waitFor(() => expect(controller.render(80, 15)).toContain("Documents"));
      await controller.handleKey({ name: "enter" });
      await controller.handleKey({ sequence: "i" });
      await controller.handleKey({ sequence: "y" });
      expect(marketplace.install).toHaveBeenCalledWith(listing.id, listing.version);
      await vi.waitFor(() => expect(controller.render(80, 15)).toContain("Installed Documents"));
      await controller.handleKey({ name: "escape" });
      await controller.handleKey({ name: "escape" });
      expect(controller.getUiState().view).toBe("session");
      expect(fake.calls.some(call => /^(send|steer):/.test(call))).toBe(false);

      await controller.handleInputLine("/settings");
      await controller.handleKey({ sequence: "p" });
      expect(controller.getUiState().view).toBe("marketplace");
      await controller.handleKey({ name: "escape" });
      expect(controller.getUiState().view).toBe("settings");
    } finally { await controller.dispose(); }
  });

  it("handles send vs steer, cancel on Esc, trap y/n, session picker, and /fork", async () => {
    const fake = makeFakeSessionClient();
    const controller = createController({
      sessions: fake.client,
      harnessName: "test-harness",
      cwd: "/tmp/ws",
      grants: [],
      theme: "dark",
    });

    await controller.init();
    expect(controller.getActiveProjection().actorId).toBe("actor_main");

    // 1. Idle -> send
    await controller.handleInputLine("hello");
    expect(fake.calls).toContain(
      'send:actor_main:{"kind":"user_msg","content":[{"type":"text","text":"hello"}]}',
    );

    // 2. A parked turn waiting for actors still steers and can be cancelled.
    const store = fake.getStore("actor_main");
    store.dispatch({
      type: "entries_synced",
      reply: { actor_id: "actor_main", cp_seq: 1, head_entry_id: "turn", base_entry_id: null,
        actor_last_entry_seq: 1, entries: [{ actor_id: "actor_main", entry_id: "turn", entry_seq: 1,
          parent_id: null, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "t1", status: "waiting_for_actors" }, created_at_ms: 100 }] },
    });
    await controller.handleInputLine("hurry up");
    expect(fake.calls).toContain(
      'steer:actor_main:{"kind":"steer","content":[{"type":"text","text":"hurry up"}],"expectedTurnId":"t1"}',
    );
    const cancelCalls = () => fake.calls.filter(call => call === "cancel:actor_main:user_cancelled");
    controller.insertText("/se");
    expect(controller.getSlashMenu()).toBeTruthy();
    await controller.handleKey({ name: "escape" });
    expect(controller.getSlashMenu()).toBeFalsy();
    expect(cancelCalls()).toEqual([]);
    await controller.handleKey({ name: "escape" });
    expect(cancelCalls()).toHaveLength(1);
    expect(controller.getUiState().input).toBe("/se");
    for (let i = 0; i < 3; i++) await controller.handleKey({ name: "backspace" });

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

    // 7. /model all browses the catalog without pretending an unregistered model was selected
    await controller.handleInputLine("/model all anthropic:");
    expect(controller.getUiState().view).toBe("models");
    expect(controller.getUiState().modelScope).toBe("all");
    expect(controller.getModels().length).toBeGreaterThan(5);
    expect(controller.render(80, 24)).toContain("Switch model");
    await controller.handleKey({ name: "down" });
    await controller.handleKey({ name: "return" });
    expect(controller.getUiState().view).toBe("models");
    expect(controller.getUiState().notice).toContain("Configure a usable account");

    await controller.dispose();
  });

  it("handles /login, /register, and /logout end-to-end in TUI", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-reg-"));
    try {
      const fake = makeFakeSessionClient();
      const registry = new HostModelRegistryService({ dataDir: tempDir });
      const login = registry.loginApiKey.bind(registry);
      vi.spyOn(registry, "loginApiKey").mockImplementation(options => login({
        ...options, fetchImpl: async () => Response.json({ data: [] }),
      }));
      const controller = createController({
        sessions: fake.client,
        harnessName: "test-harness",
        cwd: "/tmp/ws",
        grants: [],
        registry,
      });
      await controller.init("actor_main");

      // /model defaults to ready providers (empty before /login)
      await controller.handleInputLine("/model");
      expect(controller.getUiState().view).toBe("models");
      expect(controller.getUiState().modelScope).toBe("ready");
      expect(controller.getModels()).toHaveLength(0);
      expect(controller.render(80, 24)).toContain("No available models");

      // Browsing unavailable models is explicit; letters always search the picker.
      await controller.handleInputLine("/model all");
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
      expect(controller.getUiState().activeModel).not.toBe("anthropic:claude-sonnet-4-5-20250929");
      expect(registry.listRegisteredProfiles().map((p) => p.id)).toContain("my-claude");

      // Invalid saved profiles remain discoverable only under the all filter.
      await controller.handleInputLine("/logout anthropic");
      expect(await registry.listAccounts()).toHaveLength(0);
      await controller.handleInputLine("/model");
      expect(controller.getModels()).toHaveLength(0);
      await controller.handleInputLine("/model all");
      expect(controller.getModels().find(m => m.profileId === "my-claude"))
        .toMatchObject({ profileIssue: expect.stringContaining("needs a configured") });

      await controller.dispose();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("mounts a catalog model on Enter and waits for Coding to confirm the switch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-enter-"));
    const fake = makeFakeSessionClient();
    const registry = new HostModelRegistryService({ dataDir: root });
    const mount = vi.fn<(id: string) => Promise<void>>().mockRejectedValueOnce(new Error("Mount unavailable"))
      .mockResolvedValue(undefined);
    const originalOpen = fake.client.openSession.bind(fake.client);
    const send = vi.fn<OpenSessionHandle["send"]>();
    fake.client.openSession = async actorId => {
      const handle = await originalOpen(actorId);
      let seq = 0;
      send.mockImplementation(async payload => {
        const request = payload as { command: string; argument: string };
        const channelSeq = ++seq;
        const entries = [
          { kind: CODING_MODEL_PROFILE_ENTRY, data: { profileId: request.argument } },
          { kind: AGENT_COMMAND_RESULT_ENTRY, data: { command: request.command, channelSeq, ok: true } },
        ].map((entry, index) => ({
          ...entry, actor_id: actorId, entry_id: `e-${channelSeq}-${index}`, entry_seq: channelSeq * 2 + index,
          parent_id: null, created_at_ms: 0,
        }));
        handle.store.dispatch({ type: "entries_synced", reply: {
          actor_id: actorId, cp_seq: channelSeq, head_entry_id: entries.at(-1)!.entry_id,
          base_entry_id: null, actor_last_entry_seq: entries.at(-1)!.entry_seq, entries,
        } });
        return { seq: channelSeq, actor_woken: true };
      });
      return { ...handle, protocol: "duya.coding/v1", send };
    };
    const controller = createController({
      sessions: fake.client, harnessName: "coding", cwd: root, grants: [], registry, mountModelProfile: mount,
      profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
    });
    try {
      await registry.loginApiKey({ providerId: "openai", apiKey: "mock", fetchImpl: async () => Response.json({ data: [] }) });
      await controller.init("actor_main");
      controller.insertText("keep my draft");
      await controller.handleKey({ name: "l", ctrl: true });
      expect(controller.getUiState().view).toBe("models");
      for (const char of "4o-minix") await controller.handleKey({sequence:char});
      expect(controller.getModels()).toHaveLength(0);
      await controller.handleKey({name:"backspace"});
      expect(controller.getUiState().modelFilter).toBe("4o-mini");
      expect(controller.getModels()[0]).toMatchObject({ modelId: "gpt-4o-mini" });
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState()).toMatchObject({ view: "models", notice: "Mount unavailable", activeModel: "openai:gpt-4o" });
      expect(send).not.toHaveBeenCalled();
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState()).toMatchObject({ view: "session", activeModel: "openai:gpt-4o-mini" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(controller.editor.text).toBe("keep my draft");
      const [profile] = registry.listRegisteredProfiles();
      expect(profile?.id).toMatch(/^catalog-/);
      expect(mount.mock.calls).toEqual([[profile!.id], [profile!.id]]);
    } finally {
      await controller.dispose();
      fs.rmSync(root, { recursive: true, force: true });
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
    const controller = createController({
      sessions: fake.client,
      harnessName: "test-harness",
      cwd: "/tmp/ws",
      grants: [],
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

it("refreshes model service badges only while the picker is open", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-status-"));
  const readStatus = vi.fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error("unknown RPC from older Kernel"))
    .mockResolvedValueOnce({ providers: [{ profiles: { default: "loading_model", other: "ready" } }] })
    .mockResolvedValue({ providers: [{ profiles: { default: "ready" } }] });
  const { client } = makeFakeSessionClient();
  const controller = createController({
    sessions: client, harnessName: "test-harness", cwd: root, grants: [],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
    registry: new HostModelRegistryService({ dataDir: root }),
    readModelServiceStatus: readStatus,
  });
  try {
    await controller.init("actor_main");
    expect(readStatus).not.toHaveBeenCalled();
    vi.useFakeTimers();
    await controller.handleInputLine("/model");
    expect(controller.render(100, 24)).not.toContain("local:");
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.render(100, 24)).toContain("default (local: loading model)");
    expect(controller.render(100, 24)).not.toContain("other (local:");
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.render(100, 24)).toContain("default (local: ready)");
    await controller.handleKey({ name: "escape" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(readStatus).toHaveBeenCalledTimes(3);
  } finally {
    await controller.dispose();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("uses the registered protocol composer for selected @ references, never plain @ text", async () => {
  const fake = makeFakeSessionClient();
  const controller = createController({
    sessions:fake.client,harnessName:"fixture",cwd:"/tmp",grants:[],
    resolveComposerInput: protocol=>protocol===TEST_PROTOCOL_ID?{
      protocol,
      sources:({actorId})=>[{id:"fixture",async search(){return [{label:"README.md",target:{kind:"file",id:"/workspace/README.md",scope:actorId}}];}}],
      encode:draft=>({kind:"test",text:draft.text,mentions:JSON.parse(JSON.stringify(draft.mentions))}),
    }:undefined,
  });
  await controller.init("actor_main");
  try {
    controller.insertText("看 @read");
    await vi.waitFor(()=>expect(controller.getSlashMenu()?.items[0]?.mention?.label).toBe("README.md"));
    await controller.handleKey({name:"return"});
    controller.insertText("说明");
    await controller.handleKey({name:"return"});
    expect(fake.calls.at(-1)).toContain('"scope":"actor_main"');
    await controller.handleInputLine("普通文本 @README.md");
    expect(fake.calls.at(-1)).toContain('"mentions":[]');
  } finally {await controller.dispose();}
});

it("routes a registered namespaced plugin slash command without sending model input", async () => {
  const fake=makeFakeSessionClient();
  const run=vi.fn();
  const controller=createController({
    sessions:fake.client,harnessName:"fixture",cwd:"/tmp",grants:[],
    getPluginCommands:()=>[{id:"fixture:review",description:"Plugin review",argument:"<target>",run}],
  });
  await controller.init("actor_main");
  try {
    controller.insertText("/fixture:");
    expect(controller.getSlashMenu()?.items[0]?.id).toBe("fixture:review");
    await controller.handleInputLine("/fixture:review README.md");
    expect(run).toHaveBeenCalledWith(expect.objectContaining({actorId:"actor_main",argument:"README.md"}));
    expect(fake.calls.some(call=>call.startsWith("send:"))).toBe(false);
  } finally {await controller.dispose();}
});
