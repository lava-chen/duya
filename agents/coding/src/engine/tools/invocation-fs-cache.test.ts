import { describe, expect, it, vi } from "vitest";
import { createInvocationFsCache, type InvocationFsBackend } from "./invocation-fs-cache.js";

function createMockBackend(initial: Record<string, string> = { "/a.txt": "v1" }) {
  const files = new Map(Object.entries(initial));
  const backend: InvocationFsBackend<{ size: number }, string, string> = {
    stat: vi.fn(async (path: string) => ({ size: (files.get(path) ?? "").length })),
    lstat: vi.fn(async (path: string) => ({ size: (files.get(path) ?? "").length })),
    realpath: vi.fn(async (path: string) => path),
    readFile: vi.fn(async (path: string, encoding?: string) => `${encoding ?? "raw"}:${files.get(path) ?? ""}`),
  };
  return { files, backend };
}

describe("createInvocationFsCache", () => {
  it("deduplicates sequential and concurrent reads within one invocation scope", async () => {
    const { backend } = createMockBackend({ "/a.txt": "hello" });
    const cache = createInvocationFsCache(backend);

    await cache.withScopedFs(async (fs) => {
      const [s1, s2] = await Promise.all([fs.stat("/a.txt"), fs.stat("/a.txt")]);
      expect(s1).toEqual(s2);
      expect(await fs.lstat("/a.txt")).toEqual({ size: 5 });
      expect(await fs.lstat("/a.txt")).toEqual({ size: 5 });
      expect(await fs.realpath("/a.txt")).toBe("/a.txt");
      expect(await fs.realpath("/a.txt")).toBe("/a.txt");
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:hello");
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:hello");
      expect(await fs.readFile("/a.txt", "base64")).toBe("base64:hello");
    });

    expect(backend.stat).toHaveBeenCalledTimes(1);
    expect(backend.lstat).toHaveBeenCalledTimes(1);
    expect(backend.realpath).toHaveBeenCalledTimes(1);
    expect(backend.readFile).toHaveBeenCalledTimes(2);
  });

  it("isolates caches between concurrent scopes", async () => {
    const { files, backend } = createMockBackend({ "/a.txt": "v1" });
    const cache = createInvocationFsCache(backend);

    let releaseScope1!: () => void;
    const scope1Ready = new Promise<void>((resolve) => {
      releaseScope1 = resolve;
    });
    let markScope1Read!: () => void;
    const scope1HasRead = new Promise<void>((resolve) => {
      markScope1Read = resolve;
    });

    const p1 = cache.withScopedFs(async (fs) => {
      const first = await fs.readFile("/a.txt", "utf8");
      markScope1Read();
      await scope1Ready;
      const second = await fs.readFile("/a.txt", "utf8");
      return [first, second];
    });

    const p2 = (async () => {
      await scope1HasRead;
      files.set("/a.txt", "v2");
      return cache.withScopedFs(async (fs) => {
        const res = await fs.readFile("/a.txt", "utf8");
        releaseScope1();
        return res;
      });
    })();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(["utf8:v1", "utf8:v1"]);
    expect(r2).toBe("utf8:v2");
    expect(backend.readFile).toHaveBeenCalledTimes(2);
  });

  it("invalidates all active scopes and increments epoch on write invalidation", async () => {
    const { files, backend } = createMockBackend({ "/a.txt": "v1" });
    const cache = createInvocationFsCache(backend);
    expect(cache.getEpoch()).toBe(0);

    await cache.withScopedFs(async (fs) => {
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:v1");
      files.set("/a.txt", "v2");
      cache.invalidate();
      expect(cache.getEpoch()).toBe(1);
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:v2");
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:v2");
    });

    expect(backend.readFile).toHaveBeenCalledTimes(2);
  });

  it("evicts rejected calls without breaking subsequent retries", async () => {
    const backend: InvocationFsBackend<{ size: number }, string, string> = {
      stat: vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValueOnce({ size: 7 }),
      lstat: vi.fn(async () => ({ size: 0 })),
      realpath: vi.fn(async (p) => p),
      readFile: vi.fn(async () => ""),
    };
    const cache = createInvocationFsCache(backend);

    await cache.withScopedFs(async (fs) => {
      await expect(fs.stat("/retry.txt")).rejects.toThrow("transient");
      expect(await fs.stat("/retry.txt")).toEqual({ size: 7 });
      expect(await fs.stat("/retry.txt")).toEqual({ size: 7 });
    });

    expect(backend.stat).toHaveBeenCalledTimes(2);
  });

  it("bypasses cache for all reads while process execution is active and invalidates after exit", async () => {
    const { files, backend } = createMockBackend({ "/a.txt": "before" });
    const cache = createInvocationFsCache(backend);

    await cache.withScopedFs(async (fs) => {
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:before");
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:before");
      expect(backend.readFile).toHaveBeenCalledTimes(1);

      await cache.runProcessExecution(async () => {
        expect(cache.getActiveProcessExecutions()).toBe(1);
        files.set("/a.txt", "during-1");
        expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:during-1");
        files.set("/a.txt", "during-2");
        expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:during-2");

        await cache.runProcessExecution(async () => {
          expect(cache.getActiveProcessExecutions()).toBe(2);
          files.set("/a.txt", "nested");
          expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:nested");
        });

        expect(cache.getActiveProcessExecutions()).toBe(1);
        files.set("/a.txt", "after-nested");
        expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:after-nested");
      });

      expect(cache.getActiveProcessExecutions()).toBe(0);
      expect(cache.getEpoch()).toBe(1);
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:after-nested");
      expect(await fs.readFile("/a.txt", "utf8")).toBe("utf8:after-nested");
    });

    // 1 initial + 4 bypassed during subprocess + 1 post-exit repopulation
    expect(backend.readFile).toHaveBeenCalledTimes(6);
  });
});
