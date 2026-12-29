/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProductHost } from "../product-host";
import {
  emptySetupGuideFacts,
  evaluateSetupGuideProgress,
  shouldShowSetupGuideEntry,
} from "./setup-guide-progress";
import { getFirstIncompleteSetupStepId } from "./setup-guide-steps";
import {
  SETUP_GUIDE_STORAGE_KEY,
  defaultSetupGuidePersistedState,
  readSetupGuideState,
  recordSetupGuideInteraction,
  writeSetupGuideState,
} from "./setup-guide-storage";

function stubBrowserEnv() {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
}

beforeEach(() => {
  stubBrowserEnv();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("setup-guide pure logic", () => {
  it("evaluates all 7 steps from facts and interactions", () => {
    const empty = evaluateSetupGuideProgress({
      ready: true,
      checking: false,
      facts: emptySetupGuideFacts(),
      interactions: {},
    });
    expect(empty.doneCount).toBe(0);
    expect(empty.totalCount).toBe(7);
    expect(empty.complete).toBe(false);
    expect(getFirstIncompleteSetupStepId(empty.stepDone)).toBe("connect-kernel");

    const partial = evaluateSetupGuideProgress({
      ready: true,
      checking: false,
      facts: emptySetupGuideFacts({
        connected: true,
        accountCount: 1,
        rootSessionCount: 1,
        mcpServerCount: 1,
      }),
      interactions: {},
    });
    expect(partial.stepDone["connect-kernel"]).toBe(true);
    expect(partial.stepDone["configure-model"]).toBe(true);
    expect(partial.stepDone["first-session"]).toBe(true);
    expect(partial.stepDone["connect-tools"]).toBe(true);
    expect(partial.stepDone["explore-skills"]).toBe(false);
    expect(partial.stepDone["multi-workspace"]).toBe(false);
    expect(partial.stepDone["switch-harness"]).toBe(false);
    expect(partial.doneCount).toBe(4);
    expect(partial.complete).toBe(false);
    expect(getFirstIncompleteSetupStepId(partial.stepDone)).toBe("explore-skills");

    const done = evaluateSetupGuideProgress({
      ready: true,
      checking: false,
      facts: emptySetupGuideFacts({
        connected: true,
        profileCount: 1,
        rootSessionCount: 2,
        distinctWorkspaceCount: 2,
        remoteMcpAccountCount: 1,
        personalSkillCount: 1,
        installedPluginCount: 1,
      }),
      interactions: {},
    });
    expect(done.doneCount).toBe(7);
    expect(done.complete).toBe(true);
  });

  it("prioritizes unfinished setup steps over workflow steps", () => {
    expect(
      getFirstIncompleteSetupStepId({
        "connect-kernel": true,
        "configure-model": true,
        "first-session": true,
        "connect-tools": false,
        "explore-skills": false,
        "multi-workspace": true,
        "switch-harness": true,
      }),
    ).toBe("connect-tools");
  });

  it("respects ready, complete, and dismissed for sidebar entry visibility", () => {
    expect(shouldShowSetupGuideEntry({ ready: false, complete: false, dismissed: false })).toBe(false);
    expect(shouldShowSetupGuideEntry({ ready: true, complete: true, dismissed: false })).toBe(false);
    expect(shouldShowSetupGuideEntry({ ready: true, complete: false, dismissed: true })).toBe(false);
    expect(shouldShowSetupGuideEntry({ ready: true, complete: false, dismissed: false })).toBe(true);
  });

  it("safely validates persisted state and rejects corrupted JSON", () => {
    localStorage.setItem(SETUP_GUIDE_STORAGE_KEY, "{not valid json");
    expect(readSetupGuideState()).toEqual(defaultSetupGuidePersistedState());

    localStorage.setItem(SETUP_GUIDE_STORAGE_KEY, JSON.stringify({ version: 99, sidebarDismissed: true }));
    expect(readSetupGuideState()).toEqual(defaultSetupGuidePersistedState());

    localStorage.setItem(
      SETUP_GUIDE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sidebarDismissed: true,
        interactions: {
          "used-skill": { firstAt: 1000, count: 2 },
          "switched-harness": { firstAt: -5, count: 0 },
          unknown: { firstAt: 10, count: 1 },
        },
      }),
    );
    expect(readSetupGuideState()).toEqual({
      version: 1,
      sidebarDismissed: true,
      interactions: {
        "used-skill": { firstAt: 1000, count: 2 },
      },
    });

    const next = recordSetupGuideInteraction(defaultSetupGuidePersistedState(), "switched-harness", 4200);
    writeSetupGuideState({ ...next, sidebarDismissed: true });
    expect(readSetupGuideState()).toEqual({
      version: 1,
      sidebarDismissed: true,
      interactions: {
        "switched-harness": { firstAt: 4200, count: 1 },
      },
    });
  });
});

