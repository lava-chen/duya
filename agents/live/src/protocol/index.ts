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
  deadline_ms: z.number().int().nonnegative().optional(),
  advisory_goal_version: z.number().int().nonnegative().optional(),
});
export type ExecutionFence = z.infer<typeof ExecutionFenceSchema>;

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
});
export type WorldStateSnapshot = z.infer<typeof WorldStateSnapshotSchema>;

export const SemanticOpSchema = z.enum([
  "click",
  "double_click",
  "right_click",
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
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
  scroll_delta: z.tuple([z.number(), z.number()]).optional(),
});
export type SemanticActionArgs = z.infer<typeof SemanticActionArgsSchema>;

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
});
export type FrameDeltaEvent = z.infer<typeof FrameDeltaEventSchema>;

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
  z.object({ kind: z.literal("preemption") }).merge(PreemptionEventSchema),
  z.object({
    kind: z.literal("frame_bundle"),
    request_id: z.string().optional(),
    bundle: CaptureFrameBundleResponseSchema,
  }),
  z.object({ kind: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type DataChannelServerMessage = z.infer<typeof DataChannelServerMessageSchema>;
