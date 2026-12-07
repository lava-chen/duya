import { describe, expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { runHarnessShell } from "./shell.js";
import { CODING_PROTOCOL_ID, type CodingControlState } from "../../protocol.js";

describe("actor wait checkpoint", () => {
  it.each(["ready", "parked", "interrupted"] as const)("persists state on %s", async (status) => {
    const wait = vi.fn(async () => status === "ready"
      ? { status, cp_seq: 1, correlation_id: "wait", results: [] }
      : status === "parked" ? { status, cp_seq: 1, terminated: false }
        : { status, cp_seq: 1, next_messages: [] });
    const close = vi.fn(async () => {});
    const kernel = {
      actorId: "parent", abortSignal: new AbortController().signal,
      actors: { wait }, close, pollSteer: async () => [],
      receive: async () => null,
      park: async () => ({ parked: true, terminated: false, cp_seq: 2 }),
    } as unknown as HarnessConnection;
    const state = { protocol: CODING_PROTOCOL_ID, schemaVersion: 1, phase: "running", pendingTrap: null } as CodingControlState;
    await runHarnessShell(kernel, {
      initialState: () => state,
      onMessage: async () => {},
      onResume: async (rt) => {
        const result = await rt.parkForActors({ childActorIds: ["child"], mode: "all", correlationId: "wait",
          patch: { appendEntries: [{ kind: "test.wait", data: { waiting: true } }] } });
        expect(result.status).toBe(status);
        expect(rt.checkpointSeq).toBe(1);
        expect(rt.entries.at(-1)?.kind).toBe("test.wait");
      },
    }, { boot: { checkpoint: null, entries: [], unacked_count: 0, unresolved_effects: [], pending_traps: [],
      mounts: [], grants: [], budget: { max_input_tokens: null, max_output_tokens: null, max_cost_micros_usd: null,
        max_invocations: null, max_read_bytes: null, max_spawn_depth: null },
      usage: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 } } });
    expect(wait).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
