import { describe, expect, it, vi } from "vitest";
import { createPendingSpawnGuard, PendingSpawnGuard } from "./spawn-guard.js";

describe("PendingSpawnGuard", () => {
  it("runs tracked compensations strictly in LIFO order", async () => {
    const order: string[] = [];
    const guard = createPendingSpawnGuard();

    expect(guard).toBeInstanceOf(PendingSpawnGuard);
    expect(guard.isArmed()).toBe(true);

    guard.track("worktree", async () => {
      await Promise.resolve();
      order.push("worktree");
    });
    guard.track("actor", () => {
      order.push("actor");
    });
    guard.track("grant", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("grant");
    });

    const result = await guard.rollback();

    expect(result).toEqual({ ok: true, errors: [] });
    expect(order).toEqual(["grant", "actor", "worktree"]);
    expect(guard.isArmed()).toBe(false);
  });

  it("records sync, async, and non-Error rollback failures without throwing", async () => {
    const order: string[] = [];
    const guard = createPendingSpawnGuard();

    guard.track("first", () => {
      order.push("first");
    });
    guard.track("non-error", () => {
      throw "string failure";
    });
    guard.track("async-fail", async () => {
      await Promise.resolve();
      throw new Error("async boom");
    });
    guard.track("sync-fail", () => {
      throw new Error("sync boom");
    });

    const result = await guard.rollback();

    expect(order).toEqual(["first"]);
    expect(result).toEqual({
      ok: false,
      errors: [
        { label: "sync-fail", message: "sync boom" },
        { label: "async-fail", message: "async boom" },
        { label: "non-error", message: "string failure" },
      ],
    });
    expect(guard.isArmed()).toBe(false);
  });

  it("is idempotent on repeated and concurrent rollback calls", async () => {
    const cleanup = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    const guard = createPendingSpawnGuard();
    guard.track("step", cleanup);

    const [first, second] = await Promise.all([guard.rollback(), guard.rollback()]);
    const third = await guard.rollback();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ ok: true, errors: [] });
    expect(second).toEqual({ ok: true, errors: [] });
    expect(third).toEqual({ ok: true, errors: [] });
  });

  it("clears compensations on disarm and rejects tracking afterwards", async () => {
    const cleanup = vi.fn();
    const guard = createPendingSpawnGuard();

    guard.track("step", cleanup);
    guard.disarm();
    guard.disarm();

    expect(guard.isArmed()).toBe(false);
    expect(() => guard.track("late", cleanup)).toThrow(/disarmed/);

    const result = await guard.rollback();
    expect(result).toEqual({ ok: true, errors: [] });
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("rejects tracking after rollback has already run", async () => {
    const guard = createPendingSpawnGuard();
    const result = await guard.rollback();

    expect(result).toEqual({ ok: true, errors: [] });
    expect(guard.isArmed()).toBe(false);
    expect(() => guard.track("after-rollback", () => {})).toThrow(/disarmed/);
  });
});
