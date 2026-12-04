import { spawn, type ChildProcess } from "node:child_process";
import type { McpStdioTransportConfig } from "../schema/config.js";
import { McpError } from "../schema/errors.js";
import { redactSecrets } from "../schema/output.js";
import type { JsonRpcMessage } from "../schema/protocol.js";
import type { McpLogger, McpTransport, McpTransportHandlers } from "./types.js";

const DEFAULT_STDERR_RING_BYTES = 64 * 1024;
const GRACEFUL_CLOSE_MS = 1500;
/**
 * Hard cap on a single newline-delimited message. A server that emits an unbounded line must not
 * be able to grow the client heap without limit, so exceeding it closes the transport instead of
 * silently truncating (truncation would desynchronise JSON-RPC framing).
 */
const MAX_STDIO_LINE_BYTES = 8 * 1024 * 1024;

const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
] as const;

export interface StdioTransportOptions {
  serverId: string;
  config: McpStdioTransportConfig;
  /** Resolved secret values injected into env, used to redact stderr snapshots. */
  secretValues?: ReadonlyArray<string>;
  /** Resolved env map (after secret:// substitution). Overrides `config.env` when provided. */
  resolvedEnv?: Record<string, string>;
  stderrMaxBytes?: number;
  logger?: McpLogger;
}

class BoundedRingBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text, "utf8");
    this.chunks.push(text);
    this.totalBytes += bytes;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= Buffer.byteLength(removed, "utf8");
    }
    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const buf = Buffer.from(this.chunks[0]!, "utf8");
      this.chunks[0] = buf.subarray(buf.length - this.maxBytes).toString("utf8");
      this.totalBytes = this.maxBytes;
    }
  }

  toString(): string {
    return this.chunks.join("");
  }
}

function buildSanitizedEnv(explicitEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (explicitEnv) {
    for (const [k, v] of Object.entries(explicitEnv)) {
      env[k] = v;
    }
  }
  return env;
}

function killProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      try {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      } catch {
        child.kill();
      }
    } else {
      try {
        child.kill();
      } catch {
        // Ignore if already exited.
      }
    }
    return;
  }

  // On POSIX, child was spawned with `detached: true` so `-pid` targets its entire process group
  // (reaping grandchild processes spawned by `npx` / `uvx` wrappers).
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

export class StdioTransport implements McpTransport {
  readonly type = "stdio" as const;
  private child: ChildProcess | null = null;
  private handlers: McpTransportHandlers | null = null;
  private stdoutBuf = "";
  private stdoutBytes = 0;
  private closed = false;
  private readonly stderrRing: BoundedRingBuffer;

  constructor(private readonly options: StdioTransportOptions) {
    this.stderrRing = new BoundedRingBuffer(options.stderrMaxBytes ?? DEFAULT_STDERR_RING_BYTES);
  }

  async start(handlers: McpTransportHandlers, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: "StdioTransport is already closed",
      });
    }
    if (signal?.aborted) {
      throw new McpError({
        code: "cancelled",
        serverId: this.options.serverId,
        message: "StdioTransport start cancelled",
      });
    }

    this.handlers = handlers;
    const { command, args = [], cwd } = this.options.config;
    const env = buildSanitizedEnv(this.options.resolvedEnv ?? this.options.config.env);

    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Detach on POSIX so the child leads its own process group for clean subtree termination.
      detached: process.platform !== "win32",
    });
    this.child = child;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        cleanup();
        reject(
          new McpError({
            code: "transport_error",
            serverId: this.options.serverId,
            message: `Failed to spawn MCP server '${this.options.serverId}': ${err.message}`,
            cause: err,
          }),
        );
      };
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        killProcessTree(child, "SIGKILL");
        reject(
          new McpError({
            code: "cancelled",
            serverId: this.options.serverId,
            message: "MCP server spawn cancelled",
          }),
        );
      };
      const cleanup = () => {
        child.removeListener("error", onError);
        child.removeListener("spawn", onSpawn);
        signal?.removeEventListener("abort", onAbort);
      };
      child.once("error", onError);
      child.once("spawn", onSpawn);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      let offset = 0;
      while (offset < chunk.length && !this.closed) {
        const newline = chunk.indexOf("\n", offset);
        const fragment = chunk.slice(offset, newline === -1 ? chunk.length : newline);
        this.stdoutBytes += Buffer.byteLength(fragment, "utf8");
        if (this.stdoutBytes > MAX_STDIO_LINE_BYTES) {
          this.options.logger?.error?.("MCP stdio line exceeded size limit; closing transport", {
            serverId: this.options.serverId,
            limitBytes: MAX_STDIO_LINE_BYTES,
          });
          this.stdoutBuf = "";
          this.stdoutBytes = 0;
          void this.close();
          return;
        }

        this.stdoutBuf += fragment;
        if (newline === -1) break;
        const line = this.stdoutBuf.trim();
        this.stdoutBuf = "";
        this.stdoutBytes = 0;
        offset = newline + 1;
        if (!line) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          this.options.logger?.warn?.("Ignoring non-JSON line on MCP stdio stdout", {
            serverId: this.options.serverId,
          });
          continue;
        }
        if (msg && typeof msg === "object" && (msg as { jsonrpc?: unknown }).jsonrpc === "2.0") {
          this.handlers?.onMessage(msg as JsonRpcMessage);
        }
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrRing.append(chunk);
    });

    child.on("error", (err) => {
      if (!this.closed) {
        this.handlers?.onError(err);
      }
    });

    child.on("exit", (code, sig) => {
      const wasClosed = this.closed;
      this.closed = true;
      this.child = null;
      if (!wasClosed) {
        this.handlers?.onClose(`process_exited(code=${code ?? "null"},signal=${sig ?? "null"})`);
      }
    });
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new McpError({
        code: "cancelled",
        serverId: this.options.serverId,
        message: "MCP stdio send cancelled",
      });
    }
    const stdin = this.child?.stdin;
    if (this.closed || !stdin || stdin.destroyed || !stdin.writable) {
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: `MCP stdio transport for '${this.options.serverId}' is not writable`,
      });
    }

    const payload = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      stdin.write(payload, (err) => {
        if (err) {
          reject(
            new McpError({
              code: "transport_error",
              serverId: this.options.serverId,
              message: `MCP stdio write failed: ${err.message}`,
              cause: err,
            }),
          );
        } else {
          resolve();
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    const handlers = this.handlers;
    this.handlers = null;

    if (!child) {
      handlers?.onClose("closed");
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });

    try {
      child.stdin?.end();
    } catch {
      // Ignore broken pipe on shutdown.
    }

    killProcessTree(child, "SIGTERM");

    let timer: ReturnType<typeof setTimeout> | undefined;
    const exitedInTime = await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), GRACEFUL_CLOSE_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (!exitedInTime) {
      killProcessTree(child, "SIGKILL");
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          t.unref?.();
        }),
      ]);
    }

    this.child = null;
    handlers?.onClose("closed");
  }

  getStderrTail(): string | null {
    const raw = this.stderrRing.toString().trim();
    if (!raw) return null;
    return redactSecrets(raw, this.options.secretValues);
  }
}
