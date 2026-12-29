import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";

declare const __DUYA_EMBEDDED_CODE_MODE_WORKER__: string | undefined;
declare const __DUYA_CLI_BUNDLED__: boolean | undefined;

export type SandboxOperation = "search" | "describe" | "call" | "store_get" | "store_set" | "store_list";

export interface SandboxOptions {
  readonly timeoutMs: number;
  readonly maxComputeMs?: number;
  readonly memoryLimitBytes: number;
  readonly maxResultBytes: number;
  readonly maxRpcOutputBytes?: number;
  readonly spillResult?: (json: string) => Promise<string | null>;
  readonly signal?: AbortSignal;
  readonly call: (op: SandboxOperation, args: unknown[], signal: AbortSignal) => Promise<unknown>;
}

export type SandboxResult =
  | { ok: true; value: unknown; logs: string[] }
  | { ok: false; code: string; message: string; line?: number; logs: string[] };

const DEFAULT_RPC_BYTES = 512 * 1024;
const MAX_SPILL_BYTES = 2 * 1024 * 1024;
const LOG_BYTES = 4096;
const LOG_ENTRIES = 20;

export async function runCodeSandbox(code: string, options: SandboxOptions): Promise<SandboxResult> {
  const maxComputeMs = options.maxComputeMs ?? Math.min(5_000, options.timeoutMs);
  const rpcBytes = options.maxRpcOutputBytes ?? DEFAULT_RPC_BYTES;
  const maxSpillBytes = options.spillResult ? Math.max(options.maxResultBytes, MAX_SPILL_BYTES) : options.maxResultBytes;
  const logs: Array<{ text: string; bytes: number }> = [];
  let logBytes = 0;
  const failure = (code: string, message: string, line?: number): SandboxResult =>
    ({ ok: false, code, message, ...(line === undefined ? {} : { line }), logs: logs.map(x => x.text) });
  if (options.signal?.aborted) return failure("aborted", "Code Mode was cancelled.");
  if (typeof code !== "string" || ![options.timeoutMs, maxComputeMs, options.memoryLimitBytes, options.maxResultBytes, rpcBytes].every(
    n => Number.isSafeInteger(n) && n > 0,
  ) || options.timeoutMs > 2_147_483_647) return failure("invalid_limits", "Invalid Code Mode input or limits.");

  const controller = new AbortController();
  let worker: Worker;
  try {
    const workerOptions: WorkerOptions = {
      workerData: { code, deadline: Date.now() + options.timeoutMs, maxComputeMs, memoryLimitBytes: options.memoryLimitBytes,
        maxResultBytes: options.maxResultBytes, maxSpillBytes, rpcBytes },
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    };
    // Only the trusted, build-time Worker program is evaluated by Node.
    // The model script is data and is still executed exclusively by QuickJS.
    worker = typeof __DUYA_EMBEDDED_CODE_MODE_WORKER__ === "string"
      ? new Worker(__DUYA_EMBEDDED_CODE_MODE_WORKER__, { ...workerOptions, eval: true })
      : new Worker(
          typeof __DUYA_CLI_BUNDLED__ === "boolean" && __DUYA_CLI_BUNDLED__
            ? pathToFileURL(path.resolve(__dirname, "extensions/code-mode/sandbox-worker.mjs"))
            : new URL("./sandbox-worker.mjs", import.meta.url),
          workerOptions,
        );
  } catch {
    return failure("worker_error", "Could not start the Code Mode worker.");
  }

  return new Promise(resolve => {
    let finished = false;
    let lastRequestId = 0;
    const finish = (result: SandboxResult, hard = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      controller.abort();
      // The worker normally disposes its VM before reporting completion. On
      // cancellation, let it dispose handles if responsive, then force teardown.
      if (!hard) {
        try { worker.postMessage({ kind: "cancel" }); } catch { /* already exited */ }
      }
      const teardown = () => { void worker.terminate().then(() => resolve(result), () => resolve(result)); };
      if (hard) teardown();
      else setTimeout(teardown, 20);
    };
    const abort = () => finish(failure("aborted", "Code Mode was cancelled."));
    const timer = setTimeout(() => finish(failure("timeout", "Code Mode execution timed out."), true), options.timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    worker.on("message", (message: unknown) => {
      if (finished || !message || typeof message !== "object") return;
      if (!("kind" in message)) return;
      if ((message.kind === "done" || message.kind === "fail") && "logs" in message && Array.isArray(message.logs)) {
        for (const text of message.logs.slice(-LOG_ENTRIES)) {
          if (typeof text !== "string") continue;
          const bytes = Buffer.byteLength(text);
          if (bytes > LOG_BYTES) continue;
          logs.push({ text, bytes });
          logBytes += bytes;
          while (logs.length > LOG_ENTRIES || logBytes > LOG_BYTES) logBytes -= logs.shift()!.bytes;
        }
      }
      if (message.kind === "done" && "json" in message && typeof message.json === "string") {
        const bytes = Buffer.byteLength(message.json);
        if (bytes > options.maxResultBytes) {
          if (options.spillResult && bytes <= maxSpillBytes) {
            finished = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
            controller.abort();
            const jsonText = message.json;
            const logList = logs.map(x => x.text);
            void (async () => {
              let path: string | null = null;
              try { path = await options.spillResult!(jsonText); } catch { path = null; }
              await worker.terminate().catch(() => {});
              if (path) {
                resolve({
                  ok: true,
                  value: {
                    spilled: true,
                    path,
                    bytes,
                    preview: jsonText.slice(0, 2048),
                    notice: "Result exceeded inline limit and was saved to path. Inspect with grep or read.",
                  },
                  logs: logList,
                });
              } else {
                resolve({ ok: false, code: "result_too_large", message: "Return a smaller JSON result.", logs: logList });
              }
            })();
            return;
          }
          finish(failure("result_too_large", "Return a smaller JSON result.")); return;
        }
        try { finish({ ok: true, value: JSON.parse(message.json), logs: logs.map(x => x.text) }, true); }
        catch { finish(failure("invalid_result", "The script did not return a JSON value.")); }
        return;
      }
      if (message.kind === "fail" && "code" in message && typeof message.code === "string" &&
          "message" in message && typeof message.message === "string") {
        finish(failure(message.code, message.message, "line" in message && typeof message.line === "number" ? message.line : undefined), true);
        return;
      }
      if (message.kind !== "rpc" || !("id" in message) || typeof message.id !== "number" ||
          !("op" in message) || !("json" in message) || typeof message.json !== "string") return;
      const { id, op, json } = message;
      if (id !== ++lastRequestId || lastRequestId > 1024 ||
          (op !== "search" && op !== "describe" && op !== "call" &&
            op !== "store_get" && op !== "store_set" && op !== "store_list") ||
          Buffer.byteLength(json) > rpcBytes) {
        finish(failure("invalid_rpc", "Invalid Code Mode RPC.")); return;
      }
      const reply = (ok: boolean, json: string) => {
        if (!finished) worker.postMessage({ kind: "reply", id, ok, json });
      };
      void (async () => {
        try {
          const args: unknown = JSON.parse(json);
          if (!Array.isArray(args)) throw new Error("RPC arguments must be a JSON array.");
          const output = await options.call(op, args, controller.signal);
          if (finished) return;
          const serialized = JSON.stringify(output);
          if (serialized === undefined) {
            reply(false, "Tool output is not JSON.");
          } else if (Buffer.byteLength(serialized) > rpcBytes) {
            reply(false, `TOOL_OUTPUT_TOO_LARGE: Tool output is ${Buffer.byteLength(serialized)} bytes, exceeding the ${rpcBytes}-byte per-call limit. Narrow the arguments (e.g. smaller line range or glob) and retry.`);
          } else reply(true, serialized);
        } catch (error) {
          if (!finished) reply(false, (error instanceof Error ? error.message : "Tool invocation failed.").slice(0, 512));
        }
      })().catch(() => finish(failure("worker_error", "Could not deliver a tool response.")));
    });
    worker.on("error", error => finish("code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY"
      ? failure("memory_limit", "Code Mode ran out of memory.")
      : failure("worker_error", "The Code Mode worker failed."), true));
    worker.on("exit", () => {
      if (!finished) finish(failure("worker_error", "The Code Mode worker exited unexpectedly."), true);
    });
  });
}
