import { describe, expect, it, vi } from "vitest";
import type { ToolInvoker } from "../../kits/tool-invoker.js";
import type { ToolExecOutcome } from "../types.js";
import { createCodeModeBridge } from "./bridge.js";
import { createCodeModeJournal } from "./journal.js";
import { runCodeMode } from "./runtime.js";
import { createCodeModeSessionStore, type CodeModeStoreFilePort } from "./session-store.js";
import {
  DEFAULT_CODE_MODE_LIMITS,
  resolveCodeModeLimits,
  type CodeModeHost,
  type CodeModeStoreBridge,
} from "./types.js";

const done = (output: unknown): ToolExecOutcome => ({ kind: "done", ok: true, output });
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(invoke: ToolInvoker["invoke"] = async () => done("fixture"), options: Partial<CodeModeHost> = {}) {
  const controller = new AbortController();
  const host = {
    signal: controller.signal,
    assistantEntryId: "assistant-entry",
    outerCallId: "outer-call",
    kernel: { invoke: vi.fn() } as unknown as CodeModeHost["kernel"],
    invoker: { invoke: vi.fn(invoke), describe: vi.fn(), search: vi.fn(() => []) },
    isAllowed: vi.fn(() => true),
    commit: vi.fn<CodeModeHost["commit"]>().mockResolvedValue(undefined),
    emit: vi.fn<CodeModeHost["emit"]>().mockResolvedValue(undefined),
    cancelTraps: vi.fn<CodeModeHost["cancelTraps"]>().mockResolvedValue(undefined),
    ...options,
  } satisfies CodeModeHost;
  const records = () => host.commit.mock.calls.flatMap(([entries]) => entries);
  return { host, controller, records };
}
const scriptCall = (ref = "builtin:read", path = "/workspace/example") =>
  `tools.call(${JSON.stringify(ref)}, {path:${JSON.stringify(path)}})`;

