import { expect, it, vi } from "vitest";
import { CapabilityRegistry, Decision, type ProviderRoute } from "../../runtime/inference-api.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import { decideOpenAI } from "../../providers/openai/decision.js";
import { independentDecision } from "../fixtures/independent-decision.js";
import type { AccountStore } from "../../auth/types.js";

it("dispatches an independent Decision implementation alongside the existing OpenAI adapter without a runtime branch", async () => {
  const registry = new CapabilityRegistry();
  const store: AccountStore = { read: async () => undefined, modify: async () => undefined, delete: async () => {} };
  const runtime = new ModelRuntime(store, { capabilityRegistry: registry });
  const native: ProviderRoute = {
    capabilityId: Decision.id, profileId: "native", model: { providerId: "openai", modelId: "gpt-6-luna" },
    accountId: "fixture", endpoint: "https://api.openai.com/v1/decisions", revision: "1",
  };
  const independent: ProviderRoute = {
    ...native, profileId: "fixture", model: { providerId: "independent-fixture", modelId: "choice" },
    endpoint: "https://example.invalid/decision",
  };
  const request = { input: "stop", question: { name: "step", instructions: "Select one",
    choices: [{ value: "continue" }, { value: "stop" }] } };
  const fetch = vi.fn(async () => Response.json({
    answers: [{ type: "choice", name: "step", choice: "continue", confidence: 1,
      probabilities: [{ value: "continue", probability: 1 }, { value: "stop", probability: 0 }] }],
  }));
  registry.register(Decision, native, () => ({
    decide: input => decideOpenAI({ ...input, model: "gpt-6-luna" }, { apiKey: "fixture", fetch }),
  }));
  registry.register(Decision, independent, () => independentDecision);
  const authority = { authorize: () => ({ signal: new AbortController().signal }) };
  const a = await runtime.capability(Decision, native, authority);
  const b = await runtime.capability(Decision, independent, authority);
  await expect(a.decide(request)).resolves.toMatchObject({ type: "choice", choice: "continue" });
  await expect(b.decide(request)).resolves.toMatchObject({ type: "choice", choice: "stop" });
  expect(fetch).toHaveBeenCalledOnce();
  await expect(runtime.capability(Decision, { ...independent, accountId: "wrong" }, authority)).rejects.toThrow(/not registered/);
});
