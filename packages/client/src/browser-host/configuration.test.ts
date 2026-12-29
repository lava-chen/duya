import { afterEach, describe, expect, it, vi } from "vitest";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import { configuration, type LocalModelCatalog, type Models } from "./configuration";

it("forwards explicit catalog refresh without changing the Kernel request or account filtering", async () => {
  const known = { providerId: "openai", accountId: "authorized", modelId: "model" };
  const foreign = { ...known, accountId: "not-authorized" };
  const call = vi.fn(async () => ({ accounts: [{ providerId: known.providerId, accountId: known.accountId }], profiles: [] }));
  const list = vi.fn(async (force = false) => ({ catalog: force ? [known, foreign] : [], disabledModels: [] }));
  const { agentModels } = configuration({ call } as unknown as KernelClient, "desktop", {
    list, setEnabled: vi.fn(), activate: vi.fn(),
  });
  expect((await agentModels.models()).catalog).toEqual([]);
  expect((await agentModels.models(true)).catalog).toEqual([known]);
  expect(list.mock.calls).toEqual([[false], [true]]);
  expect(call.mock.calls).toEqual([["config.models.list", {}], ["config.models.list", {}]]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const baseModels: Models = {
  accounts: [{ accountId: "acc-1", providerId: "openai", label: "OpenAI" }],
  profiles: [{ id: "default", providerId: "openai", accountId: "acc-1", modelId: "gpt-4o" }],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("configuration models cache and parallel loading", () => {
  it("runs config.models.list and local.list in parallel, deduplicates in-flight calls, caches results, and exposes peekModels", async () => {
    vi.useFakeTimers();
    const kernelGate = deferred<Models>();
    const localGate = deferred<{ catalog: Array<{ providerId: string; accountId: string; modelId: string }>; disabledModels: string[] }>();

    const call = vi.fn(() => kernelGate.promise);
    const localList = vi.fn(() => localGate.promise);
    const local: LocalModelCatalog = {
      list: localList,
      setEnabled: vi.fn(async () => {}),
      activate: vi.fn(async () => {}),
    };

    const config = configuration({ call } as unknown as KernelClient, "desktop", local);
    expect(config.agentModels.peekModels?.()).toBeUndefined();

    // Two concurrent calls must share one in-flight request and launch both backends before either settles.
    const first = config.models();
    const second = config.agentModels.models();
    expect(call).toHaveBeenCalledTimes(1);
    expect(localList).toHaveBeenCalledTimes(1);
    expect(localList).toHaveBeenCalledWith(false);

    kernelGate.resolve(baseModels);
    localGate.resolve({
      catalog: [
        { providerId: "openai", accountId: "acc-1", modelId: "gpt-4o" },
        { providerId: "anthropic", accountId: "acc-other", modelId: "claude" },
      ],
      disabledModels: [],
    });

    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.catalog).toEqual([{ providerId: "openai", accountId: "acc-1", modelId: "gpt-4o" }]);
    expect(config.agentModels.peekModels?.()).toBe(a);

    // Subsequent non-forced call inside TTL hits cache immediately without extra calls.
    const cached = await config.models();
    expect(cached).toBe(a);
    expect(call).toHaveBeenCalledTimes(1);
    expect(localList).toHaveBeenCalledTimes(1);

    // After TTL, non-forced call returns cached immediately and triggers one background refresh.
    const refreshModels: Models = {
      ...baseModels,
      profiles: [...baseModels.profiles, { id: "fast", providerId: "openai", accountId: "acc-1", modelId: "gpt-4o-mini" }],
    };
    const bgKernel = deferred<Models>();
    call.mockImplementationOnce(() => bgKernel.promise);
    localList.mockImplementationOnce(async () => ({
      catalog: [{ providerId: "openai", accountId: "acc-1", modelId: "gpt-4o-mini" }],
      disabledModels: [],
    }));

    vi.advanceTimersByTime(30_001);
    const stale = await config.models();
    expect(stale).toBe(a);
    expect(call).toHaveBeenCalledTimes(2);
    expect(localList).toHaveBeenCalledTimes(2);

    bgKernel.resolve(refreshModels);
    await vi.waitFor(() => expect(config.agentModels.peekModels?.()?.profiles).toHaveLength(2));
  });

  it("invalidates cache on mutations and updates cache in activateModel for a new profile", async () => {
    const call = vi.fn(async (op: string) => {
      if (op === "config.models.list" || op === "config.models.save" || op === "config.models.save_with_api_key") {
        return baseModels;
      }
      throw new Error(`unexpected op: ${op}`);
    });
    const local: LocalModelCatalog = {
      list: vi.fn(async () => ({ catalog: [], disabledModels: [] })),
      setEnabled: vi.fn(async () => {}),
      activate: vi.fn(async () => {}),
    };
    const config = configuration({ call } as unknown as KernelClient, "desktop", local);

    await config.models();
    expect(config.agentModels.peekModels?.()).toBeDefined();

    await config.saveModel({ id: "p2", providerId: "openai", accountId: "acc-1", modelId: "gpt-4o" });
    expect(config.agentModels.peekModels?.()).toBeUndefined();

    await config.models();
    const updated = await config.agentModels.activateModel!({
      id: "sel-1",
      providerId: "openai",
      accountId: "acc-1",
      modelId: "gpt-4o",
    });
    expect(updated.profiles.some(p => p.id === "sel-1" && p.selectionOnly)).toBe(true);
    expect(config.agentModels.peekModels?.()).toBe(updated);

    await config.setModelEnabled!(JSON.stringify(["openai", "acc-1", "gpt-4o", null]), false);
    expect(config.agentModels.peekModels?.()).toBeUndefined();

    await config.models();
    expect(config.agentModels.peekModels?.()).toBeDefined();
    await config.connectModelProvider({ providerId: "openai", apiKey: "sk-test" });
    expect(config.agentModels.peekModels?.()).toBeUndefined();

    await config.models();
    expect(config.agentModels.peekModels?.()).toBeDefined();
    await config.saveModelWithApiKey({ id: "p3", providerId: "openai", accountId: "acc-1", modelId: "gpt-4o", apiKey: "sk-test" });
    expect(config.agentModels.peekModels?.()).toBeUndefined();
  });
});
