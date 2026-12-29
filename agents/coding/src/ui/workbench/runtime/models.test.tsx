/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostCatalogModel, HostContext, HostModelInput, HostModels } from "@duya/ui";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "./activation";
import { buildModelOptions, ModelCatalogProvider, readRecentSelection, useModelCatalog } from "./models";
import { CODING_MODEL_PROFILE_ENTRY } from "../../../wire/commands";

afterEach(() => {
  cleanup();
  localStorage.removeItem("duya.coding.recent-model.v1");
});

const account = { accountId: "test-account", providerId: "openai-codex", label: "Test account" };
const model: HostCatalogModel = { providerId: account.providerId, modelId: "gpt-6.2-sol",
  displayName: "GPT-6.2 Sol", supportsTools: true, reasoningEfforts: ["medium", "high"], contextWindow: 272_000 };
const other: HostCatalogModel = { providerId: account.providerId, modelId: "quick", displayName: "Quick", supportsThinking: false };
const state: HostModels = { profiles: [], accounts: [account], catalog: [model, other] };

function renderPicker(models: HostModels) {
  const activateModel = vi.fn(async (profile: HostModelInput) => ({
    ...models, profiles: [...models.profiles, profile],
  }));
  const host = { config: { models: async () => models, saveModel: vi.fn(), activateModel } } as HostContext;
  render(
    <ModelCatalogProvider host={host}>
      <UiShellHost activated={activateUi({})} projection={createInitialProjection("actor", null)}
        newChat={{ selectors: null, pending: false, submit: vi.fn(async () => true) }} onSend={vi.fn()} />
    </ModelCatalogProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Model", exact: true });
  fireEvent.click(trigger);
  return { trigger, menu: screen.findByRole("menu", { name: "Model", exact: true }), activateModel };
}

describe("Coding model picker", () => {
  it("uses the shared search, shows bare model names, and chooses effort inside each model", async () => {
    const { menu, trigger, activateModel } = renderPicker(state);
    const panel = within(await menu);
    const search = await panel.findByRole("searchbox");
    expect(search.closest(".duya-composer-palette-header")).not.toBeNull();
    fireEvent.change(search, { target: { value: "gpt-6.2-sol" } });
    const option = await panel.findByRole("menuitem", { name: "GPT-6.2 Sol", exact: true });
    expect(panel.queryByText("Test account")).toBeNull();
    expect(panel.queryByRole("menuitemcheckbox", { name: "Quick" })).toBeNull();
    expect(panel.queryByText("High")).toBeNull();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(option));
    fireEvent.keyDown(option, { key: "ArrowRight" });
    const details = within(await screen.findByRole("menu", { name: "GPT-6.2 Sol", exact: true }));
    expect(details.getByText("272,000 tokens")).toBeTruthy();
    expect(details.queryByRole("menuitem", { name: /272,000/u })).toBeNull();
    expect(details.queryByRole("menuitemcheckbox", { name: "Low" })).toBeNull();
    fireEvent.click(details.getByRole("menuitemcheckbox", { name: "High" }));
    await waitFor(() => expect(trigger).toHaveTextContent("GPT-6.2 Sol"));
    expect(readRecentSelection()?.effort).toBe("high");
    expect(readRecentSelection()?.modelId).toBe(model.modelId);
    expect(activateModel).not.toHaveBeenCalled(); // Draft choices do not start a session or mount a route.
  });

  it("selects a model without reasoning options directly without carrying over effort", async () => {
    const { menu, trigger } = renderPicker(state);
    const quick = await within(await menu).findByRole("menuitemcheckbox", { name: "Quick", exact: true });
    fireEvent.click(quick);
    await waitFor(() => expect(trigger).toHaveTextContent("Quick"));
    expect(readRecentSelection()?.effort).toBe("default");
  });

  it("opening the picker refreshes past an empty catalog cache", async () => {
    const models = vi.fn(async (force = false) => force ? state : { ...state, catalog: [] });
    const host = { config: { models, saveModel: vi.fn(), activateModel: vi.fn() } } as unknown as HostContext;
    render(
      <ModelCatalogProvider host={host}>
        <UiShellHost activated={activateUi({})} projection={createInitialProjection("actor", null)}
          newChat={{ selectors: null, pending: false, submit: vi.fn(async () => true) }} onSend={vi.fn()} />
      </ModelCatalogProvider>,
    );
    await waitFor(() => expect(models).toHaveBeenCalledWith(false));
    fireEvent.click(screen.getByRole("button", { name: "Model", exact: true }));
    const menu = within(await screen.findByRole("menu", { name: "Model", exact: true }));
    expect(await menu.findByRole("menuitemcheckbox", { name: "Quick", exact: true })).toBeTruthy();
    expect(models).toHaveBeenLastCalledWith(true);
  });

  it("keeps the picker visible and explains the empty state", async () => {
    await renderPicker({ profiles: [], accounts: [] }).menu;
    expect(await screen.findByText(/Check Models & providers in Settings/)).toBeTruthy();
  });

  it.each([true, false])("restores only the existing session profile before sending (available=%s)", async available => {
    const id = "catalog-existing";
    const profile = { id, providerId: account.providerId, accountId: account.accountId, modelId: model.modelId };
    const models = { ...state, profiles: available ? [profile] : [] };
    let finish: (() => void) | undefined;
    const activateModel = vi.fn(() => new Promise<HostModels>(resolve => { finish = () => resolve(models); }));
    const host = { config: { models: async () => models, activateModel } } as unknown as HostContext;
    const initial = createInitialProjection("actor", "duya.coding/v1");
    const projection = { ...initial, entries: [{
      actor_id: "actor", entry_id: "model", entry_seq: 1, parent_id: null, created_at_ms: 0,
      kind: CODING_MODEL_PROFILE_ENTRY, data: { kind: CODING_MODEL_PROFILE_ENTRY, profileId: id },
    }] };
    const onSend = vi.fn(async () => {});
    render(<ModelCatalogProvider host={host}>
      <UiShellHost activated={activateUi({})} projection={projection} onSend={onSend} />
    </ModelCatalogProvider>);
    // Let the catalogue settle before exercising missing vs cold-mounted routes.
    await act(async () => {});
    fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "Follow up" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    if (available) {
      await waitFor(() => expect(activateModel).toHaveBeenCalledWith({ ...profile, baseUrl: undefined }));
      expect(onSend).not.toHaveBeenCalled();
      finish?.();
      await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("Follow up"));
    } else {
      expect(await screen.findByText(/This session’s model is unavailable/)).toBeInTheDocument();
      expect(activateModel).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
    }
  });

  it("does not misrepresent context metadata as an additional selectable route", () => {
    const options = buildModelOptions({ ...state,
      catalog: [model, { ...other, modelId: "incorrect", contextWindow: -50 }, { ...other, modelId: "not-tools", supportsTools: false }],
    });
    expect(options.map(row => [row.modelId, row.contextWindow])).toEqual([[model.modelId, 272_000], ["incorrect", undefined]]);
  });

  it("initializes with loading false immediately when peekModels returns cached models", async () => {
    const snapshots: Array<{ loading: boolean; count: number }> = [];
    let resolveRefresh!: (models: HostModels) => void;
    const refresh = new Promise<HostModels>(resolve => { resolveRefresh = resolve; });
    const config = {
      peekModels: () => state,
      models: vi.fn(() => refresh),
      saveModel: vi.fn(),
      activateModel: vi.fn(),
    };
    const host = { config } as unknown as HostContext;

    function Observer() {
      const catalog = useModelCatalog();
      snapshots.push({ loading: catalog.loading, count: catalog.options.length });
      return <div data-testid="state">{catalog.loading ? "loading" : `ready:${catalog.options.length}`}</div>;
    }

    render(
      <ModelCatalogProvider host={host}>
        <Observer />
      </ModelCatalogProvider>,
    );

    expect(snapshots[0]).toEqual({ loading: false, count: 2 });
    expect(screen.getByTestId("state")).toHaveTextContent("ready:2");
    expect(snapshots.every(s => !s.loading)).toBe(true);
    expect(config.models).toHaveBeenCalledTimes(1);

    resolveRefresh({ ...state, catalog: [model] });
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("ready:1"));
    expect(snapshots.every(s => !s.loading)).toBe(true);
  });

  it("reuses cached models across remounts with the same config when peekModels is absent", async () => {
    const config = {
      models: vi.fn(async () => state),
      saveModel: vi.fn(),
      activateModel: vi.fn(),
    };
    const host = { config } as unknown as HostContext;

    function Observer() {
      const catalog = useModelCatalog();
      return <div data-testid="state">{catalog.loading ? "loading" : `ready:${catalog.options.length}`}</div>;
    }

    const first = render(
      <ModelCatalogProvider host={host}>
        <Observer />
      </ModelCatalogProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("ready:2"));
    first.unmount();

    let firstLoading: boolean | undefined;
    function SecondObserver() {
      const catalog = useModelCatalog();
      if (firstLoading === undefined) firstLoading = catalog.loading;
      return <div data-testid="state">{catalog.loading ? "loading" : `ready:${catalog.options.length}`}</div>;
    }

    render(
      <ModelCatalogProvider host={host}>
        <SecondObserver />
      </ModelCatalogProvider>,
    );
    expect(firstLoading).toBe(false);
    expect(screen.getByTestId("state")).toHaveTextContent("ready:2");
  });
});
