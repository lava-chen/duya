/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProductHost } from "../product-host";
import {
  CONTEXTUAL_TOURS,
  contextualTourSelector,
  decideStartupContextualTour,
  getContextualTour,
  requestContextualTourWhenReady,
} from "./contextual-tours";
import {
  SETUP_GUIDE_STORAGE_KEY,
  defaultSetupGuidePersistedState,
  hasSeenContextualTour,
  markContextualTourSeen,
  readSetupGuideState,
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

function createMockKernel() {
  const call = vi.fn(async (operation: string) => {
    if (operation === "config.plugins.preferences") return { disabled: [] };
    if (operation === "config.plugins.list") return [];
    if (operation === "config.models.list") return { accounts: [], profiles: [] };
    if (operation === "resources.list") return { resources: [] };
    if (operation === "config.mcp.list") return [];
    if (operation === "config.skills.list") return [];
    return [];
  });
  const listActors = vi.fn(async () => ({ actors: [] }));
  return {
    kernel: {
      call,
      actors: { list: listActors },
      close: vi.fn(),
    },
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

beforeEach(() => {
  stubBrowserEnv();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("contextual tour storage and definitions", () => {
  it("defines all expected contextual tours with bilingual steps", () => {
    expect(CONTEXTUAL_TOURS.map((tour) => tour.id)).toEqual([
      "models-setup",
      "kernel-overview",
      "mcp-tools",
      "skills-explore",
      "harness-switch",
      "setup-guide-entry",
    ]);
    expect(getContextualTour("harness-switch").steps).toHaveLength(2);
    expect(getContextualTour("setup-guide-entry").passiveStartup).toBe(true);
    expect(contextualTourSelector("models-add-button")).toBe('[data-contextual-tour-target="models-add-button"]');
  });

  it("handles omitted seenTours for backwards compatibility and marks tours seen idempotently", () => {
    localStorage.setItem(
      SETUP_GUIDE_STORAGE_KEY,
      JSON.stringify({ version: 1, sidebarDismissed: false, interactions: {} }),
    );
    const initial = readSetupGuideState();
    expect(hasSeenContextualTour(initial, "setup-guide-entry")).toBe(false);

    const marked = markContextualTourSeen(initial, "setup-guide-entry");
    expect(hasSeenContextualTour(marked, "setup-guide-entry")).toBe(true);
    expect(markContextualTourSeen(marked, "setup-guide-entry")).toBe(marked);

    writeSetupGuideState(marked);
    expect(readSetupGuideState().seenTours).toEqual(["setup-guide-entry"]);
  });

  it("keeps default persisted state compatible with legacy callers", () => {
    const state = defaultSetupGuidePersistedState();
    expect(hasSeenContextualTour(state, "models-setup")).toBe(false);
  });
});

describe("decideStartupContextualTour", () => {
  const baseInput = {
    progress: { ready: true, complete: false },
    sidebarDismissed: false,
    seenTours: [] as readonly string[],
    promptedThisSession: false,
    activeTourId: null,
    modalOpen: false,
    settingsOpen: false,
  };

  it("opens setup-guide-entry on eligible first launch", () => {
    expect(decideStartupContextualTour(baseInput)).toEqual({
      kind: "open",
      tourId: "setup-guide-entry",
    });
  });

  it("skips when already prompted this session, seen, completed, unready, or obstructed", () => {
    expect(decideStartupContextualTour({ ...baseInput, promptedThisSession: true })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, seenTours: ["setup-guide-entry"] })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, progress: { ready: false, complete: false } })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, progress: { ready: true, complete: true } })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, sidebarDismissed: true })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, modalOpen: true })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, settingsOpen: true })).toEqual({ kind: "skip" });
    expect(decideStartupContextualTour({ ...baseInput, activeTourId: "models-setup" })).toEqual({ kind: "skip" });
  });
});

describe("requestContextualTourWhenReady", () => {
  it("resolves immediately when visible target already exists", () => {
    const target = document.createElement("button");
    target.dataset.contextualTourTarget = "immediate";
    document.body.appendChild(target);

    const onReady = vi.fn();
    const cancel = requestContextualTourWhenReady({
      targetSelector: contextualTourSelector("immediate"),
      onReady,
    });

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(target);
    cancel();
    target.remove();
  });

  it("retries until target mounts outside any [hidden] ancestor", () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    container.hidden = true;
    const target = document.createElement("button");
    target.dataset.contextualTourTarget = "delayed";
    container.appendChild(target);
    document.body.appendChild(container);

    const onReady = vi.fn();
    const onTimeout = vi.fn();
    requestContextualTourWhenReady({
      targetSelector: contextualTourSelector("delayed"),
      onReady,
      onTimeout,
      maxAttempts: 5,
      retryDelayMs: 50,
    });

    expect(onReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(onReady).not.toHaveBeenCalled();

    container.hidden = false;
    vi.advanceTimersByTime(50);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(target);
    expect(onTimeout).not.toHaveBeenCalled();
    container.remove();
  });

  it("cancels pending retries before target mounts", () => {
    vi.useFakeTimers();
    const onReady = vi.fn();
    const onTimeout = vi.fn();
    const cancel = requestContextualTourWhenReady({
      targetSelector: contextualTourSelector("never-seen"),
      onReady,
      onTimeout,
      maxAttempts: 4,
      retryDelayMs: 50,
    });

    cancel();
    const target = document.createElement("button");
    target.dataset.contextualTourTarget = "never-seen";
    document.body.appendChild(target);

    vi.advanceTimersByTime(500);
    expect(onReady).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    target.remove();
  });
});

describe("ProductHost contextual tours integration", () => {
  it("shows passive setup-guide-entry callout once, persists dismissal, and suppresses on remount", async () => {
    const mock = createMockKernel();
    const first = render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: mock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
      />,
    );

    const callout = await screen.findByRole("dialog", { name: "Setup checklist" });
    expect(callout).toHaveAttribute("aria-modal", "false");
    expect(callout).toHaveAttribute("data-contextual-tour-id", "setup-guide-entry");

    fireEvent.click(within(callout).getByRole("button", { name: "Got it" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Setup checklist" })).toBeNull());
    expect(readSetupGuideState().seenTours).toContain("setup-guide-entry");

    first.unmount();

    const secondMock = createMockKernel();
    render(
      <ProductHost
        target="desktop"
        connect={async () => ({ mode: "embedded", address: "ws://127.0.0.1:9000", kernel: secondMock.kernel as never })}
        bridge={{ openExternal: vi.fn() }}
        bundledPlugins={twoPlugins}
      />,
    );

    await screen.findByRole("button", { name: /Getting started/ });
    // Give the bounded startup effect a tick to confirm it stays suppressed.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByRole("dialog", { name: "Setup checklist" })).toBeNull();
  });

  it("closes SetupGuideModal, opens Models settings, and launches models-setup callout on Add model", async () => {
    writeSetupGuideState({
      version: 1,
      sidebarDismissed: false,
      interactions: {},
      seenTours: ["setup-guide-entry"],
    });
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
    fireEvent.click(entryButton);

    const modal = await screen.findByRole("dialog", { name: "Getting started" });
    fireEvent.click(within(modal).getByRole("button", { name: "Open Model settings" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull());
    const addModelButton = await screen.findByRole("button", { name: "Add model" });
    expect(addModelButton).toHaveAttribute("data-contextual-tour-target", "models-add-button");

    const callout = await screen.findByRole("dialog", { name: "Add your first model" });
    expect(callout).toHaveAttribute("aria-modal", "false");
    expect(callout).toHaveAttribute("data-contextual-tour-id", "models-setup");
  });
});
