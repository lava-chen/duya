import { describe, expect, it } from "vitest";
import { createCodeModeSessionStore, type CodeModeStoreFilePort } from "./session-store.js";

function createMemoryPort(hooks: {
  onAppend?: (sessionId: string, chunk: Uint8Array, files: Map<string, Uint8Array>) => Promise<void>;
} = {}): { port: CodeModeStoreFilePort; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const port: CodeModeStoreFilePort = {
    async ensureDirectory(sessionId) {
      if (!files.has(sessionId)) files.set(sessionId, new Uint8Array(0));
    },
    async append(sessionId, chunk) {
      if (hooks.onAppend) {
        await hooks.onAppend(sessionId, chunk, files);
        return;
      }
      const prev = files.get(sessionId) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + chunk.byteLength);
      next.set(prev, 0);
      next.set(chunk, prev.byteLength);
      files.set(sessionId, next);
    },
    async size(sessionId) {
      return files.get(sessionId)?.byteLength ?? 0;
    },
    async read(sessionId, offset, length) {
      const data = files.get(sessionId) ?? new Uint8Array(0);
      return data.slice(offset, offset + length);
    },
    async truncate(sessionId, size) {
      const data = files.get(sessionId) ?? new Uint8Array(0);
      files.set(sessionId, data.slice(0, size));
    },
    async removeSession(sessionId) {
      files.delete(sessionId);
    },
  };
  return { port, files };
}

describe("createCodeModeSessionStore", () => {
  it("appends JSONL records, reads latest values by exact byte offset, and lists live keys", async () => {
    let clock = 100;
    const { port } = createMemoryPort();
    const store = createCodeModeSessionStore({ files: port, now: () => ++clock });

    await store.set("s1", "t1", "alpha", { count: 1 }, "initial");
    await store.set("s1", "t1", "beta", "hello");
    await store.set("s1", "t2", "alpha", { count: 2 }, "updated");

    expect(await store.get("s1", "alpha")).toEqual({
      key: "alpha",
      turnId: "t2",
      value: { count: 2 },
      desc: "updated",
      updatedAtMs: 103,
    });
    expect(await store.get("s1", "beta")).toEqual({
      key: "beta",
      turnId: "t1",
      value: "hello",
      updatedAtMs: 102,
    });
    expect(await store.get("s1", "missing")).toBeUndefined();
    expect(await store.get("unknown", "alpha")).toBeUndefined();

    const listed = await store.list("s1");
    expect(listed.map((r) => [r.key, r.value])).toEqual([
      ["alpha", { count: 2 }],
      ["beta", "hello"],
    ]);
  });

  it("truncates back on append error and rejects writes on external file size drift", async () => {
    let failNext = false;
    const { port, files } = createMemoryPort({
      async onAppend(sessionId, chunk, storeFiles) {
        const prev = storeFiles.get(sessionId) ?? new Uint8Array(0);
        // Simulate partial write before failing.
        const partial = new Uint8Array(prev.byteLength + 5);
        partial.set(prev, 0);
        partial.set(chunk.slice(0, 5), prev.byteLength);
        storeFiles.set(sessionId, partial);
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
        const full = new Uint8Array(prev.byteLength + chunk.byteLength);
        full.set(prev, 0);
        full.set(chunk, prev.byteLength);
        storeFiles.set(sessionId, full);
      },
    });
    const store = createCodeModeSessionStore({ files: port, now: () => 1 });

    await store.set("s1", "t1", "k1", "v1");
    const committedSize = await port.size("s1");

    failNext = true;
    await expect(store.set("s1", "t2", "k2", "v2")).rejects.toThrow("disk full");
    expect(await port.size("s1")).toBe(committedSize);
    expect(await store.get("s1", "k2")).toBeUndefined();
    expect((await store.get("s1", "k1"))?.value).toBe("v1");

    // External drift must be rejected before appending.
    const existing = files.get("s1")!;
    const corrupted = new Uint8Array(existing.byteLength + 1);
    corrupted.set(existing, 0);
    corrupted[existing.byteLength] = 0x20;
    files.set("s1", corrupted);
    await expect(store.set("s1", "t3", "k3", "v3")).rejects.toThrow(/size mismatch/i);
  });

  it("serializes concurrent commits per session", async () => {
    const { port } = createMemoryPort({
      async onAppend(sessionId, chunk, storeFiles) {
        // Yield briefly to expose race conditions if commits are not serialized.
        await Promise.resolve();
        const prev = storeFiles.get(sessionId) ?? new Uint8Array(0);
        const next = new Uint8Array(prev.byteLength + chunk.byteLength);
        next.set(prev, 0);
        next.set(chunk, prev.byteLength);
        storeFiles.set(sessionId, next);
      },
    });
    const store = createCodeModeSessionStore({ files: port, now: () => 42 });

    await Promise.all([
      store.set("s1", "t1", "a", 1),
      store.set("s1", "t1", "b", 2),
      store.set("s1", "t1", "c", 3),
      store.set("s1", "t1", "a", 4),
    ]);

    expect((await store.get("s1", "a"))?.value).toBe(4);
    expect((await store.get("s1", "b"))?.value).toBe(2);
    expect((await store.get("s1", "c"))?.value).toBe(3);
  });

  it("rebuilds store for live turns and removes session when no turns remain", async () => {
    const { port, files } = createMemoryPort();
    const store = createCodeModeSessionStore({ files: port, now: () => 10 });

    await store.set("s1", "t1", "a", "v1");
    await store.set("s1", "t2", "a", "v2");
    await store.set("s1", "t2", "b", "only-t2");
    await store.set("s1", "t3", "c", "v3");

    await store.rebuildForLiveTurns("s1", new Set(["t1", "t3"]));
    expect((await store.get("s1", "a"))?.value).toBe("v1");
    expect(await store.get("s1", "b")).toBeUndefined();
    expect((await store.get("s1", "c"))?.value).toBe("v3");

    await store.rebuildForLiveTurns("s1", []);
    expect(files.has("s1")).toBe(false);
    expect(await store.list("s1")).toEqual([]);
  });
});
