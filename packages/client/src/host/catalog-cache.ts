import fs from "node:fs";
import path from "node:path";
import type { CachedCatalogSnapshot, CatalogCacheStore } from "@duya/ai";

function encodeScopeKey(scopeKey: string): string {
  return Buffer.from(scopeKey, "utf8").toString("base64url");
}

function decodeFilename(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  try {
    return Buffer.from(fileName.slice(0, -5), "base64url").toString("utf8");
  } catch {
    return null;
  }
}

interface CatalogCacheEntry {
  mtimeMs: number;
  size: number;
  snapshot: CachedCatalogSnapshot;
}

/**
 * Atomic JSON file-backed `CatalogCacheStore` for CLI/Kernel Host processes.
 * Stores one snapshot per encoded scopeKey under `<dataDir>/catalog-cache/`.
 */
export class FileCatalogCacheStore implements CatalogCacheStore {
  private readonly dir: string;
  // Validated by (mtimeMs, size) so repeated reads skip readFile + JSON.parse and reuse the same snapshot identity for WeakMap indexing.
  private readonly cache = new Map<string, CatalogCacheEntry>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "catalog-cache");
  }

  private filePath(scopeKey: string): string {
    return path.join(this.dir, `${encodeScopeKey(scopeKey)}.json`);
  }

  async read(scopeKey: string): Promise<CachedCatalogSnapshot | undefined> {
    const file = this.filePath(scopeKey);
    try {
      const stat = await fs.promises.stat(file);
      const cached = this.cache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.snapshot;
      }
      const raw = await fs.promises.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") {
        this.cache.delete(file);
        return undefined;
      }
      const snap = parsed as Partial<CachedCatalogSnapshot>;
      if (
        typeof snap.scopeKey !== "string" ||
        typeof snap.checkedAt !== "number" ||
        !Array.isArray(snap.models)
      ) {
        this.cache.delete(file);
        return undefined;
      }
      const valid = snap as CachedCatalogSnapshot;
      this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, snapshot: valid });
      return valid;
    } catch {
      this.cache.delete(file);
      return undefined;
    }
  }

  async write(scopeKey: string, snapshot: CachedCatalogSnapshot): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    const file = this.filePath(scopeKey);
    const stored = structuredClone(snapshot);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(stored), "utf8");
    await fs.promises.rename(tmp, file);
    try {
      const stat = await fs.promises.stat(file);
      this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, snapshot: stored });
    } catch {
      this.cache.delete(file);
    }
  }

  async delete(scopeKey: string): Promise<void> {
    const file = this.filePath(scopeKey);
    this.cache.delete(file);
    await fs.promises.rm(file, { force: true });
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    for (const file of this.cache.keys()) {
      const decoded = decodeFilename(path.basename(file));
      if (decoded && decoded.startsWith(prefix)) {
        this.cache.delete(file);
      }
    }
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.dir);
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const decoded = decodeFilename(entry);
        if (decoded && decoded.startsWith(prefix)) {
          const fullPath = path.join(this.dir, entry);
          this.cache.delete(fullPath);
          await fs.promises.rm(fullPath, { force: true });
        }
      }),
    );
  }
}
