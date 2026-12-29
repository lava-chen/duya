/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Settings } from "./settings";
import { modelAvailabilityKey } from "./configuration";

beforeAll(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
  }
});
afterEach(cleanup);
const props = () => ({
  zh: false, safeUi: false, setSafeUi: vi.fn(), theme: "system" as const, setTheme: vi.fn(),
  locale: "system", setLocale: vi.fn(), connecting: false, reconnect: vi.fn(),
  connectExternal: vi.fn(), useLocal: vi.fn(),
});

it("uses the shared in-app menu for language and theme", async () => {
  const base = props();
  render(<Settings {...base} section="appearance" />);
  fireEvent.click(screen.getByRole("button", { name: "Language: System" }));
  expect(await screen.findByRole("menuitemcheckbox", { name: "System" })).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "English" }));
  expect(base.setLocale).toHaveBeenCalledWith("en");
  fireEvent.click(screen.getByRole("button", { name: "Theme: System" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Dark" }));
  expect(base.setTheme).toHaveBeenCalledWith("dark");
});

it("tests a named provider key before saving and invalidates the result when the key changes", async () => {
  const modelState = { accounts: [], profiles: [], apiKeyProviders: ["openai"], catalog: [{ providerId: "openai", modelId: "fixture" }] };
  const save = vi.fn().mockResolvedValue(modelState);
  const testKey = vi.fn().mockRejectedValueOnce(new Error("Key rejected")).mockResolvedValue({ ok: true });
  render(<Settings {...props()} section="models" loadModels={async () => modelState} saveModel={save}
    saveModelWithApiKey={save} testModelApiKey={testKey} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Add model" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Add model" }));
  fireEvent.click(screen.getByRole("button", { name: "OpenAI", exact: true }));
  const key = screen.getByLabelText("API key");
  const testButton = screen.getByRole("button", { name: "Test connection" });
  const saveButton = screen.getByRole("button", { name: "Save profile" });
  fireEvent.change(key, { target: { value: "fixture-bad" } });
  fireEvent.click(testButton);
  expect(await screen.findByRole("alert")).toHaveTextContent("Key rejected");
  expect(saveButton).toBeDisabled();
  fireEvent.change(key, { target: { value: "fixture-good" } });
  fireEvent.click(testButton);
  await waitFor(() => expect(saveButton).not.toBeDisabled());
  fireEvent.change(key, { target: { value: "fixture-better" } });
  expect(saveButton).toBeDisabled();
  fireEvent.click(testButton);
  await waitFor(() => expect(saveButton).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText("Profile ID"), { target: { value: "research" } });
  fireEvent.change(screen.getByLabelText("Model ID"), { target: { value: "fixture" } });
  fireEvent.click(saveButton);
  expect(save).toHaveBeenCalledWith({ id: "research", providerId: "openai", modelId: "fixture", accountId: "", apiKey: "fixture-better", baseUrl: undefined });
});

it("puts connected and custom models in one searchable card with independent controls", async () => {
  const first = { providerId: "openai", accountId: "local-account", modelId: "model-a",
    displayName: "Quick model", source: "builtin" as const };
  const second = { providerId: "other", accountId: "other-account", modelId: "model-b",
    displayName: "Second model", source: "account" as const };
  const models = { accounts: [{ ...first, label: "Local account" }, { ...second, label: "Second account" }],
    profiles: [{ ...first, id: "default", modelId: "hidden-default" },
      { ...first, id: "review", modelId: "custom-a" }],
    catalog: [first, second],
  };
  const loadModels = vi.fn(async () => models);
  const saveModel = vi.fn(async () => models);
  const setModelEnabled = vi.fn(async () => {});
  render(<Settings {...props()} section="models" loadModels={loadModels} saveModel={saveModel} setModelEnabled={setModelEnabled} />);
  const hub = within(screen.getByRole("region", { name: "Models", exact: true }));
  const list = within(await hub.findByRole("region", { name: "Available models 3" }));
  const toggle = list.getByRole("switch", { name: "Enable model-a" });
  expect(list.getAllByRole("switch")).toHaveLength(3);
  expect(screen.queryByRole("heading", { name: /default|new sessions/i })).toBeNull();
  expect(list.queryByText(/account access unverified/i)).toBeNull();
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(setModelEnabled).toHaveBeenCalledWith(modelAvailabilityKey(first), false);
  expect(list.getByRole("switch", { name: "Enable model-b" })).toBeChecked();
  fireEvent.click(list.getByRole("button", { name: "Quick model" }));
  expect(screen.getByText(/account access unverified/i)).toBeTruthy();
  expect(screen.getByText("Local account")).toBeTruthy();
  expect(screen.getByRole("switch")).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Back to models" }));
  const restoredHub = within(screen.getByRole("region", { name: "Models", exact: true }));
  fireEvent.change(restoredHub.getByRole("searchbox", { name: "Search models" }), { target: { value: "Quick" } });
  expect(restoredHub.queryByRole("switch", { name: "Enable model-b" })).toBeNull();
  expect(restoredHub.getByRole("switch", { name: "Enable model-a" })).toBeTruthy();
  fireEvent.click(restoredHub.getByRole("button", { name: "Refresh models" }));
  await waitFor(() => expect(loadModels).toHaveBeenCalledWith(true));
  expect(saveModel).not.toHaveBeenCalled();
});

