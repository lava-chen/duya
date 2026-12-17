import fs, { renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { acquireMcpExecutionLease } from "./mcp-execution-lease.js";
import { ensureMcpProviders, type EnsureMcpProvidersOptions, type McpHostHandle } from "./mcp.js";

async function socketState(socket: string): Promise<"free" | "active" | "unknown"> {
  try {
    if (!fs.lstatSync(socket).isSocket()) return "unknown";
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "free" : "unknown";
  }
  return new Promise(resolve => {
    const probe = net.createConnection(socket);
    probe.once("connect", () => { probe.destroy(); resolve("active"); });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy(); resolve(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "free" : "unknown");
    });
    probe.setTimeout(350, () => { probe.destroy(); resolve("unknown"); });
  });
}

function socketIdentity(socket: string) {
  const stat = fs.lstatSync(socket, { bigint: true });
  if (!stat.isSocket() || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
    throw new Error("Invalid local MCP provider socket.");
  }
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

/** An existing owner is reusable only if it published its protected mode for this socket. */
export async function hasProtectedMcpOwner(dataDir: string): Promise<boolean> {
  const socket = path.join(dataDir, "mcp-provider.sock");
  const marker = socket + ".protected";
  let fd: number | undefined;
  try {
    fd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) return false;
    const proof = fs.readFileSync(fd, "utf8");
    return proof === socketIdentity(socket) && await socketState(socket) === "active" && proof === socketIdentity(socket);
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Guard the provider socket before its low-level bind routine cleans a stale path. */
export async function startOwnedMcp(options: EnsureMcpProvidersOptions): Promise<McpHostHandle | null> {
  const socketPath = options.socketPath ?? path.join(options.dataDir, "mcp-provider.sock");
  const lock = socketPath + ".starting";
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  const marker = socketPath + ".protected";
  try {
    if (await socketState(socketPath) !== "free") return null;
    // A protected owner can never hot-reload into unsandboxed execution. Invalid
    // isolation configs are rejected by the trusted launcher, not retried as legacy stdio.
    const protectedOwner = options.allowStdio === false || !(options.servers ?? []).some(spec =>
      spec.enabled !== false && spec.transport.type === "stdio" && spec.transport.workspaceIsolation === undefined);
    const release = acquireMcpExecutionLease(options.dataDir, protectedOwner ? "protected" : "stdio");
    let provider: McpHostHandle | undefined;
    try {
      fs.rmSync(marker, { force: true });
      provider = await ensureMcpProviders({
        ...options, socketPath, allowStdio: !protectedOwner, enableWorkspaceStdio: true,
      });
      if (protectedOwner) {
        const tmp = marker + "." + randomUUID();
        try {
          writeFileSync(tmp, socketIdentity(socketPath), { mode: 0o600, flag: "wx" });
          renameSync(tmp, marker);
        } finally { fs.rmSync(tmp, { force: true }); }
      }
      const owned = provider;
      let closing: Promise<void> | undefined;
      return { ...owned, stop: () => closing ??= (async () => {
        // Leave no reusable proof for an endpoint that is shutting down.
        fs.rmSync(marker, { force: true });
        await owned.stop();
        release();
      })() };
    } catch (error) {
      if (provider) await provider.stop();
      release();
      throw error;
    }
  } finally { fs.rmdirSync(lock); }
}
