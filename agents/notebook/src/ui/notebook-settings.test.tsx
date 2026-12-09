// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { HostContext, HostModels } from "@duya/ui";
import { NotebookView } from "./index.js";
import { NotebookSettings } from "./notebook-settings.js";

function fixture() {
  const models: HostModels = {
    profiles: [
      { id: "proof", providerId: "openai", modelId: "proof", accountId: "local" },
      { id: "review", providerId: "openai", modelId: "review", accountId: "local" },
      { id: "disabled", providerId: "openai", modelId: "disabled", accountId: "local" },
      { id: "no-tools", providerId: "openai", modelId: "no-tools", accountId: "local" },
      { id: "sign-out", providerId: "openai", modelId: "sign-out", accountId: "gone" },
    ],
    accounts: [{ accountId: "local", label: "Local account", providerId: "openai" }],
    catalog: [{ providerId: "openai", accountId: "local", modelId: "no-tools", supportsTools: false }],
    disabledModels: [JSON.stringify(["openai", "local", "disabled", null])],
  };
  const createSession = vi.fn(async () => ({ actor_id: "notebook-session" }));
  const openSession = vi.fn(async () => ({ send: async () => {}, close: async () => {},
    store: { subscribe: () => () => {} } }));
  const host: HostContext = {
    sessions: { withPresentation: () => ({ listSessionSummaries: async () => [], createSession, openSession }) } as unknown as HostContext["sessions"],
    config: { models: vi.fn(async () => models), saveModel: vi.fn(async () => models) },
    bridge: { openExternal: vi.fn() },
    locale: "zh-CN", theme: "light", canCreateLocalSessions: true, notify: vi.fn(),
  };
  return { host, createSession, openSession };
}

describe("Notebook model preferences", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { cleanup(); localStorage.clear(); });

  it("saves the default fast/full review routes from settings and applies them only after note consent", async () => {
    const { host, createSession, openSession } = fixture();
    const settings = render(<NotebookSettings host={host} />);
    expect(screen.getByRole("heading", { name: "Notebook 模型" })).toBeTruthy();
    const shared = await screen.findByRole<HTMLSelectElement>("combobox", { name: "写作辅助模型" });
    expect(within(shared).getAllByRole<HTMLOptionElement>("option").map(option => option.value)).toEqual(["", "proof", "review"]);
    fireEvent.change(shared, { target: { value: "proof" } });
    fireEvent.click(screen.getByRole("switch", { name: "为全文审阅单独选择模型" }));
    fireEvent.change(screen.getByRole("combobox", { name: "全文审阅模型" }), { target: { value: "review" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "已保存" }).disabled).toBe(true);
    expect(host.config?.saveModel).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    settings.unmount();

    render(<NotebookView host={host} />);
    fireEvent.click(screen.getByRole("button", { name: "Notebook 模型" }));
    expect((await screen.findByRole<HTMLSelectElement>("combobox", { name: "快校模型" })).value).toBe("proof");
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "全文审阅模型" }).value).toBe("review");
    expect(createSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "同意并启用" }));
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith("notebook-session"));
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      grants: expect.arrayContaining([
        expect.objectContaining({ resource_pattern: "/models/proof", actions: ["complete"] }),
        expect.objectContaining({ resource_pattern: "/models/review", actions: ["complete"] }),
      ]),
    }));
  });

  it("reopens with a persisted shared model and refuses to silently use a removed selection", async () => {
    const { host } = fixture();
    const settings = render(<NotebookSettings host={host} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "写作辅助模型" }), { target: { value: "proof" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    settings.unmount();
    const again = render(<NotebookSettings host={host} />);
    expect((await screen.findByRole<HTMLSelectElement>("combobox", { name: "写作辅助模型" })).value).toBe("proof");
    again.unmount();

    render(<NotebookSettings host={{ ...host, config: { ...host.config!, models: async () => ({
      profiles: [{ id: "other", providerId: "provider", modelId: "other" }], accounts: [],
    }) } }} />);
    expect((await screen.findByRole<HTMLSelectElement>("combobox", { name: "写作辅助模型" })).value).toBe("");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  });

  it("reports missing or failed model discovery, and lets users retry without opening a session", async () => {
    const { host, createSession } = fixture();
    const disconnected = render(<NotebookSettings host={{ ...host, config: undefined }} />);
    expect(screen.getByText("未连接到 Kernel")).toBeTruthy();
    disconnected.unmount();

    const models = vi.fn<() => Promise<HostModels>>().mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValueOnce({ profiles: [], accounts: [] });
    render(<NotebookSettings host={{ ...host, config: { ...host.config!, models } }} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("还没有可用的模型")).toBeTruthy();
    expect(models).toHaveBeenCalledTimes(2);
    expect(createSession).not.toHaveBeenCalled();
  });
});
