/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import type { CreateSessionInput, SessionSummary } from "@duya/plugin/session";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import { codingUi } from "./index";
import { fixtureSessionHub, fixtureSessionStore } from "./testing";

afterEach(cleanup);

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
  fireEvent.click(screen.getByRole("menuitem", { name: "Open folder…" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Workspace", exact: true }).textContent).toContain("selected-project"));
  expect(pick).toHaveBeenCalledTimes(1);
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "First prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

  expect(workspaceBinding).toHaveBeenCalledWith(directory, "workspace");
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
    environment: binding,
    mounts: [{ virtual_path: "/workspace", host_path: directory, mode: "read_write" }],
  }));
  expect(send).toHaveBeenCalledWith({ kind: "user_msg", content: [{ type: "text", text: "First prompt" }] }, expect.stringMatching(/^new-chat-send:/));
  expect(hub.getActive()?.actorId).toBe("new");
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
