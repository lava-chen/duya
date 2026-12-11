/** @vitest-environment jsdom */
import React from "react";
import { webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext, HostModelInput, HostModels } from "@duya/ui";
import dreaming from "./index";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("offers all usable catalog routes, binds only the chosen route, and still requires destination approval", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const account = { providerId: "test", accountId: "connected", label: "Connected" };
  const models: HostModels = {
    accounts: [account],
    profiles: [{ ...account, modelId: "retired", id: "retired" }, { ...account, modelId: "m0", id: "older" },
      { ...account, modelId: "m0", id: "alias", selectionOnly: true }],
    catalog: [...Array.from({ length: 12 }, (_, i) => ({ ...account, modelId: `m${i}`, displayName: `Model ${i}` })),
      { ...account, modelId: "disabled", enabled: false }, { ...account, accountId: "signed-out", modelId: "foreign" }],
  };
  const save = vi.fn(async (_revision: number, value: Record<string, unknown>) => ({ revision: 2, value }));
  const activateModel = vi.fn(async (input: HostModelInput) => ({ ...models, profiles: [...models.profiles, input] }));
  const pluginService = vi.fn(async (op: string, _payload?: unknown) => op === "status" ? { enabled: true, automaticSupported: true }
    : { service: "test", model: "m11", endpoint: "https://example.test/", local: false, paths: ["/example"],
      approvals: { workspace: "explicit-scope-approval" } });
  const host = {
    locale: "en", config: { models: async () => models, activateModel },
    pluginSettings: { load: async () => ({ revision: 1, value: { reflection: { modelProfile: "alias" } } }), save },
    pluginService,
  } as unknown as HostContext;
  render(<dreaming.SettingsView host={host} />);
  const field = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Reflection model" });
  const picker = within(field);
  await picker.findByRole("option", { name: "Model 11 · Connected" });
  expect(picker.getAllByRole("option")).toHaveLength(13);
  expect(field.selectedOptions[0]?.textContent).toBe("Model 0 · Connected");
  fireEvent.change(field, { target: { value: picker.getByRole<HTMLOptionElement>("option", { name: "Model 11 · Connected" }).value } });
  fireEvent.click(screen.getByRole("switch", { name: "Automatic reflection" }));
  expect(activateModel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  const confirm = await screen.findByRole("button", { name: "Confirm and enable" });
  expect(save).not.toHaveBeenCalled();
  expect(activateModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ accountId: "connected", modelId: "m11" }));
  const id = activateModel.mock.calls[0]![0].id;
  expect(pluginService).toHaveBeenCalledWith("preview-destinations", { profile: id });
  fireEvent.click(confirm);
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(1, { reflection: expect.objectContaining({
    modelProfile: id, automatic: true, destinations: { workspace: "explicit-scope-approval" },
  }) }));
  expect(field.selectedOptions[0]?.textContent).toBe("Model 11 · Connected");
});
