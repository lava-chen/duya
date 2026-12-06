import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRouterOAuth } from "@duya/ai/auth";
import { formatModelProfileLabel, loadModelProfiles, loadRegisteredProfiles, saveRegisteredProfiles } from "./config.js";
import { HostModelRegistryService } from "./model-registry.js";

describe("HostModelRegistryService & FileAccountStore", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps legacy profiles with providerId usable alongside account-backed profiles", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-registry-legacy-"));
    tempDirs.push(dir);
    const legacy = { id: "legacy", protocol: "openai" as const, providerId: "openai", upstreamModel: "gpt-4o", apiKey: "test-key" };
    saveRegisteredProfiles(dir, [legacy]);
    expect(formatModelProfileLabel(legacy)).toEqual({ protocol: "openai", upstreamModel: "gpt-4o" });
    expect(formatModelProfileLabel({ id: "account", providerId: "openrouter", modelId: "custom/model", accountId: "account" }))
      .toEqual({ protocol: "openrouter", upstreamModel: "custom/model" });
    const service = new HostModelRegistryService({ dataDir: dir, providers: [] });
    expect(await service.listReadyProviderIds()).toContain("openai");
  });

  it("saves a stable session-only catalog profile without changing the default", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-catalog-selection-"));
    tempDirs.push(dir);
    const service = new HostModelRegistryService({ dataDir: dir });
    await expect(service.saveCatalogSelection("openai", "gpt-4o-mini")).rejects.toThrow("through /login");
    await service.loginApiKey({ providerId: "openai", apiKey: "mock-key", fetchImpl: async () => Response.json({ data: [] }) });
    const initial = loadModelProfiles(dir)[0];
    const first = await service.saveCatalogSelection("openai", "gpt-4o-mini");
    expect(loadModelProfiles(dir)[0]).toEqual(initial);
    expect(await service.saveCatalogSelection("openai", "gpt-4o-mini")).toEqual(first);
    expect(service.listRegisteredProfiles()).toHaveLength(1);
    await service.logout("openai");
    await expect(service.saveCatalogSelection("openai", "gpt-4o-mini")).rejects.toThrow("through /login");
  });

  it("persists OAuth login, auto-discovers models, registers profiles to models.json, and cleans up on logout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-registry-"));
    tempDirs.push(dir);

    const fetchImpl: typeof fetch = async (url) => {
      const target = String(url);
      if (target === "https://openrouter.ai/api/v1/auth/keys") {
        return Response.json({ key: "sk-or-live-test" });
      }
      if (target === "https://openrouter.ai/api/v1/models/user") {
        return Response.json({
          data: [
            {
              id: "anthropic/claude-sonnet-4",
              name: "Claude Sonnet 4 (Account)",
              context_length: 200_000,
              pricing: { prompt: "0.000003", completion: "0.000015" },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const service = new HostModelRegistryService({
      dataDir: dir,
      providers: [
        {
          id: "openrouter",
          family: "openai-chat",
          baseUrl: "https://openrouter.ai/api/v1",
          oauth: openRouterOAuth(fetchImpl),
          async discoverModels(ctx) {
            const { discoverOpenRouterModels } = await import("@duya/ai");
            return discoverOpenRouterModels(ctx);
          },
        },
      ],
    });

    const loginRes = await service.loginOAuth({
      providerId: "openrouter",
      fetchImpl,
      driver: {
        async authorize(_authUrl, cbUrl) {
          const cb = new URL(cbUrl);
          cb.searchParams.set("code", "auth_code_or");
          return cb.href;
        },
      },
    });
    expect(loginRes.meta).toMatchObject({ accountId: "openrouter", providerId: "openrouter", status: "ready" });
    expect(await service.listAccounts()).toHaveLength(1);
    expect(await service.listReadyProviderIds()).toEqual(["openrouter"]);
    const availableAfterLogin = await service.listAvailableModels();
    expect(availableAfterLogin.map((m) => m.modelId)).toEqual(["anthropic/claude-sonnet-4"]);

    // Register model into models.json
    const reg = await service.registerModel({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      profileId: "or-sonnet",
      contextWindow: 300_000,
    });
    expect(reg.profile).toMatchObject({
      id: "or-sonnet",
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "openrouter",
      contextWindow: 300_000,
    });
    expect(reg.spec.capabilities?.contextWindow).toBe(300_000);
    expect(reg.spec.source).toBe("user_override");

    const diskProfiles = loadRegisteredProfiles(dir);
    expect(diskProfiles).toHaveLength(1);
    expect(diskProfiles[0]?.id).toBe("or-sonnet");
    expect(JSON.stringify(diskProfiles)).not.toContain("sk-or-live-test");

    // Logout removes stored account and account catalog cache
    await service.logout("openrouter");
    expect(await service.listAccounts()).toHaveLength(0);
    expect(await service.listAvailableModels()).toEqual([]);
  });
});
