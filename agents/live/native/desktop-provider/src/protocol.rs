//! OS-agnostic `/ext/desktop/*` protocol types, Data Channel schemas, and resource descriptors.
//!
//! Zero OS-specific names (`atspi`, `wayland`, `uia`, `win32`) may appear here.
//! All callers validate through Kernel grants, provider-owned control sessions,
//! and local execution fences rather than trusting harness-supplied kernel tokens.

use duya_protocol::ResourceDescriptor;
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Coordinate system exposed by the active platform backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinateSpaceKind {
    UnifiedLogical,
    PerDisplayPhysical,
    StreamRelative,
}

/// Runtime capabilities advertised by the active platform backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformCapabilities {
    pub can_capture_screen: bool,
    pub can_read_ui_tree: bool,
    pub can_read_global_cursor: bool,
    pub can_monitor_physical_input: bool,
    pub can_position_overlay: bool,
    pub coordinate_space: CoordinateSpaceKind,
}

/// Geometry and DPI scale for a single logical display output.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DisplayInfo {
    pub display_id: String,
    pub origin_logical_xy: [i32; 2],
    pub logical_size: [u32; 2],
    pub physical_size: [u32; 2],
    pub scale_factor: f32,
    pub primary: bool,
}

impl DisplayInfo {
    /// Converts a logical coordinate within this display into physical pixels.
    pub fn logical_to_physical(&self, logical_xy: [f32; 2]) -> [f32; 2] {
        let rel_x = logical_xy[0] - self.origin_logical_xy[0] as f32;
        let rel_y = logical_xy[1] - self.origin_logical_xy[1] as f32;
        let scale = if self.scale_factor > 0.0 {
            self.scale_factor
        } else {
            1.0
        };
        [rel_x * scale, rel_y * scale]
    }

    /// Converts a display-local physical pixel coordinate into unified logical space.
    pub fn physical_to_logical(&self, physical_xy: [f32; 2]) -> [f32; 2] {
        let scale = if self.scale_factor > 0.0 {
            self.scale_factor
        } else {
            1.0
        };
        [
            self.origin_logical_xy[0] as f32 + physical_xy[0] / scale,
            self.origin_logical_xy[1] as f32 + physical_xy[1] / scale,
        ]
    }

    /// Returns true if the given logical point lies inside this display's bounds.
    pub fn contains_logical_point(&self, x: i32, y: i32) -> bool {
        let x0 = self.origin_logical_xy[0];
        let y0 = self.origin_logical_xy[1];
        let x1 = x0.saturating_add(self.logical_size[0] as i32);
        let y1 = y0.saturating_add(self.logical_size[1] as i32);
        x >= x0 && x < x1 && y >= y0 && y < y1
    }
}

/// Rectangular region in logical screen coordinates, optionally bound to a display.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegionRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
}

impl RegionRect {
    pub fn contains_point(&self, px: i32, py: i32) -> bool {
        let x1 = self.x.saturating_add(self.w as i32);
        let y1 = self.y.saturating_add(self.h as i32);
        px >= self.x && px < x1 && py >= self.y && py < y1
    }

    pub fn contains_bbox(&self, bbox: [i32; 4]) -> bool {
        if bbox[2] <= 0 || bbox[3] <= 0 {
            return false;
        }
        let bx1 = bbox[0].saturating_add(bbox[2]);
        let by1 = bbox[1].saturating_add(bbox[3]);
        let rx1 = self.x.saturating_add(self.w as i32);
        let ry1 = self.y.saturating_add(self.h as i32);
        bbox[0] >= self.x && bbox[1] >= self.y && bx1 <= rx1 && by1 <= ry1
    }
}

/// Fail-closed authority scope bound to an exclusive provider control session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SessionScope {
    #[serde(default)]
    pub allowed_app_ids: Vec<String>,
    #[serde(default)]
    pub allowed_regions: Vec<RegionRect>,
    /// Fail-closed by default: unverified elements or coordinates escalate to sensitive trap.
    #[serde(default)]
    pub allow_unverified_targets: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcquireSessionArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub scope: SessionScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionLeaseView {
    pub session_id: String,
    pub owner_actor_id: String,
    pub control_gen: u64,
    pub expires_at_ms: u64,
    pub scope: SessionScope,
    /// Ephemeral token authorizing direct read-only connection to `perception_socket_path`.
    pub stream_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perception_socket_path: Option<String>,
    #[serde(default = "default_display_gen")]
    pub display_gen: u64,
}

