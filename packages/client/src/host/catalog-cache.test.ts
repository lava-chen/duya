import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileCatalogCacheStore } from "./catalog-cache.js";

describe("FileCatalogCacheStore", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists snapshots atomically and cleans account scopes by prefix", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-catalog-cache-"));
    dirs.push(dir);
    const store = new FileCatalogCacheStore(dir);

    await store.write("provider:openrouter:https://openrouter.ai/api/v1", {
      scopeKey: "provider:openrouter:https://openrouter.ai/api/v1",
      etag: '"v1"',
      checkedAt: 100,
      models: [{ providerId: "openrouter", modelId: "openai/gpt-4o" }],
    });
    await store.write("account:acc_1:openrouter:https://openrouter.ai/api/v1", {
      scopeKey: "account:acc_1:openrouter:https://openrouter.ai/api/v1",
      checkedAt: 200,
      restrictToDiscovered: true,
      models: [{ providerId: "openrouter", modelId: "anthropic/claude-sonnet-4" }],
    });

    const loaded = await store.read("account:acc_1:openrouter:https://openrouter.ai/api/v1");
    expect(loaded?.restrictToDiscovered).toBe(true);
    expect(loaded?.models).toHaveLength(1);

    await store.deleteByPrefix("account:acc_1:");
    expect(await store.read("account:acc_1:openrouter:https://openrouter.ai/api/v1")).toBeUndefined();
    expect(await store.read("provider:openrouter:https://openrouter.ai/api/v1")).toBeDefined();
  });
});
