/**
 * 1:1 OS-agnostic TypeScript mirror of `providers/desktop/src/protocol.rs`.
 * Zero OS-specific names (`atspi`, `wayland`, `uia`, `win32`) belong here.
 */
import { z } from "zod";

export const CoordinateSpaceKindSchema = z.enum([
  "unified_logical",
  "per_display_physical",
  "stream_relative",
]);
export type CoordinateSpaceKind = z.infer<typeof CoordinateSpaceKindSchema>;

export const PlatformCapabilitiesSchema = z.object({
  can_capture_screen: z.boolean(),
  can_read_ui_tree: z.boolean(),
  can_read_global_cursor: z.boolean(),
  can_monitor_physical_input: z.boolean(),
  can_position_overlay: z.boolean(),
  coordinate_space: CoordinateSpaceKindSchema,
});
export type PlatformCapabilities = z.infer<typeof PlatformCapabilitiesSchema>;

export const DisplayInfoSchema = z.object({
  display_id: z.string().min(1),
  origin_logical_xy: z.tuple([z.number(), z.number()]),
  logical_size: z.tuple([z.number(), z.number()]),
  physical_size: z.tuple([z.number(), z.number()]),
  scale_factor: z.number(),
  primary: z.boolean(),
});
export type DisplayInfo = z.infer<typeof DisplayInfoSchema>;

export const RegionRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
  display_id: z.string().optional(),
});
export type RegionRect = z.infer<typeof RegionRectSchema>;

export const SessionScopeSchema = z.object({
  allowed_app_ids: z.array(z.string()).default([]),
  allowed_regions: z.array(RegionRectSchema).default([]),
  allow_unverified_targets: z.boolean().default(false),
});
export type SessionScope = z.infer<typeof SessionScopeSchema>;

export const AcquireSessionArgsSchema = z.object({
  ttl_ms: z.number().int().positive().optional(),
  scope: SessionScopeSchema.default({
    allowed_app_ids: [],
    allowed_regions: [],
    allow_unverified_targets: false,
  }),
});
export type AcquireSessionArgs = z.infer<typeof AcquireSessionArgsSchema>;

export const SessionLeaseViewSchema = z.object({
  session_id: z.string(),
  owner_actor_id: z.string(),
  control_gen: z.number(),
  expires_at_ms: z.number(),
  scope: SessionScopeSchema,
  stream_token: z.string(),
  perception_socket_path: z.string().optional(),
  display_gen: z.number().int().nonnegative().default(1),
});
export type SessionLeaseView = z.infer<typeof SessionLeaseViewSchema>;

export const RenewSessionArgsSchema = z.object({
  session_id: z.string(),
  ttl_ms: z.number().int().positive().optional(),
});
export type RenewSessionArgs = z.infer<typeof RenewSessionArgsSchema>;

export const ReleaseSessionArgsSchema = z.object({
  session_id: z.string(),
});
export type ReleaseSessionArgs = z.infer<typeof ReleaseSessionArgsSchema>;

export const ExecutionFenceSchema = z.object({
  session_id: z.string().min(1),
  expected_control_gen: z.number().int().nonnegative(),
  expected_display_gen: z.number().int().nonnegative().optional(),
  source_frame_captured_at_us: z.number().int().nonnegative().optional(),
  model_dispatched_at_us: z.number().int().nonnegative().optional(),
  deadline_ms: z.number().int().nonnegative().optional(),
  advisory_goal_version: z.number().int().nonnegative().optional(),
});
export type ExecutionFence = z.infer<typeof ExecutionFenceSchema>;

export const PointerCurveKindSchema = z.enum([
  "system_accel",
  "minimum_jerk",
  "linear",
  "instant",
]);
export type PointerCurveKind = z.infer<typeof PointerCurveKindSchema>;

export const PointerModeSchema = z.enum(["system_cursor", "virtual_cursor"]);
export type PointerMode = z.infer<typeof PointerModeSchema>;

export const InputBackendKindSchema = z.enum([
  "auto",
  "absolute",
  "relative_hid",
  "semantic_ax",
  "targeted_pid",
]);
export type InputBackendKind = z.infer<typeof InputBackendKindSchema>;

