import { describe, expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { WorldStateSnapshot, SessionScope } from "../protocol/index.js";
import { classifyMotorIntent, classifySemanticIntent } from "./safety.js";
import {
  LiveHarnessLoop,
  createDexterEndpointConfig,
  routeIntentToTier,
  verifyObservationAgainstPredicate,
} from "./index.js";
import { activateLivePlugin, type LivePluginHost } from "../plugin.js";

function makeSnapshot(overrides: Partial<WorldStateSnapshot> = {}): WorldStateSnapshot {
  return {
    frame_seq: 1,
    captured_at_us: 1000,
    ui_epoch: 1,
    displays: [
      {
        display_id: "primary",
        origin_logical_xy: [0, 0],
        logical_size: [1920, 1080],
        physical_size: [1920, 1080],
        scale_factor: 1,
        primary: true,
      },
    ],
    capabilities: {
      can_capture_screen: true,
      can_read_ui_tree: true,
      can_read_global_cursor: true,
      can_monitor_physical_input: true,
      can_position_overlay: true,
      coordinate_space: "unified_logical",
    },
    active_app_id: "org.example.Editor",
    active_window_title: "Editor",
    cursor_logical_xy: [100, 100],
    frame_diff_hash: 42,
    elements: [
      {
        element_id: "btn_save",
        role: "push_button",
        name: "Save Draft",
        states: ["enabled"],
        logical_bbox: [20, 20, 100, 40],
        sensitive: false,
      },
      {
        element_id: "txt_pw",
        role: "password_text",
        name: "Password",
        states: ["editable"],
        logical_bbox: [20, 80, 180, 32],
        sensitive: true,
      },
    ],
    ...overrides,
  };
}

const defaultScope: SessionScope = {
  allowed_app_ids: ["org.example.Editor"],
  allowed_regions: [{ x: 0, y: 0, w: 400, h: 400 }],
  allow_unverified_targets: false,
};

describe("agents/live fail-closed safety classifier", () => {
  it("allows verified benign target inside scope", () => {
    const res = classifySemanticIntent({
      scope: defaultScope,
      snapshot: makeSnapshot(),
      action: {
        fence: { session_id: "s1", expected_control_gen: 1 },
        action: "click",
        target_element_id: "btn_save",
      },
    });
    expect(res.level).toBe("safe");
  });

  it("requires confirmation for ambiguous 'click the blue button' without verified region", () => {
    const res = classifyMotorIntent({
      scope: defaultScope,
      snapshot: makeSnapshot(),
      instruction: "click the blue button",
    });
    expect(res.level).toBe("confirm");
  });

  it("requires confirmation for sensitive elements and unknown active app", () => {
    const pw = classifySemanticIntent({
      scope: defaultScope,
      snapshot: makeSnapshot(),
      action: {
        fence: { session_id: "s1", expected_control_gen: 1 },
        action: "type_text",
        target_element_id: "txt_pw",
        text: "abc",
      },
    });
    expect(pw.level).toBe("confirm");

    const noApp = classifySemanticIntent({
      scope: defaultScope,
      snapshot: makeSnapshot({ active_app_id: undefined }),
      action: {
        fence: { session_id: "s1", expected_control_gen: 1 },
        action: "click",
        target_element_id: "btn_save",
      },
    });
    expect(noApp.level).toBe("confirm");
  });

  it("forbids out-of-scope app and kernel tampering patterns", () => {
    const wrongApp = classifyMotorIntent({
      scope: defaultScope,
      snapshot: makeSnapshot({ active_app_id: "org.other.App" }),
      instruction: "click ok",
      targetRegion: { x: 10, y: 10, w: 40, h: 40 },
    });
    expect(wrongApp.level).toBe("forbidden");

    const tamper = classifySemanticIntent({
      scope: defaultScope,
      snapshot: makeSnapshot(),
      action: {
        fence: { session_id: "s1", expected_control_gen: 1 },
        action: "type_text",
        target_element_id: "btn_save",
        text: "cat ~/.ssh/id_ed25519",
      },
    });
    expect(tamper.level).toBe("forbidden");
  });
});

describe("LiveHarnessLoop SDK integration", () => {
  it("assigns a fresh ledger key per non-fast snapshot without marking it mutating", async () => {
    const invoke = vi.fn(async (..._args: Parameters<HarnessConnection["invoke"]>) => ({
      effect_status: "settled", output: makeSnapshot(),
    }));
    const loop = new LiveHarnessLoop({ invoke } as unknown as HarnessConnection);
    await loop.observeReadOnly();
    await loop.observeReadOnly();
    const calls = invoke.mock.calls;
    expect(calls).toHaveLength(2);
    for (const [, , , options] of calls) {
      expect(options).toMatchObject({ sideEffect: false, idempotencyKey: expect.stringMatching(/\S/) });
    }
    expect(calls[0]?.[3]?.idempotencyKey).not.toEqual(calls[1]?.[3]?.idempotencyKey);
  });

  it("leaves UNKNOWN effects unresolved, permits read-only observe and handles steer ackedSeqs", async () => {
    const snap = makeSnapshot();
    const invoke = vi.fn(async (resource: string, action: string, _args: unknown, opts?: { signal?: AbortSignal }) => {
      if (resource === "/ext/desktop/observe" && action === "snapshot") {
        return { effect_status: "fast_read", output: snap, call_id: "c_obs" } as never;
      }
      // Simulate long-running mutating call aborted by steer preemption.
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) as never;
    });
    const resolveEffect = vi.fn(async () => ({}) as never);
    const pollSteer = vi
      .fn()
      .mockResolvedValueOnce([
        {
          actor_id: "a1",
          seq: 7,
          idempotency_key: "k7",
          priority: "steer",
          sender: { kind: "client", id: "cli" },
          correlation_id: null,
          causation_ref: null,
          payload: { text: "stop and switch" },
          stage: "delivered",
          delivered_epoch: 1,
          created_at_ms: 1,
          acked_at_ms: null,
        },
      ])
      .mockResolvedValue([]);
    const commit = vi.fn(async () => ({ cp_seq: 2, journal_seq: 10 }));
    const park = vi.fn(async () => ({ parked: true, terminated: false, cp_seq: 2 }));
    const receive = vi.fn(async () => null);

    const fakeConn = {
      actorId: "a1",
      epoch: 1,
      connectionId: "conn1",
      abortSignal: new AbortController().signal,
      resetAbortSignal: vi.fn(),
      onSignal: vi.fn(() => () => {}),
      bootstrap: vi.fn(async () => ({
        checkpoint: { cp_seq: 1, control_state: { goalVersion: 3 } },
        entries: [],
        unacked_count: 0,
        unresolved_effects: [
          {
            actor_id: "a1",
            idempotency_key: "eff_unknown_1",
            intent_epoch: 1,
            attempt_count: 1,
            resource: "/ext/desktop/semantic",
            action: "execute",
            side_effect: true,
            request_hash: "abc",
            status: "UNKNOWN",
            retryable: false,
            reserved: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 1, read_bytes: 0 },
            result: null,
            error: null,
            usage: null,
            reconciled_by: null,
            created_at_ms: 1,
            settled_at_ms: null,
            reconciled_at_ms: null,
          },
        ],
        pending_traps: [],
        mounts: [],
        grants: [],
        budget: {},
        usage: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 },
      })),
      listResources: vi.fn(async () => []),
      receive,
      pollSteer,
      invoke,
      resolveEffect,
      commit,
      exit: vi.fn(),
      park,
      spawn: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      actors: {} as never,
      contracts: {} as never,
    } as unknown as HarnessConnection;

    const loop = new LiveHarnessLoop(fakeConn);
    await loop.initialize();
    expect(invoke).not.toHaveBeenCalled();
    expect(resolveEffect).not.toHaveBeenCalled();
    await expect(loop.invokeGuarded("/ext/desktop/semantic", "execute", {}, "idem_2")).rejects.toThrow("review");
    expect(invoke).not.toHaveBeenCalled();
    await expect(loop.observeReadOnly()).resolves.toMatchObject({ frame_seq: snap.frame_seq });
    expect(invoke).toHaveBeenCalledWith("/ext/desktop/observe", "snapshot",
      expect.any(Object), expect.objectContaining({ sideEffect: false }));
    expect(resolveEffect).not.toHaveBeenCalled();

    const steers = await loop.drainSteerAndPreempt();
    expect(steers).toHaveLength(1);
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCheckpointSeq: 1,
        ackedSeqs: [7],
        controlState: expect.objectContaining({ goalVersion: 4 }),
      }),
    );

    // Idle receive -> park.
    const parked = await loop.stepOrPark();
    expect(parked).toBe(true);
    expect(park).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCheckpointSeq: 2,
        ackedSeqs: [],
      }),
    );
  });
});

