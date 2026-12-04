#!/usr/bin/env node
/**
 * Kernel-native user-space MCP stdio Bridge (`ResourceProvider` at `/ext/mcp/<server>/*`).
 *
 * Spawns a standard stdio MCP JSON-RPC 2.0 server, runs `initialize` + `tools/list`,
 * exposes each discovered tool as `/ext/mcp/<server>/<tool>` (`action: "call"`),
 * and optionally auto-registers with `duya-kerneld` via `resources.register_provider`.
 * Zero external npm dependencies.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { connectClient } from "../../../sdk/typescript/packages/client-sdk/index.mjs";

function parseArgs(argv) {
  const sep = argv.indexOf("--");
  const bridgeArgs = sep === -1 ? argv : argv.slice(0, sep);
  const mcpCmd = sep === -1 ? [] : argv.slice(sep + 1);

  const opts = {
    socket: null,
    kernelSocket: null,
    serverName: null,
    mcpCmd,
  };

  for (let i = 0; i < bridgeArgs.length; i++) {
    const a = bridgeArgs[i];
    if (a === "--socket") opts.socket = bridgeArgs[++i];
    else if (a === "--kernel-socket") opts.kernelSocket = bridgeArgs[++i];
    else if (a === "--server-name") opts.serverName = bridgeArgs[++i];
  }

  if (!opts.socket || !opts.serverName || opts.mcpCmd.length === 0) {
    console.error(
      "usage: node server.mjs --socket <uds> --server-name <name> [--kernel-socket <uds>] -- <mcp-cmd> [args...]",
    );
    process.exit(1);
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.serverName)) {
    console.error(`invalid --server-name '${opts.serverName}'`);
    process.exit(1);
  }
  return opts;
}

class StdioMcpClient {
  constructor(command, args) {
    this._command = command;
    this._args = args;
    this._child = null;
    this._seq = 0;
    this._pending = new Map();
    this._buf = "";
  }

  start() {
    this._child = spawn(this._command, this._args, {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this._child.stdout.setEncoding("utf8");
    this._child.stdout.on("data", (chunk) => {
      this._buf += chunk;
      let nl;
      while ((nl = this._buf.indexOf("\n")) !== -1) {
        const line = this._buf.slice(0, nl).trim();
        this._buf = this._buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id != null && this._pending.has(msg.id)) {
          const p = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          if (msg.error) {
            const err = new Error(msg.error.message ?? "MCP JSON-RPC error");
            err.rpcCode = msg.error.code;
            p.reject(err);
          } else {
            p.resolve(msg.result);
          }
        }
      }
    });
    this._child.on("exit", (code, sig) => {
      const err = new Error(`MCP server exited (code=${code}, signal=${sig})`);
      for (const [, p] of this._pending) p.reject(err);
      this._pending.clear();
    });
  }

  request(method, params = {}) {
    const id = ++this._seq;
    const msg = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      if (!this._child || this._child.killed) {
        reject(new Error("MCP server process is not running"));
        return;
      }
      this._pending.set(id, { resolve, reject });
      this._child.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
        if (err) {
          this._pending.delete(id);
          reject(err);
        }
      });
    });
  }

  requestWithId(method, params = {}) {
    const id = ++this._seq;
    const msg = { jsonrpc: "2.0", id, method, params };
    const promise = new Promise((resolve, reject) => {
      if (!this._child || this._child.killed) {
        reject(new Error("MCP server process is not running"));
        return;
      }
      this._pending.set(id, { resolve, reject });
      this._child.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
        if (err) {
          this._pending.delete(id);
          reject(err);
        }
      });
    });
    return { id, promise };
  }

  notify(method, params = {}) {
    if (!this._child || this._child.killed) return;
    const msg = { jsonrpc: "2.0", method, params };
    this._child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  close() {
    this._child?.kill("SIGTERM");
  }
}

function writeFrame(sock, frame) {
  if (!sock.destroyed) {
    sock.write(`${JSON.stringify(frame)}\n`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const prefix = `/ext/mcp/${opts.serverName}/`;

  const mcp = new StdioMcpClient(opts.mcpCmd[0], opts.mcpCmd.slice(1));
  mcp.start();

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "duya-mcp-bridge", version: "0.1.0" },
  });
  mcp.notify("notifications/initialized", {});

  const toolsResp = await mcp.request("tools/list", {});
  const tools = Array.isArray(toolsResp?.tools) ? toolsResp.tools : [];
  const toolMap = new Map();
  const descriptors = tools.map((t) => {
    toolMap.set(t.name, t);
    return {
      resource: `${prefix}${t.name}`,
      action: "call",
      description: t.description ?? `MCP tool ${t.name}`,
      args_schema: t.inputSchema ?? { type: "object" },
      result_schema: null,
      side_effect: true,
      fast_path: false,
    };
  });

  try {
    fs.unlinkSync(opts.socket);
  } catch {}

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    const inflightRpcIds = new Map();

    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.frame !== "call") continue;

        if (frame.op === "provider.cancel") {
          const rpcId = inflightRpcIds.get(frame.payload?.target_call_id);
          if (rpcId != null) {
            mcp.notify("notifications/cancelled", {
              requestId: rpcId,
              reason: "cancelled by duya-kerneld",
            });
          }
          continue;
        }

        if (frame.op === "provider.invoke") {
          const { resource, action, args } = frame.payload ?? {};
          if (action !== "call" || !resource?.startsWith(prefix)) {
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: false,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: `unknown MCP resource ${resource}:${action}`,
                retryable: false,
              },
            });
            continue;
          }

          const toolName = resource.slice(prefix.length);
          if (!toolMap.has(toolName)) {
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: false,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: `MCP tool '${toolName}' not found on server '${opts.serverName}'`,
                retryable: false,
              },
            });
            continue;
          }

          const { id: rpcId, promise } = mcp.requestWithId("tools/call", {
            name: toolName,
            arguments: args ?? {},
          });
          inflightRpcIds.set(frame.id, rpcId);

          promise
            .then((result) => {
              inflightRpcIds.delete(frame.id);
              writeFrame(sock, {
                frame: "reply",
                id: frame.id,
                ok: true,
                result: {
                  output: result,
                  usage: {
                    input_tokens: 0,
                    output_tokens: 0,
                    cost_micros_usd: 0,
                    invocations: 1,
                    read_bytes: 0,
                  },
                },
              });
            })
            .catch((err) => {
              inflightRpcIds.delete(frame.id);
              writeFrame(sock, {
                frame: "reply",
                id: frame.id,
                ok: false,
                error: {
                  code: "DRIVER_ERROR",
                  message: String(err?.message ?? err),
                  retryable: false,
                },
              });
            });
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(opts.socket, resolve));

  let kernelClient = null;
  if (opts.kernelSocket) {
    kernelClient = await connectClient(opts.kernelSocket);
    await kernelClient.resources.registerProvider({
      prefix,
      endpoint: { type: "unix_socket", path: opts.socket },
      descriptors,
    });
  }

  console.error(
    `mcp-bridge listening on ${opts.socket} (prefix=${prefix}, tools=${tools.map((t) => t.name).join(",")})`,
  );

  const shutdown = async () => {
    try {
      if (kernelClient) {
        await kernelClient.resources.unregisterProvider(prefix).catch(() => {});
        kernelClient.close();
      }
    } finally {
      mcp.close();
      server.close(() => process.exit(0));
    }
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("mcp-bridge fatal:", err);
  process.exit(1);
});
