import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "@duya/plugin";
import {
  CompletionPredicateSchema,
  HudUpdateArgsSchema,
  MotorExecutionResultSchema,
  RunMotorMicroTaskArgsSchema,
  SemanticActionArgsSchema,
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
});
