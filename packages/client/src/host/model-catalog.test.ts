import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createModelCatalogClient } from "@duya-ai/client-sdk/models";
import { desktopModelCatalog } from "./model-catalog.js";
import { FileAccountStore } from "./account-store.js";
import { saveRegisteredProfiles } from "./config.js";

it("reads the same catalog through the SDK without making vendor requests or exposing credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duya-model-catalog-"));
  try {
    const store = new FileAccountStore(dir);
    for (const [accountId, providerId] of [["key", "openrouter"], ["other", "openai-compatible"]]) {
      await store.modify(accountId!, async () => ({
        meta: { providerId: providerId!, accountId: accountId!, label: accountId!, status: "ready", authType: "api_key",
          ...(accountId === "other" ? { endpointOrigin: "http://127.0.0.1:8765", endpointBaseUrl: "http://127.0.0.1:8765/v1" } : {}) },
        credential: { type: "api_key", key: "secret-test-key" },
      }));
    }
    await store.modify("oauth", async () => ({ meta: { providerId: "openai", accountId: "oauth", label: "OAuth", status: "ready", authType: "oauth" },
      credential: { type: "oauth", accessToken: "secret-test-oauth", refreshToken: "secret-refresh", expiresAt: Date.now() + 999_999 } }));
    saveRegisteredProfiles(dir, [{ providerId: "openai-compatible", accountId: "other", modelId: "my-local", id: "local-profile", baseUrlOverride: "http://127.0.0.1:8765/v1" }]);
    const endpoint = vi.fn(async () => { throw new Error("vendor call from catalog"); });
    const port = desktopModelCatalog(dir, endpoint);
    const { models } = createModelCatalogClient(port);
    const batch = await models.list({ interface: "decision", capabilities: { batch: true } });
    expect(batch).toHaveLength(2);
    expect(batch[0]?.connections).toEqual([{ accountId: "key", accountState: "ready", modelListing: "unverified", enabled: true, interface: "decision" }]);
    const realtime = await models.list({ interface: "realtime" });
    expect(realtime).toHaveLength(2);
    expect(realtime.every(row => row.connections.length === 0)).toBe(true);
    const local = await models.list({ interface: "generation", providerId: "openai-compatible" });
    expect(local.find(x => x.modelId === "my-local")).toMatchObject({ source: "user_override", connections: [{ accountId: "other", modelListing: "unverified" }] });
    expect(JSON.stringify([batch, realtime, local])).not.toMatch(/secret-test|secret-refresh/);
    await port.setEnabled(JSON.stringify(["openrouter", "key", "typesafe/jev-1.14", null]), false);
    expect((await models.list({ interface: "decision" })).find(x => x.modelId === "typesafe/jev-1.14")?.connections[0]?.enabled).toBe(false);
    expect(endpoint).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
