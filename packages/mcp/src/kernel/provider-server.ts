import { MCP_BINDING_ARG } from "./helpers.js";
import fs from "node:fs";
import net from "node:net";
import type { JsonValue, KernelErrorCode, UsageTotals, WireFrame } from "@duya-ai/protocol";
import type { McpManager } from "../manager.js";
import { McpError } from "../schema/errors.js";
import { normalizeMcpToolResult } from "../schema/output.js";
import { parseMcpResourceUri } from "../schema/uri.js";

export interface StartMcpProviderServerOptions {
  socketPath: string;
  manager: McpManager;
  /** Optional Host policy for all operations on a scoped provider, using Kernel dispatch metadata. */
  authorizeInvocation?: (actorId: string, serverId: string) => Promise<void> | undefined;
}

export interface McpProviderServerHandle {
  readonly socketPath: string;
  close(): Promise<void>;
}

const ZERO_USAGE: UsageTotals = {
  input_tokens: 0,
  output_tokens: 0,
  cost_micros_usd: 0,
  invocations: 1,
  read_bytes: 0,
};

function writeFrame(sock: net.Socket, frame: WireFrame): void {
  if (!sock.destroyed && sock.writable) {
    sock.write(`${JSON.stringify(frame)}\n`, () => {});
  }
}

function mapErrorToKernel(
  err: unknown,
  aborted: boolean,
  fallbackServerId?: string,
  fallbackToolName?: string,
): { code: KernelErrorCode; message: string; retryable: boolean; details: JsonValue } {
  if (aborted) {
    return {
      code: "CANCELLED",
      message: "MCP invocation cancelled",
      retryable: false,
      details: {
        mcpCode: "cancelled",
        serverId: fallbackServerId ?? null,
        toolName: fallbackToolName ?? null,
      },
    };
  }

  if (err instanceof McpError) {
    let code: KernelErrorCode = "DRIVER_ERROR";
    if (err.code === "cancelled") code = "CANCELLED";
    else if (err.code === "timeout") code = "DRIVER_TIMEOUT";
    else if (err.code === "server_not_found" || err.code === "tool_not_found") {
      code = "RESOURCE_NOT_FOUND";
    } else if (err.code === "invalid_uri" || err.code === "invalid_config") {
      code = "INVALID_ARGUMENT";
    }
    return {
      code,
      message: err.message,
      retryable: err.retryable,
      details: {
        mcpCode: err.code,
        serverId: err.serverId ?? fallbackServerId ?? null,
        toolName: err.toolName ?? fallbackToolName ?? null,
        rpcCode: err.rpcCode ?? null,
      },
    };
  }

  return {
    code: "DRIVER_ERROR",
    message: err instanceof Error ? err.message : "MCP invocation failed",
    retryable: false,
    details: {
      mcpCode: "transport_error",
      serverId: fallbackServerId ?? null,
      toolName: fallbackToolName ?? null,
    },
  };
}

