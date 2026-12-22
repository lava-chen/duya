/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ActorStatus, StateEntryRecord, TrapRecord } from "@duya-ai/protocol";
import type {
  CreateSessionInput,
  OpenSessionHandle,
  SessionHubPort,
  SessionPresentation,
  SessionProjection,
  SessionSummary,
} from "@duya/plugin/session";
import type { HostContext } from "@duya/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "../core/index.js";
import type { PluginItem } from "./configuration";
import {
  GenericHarnessWorkbench,
  genericPresentation,
  type GenericHarnessProjection,
} from "./generic-harness-workbench";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const echoPlugin: PluginItem = {
  id: "local.example-echo",
  name: "Example Echo",
  version: "0.1.0",
  enabled: true,
  harness: "example-echo",
  protocol: "example-echo/v1",
};

function makeEntry(overrides: Partial<StateEntryRecord> & { entry_id: string; entry_seq: number; kind: string; data: unknown }): StateEntryRecord {
  return {
    actor_id: "actor-1",
    parent_id: null,
    created_at_ms: 1_700_000_000_000 + overrides.entry_seq,
    ...overrides,
  };
}

function makeFakeHub(options?: {
  initialSummaries?: SessionSummary[];
  initialProjection?: GenericHarnessProjection;
  initialActiveActorId?: string;
}) {
  const listeners = new Set<() => void>();
  const storeListeners = new Set<() => void>();
  let summaries: SessionSummary[] = [...(options?.initialSummaries ?? [])];
  let activeActorId: string | null = options?.initialActiveActorId ?? null;
  let projection: GenericHarnessProjection | null = options?.initialProjection ?? null;
  let cachedSnapshot = { activeActorId, activeProjection: projection, summaries };
  const emitHub = () => {
    cachedSnapshot = { activeActorId, activeProjection: projection, summaries };
    for (const listener of listeners) listener();
  };

  const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const cancel = vi.fn(async () => ({ status: "PARKED" as ActorStatus, cancel_gen: 1 }));
  const approveTrap = vi.fn(async () => ({ trap_status: "APPROVED" as const }));
  const denyTrap = vi.fn(async () => ({ trap_status: "DENIED" as const }));
  const createAndFocus = vi.fn(async (input: CreateSessionInput) => {
    const id = "actor-new";
    const summary: SessionSummary = {
      actorId: id,
      harnessName: input.harnessSpec.type === "template" ? input.harnessSpec.name : undefined,
      protocol: input.protocol ?? null,
      traits: [],
      status: "ACTIVE",
      title: "Echo session",
      workspace: null,
      cpSeq: 0,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    summaries = [summary, ...summaries];
    activeActorId = id;
    projection = genericPresentation.initialize(id, input.protocol ?? null, "ACTIVE", []);
    emitHub();
    return id;
  });

  const makeHandle = (actorId: string): OpenSessionHandle<GenericHarnessProjection> => ({
    actorId,
    protocol: "example-echo/v1",
    traits: [],
    store: {
      getSnapshot: () => projection ?? genericPresentation.initialize(actorId, "example-echo/v1", "ACTIVE", []),
      subscribe: listener => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
    },
    send,
    steer: vi.fn(),
    respondInteraction: vi.fn(),
    cancel,
    kill: vi.fn(),
    approveTrap,
    denyTrap,
    fork: vi.fn(),
    resync: vi.fn(),
    syncEntries: vi.fn(),
    syncTraps: vi.fn(),
    close: vi.fn(async () => {}),
  });

  const handles = new Map<string, OpenSessionHandle<GenericHarnessProjection>>();
  if (activeActorId) handles.set(activeActorId, makeHandle(activeActorId));

  const hub: SessionHubPort<GenericHarnessProjection> = {
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => cachedSnapshot,
    getActive: () => (activeActorId ? handles.get(activeActorId) ?? null : null),
    getHandle: actorId => handles.get(actorId) ?? null,
    listOpenActorIds: () => [...handles.keys()],
    pin: vi.fn(),
    unpin: vi.fn(),
    refreshSummaries: vi.fn(async () => summaries),
    openOrFocus: vi.fn(async actorId => {
      activeActorId = actorId;
      let handle = handles.get(actorId);
      if (!handle) {
        handle = makeHandle(actorId);
        handles.set(actorId, handle);
      }
      if (!projection || projection.actorId !== actorId) {
        const status = summaries.find(item => item.actorId === actorId)?.status ?? "PARKED";
        projection = genericPresentation.initialize(actorId, "example-echo/v1", status, []);
      }
      emitHub();
      return handle;
    }),
    createAndFocus: vi.fn(async input => {
      const id = await createAndFocus(input);
      const handle = makeHandle(id);
      handles.set(id, handle);
      emitHub();
      return id;
    }),
    dispose: vi.fn(async () => {}),
  };

  const updateProjection = (next: GenericHarnessProjection) => {
    projection = next;
    for (const listener of storeListeners) listener();
    emitHub();
  };

  const makeHost = (overrides?: Partial<HostContext>): HostContext => ({
    locale: "en",
    theme: "light",
    canCreateLocalSessions: true,
    notify: vi.fn(),
    bridge: {
      openExternal: vi.fn(async () => {}),
      chooseDirectory: vi.fn(async () => "/tmp/demo-ws"),
    },
    sessions: {
      withPresentation: vi.fn(),
      createHub: vi.fn((presentation: SessionPresentation<SessionProjection>) => {
        void presentation;
        return hub as unknown as SessionHubPort<SessionProjection>;
      }) as HostContext["sessions"]["createHub"],
      workspaceBinding: vi.fn(cwd => ({
        environment: { kind: "local" as const, id: "local:default" },
        workspace: { roots: [{ path: cwd, mode: "read_write" as const }], cwd, alias: "/workspace" },
        profile: "workspace" as const,
        overrides: {
          network: null,
          read_roots: [],
          write_roots: [],
          deny_read: [],
          env: null,
          caches: null,
          env_vars: {},
        },
      })),
      parseSandboxConfig: vi.fn(() => ({})),
      hasCapability: vi.fn(async () => false),
    },
    ...overrides,
  });

  return { hub, makeHost, send, cancel, approveTrap, denyTrap, createAndFocus, updateProjection };
}

describe("GenericHarnessWorkbench", () => {
  it("filters sidebar sessions to the plugin harness and auto-creates a session on send", async () => {
    const sidebarMount = document.createElement("div");
    document.body.appendChild(sidebarMount);
    const otherSummary: SessionSummary = {
      actorId: "actor-other",
      harnessName: "other-harness",
      protocol: "other/v1",
      traits: [],
      status: "PARKED",
      title: "Other session",
      workspace: null,
      cpSeq: 0,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const echoSummary: SessionSummary = {
      actorId: "actor-existing",
      harnessName: "example-echo",
      protocol: "example-echo/v1",
      traits: [],
      status: "PARKED",
      title: "Existing echo",
      workspace: null,
      cpSeq: 0,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: 2,
      updatedAtMs: 2,
    };
    const fake = makeFakeHub({ initialSummaries: [otherSummary, echoSummary] });
    const acknowledge = vi.fn();
    const host = fake.makeHost({
      sidebar: {
        mount: sidebarMount,
        reportNavigation: vi.fn(),
      },
      newConversationDraft: {
        id: "draft-1",
        text: "hello echo",
        acknowledge,
      },
    });

    render(<GenericHarnessWorkbench plugin={echoPlugin} host={host} />);

    await waitFor(() => expect(within(sidebarMount).getByText("Existing echo")).toBeInTheDocument());
    expect(within(sidebarMount).queryByText("Other session")).not.toBeInTheDocument();
    expect(acknowledge).toHaveBeenCalledTimes(1);

    const textarea = screen.getByRole("textbox", { name: "Message" });
    expect(textarea).toHaveValue("hello echo");

    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    await waitFor(() => expect(screen.getByText("/tmp/demo-ws")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(fake.createAndFocus).toHaveBeenCalledTimes(1));
    expect(fake.createAndFocus).toHaveBeenCalledWith(
      expect.objectContaining({
        harnessSpec: { type: "template", name: "example-echo" },
        protocol: "example-echo/v1",
        environment: expect.objectContaining({
          workspace: expect.objectContaining({ cwd: "/tmp/demo-ws" }),
        }),
        grants: [],
      }),
    );
    await waitFor(() => expect(fake.send).toHaveBeenCalledWith({ text: "hello echo", prompt: "hello echo" }));
    expect(textarea).toHaveValue("");
    sidebarMount.remove();
  });

  it("renders projected entries, streaming deltas, pending trap approval, and cancels active runs", async () => {
    const trap: TrapRecord = {
      trap_id: "trap-1",
      actor_id: "actor-1",
      effect_key: "eff-1",
      resource: "/fs/notes.txt",
      action: "write",
      status: "OPEN",
      reason: "Needs approval",
      created_at_ms: 1_700_000_000_000,
      resolved_at_ms: null,
      resolved_by: null,
    } as TrapRecord;

    let proj = genericPresentation.initialize("actor-1", "example-echo/v1", "ACTIVE", []);
    proj = genericPresentation.reduce(proj, {
      type: "entries_synced",
      reply: {
        actor_id: "actor-1",
        cp_seq: 1,
        head_entry_id: "e2",
        base_entry_id: "e1",
        actor_last_entry_seq: 2,
        entries: [
          makeEntry({ entry_id: "e1", entry_seq: 1, kind: "user.prompt", data: { text: "Ping" } }),
          makeEntry({ entry_id: "e2", entry_seq: 2, kind: "echo.reply", data: { echo: "Echo: Ping" } }),
        ],
      },
    });
    proj = genericPresentation.reduce(proj, { type: "traps_synced", traps: [trap] });
    proj = genericPresentation.reduce(proj, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "actor-1",
        call_id: "call-1",
        chunk_index: 0,
        data: { type: "text_delta", text: "Streaming chunk" },
      },
    });

    const summary: SessionSummary = {
      actorId: "actor-1",
      harnessName: "example-echo",
      protocol: "example-echo/v1",
      traits: [],
      status: "ACTIVE",
      title: "Live echo",
      workspace: null,
      cpSeq: 1,
      parentActorId: null,
      forkedFromActorId: null,
      createdAtMs: 1,
      updatedAtMs: 2,
    };
    const fake = makeFakeHub({
      initialSummaries: [summary],
      initialActiveActorId: "actor-1",
      initialProjection: proj,
    });
    const host = fake.makeHost();

    render(<GenericHarnessWorkbench plugin={echoPlugin} host={host} />);

    expect(await screen.findByText("Ping")).toBeInTheDocument();
    expect(screen.getByText("Echo: Ping")).toBeInTheDocument();
    expect(screen.getByText("Streaming chunk")).toBeInTheDocument();
    expect(screen.getByText("/fs/notes.txt:write")).toBeInTheDocument();

    // Raw JSON is preserved behind collapsible details.
    const rawSummaries = screen.getAllByText("Raw JSON");
    expect(rawSummaries.length).toBeGreaterThanOrEqual(2);

    // Approve pending trap.
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(fake.approveTrap).toHaveBeenCalledWith("trap-1"));

    // Cancel active run.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(fake.cancel).toHaveBeenCalledTimes(1));

    // Verify plain base projection works as fallback if a hub returns raw SessionProjection.
    const base = createInitialProjection("actor-1", "example-echo/v1", "PARKED", []);
    act(() => {
      fake.updateProjection({ ...base, entries: proj.entries, status: "PARKED" });
    });
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });
});