export const PointerMotionProfileSchema = z.object({
  curve: PointerCurveKindSchema.default("system_accel"),
  pointer_mode: PointerModeSchema.default("system_cursor"),
  backend: InputBackendKindSchema.default("auto"),
  duration_ms: z.number().int().nonnegative().default(180),
  speed_multiplier: z.number().positive().default(1.0),
  sample_hz: z.number().int().positive().default(120),
  accel_exponent: z.number().positive().default(1.45),
  accel_gain: z.number().positive().default(1.15),
  min_velocity_px_s: z.number().nonnegative().default(80.0),
  max_velocity_px_s: z.number().positive().default(3200.0),
  arc_curvature: z.number().default(0.0),
  overshoot_ratio: z.number().default(0.0),
  damping_ratio: z.number().positive().default(0.92),
  jitter_px: z.number().nonnegative().default(0.0),
  settle_dwell_ms: z.number().int().nonnegative().default(12),
  deadzone_px: z.number().nonnegative().default(1.0),
  pressure_ramp_ms: z.number().int().nonnegative().default(0),
  enable_period_guard: z.boolean().default(true),
});
export type PointerMotionProfile = z.infer<typeof PointerMotionProfileSchema>;

export const ExecutionTimingBreakdownSchema = z.object({
  source_frame_captured_at_us: z.number().int().nonnegative().optional(),
  capture_to_invoke_us: z.number().int().nonnegative().optional(),
  model_to_invoke_us: z.number().int().nonnegative().optional(),
  rpc_ingress_us: z.number().int().nonnegative(),
  fence_check_us: z.number().int().nonnegative(),
  ui_inspect_us: z.number().int().nonnegative(),
  safety_eval_us: z.number().int().nonnegative(),
  motion_plan_us: z.number().int().nonnegative(),
  input_emit_us: z.number().int().nonnegative(),
  predicate_verify_us: z.number().int().nonnegative(),
  release_us: z.number().int().nonnegative(),
  total_us: z.number().int().nonnegative(),
});
export type ExecutionTimingBreakdown = z.infer<typeof ExecutionTimingBreakdownSchema>;

export const StitchedDisplayRoleSchema = z.enum(["primary", "thumbnail"]);
export type StitchedDisplayRole = z.infer<typeof StitchedDisplayRoleSchema>;

export const StitchedDisplayRegionSchema = z.object({
  display_id: z.string().min(1),
  role: StitchedDisplayRoleSchema,
  canvas_rect: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), z.number().int().nonnegative(), z.number().int().nonnegative()]),
  origin_logical_xy: z.tuple([z.number().int(), z.number().int()]),
  logical_size: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
});
export type StitchedDisplayRegion = z.infer<typeof StitchedDisplayRegionSchema>;

export const StitchLayoutSchema = z.object({
  display_gen: z.number().int().nonnegative(),
  active_display_id: z.string().min(1),
  canvas_size: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  regions: z.array(StitchedDisplayRegionSchema),
});
export type StitchLayout = z.infer<typeof StitchLayoutSchema>;

export const AxPruneStatsSchema = z.object({
  raw_nodes: z.number().int().nonnegative(),
  kept_nodes: z.number().int().nonnegative(),
  flattened_containers: z.number().int().nonnegative(),
  pruned_invisible: z.number().int().nonnegative(),
  compacted_links: z.number().int().nonnegative(),
  deduped_regions: z.number().int().nonnegative(),
});
export type AxPruneStats = z.infer<typeof AxPruneStatsSchema>;

export const StreamPhaseSchema = z.enum(["begin", "delta", "ready"]);
export type StreamPhase = z.infer<typeof StreamPhaseSchema>;

export const VirtualCursorStateSchema = z.enum([
  "listening",
  "thinking",
  "acting",
  "paused",
  "preempted",
  "awaiting_confirm",
  "idle",
]);
export type VirtualCursorState = z.infer<typeof VirtualCursorStateSchema>;

export const VirtualCursorArgsSchema = z.object({
  session_id: z.string().min(1),
  state: VirtualCursorStateSchema,
  x: z.number(),
  y: z.number(),
  trail: z.array(z.tuple([z.number(), z.number()])).default([]),
  visible: z.boolean().default(true),
});
export type VirtualCursorArgs = z.infer<typeof VirtualCursorArgsSchema>;

export const OverlayShapeKindSchema = z.enum([
  "rect",
  "ring",
  "arrow",
  "trail",
  "label",
  "guide_callout",
]);
export type OverlayShapeKind = z.infer<typeof OverlayShapeKindSchema>;

