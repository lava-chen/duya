import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { builtinProviders, createOpenAiCompatibleDiscovery } from "@duya/ai";
import { HostModelRegistryService } from "./model-registry.js";
import type { HostCatalogModel } from "@duya/ui";

const maxDisabled = 2048;
export function desktopModelCatalog(dataDir: string, fetchImpl: typeof fetch = fetch) {
  const registry = new HostModelRegistryService({ dataDir, providers: builtinProviders.map(provider => provider.id !== "openai-compatible" ? provider : {
    ...provider,
    // A custom connection uses its stored API root, including any reverse proxy prefix.
    async discoverModels(ctx) {
      const root = new URL(ctx.baseUrl);
      root.pathname = root.pathname.replace(/\/+$/u, "") + "/models";
      return createOpenAiCompatibleDiscovery("openai-compatible", { restrictToDiscovered: true })({
        ...ctx, baseUrl: "https://placeholder.invalid/v1",
        fetchImpl: (_url, init) => (ctx.fetchImpl ?? fetch)(root, init),
      });
    },
  }) });
  const disabledPath = join(dataDir, "disabled-models.json");
  const endpointFetch: typeof fetch = (input, init) => fetchImpl(input, { ...init, redirect: "error" });
  const lastAttempt = new Map<string, number>();
  let pending: Promise<unknown> = Promise.resolve();
  async function disabled() {
    try {
      const raw = await readFile(disabledPath, "utf8");
      if (raw.length > 1024 * 1024) throw new Error("Model preferences are too large");
      const result: unknown = JSON.parse(raw);
      if (!Array.isArray(result) || result.length > maxDisabled || result.some(row => typeof row !== "string" || row.length > 2048)) throw new Error("Invalid model preferences");
      return result as string[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  const key = (item: {providerId: string; accountId?: string; modelId: string; baseUrl?: string}) =>
    JSON.stringify([item.providerId, item.accountId ?? null, item.modelId, item.baseUrl ?? null]);
  return {
    async list(force = false) {
      const omitted = await disabled();
      const profiles = registry.listRegisteredProfiles();
      const accounts = await registry.runtime.listReadyAccounts();
      const catalog = (await Promise.all(accounts.map(async account => {
        const provider = registry.listProviders().find(item => item.id === account.providerId);
        if (!provider) return [];
        const custom = account.providerId === "openai-compatible";
        const endpoints = custom ? new Set([...(account.endpointBaseUrl ? [account.endpointBaseUrl] : []), ...profiles.flatMap(profile => ("accountId" in profile && profile.accountId === account.accountId && profile.baseUrlOverride) ? [profile.baseUrlOverride] : [])]) : new Set([undefined]);
        return (await Promise.all([...endpoints].map(async baseUrl => {
          if (baseUrl) {
            let parsed: URL;
            try { parsed = new URL(baseUrl); } catch { return []; }
            if (parsed.origin !== account.endpointOrigin || parsed.username || parsed.password || parsed.search || parsed.hash ||
                !(parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)))) return [];
          }
          const scope = JSON.stringify([account.accountId,baseUrl]);
          const last = lastAttempt.get(scope) ?? 0;
          if (provider.discoverModels && (force || Date.now() - last > 60_000)) {
            lastAttempt.set(scope, Date.now());
            // A failed or unsupported list endpoint does not invalidate the login.
            await registry.runtime.refreshModels({
              providerIds: [account.providerId], accountId: account.accountId, baseUrlOverride: baseUrl,
              force, fetchImpl: endpointFetch, signal: AbortSignal.timeout(6_000),
            }).catch(() => undefined);
          }
          const specs = await registry.listModels({ providerId: account.providerId, accountId: account.accountId, baseUrlOverride: baseUrl });
          const discovered = specs.some(spec => spec.source === "account_discovered");
          return specs.filter(spec => !discovered || spec.source === "account_discovered").map(spec => {
            const row: HostCatalogModel = { providerId: account.providerId, accountId: account.accountId, modelId: spec.modelId, baseUrl,
              displayName: spec.displayName, supportsTools: spec.capabilities?.supportsTools, contextWindow: spec.capabilities?.contextWindow, supportsThinking: spec.capabilities?.thinking?.supported, reasoningEfforts: spec.capabilities?.thinking?.effortLevels,
              source: spec.source === "account_discovered" ? "account" : spec.source === "provider_discovered" ? "provider" : "builtin" };
            return { ...row, enabled: !omitted.includes(key(row)) };
          });
        }))).flat();
      }))).flat();
      return { catalog, disabledModels: omitted };
    },
    async setEnabled(routeKey: string, enabled: boolean) {
      if (routeKey.length > 2048) throw new Error("Invalid model selection");
      const parts: unknown = JSON.parse(routeKey);
      if (!Array.isArray(parts) || parts.length !== 4 || typeof parts[0] !== "string" || !parts[0] ||
        typeof parts[2] !== "string" || !parts[2] || ![parts[1], parts[3]].every(value => value === null || typeof value === "string") ||
        JSON.stringify(parts) !== routeKey) throw new Error("Invalid model selection");
      const task = pending.then(async () => {
        const state = new Set(await disabled());
        if (enabled) state.delete(routeKey); else state.add(routeKey);
        if (state.size > maxDisabled) throw new Error("Too many disabled models");
        const temp = join(dataDir, `disabled-models.${randomUUID()}.tmp`);
        try {
          await writeFile(temp, JSON.stringify([...state].sort()), { mode: 0o600, flag: "wx" });
          await rename(temp, disabledPath);
        } finally { await rm(temp, { force: true }); }
      });
      pending = task.catch(() => {});
      await task;
    },
  };
}
