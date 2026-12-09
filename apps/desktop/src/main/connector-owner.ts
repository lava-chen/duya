import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The provider and OAuth store share the same owner per real data directory,
// even if two Desktop profiles (or process IDs) bypass Electron's app lock.
// The database holds no data or credentials. The OS releases its lock on exit.
export function acquireConnectorOwner(root: string): () => void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, "remote-mcp-owner.sqlite");
  try { closeSync(openSync(file, "wx", 0o600)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(file).isFile()) throw new Error("Invalid connector ownership file.");
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new Error("Another Duya process owns this connector store. Use that process or a separate data directory.");
    }
    throw error;
  }
  return () => db.close();
}
