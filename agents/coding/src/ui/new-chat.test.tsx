/** @vitest-environment jsdom */
import React from "react";
import { webcrypto } from "node:crypto";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import type { CreateSessionInput, SessionSummary } from "@duya/plugin/session";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import { codingUi } from "./index";
import { fixtureSessionHub, fixtureSessionStore } from "./testing";
import { rememberWorkspace } from "./last-workspace";
import { AGENT_COMMAND_MESSAGE, AGENT_COMMAND_RESULT_ENTRY } from "../wire/commands.js";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it.each([{ presetId: undefined, valid: true }, { presetId: "research", valid: true }, { presetId: "missing", valid: false }])(
  "restores the selected workspace without creating a session ($presetId)",
  async ({ presetId, valid }) => {
    rememberWorkspace("/fixture/project", presetId);
    const hub = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1") }), []);
    const createSession = vi.fn();
    const host = {
      canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(), bridge: {},
      sessions: { withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub },
      config: { models: async () => ({ profiles: [], accounts: [] }), localEnvironments: { list: async () => [
        { id: "research", name: "Research", cwd: "/fixture/other",
          roots: [{ path: "/fixture/project", mode: "read_only" }, { path: "/fixture/other", mode: "read_write" }], envVars: {} },
      ] } },
    } as unknown as HostContext;
    const View = codingUi.View;
    render(<View host={host} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Workspace", exact: true }).textContent)
      .toContain(valid ? "project" : "Choose workspace"));
    if (presetId === "research") await waitFor(() =>
      expect(screen.getByRole("button", { name: "Environment", exact: true }).textContent).toContain("Research"));
    expect(createSession).not.toHaveBeenCalled();
  },
);

it("selects local workspace in the draft without spawning until the first message", async () => {
  const recent: SessionSummary = {
    actorId: "old", protocol: "duya.coding/v1", traits: [], status: "ACTIVE", title: "Older session",
    workspace: "/workspace/recent-project", cpSeq: 1, parentActorId: null, forkedFromActorId: null,
    createdAtMs: 1, updatedAtMs: 1,
  };
  const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const fixture = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1"), send }), [recent]);
  const refreshSummaries = vi.fn(fixture.refreshSummaries);
  const hub = {
    ...fixture, refreshSummaries,
    async openOrFocus(actorId: string) {
      if (actorId === "new" && refreshSummaries.mock.calls.length < 2) throw new Error("Actor summary isn't loaded");
      return fixture.openOrFocus(actorId);
    },
  };
  const createSession = vi.fn(async (_input: CreateSessionInput) => ({ actor_id: "new" }));
  const directory = "/workspace/selected-project";
  const pick = vi.fn(async () => directory);
  const binding = {
    environment: { kind: "local", id: "local:default" },
    workspace: { roots: [{ path: directory, mode: "read_write" }], cwd: directory, alias: "/workspace" },
    profile: "workspace",
    overrides: { network: null, read_roots: [], write_roots: [], deny_read: ["**/.env"], env: null, caches: null, env_vars: {} },
  } satisfies EnvironmentBinding;
  const workspaceBinding = vi.fn(() => binding);
  const host = {
    canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(),
    bridge: { chooseDirectory: pick }, sessions: {
      withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub, workspaceBinding,
    },
  } as unknown as HostContext;
  const View = codingUi.View;
  render(<View host={host} />);

  fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Environment", exact: true }));
  const local = await screen.findByRole("menuitemcheckbox", { name: "This computer" });
  expect(local.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByText("SSH")).toBeNull();
  fireEvent.click(local);
  fireEvent.click(screen.getByRole("button", { name: "Workspace", exact: true }));
  expect(await screen.findByRole("menuitemcheckbox", { name: "recent-project" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Open folder…" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Workspace", exact: true }).textContent).toContain("selected-project"));
  expect(JSON.parse(localStorage.getItem("duya.coding.last-workspace.v1")!)).toEqual({ path: directory });
  expect(pick).toHaveBeenCalledTimes(1);
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "First prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  expect(screen.getByRole("status", { name: "Starting session" })).toBeInTheDocument();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

  expect(workspaceBinding).toHaveBeenCalledWith(directory, "workspace");
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
    environment: binding,
    mounts: [{ virtual_path: "/workspace", host_path: directory, mode: "read_write" }],
  }));
  expect(send).toHaveBeenCalledWith({ kind: "user_msg", content: [{ type: "text", text: "First prompt" }] }, expect.stringMatching(/^new-chat-send:/));
  expect(hub.getActive()?.actorId).toBe("new");
});