describe("Code Mode bridge/runtime", () => {
  it("applies hard ceilings and rejects invalid settings, including any nesting depth", async () => {
    const { host } = fixture();
    expect(resolveCodeModeLimits()).toEqual({
      timeoutMs: 60_000, maxComputeMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024, maxToolCalls: 100,
      maxConcurrentCalls: 8, maxScriptBytes: 32 * 1024, maxResultBytes: 32 * 1024,
      maxRpcOutputBytes: 512 * 1024, maxNestingDepth: 0,
    });
    for (const key of Object.keys(DEFAULT_CODE_MODE_LIMITS) as Array<keyof typeof DEFAULT_CODE_MODE_LIMITS>) {
      expect(resolveCodeModeLimits({ [key]: Infinity })).toBeUndefined();
      expect(resolveCodeModeLimits({ [key]: -1 })).toBeUndefined();
    }
    await expect(runCodeMode("return 42", host, { maxNestingDepth: 1 })).resolves.toMatchObject({
      ok: false, error: { code: "invalid_limits" },
    });
    expect(host.commit).not.toHaveBeenCalled();
  });

  it("rejects an oversize UTF-8 script before launch and a large result without truncating it", async () => {
    const { host } = fixture();
    await expect(runCodeMode('return "你好"', host, { maxScriptBytes: 13 })).resolves.toMatchObject({
      ok: false, error: { code: "script_too_large", completed_calls: 0 },
    });
    await expect(runCodeMode('return "x".repeat(1024)', host, { maxResultBytes: 16 })).resolves.toMatchObject({
      ok: false, error: { code: "result_too_large", completed_calls: 0 },
    });
    expect(host.invoker.invoke).not.toHaveBeenCalled();
  });

  it.each(["builtin:write", "builtin:edit", "builtin:bash", "builtin:code_mode", "builtin:ask_user", "builtin:spawn_agent",
    "builtin:mcp_install", "mcp:example", "read"])("refuses %s before invoking anything", async ref => {
    const { host, records } = fixture();
    await expect(runCodeMode(`return await ${scriptCall(ref)}`, host)).resolves.toMatchObject({
      ok: false, error: { code: "forbidden", tool_ref: ref, completed_calls: 0 },
    });
    expect(host.invoker.invoke).not.toHaveBeenCalled();
    expect(records().map(entry => entry.kind)).toEqual(["codemode.started", "codemode.failed"]);
  });

  it("refuses a direct bridge call in the current forbidden mode without making any inner discovery or invocation", async () => {
    const { host } = fixture();
    host.isAllowed.mockReturnValue(false);
    const bridge = createCodeModeBridge({ host, limits: DEFAULT_CODE_MODE_LIMITS }, createCodeModeJournal(host));
    await expect(bridge.call("call", ["builtin:read", { path: "/workspace/a" }], host.signal)).rejects.toThrow(/not permitted/);
    await bridge.close();
    expect(host.invoker.invoke).not.toHaveBeenCalled();
    expect(host.invoker.search).not.toHaveBeenCalled();
    expect(host.commit).not.toHaveBeenCalled();
  });

  it("keeps the direct bridge under live registry visibility", async () => {
    const { host, records } = fixture(async () => undefined);
    const bridge = createCodeModeBridge({ host, limits: DEFAULT_CODE_MODE_LIMITS }, createCodeModeJournal(host));
    await expect(bridge.call("call", ["builtin:read", { path: "/workspace/example" }], host.signal)).rejects.toThrow(/permissions/);
    await bridge.close();
    expect(bridge.failure).toMatchObject({ code: "forbidden", tool_ref: "builtin:read" });
    expect(records().at(-1)).toMatchObject({ data: { ok: false } });
  });

  it("stops at the tool count and includes the completed count and child key", async () => {
    const { host } = fixture();
    await expect(runCodeMode(`await ${scriptCall()}; return await ${scriptCall()}`, host, { maxToolCalls: 1 })).resolves.toMatchObject({
      ok: false, error: { code: "tool_call_limit", completed_calls: 1, tool_ref: "builtin:read" },
    });
    expect(host.invoker.invoke).toHaveBeenCalledExactlyOnceWith("builtin:read", { path: "/workspace/example" }, expect.objectContaining({
      idempotencyKey: "tool:assistant-entry:outer-call/cm/1", toolCallId: "outer-call/cm/1",
    }));
  });

  it("rejects excess concurrent calls instead of queueing unbounded work", async () => {
    const { host } = fixture(async (_ref, _args, invocation) => {
      const signal = invocation.scope!.signal;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
      return done("unreachable");
    });
    await expect(runCodeMode(`return await Promise.all([${scriptCall()}, ${scriptCall()}])`, host,
      { maxConcurrentCalls: 1 })).resolves.toMatchObject({ ok: false, error: { code: "concurrency_limit", completed_calls: 0 } });
    expect(host.invoker.invoke.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("cancels in-flight tool calls on an external abort and has no late dispatch", async () => {
    const began = deferred();
    const aborted = deferred();
    const { host, controller, records } = fixture(async (_ref, _args, invocation) => {
      const signal = invocation.scope!.signal;
      const wait = () => aborted.resolve();
      signal.addEventListener("abort", wait, { once: true });
      began.resolve();
      await aborted.promise;
      signal.throwIfAborted();
      return done("unreachable");
    });
    const running = runCodeMode(`await ${scriptCall()}; return await ${scriptCall()}`, host);
    await began.promise;
    controller.abort();
    await expect(running).resolves.toMatchObject({ ok: false, error: { code: "aborted", completed_calls: 0 } });
    expect(host.invoker.invoke).toHaveBeenCalledTimes(1);
    expect(records().map(entry => entry.kind)).toEqual([
      "codemode.started", "codemode.invocation.requested", "codemode.invocation.completed", "codemode.failed",
    ]);
  });

  it("hard-times out even after successful RPC, without a later invocation", async () => {
    const { host } = fixture();
    await expect(runCodeMode(`await ${scriptCall()}; while (true) {} return await ${scriptCall()}`, host,
      { timeoutMs: 600 })).resolves.toMatchObject({ ok: false, error: { code: "timeout", completed_calls: 1 } });
    expect(host.invoker.invoke).toHaveBeenCalledTimes(1);
  });

  it("fails fast and waits for actual lower-layer trap cancellation without leaking file data", async () => {
    const cleanupStarted = deferred();
    const releaseCleanup = deferred();
    const invokeKernel = vi.fn<CodeModeHost["kernel"]["invoke"]>().mockResolvedValue({
      effect_status: "trap_pending", trap_id: "trap-1", call_id: "fixture-call", output: "RAW SECRET TOOL OUTPUT",
    });
    const { host, records } = fixture(async (_ref, args, invocation) => {
      try {
        await invocation.scope!.kernel.invoke("/fs", "read", args, { onTrap: "wait" });
      } catch { /* Mimic a tool normalizing an error to a returned outcome. */ }
      return { kind: "trap_pending", callId: "fixture-call", trapId: "trap-1",
        idempotencyKey: invocation.idempotencyKey, resource: "/fs", action: "read", args };
    }, { kernel: { invoke: invokeKernel } as unknown as CodeModeHost["kernel"] });
    host.cancelTraps.mockImplementation(async () => {
      cleanupStarted.resolve();
      await releaseCleanup.promise;
    });
    const active = runCodeMode(`await ${scriptCall("builtin:read", "/workspace/private-path")}; return await ${scriptCall()}`, host);
    await cleanupStarted.promise;
    expect(records().some(entry => entry.kind === "codemode.failed")).toBe(false);
    expect(invokeKernel).toHaveBeenCalledExactlyOnceWith("/fs", "read", { path: "/workspace/private-path" },
      expect.objectContaining({ onTrap: "return_pending", sideEffect: false, signal: expect.any(AbortSignal) }));
    releaseCleanup.resolve();
    const result = await active;
    expect(result).toMatchObject({ ok: false, error: { code: "approval_required", tool_ref: "builtin:read", completed_calls: 0 } });
    expect(host.cancelTraps).toHaveBeenCalledExactlyOnceWith(["trap-1"]);
    expect(records().at(-1)).toMatchObject({ kind: "codemode.failed" });
    expect(JSON.stringify({ result, records: records(), emitted: host.emit.mock.calls })).not.toMatch(/private-path|RAW SECRET TOOL OUTPUT/);
  });

  it("recognizes thrown approval errors, cancels a sibling, and reports failed trap cleanup distinctly", async () => {
    const siblingStarted = deferred();
    const siblingCancelled = deferred();
    const invokeKernel = vi.fn<CodeModeHost["kernel"]["invoke"]>().mockImplementation(async () => {
      await siblingStarted.promise;
      throw Object.assign(new Error("Kernel trap"), { code: "APPROVAL_REQUIRED", details: { trap_id: "trap-2" } });
    });
    const { host, records } = fixture(async (_ref, args, invocation) => {
      const scope = invocation.scope!;
      if (args.path === "/workspace/first") {
        await scope.kernel.invoke("/fs", "read", args);
      } else {
        scope.signal.addEventListener("abort", () => siblingCancelled.resolve(), { once: true });
        siblingStarted.resolve();
        await siblingCancelled.promise;
      }
      scope.signal.throwIfAborted();
      return done("unreachable");
    }, { kernel: { invoke: invokeKernel } as unknown as CodeModeHost["kernel"] });
    host.cancelTraps.mockRejectedValueOnce(new Error("Unavailable cancellation"));
    const result = await runCodeMode(
      `return await Promise.all([${scriptCall("builtin:read", "/workspace/first")}, ${scriptCall("builtin:read", "/workspace/second")}])`, host,
    );
    await expect(siblingCancelled.promise).resolves.toBeUndefined();
    expect(result).toMatchObject({ ok: false, error: {
      code: "approval_cleanup_failed", tool_ref: "builtin:read", completed_calls: 0,
    } });
    expect(host.cancelTraps).toHaveBeenCalledExactlyOnceWith(["trap-2"]);
    expect(records().filter(row => row.kind === "codemode.invocation.completed")).toHaveLength(2);
    expect(records().at(-1)).toMatchObject({ kind: "codemode.failed", data: { code: "approval_cleanup_failed" } });
  });

  it("returns only script-selected output and never records raw inner results", async () => {
    const { host, records } = fixture(async () => done({ filtered: 9, raw: "RAW INNER FIXTURE" }));
    const result = await runCodeMode(`const x = await ${scriptCall()}; return x.filtered`, host);
    expect(result).toEqual({ ok: true, value: 9, completed_calls: 1 });
    expect(records().map(entry => entry.kind)).toEqual([
      "codemode.started", "codemode.invocation.requested", "codemode.invocation.completed", "codemode.completed",
    ]);
    expect(JSON.stringify({ result, records: records(), emitted: host.emit.mock.calls })).not.toContain("RAW INNER FIXTURE");
  });

  it("rejects oversized child tool output per-call so the script can catch and retry", async () => {
    const { host, records } = fixture(async (_ref, args) => {
      if ((args as { path?: string }).path === "/big") return done("x".repeat(4096));
      return done("small-ok");
    });
    const result = await runCodeMode(
      `let caught = "";
       try { await ${scriptCall("builtin:read", "/big")}; }
       catch (e) { caught = String(e?.message ?? e); }
       const ok = await ${scriptCall("builtin:read", "/small")};
       return { caught, ok };`,
      host,
      { maxRpcOutputBytes: 512 },
    );
    expect(result).toMatchObject({
      ok: true,
      completed_calls: 1,
      value: {
        caught: expect.stringContaining("TOOL_OUTPUT_TOO_LARGE"),
        ok: "small-ok",
      },
    });
    expect(records().some(row => row.kind === "codemode.invocation.completed" &&
      (row.data as { code?: string }).code === "tool_output_too_large")).toBe(true);
  });

  it("persists and reads values across scripts via tools.store backed by the session store", async () => {
    const files = new Map<string, Uint8Array>();
    const port: CodeModeStoreFilePort = {
      async ensureDirectory(sessionId) { if (!files.has(sessionId)) files.set(sessionId, new Uint8Array(0)); },
      async append(sessionId, chunk) {
        const prev = files.get(sessionId) ?? new Uint8Array(0);
        const next = new Uint8Array(prev.byteLength + chunk.byteLength);
        next.set(prev, 0);
        next.set(chunk, prev.byteLength);
        files.set(sessionId, next);
      },
      async size(sessionId) { return files.get(sessionId)?.byteLength ?? 0; },
      async read(sessionId, offset, length) { return (files.get(sessionId) ?? new Uint8Array(0)).slice(offset, offset + length); },
      async truncate(sessionId, size) { files.set(sessionId, (files.get(sessionId) ?? new Uint8Array(0)).slice(0, size)); },
      async removeSession(sessionId) { files.delete(sessionId); },
    };
    const sessionStore = createCodeModeSessionStore({ files: port, now: () => 1_000 });
    const sessionId = "session-1";
    const store: CodeModeStoreBridge = {
      async get(key) { return (await sessionStore.get(sessionId, key))?.value; },
      async set(key, value, desc) {
        const record = await sessionStore.set(sessionId, "turn-1", key, value, desc);
        return { bytes: Buffer.byteLength(JSON.stringify(record)) };
      },
      async list() {
        const records = await sessionStore.list(sessionId);
        return records.map(record => ({
          key: record.key,
          bytes: Buffer.byteLength(JSON.stringify(record)),
          ...(record.desc !== undefined ? { desc: record.desc } : {}),
        }));
      },
    };

    const first = fixture(undefined, { store });
    const writeResult = await runCodeMode(
      'return await tools.store.set("summary", { count: 3 }, "file count");',
      first.host,
    );
    expect(writeResult).toMatchObject({ ok: true, completed_calls: 0, value: { bytes: expect.any(Number) } });
    const updated = first.records().find(entry => entry.kind === "codemode.store.updated");
    expect(updated).toMatchObject({ kind: "codemode.store.updated", data: { key: "summary", bytes: expect.any(Number) } });
    expect(JSON.stringify(updated)).not.toContain('"count"');

    const second = fixture(undefined, { store });
    const readResult = await runCodeMode(
      'return { value: await tools.store.get("summary"), keys: await tools.store.list() };',
      second.host,
    );
    expect(readResult).toMatchObject({
      ok: true,
      completed_calls: 0,
      value: {
        value: { count: 3 },
        keys: [{ key: "summary", bytes: expect.any(Number), desc: "file count" }],
      },
    });
  });

  it("rejects tools.store calls recoverably when host.store is omitted", async () => {
    const { host } = fixture();
    const result = await runCodeMode(
      `let caught = "";
       try { await tools.store.get("x"); }
       catch (e) { caught = String(e?.message ?? e); }
       return { recovered: true, caught };`,
      host,
    );
    expect(result).toMatchObject({
      ok: true,
      completed_calls: 0,
      value: {
        recovered: true,
        caught: expect.stringContaining("Session store is not available."),
      },
    });
  });
});
