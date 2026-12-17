import type { ModelSpec } from "../core/schema.js";

export interface CachedCatalogSnapshot {
  scopeKey: string;
  etag?: string;
  checkedAt: number;
  /** When true, discovered list defines the exact set of available models for this scope. */
  restrictToDiscovered?: boolean;
  models: ModelSpec[];
}

/**
 * Host supplies persistent storage (SQLite or local file cache).
 * `@duya/ai` stays free of filesystem and database implementations.
 */
export interface CatalogCacheStore {
  read(scopeKey: string): Promise<CachedCatalogSnapshot | undefined>;
  write(scopeKey: string, snapshot: CachedCatalogSnapshot): Promise<void>;
  delete(scopeKey: string): Promise<void>;
  /** Removes every snapshot whose scopeKey starts with `prefix` (e.g. account logout cleanup). */
  deleteByPrefix?(prefix: string): Promise<void>;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function providerCatalogScopeKey(providerId: string, baseUrl: string): string {
  return `provider:${providerId.trim().toLowerCase()}:${normalizeBaseUrl(baseUrl)}`;
}

export function accountCatalogScopePrefix(accountId: string): string {
  return `account:${accountId}:`;
}

export function accountCatalogScopeKey(accountId: string, providerId: string, baseUrl: string): string {
  return `${accountCatalogScopePrefix(accountId)}${providerId.trim().toLowerCase()}:${normalizeBaseUrl(baseUrl)}`;
}

export class InMemoryCatalogCacheStore implements CatalogCacheStore {
  private readonly entries = new Map<string, CachedCatalogSnapshot>();

  async read(scopeKey: string): Promise<CachedCatalogSnapshot | undefined> {
    const entry = this.entries.get(scopeKey);
    return entry ? structuredClone(entry) : undefined;
  }

  async write(scopeKey: string, snapshot: CachedCatalogSnapshot): Promise<void> {
    this.entries.set(scopeKey, structuredClone(snapshot));
  }

  async delete(scopeKey: string): Promise<void> {
    this.entries.delete(scopeKey);
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }
}
