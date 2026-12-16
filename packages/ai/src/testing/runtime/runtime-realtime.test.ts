import { describe, expect, it, vi } from "vitest";
import { ModelRuntime, type ProviderDefinition } from "../../runtime/model-runtime.js";
import type { AccountStore, AuthAccount } from "../../auth/types.js";
import type { ModelProfile } from "../../core/schema.js";
import type { RealtimeSession } from "../../inference/realtime/protocol.js";

const profile: ModelProfile = { id: "live", providerId: "google", accountId: "personal", modelId: "gemini-4-live" };
const meta = { accountId: "personal", providerId: "google", authType: "api_key", label: "Personal", status: "ready" } as const;
const account: AuthAccount = { meta, credential: { type: "api_key", key: "fixture-key" } };

function setup(current = account) {
  const read = vi.fn<AccountStore["read"]>().mockResolvedValue(current);
  const store: AccountStore = { read, modify: vi.fn(), delete: vi.fn() };
  const session = {} as RealtimeSession;
  const open = vi.fn().mockResolvedValue(session);
  const createAdapter = vi.fn(() => ({ open }));
  const provider: ProviderDefinition = {
    id: "google",
    family: "openai-chat",
    baseUrl: "https://example.invalid/completion",
    realtime: { supportsModel: (id) => id === "gemini-4-live", createAdapter },
  };
  return { runtime: new ModelRuntime(store, [provider]), read, createAdapter, open, session };
}

describe("Host realtime model runtime", () => {
  it("routes an explicitly supported model through its first-party account", async () => {
    const { runtime, createAdapter, open, session } = setup();
    expect(runtime.supportsRealtimeProfile(profile)).toBe(true);
    await expect(runtime.openRealtimeSession(profile, { instructions: "Describe the current view" })).resolves.toBe(session);
    expect(createAdapter).toHaveBeenCalledExactlyOnceWith("fixture-key");
    expect(open).toHaveBeenCalledExactlyOnceWith({ modelId: "gemini-4-live", instructions: "Describe the current view" });
  });

  it("rejects completion-only or custom endpoints before reading credentials", async () => {
    const { runtime, read, createAdapter } = setup();
    await expect(runtime.openRealtimeSession({ ...profile, modelId: "completion-only" })).rejects.toThrow(/does not support/);
    await expect(runtime.openRealtimeSession({ ...profile, baseUrlOverride: "https://example.invalid" })).rejects.toThrow(/does not support/);
    expect(read).not.toHaveBeenCalled();
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it("never passes accounts for another provider or custom origin to the adapter", async () => {
    for (const metaOverride of [{ providerId: "openai" }, { endpointOrigin: "https://example.invalid" }]) {
      const { runtime, createAdapter } = setup({ ...account, meta: { ...meta, ...metaOverride } });
      await expect(runtime.openRealtimeSession(profile)).rejects.toThrow(/first-party/);
      expect(createAdapter).not.toHaveBeenCalled();
    }
  });

  it("never resolves an account for an aborted open", async () => {
    const { runtime, read } = setup();
    await expect(runtime.openRealtimeSession(profile, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Host Decisions routing", () => {
  const decisionProfile = { ...profile, providerId: "openai", modelId: "gpt-6-luna" };
  const request = {
    input: "The walkthrough is visibly at its success step.",
    question: {
      name: "completion",
      instructions: "Is task completion visible?",
      choices: [{ value: "done" }, { value: "not_done" }],
    },
  };

  it("keeps public realtime routes separate from the Decisions model", () => {
    const runtime = new ModelRuntime({ read: vi.fn(), modify: vi.fn(), delete: vi.fn() });
    expect(runtime.supportsRealtimeProfile({ ...decisionProfile, modelId: "gpt-realtime-2.1" })).toBe(true);
    expect(runtime.supportsRealtimeProfile(profile)).toBe(true);
    expect(runtime.supportsRealtimeProfile(decisionProfile)).toBe(false);
  });

  it("sends a first-party decision once and does not retry refusal", async () => {
    const runtime = new ModelRuntime({
      read: vi.fn().mockResolvedValue({ ...account, meta: { ...meta, providerId: "openai" } }),
      modify: vi.fn(), delete: vi.fn(),
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      answers: [{ name: "completion", type: "refusal" }],
    }));
    await expect(runtime.decide(decisionProfile, request, { fetch: fetchImpl }))
      .resolves.toEqual({ type: "unknown", reason: "refused" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/decisions");
  });

  it("does not read credentials for custom endpoints", async () => {
    const read = vi.fn();
    const runtime = new ModelRuntime({ read, modify: vi.fn(), delete: vi.fn() });
    await expect(runtime.decide({ ...decisionProfile, baseUrlOverride: "https://example.invalid" }, request))
      .rejects.toThrow(/first-party/);
    expect(read).not.toHaveBeenCalled();
  });
});