export const OverlayAnnotationOpSchema = z.object({
  annotation_id: z.string().min(1),
  phase: StreamPhaseSchema,
  shape: OverlayShapeKindSchema,
  points: z.array(z.tuple([z.number().int(), z.number().int()])).default([]),
  bbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional(),
  label: z.string().optional(),
  color_hex: z.string().optional(),
  ttl_ms: z.number().int().nonnegative().optional(),
  dismissible: z.boolean().default(false),
});
export type OverlayAnnotationOp = z.infer<typeof OverlayAnnotationOpSchema>;

export const PhysicalConfirmRequestSchema = z.object({
  session_id: z.string().min(1),
  confirm_id: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  anchor_xy: z.tuple([z.number().int(), z.number().int()]).optional(),
  timeout_ms: z.number().int().nonnegative().optional(),
});
export type PhysicalConfirmRequest = z.infer<typeof PhysicalConfirmRequestSchema>;

export const PhysicalConfirmResultSchema = z.object({
  confirm_id: z.string().min(1),
  approved: z.boolean(),
  physical_click_verified: z.boolean(),
  nonce: z.string().optional(),
});
export type PhysicalConfirmResult = z.infer<typeof PhysicalConfirmResultSchema>;

export const DisplaySwitchArgsSchema = z.object({
  session_id: z.string().min(1),
  display_id: z.string().optional(),
  stitched_point: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
});
export type DisplaySwitchArgs = z.infer<typeof DisplaySwitchArgsSchema>;

export const DisplaySwitchResultSchema = z.object({
  active_display_id: z.string().min(1),
  display_gen: z.number().int().nonnegative(),
});
export type DisplaySwitchResult = z.infer<typeof DisplaySwitchResultSchema>;

export const CompletionPredicateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("window_focus_changed"),
    expected_app_id: z.string().optional(),
  }),
  z.object({
    kind: z.literal("ui_state_equals"),
    element_id: z.string(),
    state: z.string(),
    value: z.boolean(),
  }),
  z.object({
    kind: z.literal("pixel_region_changed"),
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
    min_diff_ratio: z.number(),
  }),
  z.object({
    kind: z.literal("engine_status_complete"),
    min_confidence: z.number(),
  }),
  z.object({
    kind: z.literal("input_emitted_unverified"),
    settle_ms: z.number().int().nonnegative(),
  }),
]);
export type CompletionPredicate = z.infer<typeof CompletionPredicateSchema>;

export const ObserveSnapshotArgsSchema = z.object({
  include_ui_tree: z.boolean().default(false),
  include_jpeg_base64: z.boolean().default(false),
  max_edge_px: z.number().int().positive().optional(),
  display_id: z.string().optional(),
  since_ui_epoch: z.number().int().nonnegative().optional(),
});
export type ObserveSnapshotArgs = z.infer<typeof ObserveSnapshotArgsSchema>;

export const CompactUiNodeSchema = z.object({
  element_id: z.string(),
  role: z.string(),
  name: z.string(),
  states: z.array(z.string()).default([]),
  logical_bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  sensitive: z.boolean().default(false),
});
export type CompactUiNode = z.infer<typeof CompactUiNodeSchema>;

export const UiTreeDiffSchema = z.object({
  base_ui_epoch: z.number().int().nonnegative(),
  ui_epoch: z.number().int().nonnegative(),
  active_app_id: z.string().optional(),
  active_window_title: z.string().optional(),
  added: z.array(CompactUiNodeSchema).default([]),
  updated: z.array(CompactUiNodeSchema).default([]),
  removed_ids: z.array(z.string()).default([]),
  pruned_stats: AxPruneStatsSchema.optional(),
});
export type UiTreeDiff = z.infer<typeof UiTreeDiffSchema>;

export const WorldStateSnapshotSchema = z.object({
  frame_seq: z.number(),
  captured_at_us: z.number(),
  ui_epoch: z.number(),
  displays: z.array(DisplayInfoSchema),
  capabilities: PlatformCapabilitiesSchema,
  active_app_id: z.string().optional(),
  active_window_title: z.string().optional(),
  cursor_logical_xy: z.tuple([z.number(), z.number()]).optional(),
  frame_diff_hash: z.number(),
  elements: z.array(CompactUiNodeSchema).default([]),
  jpeg_base64: z.string().optional(),
  ui_tree_diff: UiTreeDiffSchema.optional(),
  display_gen: z.number().int().nonnegative().optional(),
  stitch_layout: StitchLayoutSchema.optional(),
});
export type WorldStateSnapshot = z.infer<typeof WorldStateSnapshotSchema>;