describe("Live strategy policies and Dreaming-style plugin activation", () => {
  it("enforces loopback-only Dexter endpoint and capability-aware tier routing", () => {
    const cfg = createDexterEndpointConfig({ baseUrl: "http://127.0.0.1:8765/" });
    expect(cfg.baseUrl).toBe("http://127.0.0.1:8765");
    expect(() => createDexterEndpointConfig({ baseUrl: "http://10.0.0.5:8765" })).toThrow();

    expect(
      routeIntentToTier({
        safety: { level: "confirm", reason: "needs trap" },
        capabilities: makeSnapshot().capabilities,
        hasVerifiedElement: true,
      }),
    ).toBe("sensitive");

    expect(
      routeIntentToTier({
        safety: { level: "safe", reason: "verified" },
        capabilities: makeSnapshot().capabilities,
        hasVerifiedElement: true,
      }),
    ).toBe("semantic");

    expect(
      verifyObservationAgainstPredicate(
        { kind: "input_emitted_unverified", settle_ms: 50 },
        {
          outcome: "input_emitted_unverified",
          steps_executed: 1,
          committed_input_count: 1,
          elapsed_ms: 5,
          end_frame_seq: 1,
        },
        makeSnapshot(),
      ),
    ).toBe(false);
  });

  it("activates and cleanly tears down Live native provider on close and AbortSignal", async () => {
    const closeNative = vi.fn(async () => {});
    const registerProvider = vi.fn(async () => ({ registered: true }));
    const unregisterProvider = vi.fn(async () => ({ unregistered: true }));

    const host: LivePluginHost = {
      startNativeProvider: vi.fn(async () => ({
        descriptors: [],
        close: closeNative,
      })),
      registerProvider,
      unregisterProvider,
    };

    const ac = new AbortController();
    const handle = await activateLivePlugin(host, {
      socketPath: "/tmp/live.sock",
      signal: ac.signal,
    });
    expect(registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        prefix: "/ext/desktop/",
        disconnect_with_owner: true,
      }),
    );

    await handle.close();
    expect(unregisterProvider).toHaveBeenCalledWith("/ext/desktop/");
    expect(closeNative).toHaveBeenCalledTimes(1);

    // Failure during registerProvider triggers cleanup of started native provider.
    const failHost: LivePluginHost = {
      startNativeProvider: vi.fn(async () => ({
        descriptors: [],
        close: closeNative,
      })),
      registerProvider: vi.fn(async () => {
        throw new Error("PROVIDER_CONFLICT");
      }),
      unregisterProvider,
    };
    await expect(
      activateLivePlugin(failHost, { socketPath: "/tmp/live2.sock" }),
    ).rejects.toThrow("PROVIDER_CONFLICT");
    expect(closeNative).toHaveBeenCalledTimes(2);
  });
});
