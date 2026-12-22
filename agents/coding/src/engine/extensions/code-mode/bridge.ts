import { createVirtualFsClient, type HarnessConnection, type InvokeResult } from "@duya-ai/harness-sdk";
import type { ToolExecutionScope } from "../../kits/tool-invoker.js";
import type { createCodeModeJournal } from "./journal.js";
import type { SandboxOperation } from "./sandbox.js";
import type { CodeModeFailure, CodeModeRun } from "./types.js";

const CALL_REFS = new Set(["builtin:read", "builtin:glob", "builtin:grep"]);
const MAX_DISCOVERY_CALLS = 32;
const MAX_STORE_KEY_LENGTH = 128;
const MAX_STORE_DESC_LENGTH = 256;

const refText = (value: unknown) => typeof value === "string" ? value.slice(0, 100) : undefined;
const messageText = (error: unknown) => error instanceof Error ? error.message.slice(0, 500) : "Tool invocation failed.";
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function approvalException(error: unknown): boolean {
  return record(error) && typeof error.code === "string" && /TRAP|APPROVAL/i.test(error.code);
}

export function createCodeModeBridge({ host, limits }: CodeModeRun, journal: ReturnType<typeof createCodeModeJournal>) {
  const controller = new AbortController();
  const signal = AbortSignal.any([host.signal, controller.signal]);
  const pending = new Set<Promise<unknown>>();
  const trapCleanup = new Map<string, Promise<void>>();
  let trapCleanupFailed = false;
  let failure: CodeModeFailure | undefined;
  let sequence = 0;
  let completed = 0;
  let discoveryCount = 0;

  function stop(code: string, message: string, tool_ref?: string): Error {
    failure ??= { code, message, ...(tool_ref ? { tool_ref } : {}) };
    const error = new Error(failure.message);
    controller.abort(error);
    return error;
  }

  function trap(ref: string, trapId?: string | null): Error {
    // Preserve approval information even if another worker had already reached a call limit.
    const message = "A nested tool needs approval; run it as a normal tool call instead.";
    if (failure?.code !== "approval_required") failure = { code: "approval_required", message, tool_ref: ref };
    const error = stop("approval_required", message, ref);
    if (trapId && !trapCleanup.has(trapId)) {
      trapCleanup.set(trapId, Promise.resolve().then(() => host.cancelTraps([trapId])).catch(() => {
        trapCleanupFailed = true;
      }));
    }
    return error;
  }

  function makeScope(ref: string, idempotencyKey: string, callSignal: AbortSignal): ToolExecutionScope {
    let syscall = 0;
    const invoke: HarnessConnection["invoke"] = async (resource, action, args, options = {}) => {
      callSignal.throwIfAborted();
      if (!host.isAllowed()) throw stop("forbidden", "Code Mode is not permitted in the current mode.", ref);
      if (resource !== "/fs" || (action !== "read" && action !== "readdir"))
        throw stop("forbidden", "Code Mode permits only filesystem read and directory listing.", ref);
      let result: InvokeResult;
      try {
        result = await host.kernel.invoke(resource, action, args, {
          // Every nested filesystem operation remains in the Kernel permission path.
          idempotencyKey: options.idempotencyKey ?? `${idempotencyKey}/fs/${++syscall}`,
          sideEffect: false, stream: false, onTrap: "return_pending",
          timeoutMs: Math.min(options.timeoutMs ?? limits.timeoutMs, limits.timeoutMs),
          signal: callSignal, onStart: options.onStart,
        });
      } catch (error) {
        if (approvalException(error)) {
          const { trapId, trap_id, details } = error as Record<string, unknown>;
          const id = trapId ?? trap_id ?? (record(details) ? details.trap_id ?? details.trapId : undefined);
          throw trap(ref, typeof id === "string" ? id : undefined);
        }
        throw error;
      }
      if (result.effect_status === "trap_pending" || result.trap_id) throw trap(ref, result.trap_id);
      callSignal.throwIfAborted();
      return result;
    };
    // Do not expose the underlying connection, even to an allowlisted tool.
    const kernel = { invoke } as HarnessConnection;
    return { kernel, fs: createVirtualFsClient(kernel), signal: callSignal };
  }

  function launch(ref: string, args: Record<string, unknown>, sandboxSignal: AbortSignal): Promise<unknown> {
    if (!CALL_REFS.has(ref)) throw stop("forbidden", "Code Mode permits only builtin:read, builtin:glob, and builtin:grep.", refText(ref));
    if (sequence >= limits.maxToolCalls) throw stop("tool_call_limit", "Code Mode reached its tool call limit.", ref);
    if (pending.size >= limits.maxConcurrentCalls) throw stop("concurrency_limit", "Too many concurrent calls; split Promise.all into smaller groups.", ref);
    const seq = ++sequence;
    const callSignal = AbortSignal.any([signal, sandboxSignal]);
    const toolCallId = `${host.outerCallId}/cm/${seq}`;
    const idempotencyKey = `tool:${host.assistantEntryId}:${toolCallId}`;
    const task = (async () => {
      let ok = false;
      let callErrorCode: string | undefined;
      try {
        await journal.record("codemode.invocation.requested", { seq, tool_ref: ref });
        callSignal.throwIfAborted();
        if (!host.isAllowed()) throw stop("forbidden", "Code Mode is not permitted in the current mode.", ref);
        const outcome = await host.invoker.invoke(ref, args, {
          toolCallId, idempotencyKey, scope: makeScope(ref, idempotencyKey, callSignal),
        });
        if (outcome?.kind === "trap_pending") throw trap(ref, outcome.trapId);
        if (outcome?.kind === "suspend") throw trap(ref);
        callSignal.throwIfAborted();
        if (!outcome) throw stop("forbidden", "This tool is not available under the current permissions.", ref);
        if (!outcome.ok) throw stop("tool_error", outcome.error?.slice(0, 500) ?? "The tool failed.", ref);
        const output = outcome.output ?? null;
        const serialized = JSON.stringify(output);
        if (serialized === undefined)
          throw stop("invalid_tool_output", "The selected tool did not return JSON.", ref);
        const outputBytes = Buffer.byteLength(serialized);
        if (outputBytes > limits.maxRpcOutputBytes) {
          // Recoverable per-call failure: let the script catch and retry with narrower arguments.
          callErrorCode = "tool_output_too_large";
          throw new Error(
            `TOOL_OUTPUT_TOO_LARGE: Tool output is ${outputBytes} bytes, exceeding the ${limits.maxRpcOutputBytes}-byte per-call limit. Narrow the arguments (e.g. smaller line range or glob) and retry.`,
          );
        }
        ok = true;
        return output;
      } catch (error) {
        if (callErrorCode === "tool_output_too_large") throw error;
        if (approvalException(error)) {
          const { trapId, trap_id } = error as Record<string, unknown>;
          const id = trapId ?? trap_id;
          throw trap(ref, typeof id === "string" ? id : undefined);
        }
        if (!callSignal.aborted && !failure) throw stop("tool_error", messageText(error), ref);
        throw error;
      } finally {
        if (!ok) {
          await journal.record("codemode.invocation.completed", {
            seq, tool_ref: ref, ok, code: callErrorCode ?? (failure?.tool_ref === ref ? failure.code : "cancelled"),
          });
        } else {
          await journal.record("codemode.invocation.completed", { seq, tool_ref: ref, ok });
          // Counts only successfully finished calls, not rejected or cancelled attempts.
          completed++;
        }
      }
    })();
    pending.add(task);
    // A rejection must not escape the worker RPC or create an orphaned finally promise.
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }

  return {
    signal,
    get completed() { return completed; },
    get failure(): CodeModeFailure | undefined {
      return trapCleanupFailed ? {
        ...failure, code: "approval_cleanup_failed",
        message: "Could not verify cancellation of all pending approvals. Do not retry until the approvals are cleared.",
      } : failure;
    },
    async call(op: SandboxOperation, args: unknown[], sandboxSignal: AbortSignal): Promise<unknown> {
      signal.throwIfAborted();
      sandboxSignal.throwIfAborted();
      if (!host.isAllowed()) throw stop("forbidden", "Code Mode is not permitted in the current mode.");
      if (op === "call") {
        if (args.length !== 2 || typeof args[0] !== "string" || !record(args[1]))
          throw stop("invalid_tool_call", "Use tools.call(tool_ref, { ...args }).", refText(args[0]));
        return launch(args[0], args[1], sandboxSignal);
      }
      if (op === "store_get" || op === "store_set" || op === "store_list") {
        // Store errors stay recoverable per-call rejections instead of aborting the script.
        if (!host.store) throw new Error("Session store is not available.");
        if (op === "store_get") {
          if (args.length !== 1 || typeof args[0] !== "string" || args[0].length < 1 || args[0].length > MAX_STORE_KEY_LENGTH)
            throw new Error("Use tools.store.get(key) with a non-empty string key up to 128 characters.");
          return (await host.store.get(args[0])) ?? null;
        }
        if (op === "store_list") {
          if (args.length !== 0) throw new Error("Use tools.store.list() with no arguments.");
          return await host.store.list();
        }
        if ((args.length !== 2 && args.length !== 3) ||
          typeof args[0] !== "string" || args[0].length < 1 || args[0].length > MAX_STORE_KEY_LENGTH) {
          throw new Error("Use tools.store.set(key, value, desc?) with a non-empty string key up to 128 characters.");
        }
        const [key, value, desc] = args;
        if (desc !== undefined && (typeof desc !== "string" || desc.length > MAX_STORE_DESC_LENGTH)) {
          throw new Error("Store descriptor must be a string up to 256 characters.");
        }
        let serialized: string | undefined;
        try { serialized = JSON.stringify(value); } catch { serialized = undefined; }
        if (serialized === undefined) throw new Error("Stored value must be JSON-serializable.");
        const valueBytes = Buffer.byteLength(serialized);
        if (valueBytes > limits.maxRpcOutputBytes) {
          throw new Error(
            `Store value is ${valueBytes} bytes, exceeding the ${limits.maxRpcOutputBytes}-byte per-call limit.`,
          );
        }
        const result = desc !== undefined
          ? await host.store.set(key, value, desc)
          : await host.store.set(key, value);
        await journal.record("codemode.store.updated", {
          key,
          bytes: result.bytes,
        });
        return result;
      }
      if (++discoveryCount > MAX_DISCOVERY_CALLS) throw stop("discovery_limit", "Code Mode reached its tool discovery limit.");
      if (op === "search") {
        if (args.length > 2 || (args[0] != null && (typeof args[0] !== "string" || args[0].length > 256)) ||
          (args[1] != null && (typeof args[1] !== "string" || args[1].length > 64)))
          throw stop("invalid_discovery", "Use tools.search(query?, namespace?).");
        return host.invoker.search((args[0] ?? "") as string, (args[1] ?? undefined) as string | undefined)
          .filter(tool => CALL_REFS.has(tool.tool_ref));
      }
      if (op !== "describe" || args.length !== 1 || typeof args[0] !== "string" || !CALL_REFS.has(args[0]))
        throw stop("forbidden", "Only current Code Mode builtin refs can be described.", refText(args[0]));
      const description = host.invoker.describe(args[0]);
      if (!description) throw stop("forbidden", "This tool is not available under the current permissions.", args[0]);
      return description;
    },
    async close() {
      controller.abort();
      // A late nested trap is observed by the kernel wrapper before its task settles.
      await Promise.allSettled([...pending]);
      await Promise.all(trapCleanup.values());
    },
  };
}