export const SemanticOpSchema = z.enum([
  "click",
  "double_click",
  "right_click",
  "move_pointer",
  "drag",
  "mouse_down",
  "mouse_up",
  "key_down",
  "key_up",
  "type_text",
  "press_keys",
  "scroll",
  "focus",
]);
export type SemanticOp = z.infer<typeof SemanticOpSchema>;

export const SemanticActionArgsSchema = z.object({
  fence: ExecutionFenceSchema,
  action: SemanticOpSchema,
  target_element_id: z.string().optional(),
  target_point: z.tuple([z.number(), z.number()]).optional(),
  drag_end_point: z.tuple([z.number(), z.number()]).optional(),
  motion: PointerMotionProfileSchema.optional(),
  button: z.string().optional(),
  display_id: z.string().optional(),
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
  scroll_delta: z.tuple([z.number(), z.number()]).optional(),
});
export type SemanticActionArgs = z.infer<typeof SemanticActionArgsSchema>;

export const StreamActionArgsSchema = z.object({
  fence: ExecutionFenceSchema,
  stream_id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  phase: StreamPhaseSchema,
  op: SemanticOpSchema.optional(),
  target_point: z.tuple([z.number().int(), z.number().int()]).optional(),
  delta_xy: z.tuple([z.number().int(), z.number().int()]).optional(),
  text_chunk: z.string().optional(),
  motion: PointerMotionProfileSchema.optional(),
  overlay: OverlayAnnotationOpSchema.optional(),
});
export type StreamActionArgs = z.infer<typeof StreamActionArgsSchema>;

export const RunMotorMicroTaskArgsSchema = z.object({
  fence: ExecutionFenceSchema,
  instruction: z.string(),
  max_steps: z.number().int().nonnegative(),
  allow_scroll: z.boolean().default(false),
  target_region: RegionRectSchema.optional(),
  predicate: CompletionPredicateSchema,
});
export type RunMotorMicroTaskArgs = z.infer<typeof RunMotorMicroTaskArgsSchema>;

export const MotorOutcomeSchema = z.enum([
  "predicate_matched",
  "engine_complete",
  "engine_impossible",
  "input_emitted_unverified",
  "preempted_by_human",
  "cancelled_by_kernel",
  "stale_session_fence",
  "stale_display_fence",
  "action_nacked",
  "session_required",
  "scope_violation",
  "step_budget_exhausted",
  "ambiguous_mutation_error",
  "escalate_sensitive_required",
]);
export type MotorOutcome = z.infer<typeof MotorOutcomeSchema>;

export const MotorExecutionResultSchema = z.object({
  outcome: MotorOutcomeSchema,
  steps_executed: z.number(),
  committed_input_count: z.number(),
  final_cursor_xy: z.tuple([z.number(), z.number()]).optional(),
  elapsed_ms: z.number(),
  end_frame_seq: z.number(),
  reason: z.string().optional(),
  telemetry: ExecutionTimingBreakdownSchema.optional(),
});
export type MotorExecutionResult = z.infer<typeof MotorExecutionResultSchema>;

export const HudBadgeStateSchema = z.enum([
  "listening",
  "idle",
  "acting",
  "awaiting_trap",
  "preempted",
]);
export type HudBadgeState = z.infer<typeof HudBadgeStateSchema>;

export const HudUpdateArgsSchema = z.object({
  session_id: z.string(),
  badge: HudBadgeStateSchema,
  highlight_box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  ink_text: z.string().optional(),
  ink_xy: z.tuple([z.number(), z.number()]).optional(),
  color_hex: z.string().optional(),
  ttl_ms: z.number().int().nonnegative().optional(),
  detail: z.string().optional(),
  virtual_cursor: VirtualCursorArgsSchema.optional(),
  annotations: z.array(OverlayAnnotationOpSchema).optional(),
  capture_excluded: z.boolean().optional(),
});
export type HudUpdateArgs = z.infer<typeof HudUpdateArgsSchema>;

export const HudClearArgsSchema = z.object({
  session_id: z.string().optional(),
});
export type HudClearArgs = z.infer<typeof HudClearArgsSchema>;

export const PreemptionReasonSchema = z.enum([
  "mouse_move",
  "pointer_input",
  "keyboard_input",
  "double_esc",
  "session_revoked",
]);
export type PreemptionReason = z.infer<typeof PreemptionReasonSchema>;