fn default_display_gen() -> u64 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenewSessionArgs {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseSessionArgs {
    pub session_id: String,
}

/// Provider-checked local execution fence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionFence {
    pub session_id: String,
    pub expected_control_gen: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_display_gen: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_frame_captured_at_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_dispatched_at_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub advisory_goal_version: Option<u64>,
}

/// Interpolation curve used by local timed pointer movement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PointerCurveKind {
    #[default]
    SystemAccel,
    MinimumJerk,
    Linear,
    Instant,
}

/// Cursor presentation mode for automated pointer moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PointerMode {
    #[default]
    SystemCursor,
    VirtualCursor,
}

/// Low-level input injection backend hint selected per target window/mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum InputBackendKind {
    #[default]
    Auto,
    Absolute,
    RelativeHid,
    SemanticAx,
    TargetedPid,
}

/// 18-field pointer motion profile modeled after native acceleration curves.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PointerMotionProfile {
    #[serde(default)]
    pub curve: PointerCurveKind,
    #[serde(default)]
    pub pointer_mode: PointerMode,
    #[serde(default)]
    pub backend: InputBackendKind,
    #[serde(default = "default_motion_duration_ms")]
    pub duration_ms: u32,
    #[serde(default = "default_one_f32")]
    pub speed_multiplier: f32,
    #[serde(default = "default_sample_hz")]
    pub sample_hz: u16,
    #[serde(default = "default_accel_exponent")]
    pub accel_exponent: f32,
    #[serde(default = "default_accel_gain")]
    pub accel_gain: f32,
    #[serde(default = "default_min_velocity")]
    pub min_velocity_px_s: f32,
    #[serde(default = "default_max_velocity")]
    pub max_velocity_px_s: f32,
    #[serde(default)]
    pub arc_curvature: f32,
    #[serde(default)]
    pub overshoot_ratio: f32,
    #[serde(default = "default_damping_ratio")]
    pub damping_ratio: f32,
    #[serde(default)]
    pub jitter_px: f32,
    #[serde(default = "default_settle_dwell_ms")]
    pub settle_dwell_ms: u16,
    #[serde(default = "default_deadzone_px")]
    pub deadzone_px: f32,
    #[serde(default)]
    pub pressure_ramp_ms: u16,
    #[serde(default = "default_true")]
    pub enable_period_guard: bool,
}

fn default_motion_duration_ms() -> u32 {
    180
}
fn default_one_f32() -> f32 {
    1.0
}
fn default_sample_hz() -> u16 {
    120
}
fn default_accel_exponent() -> f32 {
    1.45
}
fn default_accel_gain() -> f32 {
    1.15
}
fn default_min_velocity() -> f32 {
    80.0
}
fn default_max_velocity() -> f32 {
    3200.0
}
fn default_damping_ratio() -> f32 {
    0.92
}
fn default_settle_dwell_ms() -> u16 {
    12
}
fn default_deadzone_px() -> f32 {
    1.0
}
fn default_true() -> bool {
    true
}

impl Default for PointerMotionProfile {
    fn default() -> Self {
        Self {
            curve: PointerCurveKind::SystemAccel,
            pointer_mode: PointerMode::SystemCursor,
            backend: InputBackendKind::Auto,
            duration_ms: default_motion_duration_ms(),
            speed_multiplier: default_one_f32(),
            sample_hz: default_sample_hz(),
            accel_exponent: default_accel_exponent(),
            accel_gain: default_accel_gain(),
            min_velocity_px_s: default_min_velocity(),
            max_velocity_px_s: default_max_velocity(),
            arc_curvature: 0.0,
            overshoot_ratio: 0.0,
            damping_ratio: default_damping_ratio(),
            jitter_px: 0.0,
            settle_dwell_ms: default_settle_dwell_ms(),
            deadzone_px: default_deadzone_px(),
            pressure_ramp_ms: 0,
            enable_period_guard: true,
        }
    }
}

/// 12-stage microsecond timing breakdown echoed from source frame to release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ExecutionTimingBreakdown {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_frame_captured_at_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_to_invoke_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_to_invoke_us: Option<u64>,
    pub rpc_ingress_us: u64,
    pub fence_check_us: u64,
    pub ui_inspect_us: u64,
    pub safety_eval_us: u64,
    pub motion_plan_us: u64,
    pub input_emit_us: u64,
    pub predicate_verify_us: u64,
    pub release_us: u64,
    pub total_us: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StitchedDisplayRole {
    Primary,
    Thumbnail,
}

