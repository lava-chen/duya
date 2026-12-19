import { createCodeModeBridge } from "./bridge.js";
import { createCodeModeJournal } from "./journal.js";
import { runCodeSandbox, type SandboxResult } from "./sandbox.js";
import {
  resolveCodeModeLimits, type CodeModeFailure, type CodeModeHost, type CodeModeLimits, type CodeModeResult,
} from "./types.js";

export async function runCodeMode(
  code: string, host: CodeModeHost, options?: Partial<CodeModeLimits>,
): Promise<CodeModeResult> {
  const fail = (error: CodeModeFailure, completed_calls = 0, logs: string[] = []): CodeModeResult =>
    ({ ok: false, error: { ...error, completed_calls, logs } });
  if (!host.isAllowed()) return fail({ code: "forbidden", message: "Code Mode is not permitted in the current mode." });
  const limits = resolveCodeModeLimits(options);
  if (!limits) return fail({ code: "invalid_limits", message: "Invalid Code Mode limits; nesting must remain disabled." });
  const journal = createCodeModeJournal(host);
  const bridge = createCodeModeBridge({ host, limits }, journal);
  let sandbox: SandboxResult | undefined;
  let runtimeFailure: CodeModeFailure | undefined;
  try {
    await journal.record("codemode.started");
    if (typeof code !== "string" || Buffer.byteLength(code) > limits.maxScriptBytes) {
      runtimeFailure = { code: "script_too_large", message: "Use a smaller Code Mode script." };
    } else {
      sandbox = await runCodeSandbox(code, {
        timeoutMs: limits.timeoutMs, maxComputeMs: limits.maxComputeMs,
        memoryLimitBytes: limits.memoryLimitBytes, maxResultBytes: limits.maxResultBytes,
        maxRpcOutputBytes: limits.maxRpcOutputBytes, spillResult: host.spillResult,
        signal: bridge.signal, call: bridge.call,
      });
    }
  } catch {
    runtimeFailure = { code: "runtime_error", message: "Code Mode could not complete safely." };
  } finally {
    await bridge.close();
  }
  const completed_calls = bridge.completed;
  const error = bridge.failure ?? runtimeFailure ?? (sandbox?.ok === false ? {
    code: sandbox.code, message: sandbox.message, ...(sandbox.line ? { line: sandbox.line } : {}),
  } : undefined);
  try {
    await journal.record(error ? "codemode.failed" : "codemode.completed", {
      completed_calls, ...(error ? { code: error.code, ...(error.tool_ref ? { tool_ref: error.tool_ref } : {}) } : {}),
    });
  } catch {
    return fail(error ?? { code: "audit_failed", message: "Code Mode could not commit its audit record." }, completed_calls);
  }
  if (error) return fail(error, completed_calls, sandbox?.logs ?? []);
  if (sandbox?.ok) return { ok: true, value: sandbox.value, completed_calls };
  return fail({ code: "runtime_error", message: "Code Mode produced no result." }, completed_calls);
}
