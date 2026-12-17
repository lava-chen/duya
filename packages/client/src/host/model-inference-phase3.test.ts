import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { UsageCheckpoint } from "@duya/ai/inference";
import { guardInferenceTransport, MAX_FRAME_BYTES, type HostInferenceLease } from "./model-inference-host.js";
import { InferenceUsageLedger, recoverInferenceUsage } from "./model-inference-usage.js";

function leaseFixture() {
  const abort = new AbortController();
  const lease: HostInferenceLease = {
    signal: abort.signal,
    assertActive: () => abort.signal.throwIfAborted(),
    close: () => abort.abort(),
    settle: () => abort.abort(),
  };
  return lease;
}

describe("Phase 3 bounded inference transport", () => {
  it("copies Buffer boundaries and refuses overflow without sacrificing the session", async () => {
    const lease = leaseFixture();
    const input = Buffer.from([1, 2]);
    const originalReply = Buffer.from([3, 4]);
    let written: Uint8Array | undefined;
    const close = vi.fn();
    const pipe = guardInferenceTransport(lease, {
      send: async payload => { written = payload; }, receive: async () => originalReply, close,
    });
    await expect(pipe.send(new Uint8Array(MAX_FRAME_BYTES + 1))).rejects.toThrow(/limit/);
    expect(lease.signal.aborted).toBe(false);
    await pipe.send(input);
    input[0] = 9;
    expect(Array.from(written!)).toEqual([1, 2]);
    const reply = await pipe.receive();
    originalReply[0] = 9;
    expect(Array.from(reply)).toEqual([3, 4]);
    pipe.close();
    pipe.close();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("Phase 3 usage ledger", () => {
  it("deduplicates retransmission, rejects conflicting repeats/regressions, and refuses to recover a live owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "duya-inference-ledger-test-"));
    const path = join(dir, "usage.sqlite");
    const ledger = new InferenceUsageLedger(path, "fixture-run");
    const first: UsageCheckpoint = {
      operationId: "op-1", sequence: 1, status: "partial",
      measurements: [{ unit: "tokens", dimension: "input", source: "provider", value: 4 }],
    };
    try {
      ledger.record(first);
      ledger.record(first);
      const revised = { ...first, measurements: [{ ...first.measurements[0]!, value: 5 }] };
      expect(() => ledger.record(revised)).toThrow(/Conflicting/);
      const regressed = { ...first, sequence: 2, measurements: [{ ...first.measurements[0]!, value: 3 }] };
      expect(() => ledger.record(regressed)).toThrow(/cumulative/);
      ledger.record({ ...revised, sequence: 2, status: "complete" });
      expect(() => ledger.record({ ...revised, sequence: 3 })).toThrow(/already settled/);
      expect(() => recoverInferenceUsage(path, "fixture-run")).toThrow(/still be alive/);
    } finally {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