it.each([true, false])("requires exact model command acknowledgement before the first prompt (accepted=%s)", async accepted => {
  vi.stubGlobal("crypto", webcrypto);
  const route = { providerId: "openai-compatible", accountId: "demo", modelId: "fixture" };
  localStorage.setItem("duya.coding.recent-model.v1", JSON.stringify({ ...route, effort: "default" }));
  rememberWorkspace("/fixture/project");
  const store = fixtureSessionStore("new", "duya.coding/v1");
  let snapshot = store.getSnapshot();
  const listeners = new Set<() => void>();
  const journal = {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const send = vi.fn(async (_payload: unknown, _key?: string) => ({ seq: 7, actor_woken: true }));
  const hub = fixtureSessionHub(actorId => ({ actorId, protocol: "duya.coding/v1", store: journal, send }));
  const createSession = vi.fn(async () => ({ actor_id: "new" }));
  const available = { profiles: [], accounts: [{ providerId: route.providerId, accountId: route.accountId, label: "Fixture" }], catalog: [route] };
  const activateModel = vi.fn(async ({ id }: { id: string }) => ({ ...available, profiles: [{ ...route, id }] }));
  const host = {
    canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(), bridge: {},
    sessions: {
      withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub,
      workspaceBinding: () => ({ workspace: { roots: [{ path: "/fixture/project", mode: "read_write" }] } }),
    },
    config: { models: async () => available, activateModel },
  } as unknown as HostContext;
  const View = codingUi.View;
  render(<View host={host} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Model", exact: true })).toHaveTextContent("fixture"));
  fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "First prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const profileId = activateModel.mock.calls[0]![0].id;
  expect(send).toHaveBeenNthCalledWith(1, { kind: AGENT_COMMAND_MESSAGE, command: "select-model", argument: profileId });
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ metadata: { modelProfile: profileId } }));
  const ack = (seq: number) => {
    snapshot = { ...snapshot, entries: [{ actor_id: "new", entry_id: "ack", parent_id: null, entry_seq: 1,
      kind: AGENT_COMMAND_RESULT_ENTRY, created_at_ms: 0, data: { command: "select-model", channelSeq: seq, ok: accepted, text: "fixture rejected model" } }] };
    for (const listener of listeners) listener();
  };
  ack(6);
  expect(send).toHaveBeenCalledTimes(1);
  ack(7);
  if (accepted) {
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenNthCalledWith(2, { kind: "user_msg", content: [{ type: "text", text: "First prompt" }] }, expect.stringMatching(/^new-chat-send:/));
  } else {
    expect(await screen.findByText("fixture rejected model")).toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);
  }
});

it("binds all preset roots and variables only when sending the first prompt", async () => {
  const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const hub = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1"), send }), []);
  const createSession = vi.fn(async (_input: CreateSessionInput) => ({ actor_id: "new" }));
  const workspaceBinding = vi.fn((cwd: string): EnvironmentBinding => ({
    environment: { kind: "local", id: "local:default" },
    workspace: { roots: [{ path: cwd, mode: "read_write" }], cwd, alias: "/workspace" },
    profile: "workspace",
    overrides: { network: null, read_roots: [], write_roots: [], deny_read: ["**/.env"], env: null, caches: null, env_vars: {} },
  }));
  const host = {
    canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(),
    bridge: {},
    sessions: { withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub, workspaceBinding },
    config: { models: async () => ({ profiles: [], accounts: [] }), localEnvironments: {
      list: async () => [{
        id: "research", name: "Research", cwd: "/notes",
        roots: [{ path: "/code", mode: "read_write" }, { path: "/notes", mode: "read_only" }],
        envVars: { BUILD_MODE: "preview" },
      }],
    } },
  } as unknown as HostContext;
  const View = codingUi.View;
  render(<View host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "Environment", exact: true }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Research" }));
  expect(screen.getByRole("button", { name: "Workspace", exact: true }).textContent).toContain("notes");
  expect(JSON.parse(localStorage.getItem("duya.coding.last-workspace.v1")!)).toEqual({ path: "/notes", presetId: "research" });
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "First prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await waitFor(() => expect(createSession).toHaveBeenCalledOnce());
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
    environment: expect.objectContaining({
      workspace: { roots: [{ path: "/notes", mode: "read_only" }, { path: "/code", mode: "read_write" }], cwd: "/notes", alias: "/workspace" },
      overrides: expect.objectContaining({ env_vars: { BUILD_MODE: "preview" }, deny_read: ["**/.env"] }),
    }),
    mounts: [{ virtual_path: "/workspace", host_path: "/notes", mode: "read_only" }],
  }));
});

