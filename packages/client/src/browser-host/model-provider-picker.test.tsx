/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { modelProviders, ProviderPicker } from "./model-provider-picker";
import openAiLogo from "./assets/provider-logos/openai.svg?inline";
import deepSeekLogo from "./assets/provider-logos/deepseek.svg?inline";

afterEach(cleanup);

it("lists real ready accounts separately from disconnected providers", () => {
  const catalog = [{ providerId: "deepseek", modelId: "deepseek-chat" }];
  const providers = modelProviders([{ accountId: "a", providerId: "openai", label: "OpenAI" }], catalog);
  const select = vi.fn();
  render(<ProviderPicker providers={providers} catalog={catalog} zh={false} onSelect={select} />);
  fireEvent.click(screen.getByRole("button", { name: "Configured" }));
  expect(screen.queryByRole("button", { name: /DeepSeek/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /OpenAI/ }));
  expect(select).toHaveBeenCalledWith("openai");
  fireEvent.click(screen.getByRole("button", { name: "Catalog only" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "deepseek-chat" } });
  expect(screen.getByRole("button", { name: /DeepSeek No connected account/ })).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "future-unsupported-provider" } });
  expect(screen.getByRole("status").textContent).toContain("No matching providers");
});

it("only offers custom configuration when the host supports it", () => {
  const onCustom = vi.fn();
  const view = render(<ProviderPicker providers={[]} catalog={[]} zh={false} onSelect={vi.fn()} />);
  expect(screen.queryByRole("button", { name: /Custom configuration/ })).toBeNull();
  view.rerender(<ProviderPicker providers={[]} catalog={[]} zh={false} onSelect={vi.fn()} onCustom={onCustom} />);
  fireEvent.click(screen.getByRole("button", { name: /Custom configuration/ }));
  expect(onCustom).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Configured" }));
  expect(screen.queryByRole("button", { name: /Custom configuration/ })).toBeNull();
});

it("shows packaged brand marks for known providers and a generic icon for unknown IDs", () => {
  const catalog = ["openai", "openai-codex", "deepseek", "custom-unknown", "constructor"]
    .map(providerId => ({ providerId, modelId: "model" }));
  render(<ProviderPicker providers={modelProviders([], catalog)} catalog={catalog} zh={false} onSelect={vi.fn()} />);
  const image = (name: RegExp) => screen.getByRole("button", { name }).querySelector("img");
  const openAI = image(/^OpenAI No connected account/);
  expect(openAI?.getAttribute("src")).toBe(openAiLogo);
  expect(openAI?.getAttribute("alt")).toBe("");
  expect(image(/^OpenAI Codex/)?.getAttribute("src")).toBe(openAI?.getAttribute("src"));
  expect(image(/^DeepSeek/)?.getAttribute("src")).toBe(deepSeekLogo);
  expect(image(/^Custom Unknown/)).toBeNull();
  expect(image(/^Constructor/)).toBeNull();
});