export const VisualEncodingSchema = z.enum(["jpeg", "rgba8", "h264"]);
export type VisualEncoding = z.infer<typeof VisualEncodingSchema>;

const VisualSizeSchema = z.tuple([z.number().int().positive(), z.number().int().positive()]);
export const VisualFrameGeometrySchema = z.object({
  display_id: z.string().min(1),
  origin_logical_xy: z.tuple([z.number().int(), z.number().int()]),
  logical_size: VisualSizeSchema,
  capture_size: VisualSizeSchema,
  encoded_size: VisualSizeSchema,
});
export type VisualFrameGeometry = z.infer<typeof VisualFrameGeometrySchema>;

export const RawVisualFrameEventSchema = z.object({
  frame_seq: z.number().int().positive(),
  captured_at_us: z.number(),
  pixel_size: VisualSizeSchema,
  rgba_base64: z.string().max(1_398_104),
  diff_ratio: z.number(),
  geometry: VisualFrameGeometrySchema.optional(),
  cursor_logical_xy: z.tuple([z.number(), z.number()]).optional(),
  display_gen: z.number().int().nonnegative().optional(),
  stitch_layout: StitchLayoutSchema.optional(),
}).refine(({pixel_size: [w, h], rgba_base64: bytes}) => w <= 512 && h <= 512 &&
  bytes.length === Math.ceil((w * h * 4) / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(bytes));
export type RawVisualFrameEvent = z.infer<typeof RawVisualFrameEventSchema>;

export const FrameDeltaEventSchema = z.object({
  frame_seq: z.number(),
  captured_at_us: z.number(),
  diff_ratio: z.number(),
  logical_size: z.tuple([z.number(), z.number()]),
  scale_factor: z.number(),
  cursor_logical_xy: z.tuple([z.number(), z.number()]).optional(),
  active_app_id: z.string().optional(),
  jpeg_base64: z.string(),
  geometry: VisualFrameGeometrySchema.optional(),
  display_gen: z.number().int().nonnegative().optional(),
  stitch_layout: StitchLayoutSchema.optional(),
});
export type FrameDeltaEvent = z.infer<typeof FrameDeltaEventSchema>;

export const ActionNackEventSchema = z.object({
  session_id: z.string(),
  abort_gen: z.number().int().nonnegative(),
  display_gen: z.number().int().nonnegative(),
  reason: PreemptionReasonSchema,
  discarded_stream_ids: z.array(z.string()).default([]),
  triggered_at_us: z.number(),
});
export type ActionNackEvent = z.infer<typeof ActionNackEventSchema>;

export const PreemptionEventSchema = z.object({
  abort_gen: z.number(),
  reason: PreemptionReasonSchema,
  triggered_at_us: z.number(),
});
export type PreemptionEvent = z.infer<typeof PreemptionEventSchema>;

export const CursorTickSchema = z.object({
  x: z.number(),
  y: z.number(),
  ts_us: z.number(),
});
export type CursorTick = z.infer<typeof CursorTickSchema>;

export const CaptureFrameBundleResponseSchema = z.object({
  current_frame_seq: z.number(),
  current_jpeg_base64: z.string(),
  history_frame_seq: z.number().optional(),
  history_jpeg_base64: z.string().optional(),
  cursor_crop_224_base64: z.string().optional(),
  cursor_history: z.array(CursorTickSchema),
  logical_size: z.tuple([z.number(), z.number()]),
  scale_factor: z.number(),
});
export type CaptureFrameBundleResponse = z.infer<typeof CaptureFrameBundleResponseSchema>;

export const DataChannelServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), session_id: z.string(), max_fps: z.number(), encoding: VisualEncodingSchema.optional() }),
  z.object({ kind: z.literal("frame_delta") }).merge(FrameDeltaEventSchema),
  RawVisualFrameEventSchema.safeExtend({ kind: z.literal("raw_visual_frame") }),
  z.object({ kind: z.literal("ui_tree_delta") }).merge(UiTreeDiffSchema),
  z.object({ kind: z.literal("action_nack") }).merge(ActionNackEventSchema),
  z.object({ kind: z.literal("preemption") }).merge(PreemptionEventSchema),
  z.object({
    kind: z.literal("frame_bundle"),
    request_id: z.string().optional(),
    bundle: CaptureFrameBundleResponseSchema,
  }),
  z.object({ kind: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type DataChannelServerMessage = z.infer<typeof DataChannelServerMessageSchema>;
