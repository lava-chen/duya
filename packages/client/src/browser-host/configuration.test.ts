import { expect, it, vi } from "vitest";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import { configuration } from "./configuration";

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
