import { describe, expect, it } from "vitest";
import { BUILTIN_MODEL_SPECS } from "../../catalog/builtin.js";
import { ModelRuntime, builtinProviders } from "../../runtime/model-runtime.js";
import { CapabilityRegistry } from "../../runtime/capability-registry.js";
import { Action } from "../../inference/action/index.js";
import type { AccountStore } from "../../auth/types.js";

const store: AccountStore = { async read() { return undefined; }, async modify() {}, async delete() {} };

describe("unified capability catalog", () => {
  it("preserves all legacy Generation identities and merges Luna exactly once", async () => {
    const runtime = new ModelRuntime(store);
    const legacy = await runtime.listModels();
    const generation = await runtime.listModelCapabilities({ interface: "generation" });
    const keys = (rows: readonly { providerId: string; modelId: string }[]) => rows.map(x => JSON.stringify([x.providerId, x.modelId])).sort();
    expect(keys(generation)).toEqual(keys(BUILTIN_MODEL_SPECS));
    expect(legacy).toHaveLength(BUILTIN_MODEL_SPECS.length);
    const decisions = await runtime.listModelCapabilities({ providerId: "openai", interface: "decision" });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.modelId).toBe("gpt-6-luna");
    expect(decisions[0]?.interfaces.map(x => x.kind)).toEqual(["generation", "decision", "decision"]);
    expect(decisions[0]?.interfaces.filter(x => x.kind === "decision").every(x => x.rates === undefined)).toBe(true);
  });

  it("filters capabilities without conflating adapter shape with per-model support", async () => {
    const runtime = new ModelRuntime(store);
    const batch = await runtime.listModelCapabilities({ interface: "decision", capabilities: { batch: true, questionKind: "score" } });
    expect(batch.map(m => m.modelId).sort()).toEqual(["liquid/d1.2", "typesafe/jev-1.14"]);
    expect((await runtime.listModelCapabilities({ interface: "realtime", capabilities: { tools: true } })).map(m => m.modelId))
      .toEqual(["gemini-4-live"]);
    expect((await runtime.listModelCapabilities({ interface: "action", capabilities: { episodeReset: true } })).map(m => m.modelId))
      .toEqual(["dexter-local"]);
    expect(runtime.isGenerationCatalogModel("google", "gemini-4-live")).toBe(false);
    expect(runtime.isGenerationCatalogModel("openai", "gpt-6-luna")).toBe(true);
  });

  it("rejects catalog declarations with no matching adapter, and doesn't inherit a reviewed route at a custom endpoint", async () => {
    const openai = builtinProviders.find(provider => provider.id === "openai")!;
    expect(() => new ModelRuntime(store, [{ ...openai, decision: undefined }])).toThrow(/no matching route/);
    expect(await new ModelRuntime(store).listModelCapabilities({ interface: "decision", providerId: "openai" },
      { baseUrlOverride: "https://invalid.example/v1" })).toEqual([]);
  });

  it("uses registered Action identities without exposing route details or treating user overrides as routes", async () => {
    const capabilityRegistry = new CapabilityRegistry();
    capabilityRegistry.register(Action, {
      profileId: "private-profile", accountId: "private-account", capabilityId: Action.id, revision: "1",
      model: { providerId: "dexter", modelId: "local-installation" }, endpoint: "http://127.0.0.1:8765/ws",
    }, () => { throw new Error("catalog must never open the provider"); });
    const runtime = new ModelRuntime(store, { capabilityRegistry, userOverrides: [{
      providerId: "dexter", modelId: "unregistered", interfaces: [{ id: Action.id, protocol: "fake" }],
    }] });
    const actions = await runtime.listModelCapabilities({ interface: "action" });
    expect(actions.map(m => m.modelId)).toEqual(["dexter-local", "local-installation"]);
    expect(JSON.stringify(actions)).not.toMatch(/8765|private-|unregistered/);
    expect(actions[1]?.source).toBe("user_override");
  });
});