/// Placement metadata for one display inside a stitched multi-monitor canvas.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StitchedDisplayRegion {
    pub display_id: String,
    pub role: StitchedDisplayRole,
    /// `[x, y, w, h]` inside the stitched canvas pixel space.
    pub canvas_rect: [u32; 4],
    pub origin_logical_xy: [i32; 2],
    pub logical_size: [u32; 2],
}

/// Multi-monitor stitch layout keyed by `display_gen` to prevent cross-display misclicks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StitchLayout {
    pub display_gen: u64,
    pub active_display_id: String,
    pub canvas_size: [u32; 2],
    pub regions: Vec<StitchedDisplayRegion>,
}

/// Metrics describing how many nodes the 9-rule accessibility simplifier pruned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct AxPruneStats {
    pub raw_nodes: usize,
    pub kept_nodes: usize,
    pub flattened_containers: usize,
    pub pruned_invisible: usize,
    pub compacted_links: usize,
    pub deduped_regions: usize,
}

/// Incremental accessibility tree delta relative to `base_ui_epoch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiTreeDiff {
    pub base_ui_epoch: u64,
    pub ui_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_window_title: Option<String>,
    #[serde(default)]
    pub added: Vec<CompactUiNode>,
    #[serde(default)]
    pub updated: Vec<CompactUiNode>,
    #[serde(default)]
    pub removed_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pruned_stats: Option<AxPruneStats>,
}

