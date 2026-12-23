/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostCatalogModel, HostContext, HostModelInput, HostModels } from "@duya/ui";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "./activation";
import { buildModelOptions, ModelCatalogProvider, readRecentSelection } from "./models";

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

  it("does not misrepresent context metadata as an additional selectable route", () => {
    const options = buildModelOptions({ ...state,
      catalog: [model, { ...other, modelId: "incorrect", contextWindow: -50 }, { ...other, modelId: "not-tools", supportsTools: false }],
    });
    expect(options.map(row => [row.modelId, row.contextWindow])).toEqual([[model.modelId, 272_000], ["incorrect", undefined]]);
  });
});
