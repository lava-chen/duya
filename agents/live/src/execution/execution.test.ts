import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DataChannelClient,
  type DataChannelClientOptions,
} from "../engine/data-channel-client.js";
import type {
  ActionNackEvent,
  ExecutionTimingBreakdown,
  MotorExecutionResult,
  PreemptionEvent,
  SessionLeaseView,
  SessionScope,
  UiTreeDiff,
  WorldStateSnapshot,
} from "../protocol/index.js";
import {
  DesktopExecutionClient,
  DesktopMutationLockedError,
  ExecutionTelemetryCollector,
  EXECUTION_TIMING_STAGES,
  UiTreeState,
} from "./index.js";

const DEFAULT_SCOPE: SessionScope = {
  allowed_app_ids: ["com.example.editor"],
  allowed_regions: [{ x: 0, y: 0, w: 1920, h: 1080 }],
  allow_unverified_targets: false,
};

function makeLease(overrides: Partial<SessionLeaseView> = {}): SessionLeaseView {
  return {
    session_id: "sess_1",
    owner_actor_id: "actor_1",
    control_gen: 7,
    expires_at_ms: Date.now() + 60_000,
    scope: DEFAULT_SCOPE,
    stream_token: "tok_abc",
    display_gen: 1,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<WorldStateSnapshot> = {},
): WorldStateSnapshot {
  return {
    frame_seq: 10,
    captured_at_us: 1_700_000_000_000_000,
    ui_epoch: 1,
    displays: [
      {
        display_id: "disp-1",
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
    active_app_id: "com.example.editor",
    active_window_title: "Notes",
    cursor_logical_xy: [100, 100],
    frame_diff_hash: 42,
    display_gen: 1,
    elements: [
      {
        element_id: "win_1",
        role: "window",
        name: "Notes",
        states: ["active"],
        logical_bbox: [0, 0, 800, 600],
        sensitive: false,
      },
      {
        element_id: "btn_save",
        role: "button",
        name: "Save",
        states: ["enabled", "focused"],
        logical_bbox: [100, 100, 120, 40],
        sensitive: false,
      },
      {
        element_id: "inp_pwd",
        role: "textbox",
        name: "Password",
        states: ["enabled"],
        logical_bbox: [100, 200, 200, 32],
        sensitive: true,
      },
    ],
    ...overrides,
  };
}

function makeMotorResult(
  overrides: Partial<MotorExecutionResult> = {},
): MotorExecutionResult {
  return {
    outcome: "predicate_matched",
    steps_executed: 1,
    committed_input_count: 1,
    final_cursor_xy: [160, 120],
    elapsed_ms: 14,
    end_frame_seq: 11,
    ...overrides,
  };
}

interface RecordedCall {
  resource: string;
  action: string;
  args: Record<string, unknown>;
}

function createFakeConn(
  handler: (call: RecordedCall) => Promise<unknown> | unknown,
): { conn: HarnessConnection; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const abortController = new AbortController();
  const conn = {
    abortSignal: abortController.signal,
    invoke: vi.fn(async (resource: string, action: string, args: JsonValue) => {
      const rec: RecordedCall = {
        resource,
        action,
        args: (args ?? {}) as Record<string, unknown>,
      };
      calls.push(rec);
      const output = await handler(rec);
      return { output };
    }),
  } as unknown as HarnessConnection;
  return { conn, calls };
}

class FakeDataChannel {
  options: DataChannelClientOptions;
  closed = false;

  constructor(options: DataChannelClientOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {}

  async captureFrameBundle() {
    return {
      current_frame_seq: 12,
      current_jpeg_base64: "AAAA",
      cursor_history: [{ x: 10, y: 20, ts_us: 1000 }],
      logical_size: [1920, 1080] as [number, number],
      scale_factor: 1,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("DesktopExecutionClient", () => {
  it("lets both a Realtime tool-use adapter and a Decision/Planner adapter drive the exact same client", async () => {
    const lease = makeLease();
    const { conn, calls } = createFakeConn((call) => {
      if (call.resource === "/ext/desktop/session" && call.action === "acquire") {
        return lease;
      }
      if (call.resource === "/ext/desktop/session" && call.action === "release") {
        return { released: true };
      }
      if (call.resource === "/ext/desktop/observe" && call.action === "snapshot") {
        return makeSnapshot();
      }
      if (call.resource === "/ext/desktop/hud" && call.action === "confirm") {
        return { confirm_id: "cfm_1", approved: true, physical_click_verified: true };
      }
      if (call.resource === "/ext/desktop/hud") {
        return { ok: true };
      }
      return makeMotorResult();
    });

    const client = new DesktopExecutionClient({ conn });
    await client.acquire(DEFAULT_SCOPE);

    // Realtime tool-use adapter (maps tool JSON -> client primitives)
    const runRealtimeTool = async (
      name: string,
      input: Record<string, unknown>,
    ): Promise<unknown> => {
      switch (name) {
        case "desktop_click":
          return client.click({ point: [Number(input.x), Number(input.y)] });
        case "desktop_type":
          return client.typeText(String(input.text));
        case "desktop_overlay":
          return client.overlay.annotate({
            annotation_id: "ann_1",
            phase: "ready",
            shape: "ring",
            points: [[160, 120]],
            dismissible: false,
          });
        default:
          throw new Error(`unknown tool ${name}`);
      }
    };

    // Decision/Planner adapter (observe -> compact UI tree -> element-targeted action -> verify)
    const runPlannerStep = async (): Promise<string> => {
      await client.observe({ include_ui_tree: true });
      const promptTree = client.uiTree.formatCompactForModel(10);
      await client.click({ elementId: "btn_save" });
      await client.pressKeys(["Control", "s"]);
      await client.runMotorTask({
        instruction: "Confirm save dialog",
        max_steps: 4,
        predicate: { kind: "window_focus_changed", expected_app_id: "com.example.editor" },
      });
      return promptTree;
    };

    const promptTree = await runPlannerStep();
    expect(promptTree).toContain('[btn_save] button "Save"');
    await runRealtimeTool("desktop_click", { x: 160, y: 120 });
    await runRealtimeTool("desktop_type", { text: "hello" });
    await runRealtimeTool("desktop_overlay", {});
    const confirm = await client.overlay.requestPhysicalConfirm({
      confirm_id: "cfm_1",
      title: "Approve",
      summary: "Submit form",
    });
    expect(confirm.approved).toBe(true);

    await client.overlay.setVirtualCursor({
      state: "acting",
      x: 160,
      y: 120,
      trail: [],
      visible: true,
    });
    await client.playTrajectory([{ x: 100, y: 100, dt_ms: 0 }, { x: 160, y: 120, dt_ms: 16 }], true);
    await client.overlay.clear();
    await client.release();

    expect(calls.some((c) => c.resource === "/ext/desktop/semantic" && c.args.target_element_id === "btn_save")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/semantic" && c.args.action === "type_text")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/motor" && c.action === "run")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/motor" && c.action === "play_trajectory")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/hud" && c.action === "annotate")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/hud" && c.action === "cursor")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/hud" && c.action === "confirm")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/hud" && c.action === "clear")).toBe(true);
    expect(calls.some((c) => c.resource === "/ext/desktop/session" && c.action === "release")).toBe(true);
    expect(client.currentLease).toBeNull();
  });

  it("propagates display_gen fences, updates on switchDisplay, and surfaces stale_display_fence without retry", async () => {
    let semanticCalls = 0;
    const { conn, calls } = createFakeConn((call) => {
      if (call.resource === "/ext/desktop/session" && call.action === "acquire") {
        return makeLease({ display_gen: 2 });
      }
      if (call.resource === "/ext/desktop/display" && call.action === "switch") {
        return { active_display_id: "disp-2", display_gen: 5 };
      }
      if (call.resource === "/ext/desktop/observe" && call.action === "snapshot") {
        return makeSnapshot({ captured_at_us: 999_000, display_gen: 2 });
      }
      if (call.resource === "/ext/desktop/semantic" && call.action === "execute") {
        semanticCalls += 1;
        if (semanticCalls === 2) {
          return makeMotorResult({ outcome: "stale_display_fence", committed_input_count: 0 });
        }
        return makeMotorResult();
      }
      return { ok: true };
    });

    const client = new DesktopExecutionClient({ conn });
    await client.acquire(DEFAULT_SCOPE);
    expect(client.currentDisplayGen).toBe(2);

    await client.observe({ include_ui_tree: true });
    expect(client.resolveFrameTimestamp()).toBe(999_000);

    client.bumpGoalVersion();
    await client.movePointer([12, 34]);

    const firstSemantic = calls.find(
      (c) => c.resource === "/ext/desktop/semantic" && c.action === "execute",
    )!;
    const firstFence = firstSemantic.args.fence as Record<string, unknown>;
    expect(firstFence.expected_display_gen).toBe(2);
    expect(firstFence.source_frame_captured_at_us).toBe(999_000);
    expect(firstFence.advisory_goal_version).toBe(1);

    const switched = await client.switchDisplay({ displayId: "disp-2" });
    expect(switched.display_gen).toBe(5);
    expect(client.currentDisplayGen).toBe(5);

    const stale = await client.click({ point: [20, 40] });
    expect(stale.outcome).toBe("stale_display_fence");
    expect(semanticCalls).toBe(2);

    const secondSemantic = calls.filter(
      (c) => c.resource === "/ext/desktop/semantic" && c.action === "execute",
    )[1]!;
    expect((secondSemantic.args.fence as Record<string, unknown>).expected_display_gen).toBe(5);
  });

  it("streams begin -> delta -> commit and locks fail-closed on mid-stream ActionNack", async () => {
    let fakeDc: FakeDataChannel | undefined;
    const nacks: ActionNackEvent[] = [];

    const { conn, calls } = createFakeConn((call) => {
      if (call.resource === "/ext/desktop/session" && call.action === "acquire") {
        return makeLease({ perception_socket_path: "/tmp/fake.sock" });
      }
      return { ok: true };
    });

    const client = new DesktopExecutionClient({
      conn,
      stitchMonitors: true,
      includeUiTreeDiff: true,
      dataChannelFactory: (opts) => {
        fakeDc = new FakeDataChannel(opts);
        return fakeDc as unknown as DataChannelClient;
      },
      onActionNack: (ev) => nacks.push(ev),
    });

    await client.acquire(DEFAULT_SCOPE);
    expect(fakeDc?.options.stitchMonitors).toBe(true);
    expect(fakeDc?.options.includeUiTreeDiff).toBe(true);

    // Clean full stream lifecycle
    const s1 = await client.beginActionStream({ op: "move_pointer", target_point: [10, 10] });
    await s1.pushDelta({ delta_xy: [5, 5] });
    await s1.commit({ target_point: [15, 15] });

    const streamPhases = calls
      .filter((c) => c.resource === "/ext/desktop/stream")
      .map((c) => c.args.phase);
    expect(streamPhases).toEqual(["begin", "delta", "ready"]);

    // Mid-stream ActionNack aborts stream and locks further mutations fail-closed
    const s2 = await client.beginActionStream({ op: "drag", target_point: [50, 50] });
    const nack: ActionNackEvent = {
      session_id: "sess_1",
      abort_gen: 3,
      display_gen: 4,
      reason: "pointer_input",
      discarded_stream_ids: [s2.streamId],
      triggered_at_us: 123_456,
    };
    fakeDc!.options.onActionNack?.(nack);

    expect(s2.isAborted).toBe(true);
    expect(s2.aborted.aborted).toBe(true);
    expect(s2.nackEvent).toEqual(nack);
    expect(nacks).toEqual([nack]);
    expect(client.isLocked).toBe(true);
    expect(client.currentDisplayGen).toBe(4);

    await expect(s2.pushDelta({ delta_xy: [1, 1] })).rejects.toThrow(/NACK/);
    await expect(s2.commit()).rejects.toThrow(/NACK/);
    await expect(client.click({ point: [1, 1] })).rejects.toThrow(
      DesktopMutationLockedError,
    );
  });

  it("locks fail-closed on EFFECT_UNKNOWN and stops lease renewal immediately", async () => {
    vi.useFakeTimers();
    let renewCount = 0;

    const { conn } = createFakeConn((call) => {
      if (call.resource === "/ext/desktop/session" && call.action === "acquire") {
        return makeLease();
      }
      if (call.resource === "/ext/desktop/session" && call.action === "renew") {
        renewCount += 1;
        return makeLease();
      }
      if (call.resource === "/ext/desktop/semantic") {
        const err = new Error("transport dropped") as Error & { code: string };
        err.code = "EFFECT_UNKNOWN";
        throw err;
      }
      return { ok: true };
    });

    const client = new DesktopExecutionClient({ conn });
    await client.acquire(DEFAULT_SCOPE, 2_000);

    await vi.advanceTimersByTimeAsync(1_050);
    expect(renewCount).toBe(1);

    await expect(client.typeText("secret")).rejects.toThrow("transport dropped");
    expect(client.isLocked).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(renewCount).toBe(1);
    await expect(client.pressKeys(["Enter"])).rejects.toThrow(
      DesktopMutationLockedError,
    );
  });
});

describe("UiTreeState", () => {
  it("applies incremental diffs, flags epoch gaps without corrupting state, hit-tests smallest bbox, and formats compactly", () => {
    const state = new UiTreeState();
    state.applySnapshot(
      makeSnapshot({
        elements: [
          {
            element_id: "root",
            role: "window",
            name: "Main",
            states: ["active"],
            logical_bbox: [0, 0, 1000, 800],
            sensitive: false,
          },
          {
            element_id: "btn",
            role: "button",
            name: "Submit",
            states: ["enabled"],
            logical_bbox: [100, 100, 80, 30],
            sensitive: false,
          },
          {
            element_id: "zero",
            role: "label",
            name: "Invisible",
            states: [],
            logical_bbox: [100, 100, 0, 30],
            sensitive: false,
          },
        ],
      }),
    );

    expect(state.epoch).toBe(1);
    expect(state.requiresResync).toBe(false);
    expect(state.findElementAt(120, 110)?.element_id).toBe("btn");
    expect(state.findElementAt(500, 500)?.element_id).toBe("root");

    const okDiff: UiTreeDiff = {
      base_ui_epoch: 1,
      ui_epoch: 2,
      active_window_title: "Updated Notes",
      removed_ids: ["zero"],
      updated: [
        {
          element_id: "btn",
          role: "button",
          name: "Saved",
          states: ["disabled"],
          logical_bbox: [100, 100, 80, 30],
          sensitive: false,
        },
      ],
      added: [
        {
          element_id: "pwd",
          role: "textbox",
          name: "PIN",
          states: ["focused"],
          logical_bbox: [200, 200, 100, 30],
          sensitive: true,
        },
      ],
    };
    expect(state.applyDiff(okDiff)).toBe(true);
    expect(state.epoch).toBe(2);
    expect(state.windowTitle).toBe("Updated Notes");
    expect(state.findById("zero")).toBeUndefined();
    expect(state.findById("btn")?.name).toBe("Saved");

    const gapDiff: UiTreeDiff = {
      base_ui_epoch: 9,
      ui_epoch: 10,
      removed_ids: ["btn"],
      updated: [],
      added: [],
    };
    expect(state.applyDiff(gapDiff)).toBe(false);
    expect(state.requiresResync).toBe(true);
    expect(state.epoch).toBe(2);
    expect(state.findById("btn")?.name).toBe("Saved");

    const formatted = state.formatCompactForModel(2);
    expect(formatted).toContain(
      'app=com.example.editor window="Updated Notes" epoch=2 [RESYNC_REQUIRED]',
    );
    expect(formatted).toContain('[btn] button "Saved" @(100,100,80,30) [disabled]');
    expect(formatted).toContain("... (1 more elements omitted)");

    const fullFormatted = state.formatCompactForModel(10);
    expect(fullFormatted).toContain('[pwd] textbox "PIN" @(200,200,100,30) [focused] [SENSITIVE]');
  });
});

describe("ExecutionTelemetryCollector", () => {
  it("aggregates p50/p95/p99/max in ms across all duration stages with bounded rolling window", () => {
    const records: Record<string, unknown>[] = [];
    const collector = new ExecutionTelemetryCollector({
      maxSamples: 100,
      onRecord: (entry) => records.push(entry),
    });

    for (let i = 1; i <= 120; i += 1) {
      const breakdown: ExecutionTimingBreakdown = {
        source_frame_captured_at_us: 1_700_000_000_000_000 + i,
        capture_to_invoke_us: i * 1_000,
        model_to_invoke_us: i * 500,
        rpc_ingress_us: i * 100,
        fence_check_us: i * 20,
        ui_inspect_us: i * 200,
        safety_eval_us: i * 50,
        motion_plan_us: i * 150,
        input_emit_us: i * 300,
        predicate_verify_us: i * 400,
        release_us: i * 10,
        total_us: i * 2_000,
      };
      collector.recordBreakdown(breakdown, {
        sessionId: "sess_1",
        outcome: "predicate_matched",
        action: "click",
      });
    }

    const stats = collector.summary();
    expect(Object.keys(stats).sort()).toEqual([...EXECUTION_TIMING_STAGES].sort());
    expect(stats.total_us).toEqual({
      count: 100,
      p50Ms: 140,
      p95Ms: 230,
      p99Ms: 238,
      maxMs: 240,
    });
    expect(stats.fence_check_us?.maxMs).toBeCloseTo(2.4, 5);
    expect(records).toHaveLength(120);
    expect(records[0]?.session_id).toBe("sess_1");
    expect(
      (records[0]?.breakdown as ExecutionTimingBreakdown)
        .source_frame_captured_at_us,
    ).toBe(1_700_000_000_000_001);
  });
});

describe("DataChannelClient", () => {
  it("forwards stitch_monitors and include_ui_tree_diff and dispatches ui_tree_delta and action_nack", async () => {
    const dir = mkdtempSync(join(tmpdir(), "duya-dc-test-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "perception.sock");

    let receivedHandshake: Record<string, unknown> | undefined;
    const server = net.createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        receivedHandshake = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        sock.write(
          `${JSON.stringify({ kind: "ready", session_id: "sess_dc", max_fps: 2, encoding: "jpeg" })}\n`,
        );
        sock.write(
          `${JSON.stringify({
            kind: "ui_tree_delta",
            base_ui_epoch: 1,
            ui_epoch: 2,
            added: [],
            updated: [],
            removed_ids: ["old_1"],
          })}\n`,
        );
        sock.write(
          `${JSON.stringify({
            kind: "action_nack",
            session_id: "sess_dc",
            abort_gen: 1,
            display_gen: 2,
            reason: "keyboard_input",
            discarded_stream_ids: ["stream_1"],
            triggered_at_us: 55_000,
          })}\n`,
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const diffs: UiTreeDiff[] = [];
    const nacks: ActionNackEvent[] = [];
    const preempts: PreemptionEvent[] = [];

    const client = new DataChannelClient({
      socketPath,
      sessionId: "sess_dc",
      streamToken: "tok_dc",
      encodings: ["jpeg"],
      stitchMonitors: true,
      includeUiTreeDiff: true,
      onUiTreeDelta: (d) => diffs.push(d),
      onActionNack: (n) => nacks.push(n),
      onPreemption: (p) => preempts.push(p),
    });

    await client.connect();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(receivedHandshake?.stitch_monitors).toBe(true);
    expect(receivedHandshake?.include_ui_tree_diff).toBe(true);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.removed_ids).toEqual(["old_1"]);
    expect(nacks).toHaveLength(1);
    expect(nacks[0]?.reason).toBe("keyboard_input");
    expect(nacks[0]?.discarded_stream_ids).toEqual(["stream_1"]);
    expect(preempts).toHaveLength(0);
  });
});