/// Incremental streaming phase shared by action and overlay streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamPhase {
    Begin,
    Delta,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VirtualCursorState {
    Listening,
    Thinking,
    Acting,
    Paused,
    Preempted,
    AwaitingConfirm,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VirtualCursorArgs {
    pub session_id: String,
    pub state: VirtualCursorState,
    pub x: f32,
    pub y: f32,
    #[serde(default)]
    pub trail: Vec<[f32; 2]>,
    #[serde(default = "default_true")]
    pub visible: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayShapeKind {
    Rect,
    Ring,
    Arrow,
    Trail,
    Label,
    GuideCallout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayAnnotationOp {
    pub annotation_id: String,
    pub phase: StreamPhase,
    pub shape: OverlayShapeKind,
    #[serde(default)]
    pub points: Vec<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox: Option<[i32; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u32>,
    #[serde(default)]
    pub dismissible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhysicalConfirmRequest {
    pub session_id: String,
    pub confirm_id: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_xy: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhysicalConfirmResult {
    pub confirm_id: String,
    pub approved: bool,
    pub physical_click_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplaySwitchArgs {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stitched_point: Option<[u32; 2]>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplaySwitchResult {
    pub active_display_id: String,
    pub display_gen: u64,
}

/// Event emitted when queued/streaming actions are discarded after human preemption.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionNackEvent {
    pub session_id: String,
    pub abort_gen: u64,
    pub display_gen: u64,
    pub reason: PreemptionReason,
    #[serde(default)]
    pub discarded_stream_ids: Vec<String>,
    pub triggered_at_us: u64,
}

/// Verification condition evaluated by the motor execution loop.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CompletionPredicate {
    WindowFocusChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_app_id: Option<String>,
    },
    UiStateEquals {
        element_id: String,
        state: String,
        value: bool,
    },
    PixelRegionChanged {
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        min_diff_ratio: f32,
    },
    EngineStatusComplete {
        min_confidence: f32,
    },
    InputEmittedUnverified {
        settle_ms: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ObserveSnapshotArgs {
    #[serde(default)]
    pub include_ui_tree: bool,
    #[serde(default)]
    pub include_jpeg_base64: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_edge_px: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ui_epoch: Option<u64>,
}

/// OS-agnostic compact UI accessibility node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactUiNode {
    pub element_id: String,
    pub role: String,
    pub name: String,
    #[serde(default)]
    pub states: Vec<String>,
    pub logical_bbox: [i32; 4],
    #[serde(default)]
    pub sensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorldStateSnapshot {
    pub frame_seq: u64,
    pub captured_at_us: u64,
    pub ui_epoch: u64,
    pub displays: Vec<DisplayInfo>,
    pub capabilities: PlatformCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_window_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_logical_xy: Option<[f32; 2]>,
    pub frame_diff_hash: u64,
    #[serde(default)]
    pub elements: Vec<CompactUiNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jpeg_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_tree_diff: Option<UiTreeDiff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_gen: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stitch_layout: Option<StitchLayout>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SemanticOp {
    Click,
    DoubleClick,
    RightClick,
    MovePointer,
    Drag,
    MouseDown,
    MouseUp,
    KeyDown,
    KeyUp,
    TypeText,
    PressKeys,
    Scroll,
    Focus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SemanticActionArgs {
    pub fence: ExecutionFence,
    pub action: SemanticOp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_point: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drag_end_point: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<PointerMotionProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub button: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_delta: Option<[i32; 2]>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamActionArgs {
    pub fence: ExecutionFence,
    pub stream_id: String,
    pub seq: u64,
    pub phase: StreamPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op: Option<SemanticOp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_point: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_xy: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_chunk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<PointerMotionProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay: Option<OverlayAnnotationOp>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunMotorMicroTaskArgs {
    pub fence: ExecutionFence,
    pub instruction: String,
    pub max_steps: u16,
    #[serde(default)]
    pub allow_scroll: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_region: Option<RegionRect>,
    pub predicate: CompletionPredicate,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrajectoryPoint {
    pub x: i32,
    pub y: i32,
    pub dt_ms: u16,
}

/// Phase 3 hook: trajectory playback request validated by fence + scope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlayTrajectoryArgs {
    pub fence: ExecutionFence,
    pub points: Vec<TrajectoryPoint>,
    #[serde(default)]
    pub click_at_end: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotorOutcome {
    PredicateMatched,
    EngineComplete,
    EngineImpossible,
    InputEmittedUnverified,
    PreemptedByHuman,
    CancelledByKernel,
    StaleSessionFence,
    StaleDisplayFence,
    ActionNacked,
    SessionRequired,
    ScopeViolation,
    StepBudgetExhausted,
    AmbiguousMutationError,
    EscalateSensitiveRequired,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MotorExecutionResult {
    pub outcome: MotorOutcome,
    pub steps_executed: u16,
    pub committed_input_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_cursor_xy: Option<[f32; 2]>,
    pub elapsed_ms: u64,
    pub end_frame_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<ExecutionTimingBreakdown>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HudBadgeState {
    Listening,
    Idle,
    Acting,
    AwaitingTrap,
    Preempted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HudUpdateArgs {
    pub session_id: String,
    pub badge: HudBadgeState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight_box: Option<[i32; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ink_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ink_xy: Option<[i32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub virtual_cursor: Option<VirtualCursorArgs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<Vec<OverlayAnnotationOp>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_excluded: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct HudClearArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

// --- Authorized Perception Data Channel Types (strictly read-only + preemption telemetry) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreemptionReason {
    MouseMove,
    PointerInput,
    KeyboardInput,
    DoubleEsc,
    SessionRevoked,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VisualFrameGeometry {
    pub display_id: String,
    pub origin_logical_xy: [i32; 2],
    pub logical_size: [u32; 2],
    pub capture_size: [u32; 2],
    pub encoded_size: [u32; 2],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisualEncoding { Jpeg, Rgba8, H264 }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FrameDeltaEvent {
    pub frame_seq: u64,
    pub captured_at_us: u64,
    pub diff_ratio: f32,
    pub logical_size: [u32; 2],
    pub scale_factor: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_logical_xy: Option<[f32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub geometry: Option<VisualFrameGeometry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_gen: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stitch_layout: Option<StitchLayout>,
    pub jpeg_base64: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RawVisualFrameEvent {
    pub frame_seq: u64,
    pub captured_at_us: u64,
    pub pixel_size: [u32; 2],
    pub rgba_base64: String,
    pub diff_ratio: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub geometry: Option<VisualFrameGeometry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_logical_xy: Option<[f32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_gen: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stitch_layout: Option<StitchLayout>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreemptionEvent {
    pub abort_gen: u64,
    pub reason: PreemptionReason,
    pub triggered_at_us: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CursorTick {
    pub x: f32,
    pub y: f32,
    pub ts_us: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptureFrameBundleResponse {
    pub current_frame_seq: u64,
    pub current_jpeg_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_frame_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_jpeg_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_crop_224_base64: Option<String>,
    pub cursor_history: Vec<CursorTick>,
    pub logical_size: [u32; 2],
    pub scale_factor: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DataChannelClientMessage {
    Handshake {
        session_id: String,
        stream_token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_fps: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff_threshold: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_edge_px: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        encodings: Option<Vec<VisualEncoding>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stitch_monitors: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_ui_tree_diff: Option<bool>,
    },
    CaptureFrameBundle {
        #[serde(default)]
        request_id: Option<String>,
        history_offset_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_edge_px: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DataChannelServerMessage {
    Ready {
        session_id: String,
        max_fps: f32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        encoding: Option<VisualEncoding>,
    },
    FrameDelta(FrameDeltaEvent),
    RawVisualFrame(RawVisualFrameEvent),
    UiTreeDelta(UiTreeDiff),
    ActionNack(ActionNackEvent),
    Preemption(PreemptionEvent),
    FrameBundle {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        bundle: CaptureFrameBundleResponse,
    },
    Error {
        code: String,
        message: String,
    },
}

/// Canonical `/ext/desktop/*` resource descriptors exposed by `duya-live-desktopd`.
pub fn desktop_resource_descriptors() -> Vec<ResourceDescriptor> {
    vec![
        ResourceDescriptor {
            resource: "/ext/desktop/observe".into(),
            action: "snapshot".into(),
            description: Some("Capture current desktop world state snapshot".into()),
            args_schema: json!({
                "type": "object",
                "properties": {
                    "include_ui_tree": { "type": "boolean" },
                    "include_jpeg_base64": { "type": "boolean" },
                    "max_edge_px": { "type": "integer" },
                    "display_id": { "type": "string" }
                }
            }),
            result_schema: None,
            side_effect: false,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/observe".into(),
            action: "capabilities".into(),
            description: Some("Inspect platform backend capabilities and displays".into()),
            args_schema: json!({ "type": "object" }),
            result_schema: None,
            side_effect: false,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/session".into(),
            action: "acquire".into(),
            description: Some("Acquire exclusive provider desktop control session and perception token".into()),
            args_schema: json!({
                "type": "object",
                "properties": {
                    "ttl_ms": { "type": "integer" },
                    "scope": { "type": "object" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/session".into(),
            action: "renew".into(),
            description: Some("Renew active desktop control session lease".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id"],
                "properties": {
                    "session_id": { "type": "string" },
                    "ttl_ms": { "type": "integer" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/session".into(),
            action: "release".into(),
            description: Some("Release desktop control session and clear HUD overlay".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id"],
                "properties": {
                    "session_id": { "type": "string" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/hud".into(),
            action: "update".into(),
            description: Some("Update session-scoped desktop HUD & Ink overlay".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id", "badge"],
                "properties": {
                    "session_id": { "type": "string" },
                    "badge": { "type": "string" },
                    "highlight_box": { "type": "array" },
                    "ink_text": { "type": "string" },
                    "ink_xy": { "type": "array" },
                    "color_hex": { "type": "string" },
                    "ttl_ms": { "type": "integer" },
                    "detail": { "type": "string" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/hud".into(),
            action: "clear".into(),
            description: Some("Clear active desktop HUD overlay".into()),
            args_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "string" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/hud".into(),
            action: "annotate".into(),
            description: Some("Stream incremental overlay annotation onto the desktop HUD".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id", "annotation"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/hud".into(),
            action: "cursor".into(),
            description: Some("Update virtual cursor position, state, and trail on overlay".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id", "state", "x", "y"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/hud".into(),
            action: "confirm".into(),
            description: Some("Request physical user click confirmation on overlay card".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id", "confirm_id", "title", "summary"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/display".into(),
            action: "switch".into(),
            description: Some("Switch active display and advance display generation fence".into()),
            args_schema: json!({
                "type": "object",
                "required": ["session_id"],
                "properties": {
                    "session_id": { "type": "string" },
                    "display_id": { "type": "string" },
                    "stitched_point": { "type": "array" }
                }
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/stream".into(),
            action: "send".into(),
            description: Some("Send incremental begin/delta/ready action or annotation stream chunk".into()),
            args_schema: json!({
                "type": "object",
                "required": ["fence", "stream_id", "seq", "phase"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/semantic".into(),
            action: "execute".into(),
            description: Some("Execute a scoped, verified semantic UI action".into()),
            args_schema: json!({
                "type": "object",
                "required": ["fence", "action"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/motor".into(),
            action: "run".into(),
            description: Some("Execute a bounded motor micro-task with predicate check".into()),
            args_schema: json!({
                "type": "object",
                "required": ["fence", "instruction", "max_steps", "predicate"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/motor".into(),
            action: "play_trajectory".into(),
            description: Some("Play a bounded cursor trajectory (Phase 3 Dexter hook)".into()),
            args_schema: json!({
                "type": "object",
                "required": ["fence", "points"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
        ResourceDescriptor {
            resource: "/ext/desktop/sensitive".into(),
            action: "execute".into(),
            description: Some("Execute sensitive desktop action after Kernel AwaitingTrap approval".into()),
            args_schema: json!({
                "type": "object",
                "required": ["fence", "action"]
            }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        },
    ]
}