function asObject(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

/**
 * Starts a single Kernel-compatible UDS NDJSON ResourceProvider server serving all
 * `/ext/mcp/<serverId>/*` mounts managed by `McpManager`.
 */
export async function startMcpProviderServer(
  options: StartMcpProviderServerOptions,
): Promise<McpProviderServerHandle> {
  try {
    fs.unlinkSync(options.socketPath);
  } catch {
    // Ignore when socket file does not yet exist.
  }

  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    sock.setEncoding("utf8");
    let buf = "";
    const inflight = new Map<string, AbortController>();

    const abortAll = () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    };

    sock.on("error", abortAll);
    sock.on("close", () => {
      abortAll();
      activeSockets.delete(sock);
    });

    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;

        let frame: WireFrame;
        try {
          frame = JSON.parse(line) as WireFrame;
        } catch {
          continue;
        }
        if (frame.frame !== "call") continue;

        if (frame.op === "provider.cancel") {
          const payload = asObject(frame.payload);
          const targetId = typeof payload.target_call_id === "string" ? payload.target_call_id : "";
          if (targetId) {
            inflight.get(targetId)?.abort();
          }
          continue;
        }

        if (frame.op !== "provider.invoke") continue;

        const payload = asObject(frame.payload);
        const resource = typeof payload.resource === "string" ? payload.resource : "";
        const action = typeof payload.action === "string" ? payload.action : "";
        const args = asObject(payload.args);
        const wantStream = Boolean(payload.stream);

        const parsed = parseMcpResourceUri(resource);
        if (!parsed) {
          writeFrame(sock, {
            frame: "reply",
            id: frame.id,
            ok: false,
            result: null,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: `Unknown MCP resource '${resource}'`,
              retryable: false,
              details: null,
            },
          });
          continue;
        }

        const ac = new AbortController();
        inflight.set(frame.id, ac);
        let chunkIndex = 0;

        const execute = async (): Promise<JsonValue> => {
          const actorId = typeof payload.actor_id === "string" ? payload.actor_id : "";
          const specAtDispatch = options.manager.getServerSpec(parsed.serverId);
          const check = options.authorizeInvocation?.(actorId, parsed.serverId);
          if (check) {
            await check;
            if (specAtDispatch !== options.manager.getServerSpec(parsed.serverId)) {
              throw new McpError({ code: "server_not_ready", serverId: parsed.serverId,
                message: "MCP server changed. Discover its tools again." });
            }
          }
          if (parsed.kind === "tool") {
            if (action !== "call") {
              throw new McpError({
                code: "invalid_uri",
                serverId: parsed.serverId,
                toolName: parsed.toolName,
                message: `Unsupported action '${action}' for MCP tool resource`,
              });
            }
            const spec = options.manager.getServerSpec(parsed.serverId);
            const { [MCP_BINDING_ARG]: expectedBinding, ...toolArgs } = args;
            if (Object.hasOwn(args, MCP_BINDING_ARG) && (
              typeof expectedBinding !== "string" || !/^[a-f0-9]{64}$/.test(expectedBinding)
            )) {
              throw new McpError({
                code: "invalid_config", serverId: parsed.serverId, toolName: parsed.toolName,
                message: "Invalid MCP tool binding.",
              });
            }
            if (Boolean(parsed.binding) !== Boolean(spec?.connectorToolMode) ||
                (parsed.binding && expectedBinding !== undefined && parsed.binding !== expectedBinding)) {
              throw new McpError({ code: "tool_not_found", serverId: parsed.serverId, toolName: parsed.toolName,
                message: "MCP tool definition changed; search again before calling it." });
            }
            const binding = parsed.binding ?? expectedBinding;
            const raw = await options.manager.callTool(parsed.serverId, parsed.toolName, toolArgs, {
              ...(typeof binding === "string" ? { expectedBinding: binding } : {}),
              signal: ac.signal,
              onProgress: wantStream
                ? (progress) => {
                    if (ac.signal.aborted) return;
                    writeFrame(sock, {
                      frame: "push",
                      kind: "delta",
                      actor_id: "",
                      call_id: frame.id,
                      chunk_index: chunkIndex++,
                      data: {
                        type: "mcp_progress",
                        serverId: parsed.serverId,
                        toolName: parsed.toolName,
                        progress: progress.progress,
                        total: progress.total ?? null,
                        message: progress.message ?? null,
                      },
                    });
                  }
                : undefined,
            });
            // Both normal results and `isError: true` business errors settle as `ok: true`
            // so the Kernel Effect Ledger commits cleanly and does not retry side-effecting tools.
            return normalizeMcpToolResult(raw, {
              maxOutputBytes: spec?.maxOutputBytes,
            }) as unknown as JsonValue;
          }

          if (parsed.kind === "resources") {
            if (action === "list") {
              const resources = await options.manager.listResources(parsed.serverId, ac.signal);
              return { resources } as unknown as JsonValue;
            }
            if (action === "list_templates") {
              const resourceTemplates = await options.manager.listResourceTemplates(
                parsed.serverId,
                ac.signal,
              );
              return { resourceTemplates } as unknown as JsonValue;
            }
            if (action === "read") {
              const uri = typeof args.uri === "string" ? args.uri : "";
              if (!uri) {
                throw new McpError({
                  code: "invalid_config",
                  serverId: parsed.serverId,
                  message: "Missing required 'uri' argument for MCP resources.read",
                });
              }
              const res = await options.manager.readResource(parsed.serverId, uri, ac.signal);
              const spec = options.manager.getServerSpec(parsed.serverId);
              // Reuse output bounds by normalizing embedded resource blocks.
              const normalized = normalizeMcpToolResult(
                {
                  content: res.contents.map((c) => ({ type: "resource" as const, resource: c })),
                },
                { maxOutputBytes: spec?.maxOutputBytes },
              );
              return {
                contents: normalized.content,
                truncated: normalized.truncated,
              } as unknown as JsonValue;
            }
            throw new McpError({
              code: "invalid_uri",
              serverId: parsed.serverId,
              message: `Unsupported resources action '${action}'`,
            });
          }

          // parsed.kind === "prompts"
          if (action === "list") {
            const prompts = await options.manager.listPrompts(parsed.serverId, ac.signal);
            return { prompts } as unknown as JsonValue;
          }
          if (action === "get") {
            const name = typeof args.name === "string" ? args.name : "";
            if (!name) {
              throw new McpError({
                code: "invalid_config",
                serverId: parsed.serverId,
                message: "Missing required 'name' argument for MCP prompts.get",
              });
            }
            const rawPromptArgs = asObject(args.arguments);
            const promptArgs: Record<string, string> = {};
            for (const [k, v] of Object.entries(rawPromptArgs)) {
              promptArgs[k] = String(v);
            }
            const res = await options.manager.getPrompt(
              parsed.serverId,
              name,
              Object.keys(promptArgs).length > 0 ? promptArgs : undefined,
              ac.signal,
            );
            return res as unknown as JsonValue;
          }
          throw new McpError({
            code: "invalid_uri",
            serverId: parsed.serverId,
            message: `Unsupported prompts action '${action}'`,
          });
        };

        execute()
          .then((output) => {
            inflight.delete(frame.id);
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: true,
              result: {
                output,
                usage: ZERO_USAGE,
              },
              error: null,
            });
          })
          .catch((err: unknown) => {
            inflight.delete(frame.id);
            const mapped = mapErrorToKernel(
              err,
              ac.signal.aborted,
              parsed.serverId,
              parsed.kind === "tool" ? parsed.toolName : undefined,
            );
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: false,
              result: null,
              error: mapped,
            });
          });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  return {
    socketPath: options.socketPath,
    async close(): Promise<void> {
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        fs.unlinkSync(options.socketPath);
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}
