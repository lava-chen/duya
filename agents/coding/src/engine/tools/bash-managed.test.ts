import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { createBashTool, MAX_BASH_WAIT_MS, runManagedForegroundBash } from "./bash.js";

describe("createBashTool waitMs forwarding", () => {
  it("accepts waitMs up to 60000 and forwards wait_ms to /process run", async () => {
    const invoke = vi.fn(async () => ({
      call_id: "c1",
      output: { exit_code: 0, stdout: "ok", stderr: "", timed_out: false },
    }));
    const ctx = { idempotencyKey: "k1", kernel: { invoke } } as unknown as ToolInvokeContext;
    const tool = createBashTool("/repo");

    const ok = await tool.execute({ command: "echo ok", waitMs: 60_000 }, ctx);
    expect(ok).toMatchObject({ kind: "done", ok: true });
    expect(MAX_BASH_WAIT_MS).toBe(60_000);
    expect(invoke).toHaveBeenCalledWith(
      "/process",
      "run",
      expect.objectContaining({
        program: "/bin/sh",
        args: ["-c", "echo ok"],
        cwd: "/repo",
        wait_ms: 60_000,
        detachable: true,
      }),
      expect.anything(),
    );

    invoke.mockClear();
    await tool.execute({ command: "echo default" }, ctx);
    expect((invoke.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2]).not.toHaveProperty("wait_ms");

    const invalid = await tool.execute({ command: "echo bad", waitMs: 60_001 }, ctx);
    expect(invalid).toMatchObject({ kind: "done", ok: false, error: expect.stringContaining("60000") });
  });
});

describe("runManagedForegroundBash", () => {
  it("returns foreground result and marks delivered when process finishes before softYieldMs", async () => {
    let clock = 1000;
    const delays: number[] = [];
    const spawn = vi.fn(async () => ({ jobId: "job-1", startedAt: 1000 }));
    const poll = vi.fn()
      .mockResolvedValueOnce({ status: "running" as const })
      .mockResolvedValueOnce({ status: "succeeded" as const, output: { exit_code: 0, stdout: "done" } });
    const stop = vi.fn(async () => {});
    const markDelivered = vi.fn();

    const result = await runManagedForegroundBash({
      command: "npm test",
      spawn,
      poll,
      stop,
      markDelivered,
      softYieldMs: 5_000,
      now: () => clock,
      wait: async (ms) => {
        delays.push(ms);
        clock += ms;
      },
    });

    expect(result).toEqual({
      ok: true,
      autoPromoted: false,
      jobId: "job-1",
      startedAt: 1000,
      status: "succeeded",
      output: { exit_code: 0, stdout: "done" },
    });
    expect(delays).toEqual([250]);
    expect(markDelivered).toHaveBeenCalledTimes(1);
    expect(markDelivered).toHaveBeenCalledWith("job-1");
    expect(stop).not.toHaveBeenCalled();
  });

  it("auto-promotes in place with exponential backoff (250ms -> 1000ms) when still running at softYieldMs", async () => {
    let clock = 10_000;
    const delays: number[] = [];
    const spawn = vi.fn(async () => ({ jobId: "job-2", startedAt: 10_000 }));
    const poll = vi.fn(async () => ({ status: "running" as const }));
    const stop = vi.fn(async () => {});
    const markDelivered = vi.fn();

    const result = await runManagedForegroundBash({
      command: "sleep 120",
      spawn,
      poll,
      stop,
      markDelivered,
      softYieldMs: 3_000,
      now: () => clock,
      wait: async (ms) => {
        delays.push(ms);
        clock += ms;
      },
    });

    expect(result).toEqual({
      ok: true,
      autoPromoted: true,
      jobId: "job-2",
      startedAt: 10_000,
      status: "running",
    });
    expect(delays).toEqual([250, 500, 1000, 1000, 250]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(markDelivered).not.toHaveBeenCalled();
  });

  it("marks failed foreground completion delivered and returns ok: false", async () => {
    const markDelivered = vi.fn();
    const result = await runManagedForegroundBash({
      command: "false",
      spawn: async () => ({ jobId: "job-fail", startedAt: 500 }),
      poll: async () => ({ status: "failed", output: { exit_code: 1 }, error: "exit code 1" }),
      stop: async () => {},
      markDelivered,
    });

    expect(result).toEqual({
      ok: false,
      autoPromoted: false,
      jobId: "job-fail",
      startedAt: 500,
      status: "failed",
      output: { exit_code: 1 },
      error: "exit code 1",
    });
    expect(markDelivered).toHaveBeenCalledWith("job-fail");
  });

  it("stops process, marks delivered, and rethrows abort error when AbortSignal fires", async () => {
    const controller = new AbortController();
    const abortError = new Error("user cancelled");
    const stop = vi.fn(async () => {});
    const markDelivered = vi.fn();

    await expect(
      runManagedForegroundBash({
        command: "sleep 60",
        signal: controller.signal,
        spawn: async () => ({ jobId: "job-abort", startedAt: 42 }),
        poll: async () => ({ status: "running" }),
        stop,
        markDelivered,
        wait: async () => {
          controller.abort(abortError);
          controller.signal.throwIfAborted();
        },
      }),
    ).rejects.toBe(abortError);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith("job-abort");
    expect(markDelivered).toHaveBeenCalledTimes(1);
    expect(markDelivered).toHaveBeenCalledWith("job-abort");
  });

  it("does not spawn when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already aborted"));
    const spawn = vi.fn(async () => ({ jobId: "never", startedAt: 0 }));
    const stop = vi.fn(async () => {});
    const markDelivered = vi.fn();

    await expect(
      runManagedForegroundBash({
        command: "echo hi",
        signal: controller.signal,
        spawn,
        poll: async () => ({ status: "running" }),
        stop,
        markDelivered,
      }),
    ).rejects.toThrow("already aborted");

    expect(spawn).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(markDelivered).not.toHaveBeenCalled();
  });

  it("cleans up when AbortSignal fires while spawn is in flight", async () => {
    const controller = new AbortController();
    const abortError = new Error("aborted during spawn");
    const stop = vi.fn(async () => {});
    const markDelivered = vi.fn();

    await expect(
      runManagedForegroundBash({
        command: "echo late",
        signal: controller.signal,
        spawn: async () => {
          controller.abort(abortError);
          return { jobId: "job-late", startedAt: 100 };
        },
        poll: async () => ({ status: "running" }),
        stop,
        markDelivered,
      }),
    ).rejects.toBe(abortError);

    expect(stop).toHaveBeenCalledWith("job-late");
    expect(markDelivered).toHaveBeenCalledWith("job-late");
  });
});
