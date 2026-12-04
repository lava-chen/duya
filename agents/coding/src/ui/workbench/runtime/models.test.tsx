/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostContext, HostModelInput, HostModelProfile, HostModels } from "@duya/ui";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "./activation";
import { ModelCatalogProvider } from "./models";

afterEach(cleanup);

const catalog = [{ providerId: "openai-codex", modelId: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", supportsTools: true }];
const account = { accountId: "test-account", providerId: "openai-codex", label: "Test account" };

function renderPicker(models: HostModels, saveModel: NonNullable<HostContext["config"]>["saveModel"]) {
  const host = { config: { models: async () => models, saveModel } } as HostContext;
  render(
    <ModelCatalogProvider host={host}>
      <UiShellHost activated={activateUi({})} projection={createInitialProjection("actor", null)} onSend={vi.fn()} />
    </ModelCatalogProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Model", exact: true }));
  return screen.findByRole("menu", { name: "Model", exact: true });
}

describe("Coding model picker", () => {
  it("shows provider models for an account-only install and saves the chosen default", async () => {
    const save = vi.fn(async (profile: HostModelInput) => ({
      profiles: [{ ...profile, baseUrl: null } as unknown as HostModelProfile],
      accounts: [account], catalog,
    }));
    const menu = await renderPicker({ profiles: [], accounts: [account], catalog }, save);
    const search = await within(menu).findByRole("searchbox");
    fireEvent.change(search, { target: { value: "gpt-6.2-sol" } });
    const option = await within(menu).findByRole("menuitemcheckbox", { name: /GPT-6.2 Sol/ });
    expect(option.getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(option);
    fireEvent.click(option);
    await waitFor(() => expect(option.getAttribute("aria-checked")).toBe("true"));
    expect(save).toHaveBeenCalledExactlyOnceWith({
      id: "default", modelId: "gpt-6.2-sol", providerId: "openai-codex", accountId: account.accountId, baseUrl: undefined,
    });
    expect(screen.getByRole("button", { name: "Model", exact: true }).textContent).toContain("GPT-6.2 Sol");
  });

  it("shows the save error without changing the selected model", async () => {
    const save = vi.fn(async () => { throw new Error("Provider account is unavailable"); });
    const menu = await renderPicker({ profiles: [], accounts: [account], catalog }, save);
    fireEvent.click(await within(menu).findByRole("menuitemcheckbox", { name: /GPT-6.2 Sol/ }));
    expect((await within(menu).findByRole("alert")).textContent).toBe("Provider account is unavailable");
    expect(within(menu).getByRole("menuitemcheckbox", { name: /GPT-6.2 Sol/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the picker visible and explains the empty state", async () => {
    await renderPicker({ profiles: [], accounts: [] }, vi.fn());
    expect(await screen.findByText(/Check Models & providers in Settings/)).toBeTruthy();
  });
});
