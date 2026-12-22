import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "@duya/plugin";
import {
  ActionNackEventSchema,
  CompletionPredicateSchema,
  DisplaySwitchArgsSchema,
  DisplaySwitchResultSchema,
  ExecutionFenceSchema,
  ExecutionTimingBreakdownSchema,
  HudUpdateArgsSchema,
  MotorExecutionResultSchema,
  OverlayAnnotationOpSchema,
  PhysicalConfirmRequestSchema,
  PhysicalConfirmResultSchema,
  PointerMotionProfileSchema,
  RunMotorMicroTaskArgsSchema,
  SemanticActionArgsSchema,
  StitchLayoutSchema,
  StreamActionArgsSchema,
  UiTreeDiffSchema,
  VirtualCursorArgsSchema,
  WorldStateSnapshotSchema,
} from "./index.js";

describe("agents/live manifest and protocol schema compatibility", () => {
  it("validates duya-plugin.json against @duya/plugin manifest parser", () => {
    const raw = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../duya-plugin.json"), "utf8"),
    );
    const parsed = parsePluginManifest(raw);
    expect(parsed.id).toBe("builtin:duya-live");
    expect(parsed.agent?.harnessName).toBe("duya-live");

    const sensitiveGrant = parsed.agent?.requires?.resources?.find(
      (r) => r.resource === "/ext/desktop/sensitive",
    );
    expect(sensitiveGrant?.policy).toBe("ask");

    const hudGrant = parsed.agent?.requires?.resources?.find(
      (r) => r.resource === "/ext/desktop/hud",
    );
    expect(hudGrant?.policy).toBe("allow");

    const codingSlot = parsed.contracts?.consumes?.find(
      (c) => c.slot === "coding_worker",
    );
    expect(codingSlot?.capability).toBe("duya.harness.worker/v1");
    expect(codingSlot?.preferredPlugins).toContain("builtin:duya-coding");

    const provider = parsed.contributes?.providers?.[0];
    expect(provider?.resource).toBe("/ext/desktop/");
    expect(provider?.command).toBe("duya-live-desktopd");
  });

  it("round-trips Rust serde snake_case protocol payloads", () => {
    const snap = WorldStateSnapshotSchema.parse({
      frame_seq: 12,
      captured_at_us: 1700000000000,
      ui_epoch: 4,
      displays: [
        {
          display_id: "mock-primary",
          origin_logical_xy: [0, 0],
          logical_size: [1920, 1080],
          physical_size: [1920, 1080],
          scale_factor: 1.0,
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
      active_app_id: "org.example.MockApp",
      frame_diff_hash: 123456789,
      elements: [
        {
          element_id: "btn_ok",
          role: "push_button",
          name: "OK",
          states: ["enabled"],
          logical_bbox: [100, 100, 120, 40],
          sensitive: false,
        },
      ],
    });
    expect(snap.capabilities.coordinate_space).toBe("unified_logical");

    const pred = CompletionPredicateSchema.parse({
      kind: "ui_state_equals",
      element_id: "btn_ok",
      state: "checked",
      value: true,
    });
    expect(pred.kind).toBe("ui_state_equals");

    const semantic = SemanticActionArgsSchema.parse({
      fence: {
        session_id: "sess_1",
        expected_control_gen: 1,
        advisory_goal_version: 2,
      },
      action: "click",
      target_element_id: "btn_ok",
    });
    expect(semantic.action).toBe("click");

    const motor = RunMotorMicroTaskArgsSchema.parse({
      fence: { session_id: "sess_1", expected_control_gen: 1 },
      instruction: "Click OK",
      max_steps: 4,
      allow_scroll: false,
      target_region: { x: 90, y: 90, w: 140, h: 60 },
      predicate: { kind: "input_emitted_unverified", settle_ms: 50 },
    });
    expect(motor.predicate.kind).toBe("input_emitted_unverified");

    const res = MotorExecutionResultSchema.parse({
      outcome: "escalate_sensitive_required",
      steps_executed: 0,
      committed_input_count: 0,
      elapsed_ms: 2,
      end_frame_seq: 12,
      reason: "unverified target",
    });
    expect(res.outcome).toBe("escalate_sensitive_required");

    const hud = HudUpdateArgsSchema.parse({
      session_id: "sess_1",
      badge: "awaiting_trap",
      highlight_box: [10, 20, 100, 40],
      ink_text: "Approve action",
    });
    expect(hud.badge).toBe("awaiting_trap");
  });

  it("round-trips execution layer snake_case protocol schemas", () => {
    const motion = PointerMotionProfileSchema.parse({
      curve: "minimum_jerk",
      pointer_mode: "virtual_cursor",
      backend: "absolute",
      duration_ms: 240,
      speed_multiplier: 1.25,
      sample_hz: 240,
      accel_exponent: 1.5,
      accel_gain: 1.2,
      min_velocity_px_s: 60,
      max_velocity_px_s: 4000,
      arc_curvature: 0.12,
      overshoot_ratio: 0.03,
      damping_ratio: 0.9,
      jitter_px: 0.5,
      settle_dwell_ms: 15,
      deadzone_px: 1.5,
      pressure_ramp_ms: 20,
      enable_period_guard: true,
    });
    expect(motion.curve).toBe("minimum_jerk");
    expect(motion.pointer_mode).toBe("virtual_cursor");
    expect(motion.backend).toBe("absolute");

    const timing = ExecutionTimingBreakdownSchema.parse({
      source_frame_captured_at_us: 1700000000000,
      capture_to_invoke_us: 12000,
      model_to_invoke_us: 4500,
      rpc_ingress_us: 150,
      fence_check_us: 40,
      ui_inspect_us: 300,
      safety_eval_us: 80,
      motion_plan_us: 200,
      input_emit_us: 1800,
      predicate_verify_us: 500,
      release_us: 60,
      total_us: 3130,
    });
    expect(timing.total_us).toBe(3130);

    const fence = ExecutionFenceSchema.parse({
      session_id: "sess_exec_1",
      expected_control_gen: 3,
      expected_display_gen: 2,
      source_frame_captured_at_us: 1700000000000,
      model_dispatched_at_us: 1700000005000,
      deadline_ms: 250,
      advisory_goal_version: 7,
    });
    expect(fence.expected_display_gen).toBe(2);
    expect(fence.source_frame_captured_at_us).toBe(1700000000000);
    expect(fence.model_dispatched_at_us).toBe(1700000005000);

    const layout = StitchLayoutSchema.parse({
      display_gen: 2,
      active_display_id: "dp-1",
      canvas_size: [2560, 1080],
      regions: [
        {
          display_id: "dp-1",
          role: "primary",
          canvas_rect: [0, 0, 1920, 1080],
          origin_logical_xy: [0, 0],
          logical_size: [1920, 1080],
        },
        {
          display_id: "hdmi-1",
          role: "thumbnail",
          canvas_rect: [1920, 0, 640, 360],
          origin_logical_xy: [1920, 0],
          logical_size: [1920, 1080],
        },
      ],
    });
    expect(layout.regions).toHaveLength(2);
    expect(layout.regions[1]?.role).toBe("thumbnail");

    const diff = UiTreeDiffSchema.parse({
      base_ui_epoch: 4,
      ui_epoch: 5,
      active_app_id: "org.example.Editor",
      active_window_title: "notes.md",
      added: [
        {
          element_id: "btn_save",
          role: "push_button",
          name: "Save",
          states: ["enabled"],
          logical_bbox: [200, 10, 80, 30],
          sensitive: false,
        },
      ],
      updated: [],
      removed_ids: ["btn_old"],
      pruned_stats: {
        raw_nodes: 120,
        kept_nodes: 18,
        flattened_containers: 40,
        pruned_invisible: 50,
        compacted_links: 8,
        deduped_regions: 4,
      },
    });
    expect(diff.ui_epoch).toBe(5);
    expect(diff.pruned_stats?.kept_nodes).toBe(18);

    const annotation = OverlayAnnotationOpSchema.parse({
      annotation_id: "ann_1",
      phase: "delta",
      shape: "guide_callout",
      points: [
        [100, 120],
        [180, 160],
      ],
      bbox: [90, 110, 120, 60],
      label: "Click here",
      color_hex: "#00c8ff",
      ttl_ms: 2500,
      dismissible: true,
    });
    expect(annotation.shape).toBe("guide_callout");
    expect(annotation.dismissible).toBe(true);

    const cursor = VirtualCursorArgsSchema.parse({
      session_id: "sess_exec_1",
      state: "awaiting_confirm",
      x: 420,
      y: 310,
      trail: [
        [380, 290],
        [400, 300],
      ],
      visible: true,
    });
    expect(cursor.state).toBe("awaiting_confirm");
    expect(cursor.trail).toHaveLength(2);

    const streamAction = StreamActionArgsSchema.parse({
      fence,
      stream_id: "stream_9",
      seq: 3,
      phase: "delta",
      op: "drag",
      target_point: [120, 240],
      delta_xy: [15, -5],
      text_chunk: "hi",
      motion,
      overlay: annotation,
    });
    expect(streamAction.phase).toBe("delta");
    expect(streamAction.op).toBe("drag");

    const nack = ActionNackEventSchema.parse({
      session_id: "sess_exec_1",
      abort_gen: 4,
      display_gen: 2,
      reason: "pointer_input",
      discarded_stream_ids: ["stream_9"],
      triggered_at_us: 1700000009000,
    });
    expect(nack.reason).toBe("pointer_input");
    expect(nack.discarded_stream_ids).toEqual(["stream_9"]);

    const confirmReq = PhysicalConfirmRequestSchema.parse({
      session_id: "sess_exec_1",
      confirm_id: "cfm_1",
      title: "Delete file",
      summary: "Confirm deletion of draft.txt",
      anchor_xy: [500, 400],
      timeout_ms: 15000,
    });
    expect(confirmReq.confirm_id).toBe("cfm_1");

    const confirmRes = PhysicalConfirmResultSchema.parse({
      confirm_id: "cfm_1",
      approved: true,
      physical_click_verified: true,
      nonce: "nonce_abc",
    });
    expect(confirmRes.physical_click_verified).toBe(true);

    const switchArgs = DisplaySwitchArgsSchema.parse({
      session_id: "sess_exec_1",
      display_id: "hdmi-1",
      stitched_point: [2000, 120],
    });
    expect(switchArgs.display_id).toBe("hdmi-1");

    const switchRes = DisplaySwitchResultSchema.parse({
      active_display_id: "hdmi-1",
      display_gen: 3,
    });
    expect(switchRes.display_gen).toBe(3);

    const staleRes = MotorExecutionResultSchema.parse({
      outcome: "stale_display_fence",
      steps_executed: 0,
      committed_input_count: 0,
      elapsed_ms: 1,
      end_frame_seq: 12,
      reason: "display_gen mismatch",
      telemetry: timing,
    });
    expect(staleRes.outcome).toBe("stale_display_fence");
    expect(staleRes.telemetry?.fence_check_us).toBe(40);

    const nackedRes = MotorExecutionResultSchema.parse({
      outcome: "action_nacked",
      steps_executed: 1,
      committed_input_count: 0,
      elapsed_ms: 2,
      end_frame_seq: 12,
    });
    expect(nackedRes.outcome).toBe("action_nacked");
  });
});
