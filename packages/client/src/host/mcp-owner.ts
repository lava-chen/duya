import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensureMcpProviders, type EnsureMcpProvidersOptions, type McpHostHandle } from "./mcp.js";

async function canBind(socket: string): Promise<boolean> {
  try {
    if (!fs.lstatSync(socket).isSocket()) return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT";
  }
  return new Promise(resolve => {
    const probe = net.createConnection(socket);
    probe.once("connect", () => { probe.destroy(); resolve(false); });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy(); resolve(error.code === "ENOENT" || error.code === "ECONNREFUSED");
    });
    probe.setTimeout(350, () => { probe.destroy(); resolve(false); });
  });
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
  try {
    return await canBind(socketPath) ? await ensureMcpProviders({ ...options, socketPath }) : null;
  } finally { fs.rmdirSync(lock); }
}
