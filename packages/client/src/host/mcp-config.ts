import { openIsolatedCodegraph } from "./isolated-codegraph.js";
import { acquireMcpExecutionLease } from "./mcp-execution-lease.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertValidServerId, McpManager, validateMcpHttpUrl, type McpRuntimeServerSpec } from "@duya/mcp";
import { loadMcpServers } from "./config.js";

export type McpInstallInput = {
  id: string;
  transport: { kind: "http"; url: string; allowLoopback?: boolean } |
    { kind: "stdio"; command: string; args: readonly string[]; cwd?: string };
  enabled?: boolean;
};

type JsonObject = Record<string, unknown>;
const fileLimit = 1_048_576;

function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configFile(dataDir: string) { return path.join(dataDir, "mcp.json"); }

function readUserFile(file: string): { wrapper?: JsonObject; servers: unknown[] } {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: [] };
    throw new Error("Could not read MCP configuration.");
  }
  if (!stat.isFile() || stat.size > fileLimit) throw new Error("MCP configuration must be a regular file under 1 MiB.");
  let json: unknown;
  try { json = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("Invalid MCP configuration JSON. No changes were made."); }
  if (Array.isArray(json)) return { servers: json };
  if (record(json) && Array.isArray(json.servers)) return { wrapper: json, servers: json.servers };
  throw new Error("MCP configuration must be an array or an object with a servers array.");
}

/** CLI and local host mutations share the same writer and never overwrite malformed configuration. */
function changeUserFile<T>(dataDir: string, change: (servers: unknown[]) => T): T {
  const file = configFile(dataDir);
  const lock = file + ".lock";
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("MCP configuration is locked. Retry after the other editor has finished.", { cause: error });
    }
    throw error;
  }
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    const { wrapper, servers } = readUserFile(file);
    const result = change(servers);
    const bytes = JSON.stringify(wrapper ? { ...wrapper, servers } : servers, null, 2) + "\n";
    if (Buffer.byteLength(bytes) > fileLimit) throw new Error("MCP configuration would exceed 1 MiB.");
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(temp, file);
    return result;
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    fs.rmdirSync(lock);
  }
}

function safeText(value: string, max: number, name: string, allowEmpty = false): string {
  if (value.length > max || /[\u0000-\u001f\u007f]/.test(value) || (!allowEmpty && !value.trim())) {
    throw new Error("Invalid MCP " + name + ".");
  }
  return value;
}

export function buildMcpInstallSpec(input: McpInstallInput): McpRuntimeServerSpec {
  const id = input.id;
  assertValidServerId(id);
  const transport = input.transport;
  const common = { id, enabled: input.enabled !== false, origin: { kind: "user" } as const };
  if (transport.kind === "http") {
    const raw = safeText(transport.url, 2048, "URL");
    const url = validateMcpHttpUrl(raw, id, transport.allowLoopback === true);
    if (url.username || url.password || url.search || url.hash) throw new Error("MCP URLs must not include credentials, query parameters or fragments. Configure credentials separately.");
    return { ...common, transport: {
      type: "streamable-http", url: url.href,
      ...(transport.allowLoopback ? { allowInsecureLocalhost: true } : {}),
    } };
  }
  const command = safeText(transport.command, 512, "command");
  if (command.startsWith("-")) throw new Error("MCP command must be an executable.");
  if (transport.args.length > 64) throw new Error("MCP accepts at most 64 arguments.");
  const args = transport.args.map(arg => safeText(arg, 4096, "argument", true));
  let cwd: string | undefined;
  if (transport.cwd !== undefined) {
    const supplied = safeText(transport.cwd, 2048, "working directory");
    if (!path.isAbsolute(supplied)) throw new Error("MCP working directory must be absolute.");
    cwd = supplied;
  }
  return { ...common, transport: { type: "stdio", command, args, ...(cwd === undefined ? {} : { cwd }) } };
}

export function installUserMcp(dataDir: string, input: McpInstallInput): { id: string; enabled: boolean } {
  const spec = buildMcpInstallSpec(input);
  return changeUserFile(dataDir, servers => {
    if (servers.some(item => record(item) && item.id === spec.id)) {
      throw new Error("An MCP server with that ID is already configured.");
    }
    servers.push(spec);
    return { id: spec.id, enabled: spec.enabled };
  });
}

export function updateUserMcp(dataDir: string, id: string, change: "enable" | "disable" | "remove"): void {
  assertValidServerId(id);
  changeUserFile(dataDir, servers => {
    const matches = servers.filter(item => record(item) && item.id === id);
    if (matches.length !== 1) throw new Error(matches.length ? "Duplicate MCP IDs; fix the configuration first." : "MCP server not found.");
    const index = servers.indexOf(matches[0]);
    if (change === "remove") servers.splice(index, 1);
    else servers[index] = { ...(matches[0] as JsonObject), enabled: change === "enable" };
  });
}

export function listUserMcp(dataDir: string) {
  return readUserFile(configFile(dataDir)).servers.flatMap(item => {
    if (!record(item) || typeof item.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.id)) return [];
    const transport = record(item.transport) ? item.transport.type : undefined;
    return [{ id: item.id, enabled: item.enabled !== false, transport: transport === "stdio" || transport === "streamable-http" ? transport : "unknown" }];
  });
}

/** Connect only to the named service and discover tools; do not mount or invoke them. */
export async function testUserMcp(dataDir: string, id: string) {
  assertValidServerId(id);
  const matches = loadMcpServers(dataDir).filter(server => server.id === id);
  if (matches.length !== 1) throw new Error(matches.length ? "Duplicate MCP IDs; fix the configuration first." : "MCP server not found.");
  const server = matches[0]!;
  if (!server.enabled) throw new Error("MCP server is disabled. Enable it before testing.");
  const isolated = server.transport.type === "stdio" && server.transport.workspaceIsolation !== undefined;
  const release = server.transport.type === "stdio" ? acquireMcpExecutionLease(dataDir, isolated ? "protected" : "stdio") : undefined;
  const manager = new McpManager({ maxReconnectAttempts: 0,
    isolatedStdio: (spec, signal) => openIsolatedCodegraph(dataDir, spec, signal) });
  try {
    await manager.replaceSource("mcp-test", [{ ...server, startupPolicy: "eager", startupTimeoutMs: isolated ? 60_000 : 8_000, requestTimeoutMs: 8_000 }]);
    const status = manager.getSnapshots()[0];
    if (status?.state !== "ready") throw new Error("MCP connection or discovery failed. Check the endpoint, command and authentication.");
    return { id, toolCount: status.toolCount, protocolVersion: status.protocolVersion };
  } finally {
    await manager.close();
    release?.();
  }
}
