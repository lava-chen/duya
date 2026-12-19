import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { runCodeSandbox, type SandboxOptions } from "./sandbox.js";

const run = (code: string, options: Partial<SandboxOptions> = {}) =>
  runCodeSandbox(code, { timeoutMs: 2_000, memoryLimitBytes: 64 * 1024 * 1024, maxResultBytes: 32_768,
    call: async () => null, ...options });

describe("Code Mode Worker / QuickJS probe", () => {
  it("bridges async host calls concurrently and returns only JSON", async () => {
    let active = 0, peak = 0;
    const call = vi.fn(async (_op, [name, input]) => {
      peak = Math.max(peak, ++active);
      await delay(12);
      active--;
      return { name, input };
    });
    expect(await run(`
      const results = await Promise.all([tools.call("read", {path: "a"}), tools.call("read", {path: "b"})]);
      console.log("collected", results.length);
      return results;
    `, { call })).toEqual({ ok: true, value: [{ name: "read", input: { path: "a" } }, { name: "read", input: { path: "b" } }], logs: ["collected 2"] });
    expect(peak).toBe(2);
  });

  it("terminates a dead loop without blocking the parent", async () => {
    const before = performance.now();
    let ticked = false;
    const tick = setTimeout(() => { ticked = true; }, 25);
    expect(await run("while (true) {}", { timeoutMs: 400, maxComputeMs: 500 })).toMatchObject({ ok: false, code: "timeout" });
    clearTimeout(tick);
    expect(ticked).toBe(true);
    expect(performance.now() - before).toBeLessThan(1_500);
    expect(await run("return 42")).toMatchObject({ ok: true, value: 42 });
  });

  it("enforces separate CPU compute and wall-clock budgets", async () => {
    expect(await run("while (true) {}", { timeoutMs: 2_000, maxComputeMs: 120 })).toMatchObject({
      ok: false,
      code: "compute_limit",
    });
    const slowAsync = await run('return await tools.call("read", { path: "slow" });', {
      timeoutMs: 2_000,
      maxComputeMs: 80,
      call: async () => {
        await delay(180);
        return "done";
      },
    });
    expect(slowAsync).toMatchObject({ ok: true, value: "done" });
  });

  it("spills oversized results when spillResult is provided", async () => {
    let saved = "";
    const result = await run("return 'x'.repeat(200)", {
      maxResultBytes: 32,
      spillResult: async (json) => {
        saved = json;
        return "/workspace/.duya/artifacts/actor/cm_result.log";
      },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        spilled: true,
        path: "/workspace/.duya/artifacts/actor/cm_result.log",
      },
    });
    expect(saved.length).toBeGreaterThan(200);
  });

  it("recovers after hitting the real WASM heap limit", async () => {
    const result = await run("const data = []; for (;;) data.push(new Uint8Array(8 * 1024 * 1024));");
    expect(result).toMatchObject({ ok: false, code: "memory_limit" });
    expect(await run("return 42")).toMatchObject({ ok: true, value: 42 });
  });

  it("provides no Node globals or dynamic external imports", async () => {
    expect(await run(`
      let imported = false;
      try { await import("node:fs"); imported = true; } catch {}
      return [typeof process, typeof require, typeof fs, typeof globalThis.fetch, imported, typeof globalThis.tools];
    `)).toMatchObject({ ok: true, value: ["undefined", "undefined", "undefined", "undefined", false, "undefined"] });
  });

  it("bounds results and diagnostics, and reports invalid return values", async () => {
    expect(await run("return 'x'.repeat(1000)", { maxResultBytes: 32 })).toMatchObject({ ok: false, code: "result_too_large" });
    expect(await run("return 12n")).toMatchObject({ ok: false, code: "invalid_result" });
    expect(await run("const noResult = 1;")).toMatchObject({ ok: false, code: "invalid_result" });
    const result = await run('for (let i=0;i<25;i++) console.log(i);\nthrow new Error("oops");');
    expect(result).toMatchObject({ ok: false, code: "script_error", message: "oops", line: 2 });
    expect(result.logs).toHaveLength(20);
    expect(result.logs.at(-1)).toBe("24");
  });

  it("caps unawaited bridge requests even before application quotas are active", async () => {
    let pending: Promise<unknown> | undefined;
    const call = vi.fn(async (_op, _args, signal) => pending ??= new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    const result = await run('for (let i=0;i<1000;i++) void tools.call("read", {}); return null;', { call });
    expect(result).toMatchObject({ ok: false, code: "rpc_limit" });
    expect(call.mock.calls.length).toBeLessThanOrEqual(64);
  });

  it("cleans up 100 exceptional and in-flight-aborted workers without leaked Worker handles", { timeout: 35_000 }, async () => {
    const rejection = vi.fn();
    process.on("unhandledRejection", rejection);
    const activeQueue = () => process.getActiveResourcesInfo().filter(x => x === "MessagePort").length;
    const before = activeQueue();
    try {
      for (let i = 0; i < 100; i++) {
        if (i % 2 === 0) {
          expect(await run("throw new Error('expected')")).toMatchObject({ ok: false, code: "script_error" });
        } else {
          const controller = new AbortController();
          let cancelled = false;
          const result = await run('await tools.call("read", {}); return null;', {
            signal: controller.signal,
            call: (_op, _args, signal) => new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => { cancelled = true; reject(new Error("cancelled")); }, { once: true });
              controller.abort();
            }),
          });
          expect(result).toMatchObject({ ok: false, code: "aborted" });
          expect(cancelled).toBe(true);
        }
      }
      await delay(25);
      expect(activeQueue()).toBeLessThanOrEqual(before);
      expect(rejection).not.toHaveBeenCalled();
    } finally { process.removeListener("unhandledRejection", rejection); }
  });
});