describe("ProductHost setup-guide integration", () => {
  function createMockKernel(options?: {
    models?: { accounts: unknown[]; profiles: unknown[]; catalog?: unknown[] };
    actors?: unknown[];
    resources?: { resource: string; description?: string }[];
    plugins?: unknown[];
  }) {
    const state = {
      models: options?.models ?? { accounts: [], profiles: [] },
      actors: options?.actors ?? [],
      resources: options?.resources ?? [],
      plugins: options?.plugins ?? [],
    };
    const call = vi.fn(async (operation: string) => {
      if (operation === "config.plugins.preferences") return { disabled: [] };
      if (operation === "config.plugins.list") return state.plugins;
      if (operation === "config.models.list") return state.models;
      if (operation === "resources.list") return { resources: state.resources };
      if (operation === "config.mcp.list") return [];
      if (operation === "config.skills.list") return [];
      return [];
    });
    const listActors = vi.fn(async () => ({ actors: state.actors }));
    return {
      state,
      kernel: {
        call,
        actors: { list: listActors },
        close: vi.fn(),
      },
      call,
      listActors,
    };
  }

  const twoPlugins = [
    {
      manifest: { id: "builtin:duya-coding", name: "Coding", agent: { harnessName: "duya-coding" } },
      load: async () => ({ id: "builtin:duya-coding", name: "Coding", View: () => <p>Coding workbench</p> }),
    },
    {
      manifest: { id: "builtin:duya-notebook", name: "Notebook", agent: { harnessName: "duya-notebook" } },
      load: async () => ({ id: "builtin:duya-notebook", name: "Notebook", View: () => <p>Notebook workbench</p> }),
    },
  ];

  it("shows sidebar entry when incomplete, opens modal on first incomplete step, and closes modal when hiding checklist", async () => {
    const mock = createMockKernel();
    render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: mock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
      />,
    );

    const entryButton = await screen.findByRole("button", { name: /Getting started/ });
    expect(entryButton).toHaveTextContent("1/7");

    fireEvent.click(entryButton);
    const dialog = await screen.findByRole("dialog", { name: "Getting started" });
    expect(within(dialog).getByRole("button", { name: /Configure a model/ })).toHaveAttribute("aria-current", "step");

    // Clicking Hide checklist must both dismiss the sidebar entry (persisted) and close the modal.
    fireEvent.click(within(dialog).getByRole("button", { name: "Hide checklist" }));
    expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Getting started/ })).toBeNull();
    expect(readSetupGuideState().sidebarDismissed).toBe(true);
  });

  it("reopens from Settings → Getting started and restores the sidebar entry", async () => {
    writeSetupGuideState({ version: 1, sidebarDismissed: true, interactions: {} });
    const mock = createMockKernel();
    render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: mock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
      />,
    );

    await screen.findByText("Coding workbench");
    expect(screen.queryByRole("button", { name: /Getting started/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const categories = await screen.findByRole("navigation", { name: "Settings categories" });
    fireEvent.click(within(categories).getByRole("button", { name: "Getting started" }));
    expect(await screen.findByRole("heading", { name: "Getting started", level: 1 })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show in sidebar" }));
    expect(readSetupGuideState().sidebarDismissed).toBe(false);

    const nav = screen.getByRole("complementary", { name: "Workbench navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "Back", exact: true }));
    expect(await screen.findByRole("button", { name: /Getting started/ })).toBeTruthy();
  });

  it("updates progress automatically from live state and hides sidebar entry when all 7 steps complete", async () => {
    const mock = createMockKernel({
      models: { accounts: [{ accountId: "acc1", providerId: "openai", label: "OpenAI" }], profiles: [] },
      actors: [
        {
          actor_id: "root-1",
          parent_actor_id: null,
          environment: { workspace: { cwd: "/repo/a", roots: [{ path: "/repo/a", mode: "read_write" }] } },
          mounts: [],
        },
        {
          actor_id: "root-2",
          parent_actor_id: null,
          environment: { workspace: { cwd: "/repo/b", roots: [{ path: "/repo/b", mode: "read_write" }] } },
          mounts: [],
        },
      ],
      resources: [{ resource: "/ext/mcp/srv1/tools/search" }],
      plugins: [],
    });
    const skillManager = {
      list: vi.fn(async () => ({
        personal: [{ id: "personal/demo", name: "Demo", description: "Demo skill" }],
        disabled: [],
        managedPlugins: [],
      })),
      read: vi.fn(async () => "# Demo"),
      open: vi.fn(async () => {}),
      setEnabled: vi.fn(async () => {}),
    };

    render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: mock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
        skillManager={skillManager}
      />,
    );

    // Initially 6/7 (connected, model, first-session, mcp, personal skill, 2 root sessions).
    const entryButton = await screen.findByRole("button", { name: /Getting started/ });
    await waitFor(() => expect(entryButton).toHaveTextContent("6/7"));

    // Switching to Notebook records switched-harness -> 7/7 -> sidebar entry auto-hides.
    fireEvent.click(screen.getByRole("button", { name: "Switch Harness" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Notebook" }));
    await screen.findByText("Notebook workbench");
    await waitFor(() => expect(screen.queryByRole("button", { name: /Getting started/ })).toBeNull());
    expect(readSetupGuideState().interactions["switched-harness"]?.count).toBeGreaterThanOrEqual(1);
  });

  it("keeps Duya Documentation first in Help menu and opens Getting started modal", async () => {
    const mock = createMockKernel();
    render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: mock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
      />,
    );

    await screen.findByText("Coding workbench");
    fireEvent.click(screen.getByRole("button", { name: "App menu" }));
    const help = await screen.findByRole("menuitem", { name: "Help" });
    help.focus();
    fireEvent.keyDown(help, { key: "ArrowRight" });
    const docs = await screen.findByRole("menuitem", { name: "Duya Documentation" });
    const guide = await screen.findByRole("menuitem", { name: "Getting started" });
    expect(docs.compareDocumentPosition(guide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(guide);
    expect(await screen.findByRole("dialog", { name: "Getting started" })).toBeTruthy();
  });
});