it("lists unconnected providers in Add model even when the connected catalog is nonempty", async () => {
  const connected = { providerId: "openai-codex", accountId: "connected" };
  const models = { accounts: [{ ...connected, label: "Connected account" }], profiles: [],
    catalog: [{ ...connected, modelId: "fixture-connected", displayName: "Connected model" }],
    apiKeyProviders: ["anthropic"] };
  render(<Settings {...props()} section="models" loadModels={async () => models} saveModel={vi.fn()}
    testModelApiKey={vi.fn()} saveModelWithApiKey={vi.fn()} />);
  await screen.findByRole("button", { name: "Connected model", exact: true });
  fireEvent.click(screen.getByRole("button", { name: "Add model" }));
  const panel = screen.getByRole("dialog", { name: "Add model" });
  const dialog = within(panel);
  expect(panel).toHaveClass("duya-settings-dialog--compact");
  expect(await dialog.findByRole("button", { name: "OpenAI Codex", exact: true })).toBeTruthy();
  const search = dialog.getByRole("searchbox");
  expect(search).toHaveFocus();
  const filters = within(dialog.getByRole("group", { name: "Provider categories" }));
  fireEvent.click(filters.getByRole("button", { name: "Configured" }));
  expect(dialog.queryByRole("button", { name: "Anthropic" })).toBeNull();
  fireEvent.click(filters.getByRole("button", { name: "Catalog only" }));
  expect(dialog.queryByRole("button", { name: "OpenAI Codex" })).toBeNull();
  fireEvent.change(search, { target: { value: "anthropic" } });
  fireEvent.click(await dialog.findByRole("button", { name: "Anthropic", exact: true }));
  expect(screen.getByRole("dialog", { name: "Anthropic" })).toBe(panel);
  expect(dialog.getByLabelText("API key")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Back to providers" }));
  expect(screen.getByRole("dialog", { name: "Add model" })).toBe(panel);
  expect(dialog.getByRole("button", { name: "Custom configuration" })).toBeTruthy();
});

it("queries a specialized interface on demand without mixing it into Generation pickers", async () => {
  const listModelCapabilities = vi.fn(async () => [{
    providerId: "dexter", modelId: "dexter-local", displayName: "Dexter (local)", source: "builtin" as const,
    interfaces: [{ kind: "action", id: "duya.action@1", protocol: "dexter-msgpack-v106", observation: ["jpeg"],
      output: "pointer-action-chunk", maxSteps: 128, episodeReset: true, predictionOnly: true }] as const,
    connections: [],
  }]);
  const loadModels = vi.fn(async () => ({
    accounts: [{ providerId: "openai", accountId: "ready", label: "Ready" }],
    catalog: [{ providerId: "openai", accountId: "ready", modelId: "generation-only" }], profiles: [],
  }));
  render(<Settings {...props()} section="models" loadModels={loadModels} listModelCapabilities={listModelCapabilities} />);
  await screen.findByRole("button", { name: "generation-only" });
  expect(listModelCapabilities).not.toHaveBeenCalled();
  const filters = within(screen.getByRole("group", { name: "Model type" }));
  expect(filters.getByRole("button", { name: "Generation" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(filters.getByRole("button", { name: "Action" }));
  expect(filters.getByRole("button", { name: "Action" })).toHaveAttribute("aria-pressed", "true");
  await screen.findByRole("button", { name: "Dexter (local)" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Search models" }), { target: { value: "Dexter" } });
  fireEvent.click(screen.getByRole("button", { name: "Dexter (local)" }));
  expect(listModelCapabilities).toHaveBeenCalledWith({ interface: "action" });
  expect(screen.queryByRole("button", { name: "generation-only" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(/Prediction only/)).toBeTruthy();
  expect(screen.getByText(/discovery only/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to models" }));
  expect(screen.getByRole("button", { name: "Action" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("searchbox", { name: "Search models" })).toHaveValue("Dexter");
  expect(screen.getByRole("button", { name: "Dexter (local)" })).toBeTruthy();
});
