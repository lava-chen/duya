import fs from "node:fs";
import path from "node:path";
import type { AuthAccountMeta } from "@duya/ai";
import type { AccountStore, AuthAccount } from "@duya/ai/auth";

/**
 * Host-owned file-backed `AccountStore` storing credentials in `<dataDir>/accounts.json`
 * with `0o600` file mode and serialized per-instance read-modify-write mutations.
 */
export class FileAccountStore implements AccountStore {
  private readonly filePath: string;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "accounts.json");
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const op = this.tail.then(fn, fn);
    this.tail = op.catch(() => {});
    return op;
  }

  private async readMap(): Promise<Record<string, AuthAccount>> {
    try {
      const raw = await fs.promises.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, AuthAccount>;
    } catch {
      return {};
    }
  }

  private async writeMap(map: Record<string, AuthAccount>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.promises.chmod(tmp, 0o600).catch(() => {});
    await fs.promises.rename(tmp, this.filePath);
  }

  async read(accountId: string): Promise<AuthAccount | undefined> {
    return this.enqueue(async () => {
      const map = await this.readMap();
      const found = map[accountId];
      return found ? structuredClone(found) : undefined;
    });
  }

  async list(): Promise<AuthAccountMeta[]> {
    return this.enqueue(async () => {
      const map = await this.readMap();
      return Object.values(map).map((entry) => ({ ...entry.meta }));
    });
  }

  async modify(
    accountId: string,
    update: (current: AuthAccount | undefined) => Promise<AuthAccount | undefined>,
  ): Promise<AuthAccount | undefined> {
    return this.enqueue(async () => {
      const map = await this.readMap();
      const current = map[accountId] ? structuredClone(map[accountId]) : undefined;
      const next = await update(current);
      if (next === undefined) {
        delete map[accountId];
      } else {
        map[accountId] = structuredClone(next);
      }
      await this.writeMap(map);
      return next ? structuredClone(next) : undefined;
    });
  }

  async delete(accountId: string): Promise<void> {
    await this.enqueue(async () => {
      const map = await this.readMap();
      if (!(accountId in map)) return;
      delete map[accountId];
      await this.writeMap(map);
    });
  }
}
