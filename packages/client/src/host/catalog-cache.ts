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

/**
 * Atomic JSON file-backed `CatalogCacheStore` for CLI/Kernel Host processes.
 * Stores one snapshot per encoded scopeKey under `<dataDir>/catalog-cache/`.
 */
export class FileCatalogCacheStore implements CatalogCacheStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "catalog-cache");
  }

  private filePath(scopeKey: string): string {
    return path.join(this.dir, `${encodeScopeKey(scopeKey)}.json`);
  }

  async read(scopeKey: string): Promise<CachedCatalogSnapshot | undefined> {
    const file = this.filePath(scopeKey);
    try {
      const raw = await fs.promises.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return undefined;
      const snap = parsed as Partial<CachedCatalogSnapshot>;
      if (
        typeof snap.scopeKey !== "string" ||
        typeof snap.checkedAt !== "number" ||
        !Array.isArray(snap.models)
      ) {
        return undefined;
      }
      return snap as CachedCatalogSnapshot;
    } catch {
      return undefined;
    }
  }

  async write(scopeKey: string, snapshot: CachedCatalogSnapshot): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    const file = this.filePath(scopeKey);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(snapshot), "utf8");
    await fs.promises.rename(tmp, file);
  }

  async delete(scopeKey: string): Promise<void> {
    await fs.promises.rm(this.filePath(scopeKey), { force: true });
  }

  async deleteByPrefix(prefix: string): Promise<void> {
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
          await fs.promises.rm(path.join(this.dir, entry), { force: true });
        }
      }),
    );
  }
}
