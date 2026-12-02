import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteCatalogCacheStore } from '../catalog-cache-sqlite';

describe('SqliteCatalogCacheStore', () => {
  it('stores, updates, and deletes catalog snapshots by scopeKey and prefix', async () => {
    const db = new Database(':memory:');
    const store = new SqliteCatalogCacheStore(db);

    await store.write('provider:openrouter:https://openrouter.ai/api/v1', {
      scopeKey: 'provider:openrouter:https://openrouter.ai/api/v1',
      etag: '"etag-1"',
      checkedAt: 1000,
      models: [{ providerId: 'openrouter', modelId: 'openai/gpt-4o' }],
    });

    await store.write('account:acc_1:openrouter:https://openrouter.ai/api/v1', {
      scopeKey: 'account:acc_1:openrouter:https://openrouter.ai/api/v1',
      checkedAt: 2000,
      restrictToDiscovered: true,
      models: [{ providerId: 'openrouter', modelId: 'anthropic/claude-sonnet-4' }],
    });

    const providerSnap = await store.read('provider:openrouter:https://openrouter.ai/api/v1');
    expect(providerSnap?.etag).toBe('"etag-1"');
    expect(providerSnap?.models[0]?.modelId).toBe('openai/gpt-4o');

    const accountSnap = await store.read('account:acc_1:openrouter:https://openrouter.ai/api/v1');
    expect(accountSnap?.restrictToDiscovered).toBe(true);

    await store.deleteByPrefix('account:acc_1:');
    expect(await store.read('account:acc_1:openrouter:https://openrouter.ai/api/v1')).toBeUndefined();
    expect(await store.read('provider:openrouter:https://openrouter.ai/api/v1')).toBeDefined();

    db.close();
  });
});
