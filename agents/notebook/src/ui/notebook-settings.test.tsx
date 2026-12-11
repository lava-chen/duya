// @vitest-environment jsdom
import React from "react";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { HostContext, HostModels } from "@duya/ui";
import { NotebookView } from "./index.js";
import { NotebookSettings } from "./notebook-settings.js";
for (const [method, open] of [["showModal", true], ["close", false]] as const) {
  if (!HTMLDialogElement.prototype[method]) Object.defineProperty(HTMLDialogElement.prototype, method, {
    configurable: true, value(this: HTMLDialogElement) { this.open = open; },
  });
}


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
  afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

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
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "已保存" })).disabled).toBe(true);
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
    await screen.findByRole("button", { name: "已保存" });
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

  it("lists eligible catalog routes that have no profile and creates only the selected route", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { host, createSession } = fixture();
    const original = await host.config!.models();
    const models: HostModels = {
      ...original,
      profiles: [...original.profiles, { ...original.profiles[0]!, id: "proof-duplicate" }],
      catalog: [...original.catalog!,
        { providerId: "openai", accountId: "local", modelId: "new", displayName: "New model", supportsTools: true },
        { providerId: "openai", accountId: "local", modelId: "off", enabled: false },
        { providerId: "openai", accountId: "gone", modelId: "unavailable" },
      ],
    };
    const activateModel = vi.fn<NonNullable<NonNullable<HostContext["config"]>["activateModel"]>>()
      .mockRejectedValueOnce(new Error("model not accessible"))
      .mockImplementation(async route => ({ ...models, profiles: [...models.profiles, route] }));
    render(<NotebookSettings host={{ ...host, config: { ...host.config!, models: async () => models, activateModel } }} />);
    const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "写作辅助模型" });
    const options = within(select).getAllByRole<HTMLOptionElement>("option");
    expect(options.map(option => option.textContent)).toEqual(["选择可用模型", "proof · Local account", "review · Local account", "New model · Local account"]);
    fireEvent.change(select, { target: { value: options[3]!.value } });
    expect(activateModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(localStorage.getItem("duya.notebook.model-selection.v1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "已保存" });
    expect(activateModel).toHaveBeenLastCalledWith({ id: expect.stringMatching(/^catalog-[a-f0-9]{64}$/), providerId: "openai", accountId: "local", modelId: "new", baseUrl: undefined });
    expect(activateModel).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem("duya.notebook.model-selection.v1")).toContain("catalog-");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("restores a global AI choice across notes and vaults without sending content on open", async () => {
    localStorage.setItem("duya.notebook.recent-folder.v1", JSON.stringify({ folder: "/vault", note: "First.md" }));
    localStorage.setItem("duya.notebook.note-ai.v1", JSON.stringify([{
      scope: JSON.stringify(["vault", "First.md"]), selection: { fast: "proof", slow: "proof" },
      fastRoute: JSON.stringify(["openai", "local", "proof", null]), slowRoute: JSON.stringify(["openai", "local", "proof", null]),
    }]));
    const { host } = fixture();
    const models = await host.config!.models();
    const send = vi.fn(async () => {});
    const originalRoutes = () => Promise.resolve(models);
    let listModels = originalRoutes;
    const local: HostContext = { ...host,
      config: { ...host.config!, models: () => listModels() },
      bridge: { ...host.bridge, chooseDirectory: vi.fn(async () => "/vault") },
      sessions: { withPresentation: () => ({
        listSessionSummaries: async () => [{ actorId: "vault", protocol: "duya.notebook/v1", title: "Notebook folder vault (files v1)", workspace: "/vault", status: "IDLE" },
          { actorId: "other-vault", protocol: "duya.notebook/v1", title: "Notebook folder vault (files v1)", workspace: "/other-vault", status: "IDLE" }],
        createSession: vi.fn(async () => ({ actor_id: "writing" })),
        openSession: vi.fn(async () => ({ send, close: async () => {}, store: { subscribe: () => () => {} } })),
        readWorkspaceFile: vi.fn(async () => "Local note"),
        listWorkspaceFiles: vi.fn(async () => ({ next_cursor: null, entries: [
          { name: "First.md", kind: "file" }, { name: "Other.md", kind: "file" },
        ] })),
      }) } as unknown as HostContext["sessions"],
    };
    const first = render(<NotebookView host={local} />);
    const ai = await screen.findByRole("button", { name: "Notebook 模型" });
    expect(ai.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(ai);
    const modal = screen.getByRole("dialog", { name: "Notebook AI" });
    fireEvent.change(await within(modal).findByRole("combobox", { name: "模型" }), { target: { value: "proof" } });
    fireEvent.click(within(modal).getByRole("button", { name: "同意并启用" }));
    await vi.waitFor(() => expect(ai.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Other" }));
    await screen.findByRole("tab", { name: "Other" });
    expect(ai.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "First" }));
    await vi.waitFor(() => expect(ai.getAttribute("aria-pressed")).toBe("true"));
    expect(send).not.toHaveBeenCalled();
    first.unmount();
    localStorage.setItem("duya.notebook.folder-history.v1", JSON.stringify([{ folder: "/other-vault", note: "Other.md" }]));
    const restarted = render(<NotebookView host={local} />);
    await screen.findByRole("tab", { name: "Other" });
    const resumed = await screen.findByRole("button", { name: "Notebook 模型" });
    await vi.waitFor(() => expect(resumed.getAttribute("aria-pressed")).toBe("true"));
    expect(send).not.toHaveBeenCalled();
    restarted.unmount();

    listModels = async () => ({ ...models, profiles: models.profiles.map(profile => profile.id === "proof"
      ? { ...profile, modelId: "redirected" } : profile) });
    render(<NotebookView host={local} />);
    const changed = await screen.findByRole("button", { name: "Notebook 模型" });
    expect(changed.getAttribute("aria-pressed")).toBe("false");
    expect(send).not.toHaveBeenCalled();
    cleanup();
    listModels = originalRoutes;
    render(<NotebookView host={local} />);
    const again = await screen.findByRole("button", { name: "Notebook 模型" });
    await vi.waitFor(() => expect(again.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(again);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Notebook AI" })).getByRole("button", { name: "关闭 AI" }));
    expect(again.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("duya.notebook.ai-consent.v1")).toBeNull();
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