it("shows a local MCP conflict before sending, opens its config, and keeps the draft editable", async () => {
  const hub = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1") }), []);
  const createSession = vi.fn();
  let status: unknown = { reason: "stdio-conflict", servers: ["codegraph"] };
  const pluginService = vi.fn(async (operation: string) => operation === "session-launch-blocker" ? status : undefined);
  const host = {
    canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(), bridge: {}, pluginService,
    sessions: { withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub },
  } as unknown as HostContext;
  const View = codingUi.View;
  render(<View host={host} />);

  expect(await screen.findByText(/Local MCP \(codegraph\)/)).toBeTruthy();
  const input = screen.getByRole("textbox", { name: "Message input" });
  fireEvent.change(input, { target: { value: "Keep this draft" } });
  const send = screen.getByRole("button", { name: "Send", exact: true });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(send).toBeDisabled();
  expect(input).toHaveValue("Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "Open MCP configuration" }));
  expect(pluginService).toHaveBeenCalledWith("open-local-mcp-config");
  expect(createSession).not.toHaveBeenCalled();

  status = null;
  fireEvent.focus(window);
  await waitFor(() => expect(send).toBeEnabled());
  expect(input).toHaveValue("Keep this draft");
  expect(screen.queryByText(/Local MCP \(codegraph\)/)).toBeNull();
});

it.each(["ask", "trusted", "restricted"])("honors folder trust (%s) when picking a project without a session or restart", async state => {
  const hub = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1") }), []);
  const createSession = vi.fn();
  const folder = "/workspace/trust-test";
  const pluginService = vi.fn(async (op: string) => op === "workspace-trust-status" ? state : undefined);
  const host = {
    canCreateLocalSessions: true, theme: "dark", locale: "en", notify: vi.fn(), pluginService,
    bridge: { chooseDirectory: async () => folder },
    sessions: { withPresentation: () => ({ createSession, openSession: vi.fn() }), createHub: () => hub },
  } as unknown as HostContext;
  render(<codingUi.View host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "Workspace", exact: true }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Open folder…" }));
  await waitFor(() => expect(pluginService).toHaveBeenCalledWith("workspace-trust-status", folder));
  if (state === "trusted") {
    await waitFor(() => expect(pluginService).toHaveBeenCalledWith("prepare-workspace-tools", folder));
  } else {
    expect(pluginService).not.toHaveBeenCalledWith("prepare-workspace-tools", folder);
  }
  if (state === "ask") {
    const trust = await screen.findByRole("dialog", { name: "Trust this folder?" });
    expect(trust).toHaveTextContent(folder);
    fireEvent.click(screen.getByRole("button", { name: "Trust this folder", exact: true }));
    await waitFor(() => expect(trust).not.toBeInTheDocument());
    expect(pluginService).toHaveBeenCalledWith("workspace-trust-decide", { path: folder, trust: true });
  } else {
    if (state === "trusted") {
      fireEvent.click(screen.getByRole("button", { name: "Workspace", exact: true }));
      await screen.findByRole("menuitem", { name: "Revoke folder trust" });
    } else {
      await screen.findByText("Local project tools are off for this folder.");
    }
    expect(pluginService.mock.calls.map(([op]) => op)).not.toContain("workspace-trust-decide");
  }
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(createSession).not.toHaveBeenCalled();
});
