import type { CachedCatalogSnapshot, CatalogCacheStore, ModelSpec } from '@duya/ai';

export interface SqliteLikeDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
}

interface SnapshotRow {
  scope_key: string;
  etag: string | null;
  checked_at: number;
  restrict_to_discovered: number;
  models_json: string;
}

/**
 * Desktop Host SQLite implementation of `@duya/ai`'s `CatalogCacheStore`.
 * Keeps provider-global and account-scoped discovered catalogs isolated by `scope_key`.
 */
export class SqliteCatalogCacheStore implements CatalogCacheStore {
  constructor(private readonly db: SqliteLikeDatabase) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS catalog_cache_snapshots (
        scope_key TEXT PRIMARY KEY,
        etag TEXT,
        checked_at INTEGER NOT NULL,
        restrict_to_discovered INTEGER NOT NULL DEFAULT 0,
        models_json TEXT NOT NULL
      );
    `);
  }

  async read(scopeKey: string): Promise<CachedCatalogSnapshot | undefined> {
    const row = this.db
      .prepare(
        `SELECT scope_key, etag, checked_at, restrict_to_discovered, models_json
         FROM catalog_cache_snapshots
         WHERE scope_key = ?`,
      )
      .get(scopeKey) as SnapshotRow | undefined;

    if (!row) return undefined;
    try {
      const models = JSON.parse(row.models_json) as ModelSpec[];
      if (!Array.isArray(models)) return undefined;
      return {
        scopeKey: row.scope_key,
        ...(row.etag ? { etag: row.etag } : {}),
        checkedAt: row.checked_at,
        ...(row.restrict_to_discovered === 1 ? { restrictToDiscovered: true } : {}),
        models,
      };
    } catch {
      return undefined;
    }
  }

  async write(scopeKey: string, snapshot: CachedCatalogSnapshot): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO catalog_cache_snapshots (scope_key, etag, checked_at, restrict_to_discovered, models_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           etag = excluded.etag,
           checked_at = excluded.checked_at,
           restrict_to_discovered = excluded.restrict_to_discovered,
           models_json = excluded.models_json`,
      )
      .run(
        scopeKey,
        snapshot.etag ?? null,
        snapshot.checkedAt,
        snapshot.restrictToDiscovered ? 1 : 0,
        JSON.stringify(snapshot.models),
      );
  }

  async delete(scopeKey: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM catalog_cache_snapshots WHERE scope_key = ?`)
      .run(scopeKey);
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    this.db
      .prepare(`DELETE FROM catalog_cache_snapshots WHERE scope_key LIKE ? ESCAPE '\\'`)
      .run(`${escaped}%`);
  }
}
