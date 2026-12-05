/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Settings } from "./settings";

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
  fireEvent.click(screen.getByRole("button", { name: /^OpenAI No connected account/ }));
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
  fireEvent.change(screen.getByLabelText("Model ID"), { target: { value: "fixture" } });
  fireEvent.click(saveButton);
  expect(save).toHaveBeenCalledWith({ id: "default", providerId: "openai", modelId: "fixture", accountId: "", apiKey: "fixture-better", baseUrl: undefined });
});
