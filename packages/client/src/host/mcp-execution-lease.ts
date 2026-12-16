import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Mode = "protected" | "stdio";
type ProtectedMcpBlocker = "stdio-conflict" | "stdio-unclean";
class McpExecutionConflict extends Error {
  constructor(readonly reason: ProtectedMcpBlocker, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** Advisory only. Creation still acquires its own lease and revalidates permissions. */
export function protectedMcpBlocker(dataDir: string): ProtectedMcpBlocker | null {
  try { lstatSync(join(dataDir, "mcp-execution.sqlite")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try { acquireMcpExecutionLease(dataDir, "protected")(); return null; }
  catch (error) { if (error instanceof McpExecutionConflict) return error.reason; throw error; }
}

/** Cooperating local Hosts may share protected readers, but not a stdio executor. */
export function acquireMcpExecutionLease(dataDir: string, mode: Mode): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "mcp-execution.sqlite");
  try { closeSync(openSync(file, "wx", 0o600)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new Error("Invalid local MCP execution lock.");
  }
  const dirty = file + ".stdio-active";
  const db = new DatabaseSync(file);
  let ownsMarker = false;
  try {
    db.exec("PRAGMA busy_timeout=0");
    // Rollback-journal mode is required: WAL lets an exclusive writer coexist with readers.
    const journal = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journal !== "delete") throw new Error("Unsupported local MCP execution lock journal mode.");
    db.exec(mode === "stdio" ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
    // An unclean stdio owner may have left processes behind. An OS-released lock is
    // not evidence of clean shutdown. Keep this durable interlock across crashes.
    if (mode === "stdio") {
      try {
        closeSync(openSync(dirty, "wx", 0o600));
        ownsMarker = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Normal operation may resume; it cannot attest to an earlier owner's cleanup.
      }
    } else {
      try { lstatSync(dirty); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        let closed = false;
        return () => { if (!closed) { db.close(); closed = true; } };
      }
      throw new McpExecutionConflict("stdio-unclean", "Local stdio MCP did not shut down cleanly; isolation cannot be verified.");
    }
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) {
      throw new McpExecutionConflict("stdio-conflict", "Local stdio MCP and protected sessions cannot run concurrently in the same Host data directory.", { cause: error });
    }
    throw error;
  }
  let closed = false;
  return () => {
    if (!closed) { if (ownsMarker) unlinkSync(dirty); db.close(); closed = true; }
  };
}
