//! Fail-closed provider-side safety classifier.
//!
//! Keyword matching alone is insufficient (e.g. "click the blue button" may
//! still target a payment or delete control). Safety therefore requires:
//! 1. Verifiable active application inside `SessionScope.allowed_app_ids` (unless explicitly
//!    scoped via `allowed_regions` + `allow_unverified_targets` when UI tree is unavailable).
//! 2. Verifiable target element or visual coordinate strictly inside `SessionScope.allowed_regions`.
//! 3. Non-sensitive UI role/flag and absence of high-risk/destructive signals.
//!
//! Any unverified target defaults to `EscalateSensitive` (fail-closed).

use crate::backend::UiTreeSnapshot;
use crate::protocol::{
    CompactUiNode, RegionRect, RunMotorMicroTaskArgs, SemanticActionArgs, SemanticOp, SessionScope,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SafetyDecision {
    Allow,
    EscalateSensitive { reason: String },
    DenyScope { reason: String },
}

const DESTRUCTIVE_KEYWORDS: &[&str] = &[
    "delete",
    "remove",
    "erase",
    "destroy",
    "send",
    "pay",
    "purchase",
    "checkout",
    "transfer",
    "submit",
    "confirm",
    "rm -rf",
    "mkfs",
    "drop table",
    "sudo ",
    "shutdown",
    "reboot",
];

const HIGH_RISK_APPS: &[&str] = &[
    "gnome-terminal",
    "org.gnome.terminal",
    "org.gnome.console",
    "kitty",
    "alacritty",
    "wezterm",
    "iterm",
    "terminal",
    "powershell",
    "cmd.exe",
    "windowsterminal",
    "1password",
    "bitwarden",
    "keepass",
    "seahorse",
];

const SENSITIVE_ROLES: &[&str] = &[
    "password_text",
    "password",
    "secret",
    "pin_input",
    "credential",
];

pub fn evaluate_semantic_action(
    scope: &SessionScope,
    snapshot: &UiTreeSnapshot,
    args: &SemanticActionArgs,
) -> SafetyDecision {
    if let Some(active_app) = snapshot.active_app_id.as_deref() {
        if let Some(decision) = check_app_scope(scope, active_app) {
            return decision;
        }
        if is_high_risk_app(active_app) && is_submit_or_text_op(args) {
            return SafetyDecision::EscalateSensitive {
                reason: format!("high-risk application '{active_app}' requires explicit approval"),
            };
        }
    } else if !(scope.allow_unverified_targets && !scope.allowed_regions.is_empty()) {
        return SafetyDecision::EscalateSensitive {
            reason: "cannot verify active application id".into(),
        };
    }

    if let Some(text) = args.text.as_deref()
        && let Some(kw) = find_destructive_keyword(text)
    {
        return SafetyDecision::EscalateSensitive {
            reason: format!("text contains destructive keyword '{kw}'"),
        };
    }

    let resolved_node = resolve_target_node(snapshot, args);

    match resolved_node {
        Some(node) => {
            if is_node_sensitive(node) {
                return SafetyDecision::EscalateSensitive {
                    reason: format!("target element '{}' is marked sensitive", node.element_id),
                };
            }
            if let Some(kw) = find_destructive_keyword(&node.name) {
                return SafetyDecision::EscalateSensitive {
                    reason: format!("target element name contains '{kw}'"),
                };
            }
            if !scope.allowed_regions.is_empty()
                && !scope
                    .allowed_regions
                    .iter()
                    .any(|r| r.contains_bbox(node.logical_bbox))
            {
                return SafetyDecision::DenyScope {
                    reason: format!(
                        "target element '{}' bbox {:?} is outside session allowed_regions",
                        node.element_id, node.logical_bbox
                    ),
                };
            }
            SafetyDecision::Allow
        }
        None => {
            if let Some([px, py]) = args.target_point {
                if !scope.allowed_regions.is_empty()
                    && !scope
                        .allowed_regions
                        .iter()
                        .any(|r| r.contains_point(px, py))
                {
                    return SafetyDecision::DenyScope {
                        reason: format!(
                            "target point [{px}, {py}] is outside session allowed_regions"
                        ),
                    };
                }
                // Scoped visual realtime coordinate click/scroll when point lies inside
                // an explicit SessionScope region and no sensitive UI element overlaps it.
                if !scope.allowed_regions.is_empty() {
                    if snapshot.elements.iter().any(|n| {
                        (is_node_sensitive(n) || find_destructive_keyword(&n.name).is_some())
                            && point_in_bbox([px, py], n.logical_bbox)
                    }) {
                        return SafetyDecision::EscalateSensitive {
                            reason: "target coordinate overlaps sensitive or destructive element"
                                .into(),
                        };
                    }
                    return SafetyDecision::Allow;
                }
            }
            if scope.allow_unverified_targets
                && matches!(
                    args.action,
                    SemanticOp::Scroll | SemanticOp::Focus | SemanticOp::TypeText | SemanticOp::PressKeys
                )
            {
                return SafetyDecision::Allow;
            }
            SafetyDecision::EscalateSensitive {
                reason: "target element could not be verified in current UI tree".into(),
            }
        }
    }
}

pub fn evaluate_motor_task(
    scope: &SessionScope,
    snapshot: &UiTreeSnapshot,
    args: &RunMotorMicroTaskArgs,
) -> SafetyDecision {
    if let Some(active_app) = snapshot.active_app_id.as_deref() {
        if let Some(decision) = check_app_scope(scope, active_app) {
            return decision;
        }
        if is_high_risk_app(active_app) {
            return SafetyDecision::EscalateSensitive {
                reason: format!(
                    "motor control in high-risk app '{active_app}' requires trap approval"
                ),
            };
        }
    } else if !(scope.allow_unverified_targets && !scope.allowed_regions.is_empty()) {
        return SafetyDecision::EscalateSensitive {
            reason: "cannot verify active application id for motor task".into(),
        };
    }

    if let Some(kw) = find_destructive_keyword(&args.instruction) {
        return SafetyDecision::EscalateSensitive {
            reason: format!("motor instruction contains destructive keyword '{kw}'"),
        };
    }

    if let Some(region) = &args.target_region {
        if !scope.allowed_regions.is_empty() && !region_within_scope(region, &scope.allowed_regions)
        {
            return SafetyDecision::DenyScope {
                reason: "motor target_region exceeds session allowed_regions".into(),
            };
        }
        for node in &snapshot.elements {
            if (is_node_sensitive(node) || find_destructive_keyword(&node.name).is_some())
                && rects_intersect(
                    [region.x, region.y, region.w as i32, region.h as i32],
                    node.logical_bbox,
                )
            {
                return SafetyDecision::EscalateSensitive {
                    reason: format!(
                        "motor target_region overlaps sensitive or destructive element '{}'",
                        node.element_id
                    ),
                };
            }
        }
        return SafetyDecision::Allow;
    }

    if scope.allow_unverified_targets {
        SafetyDecision::Allow
    } else {
        SafetyDecision::EscalateSensitive {
            reason: "motor task lacks verified target_region inside session scope".into(),
        }
    }
}

fn check_app_scope(scope: &SessionScope, active_app: &str) -> Option<SafetyDecision> {
    if !scope.allowed_app_ids.is_empty()
        && !scope
            .allowed_app_ids
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(active_app))
    {
        return Some(SafetyDecision::DenyScope {
            reason: format!("active app '{active_app}' is outside session allowed_app_ids"),
        });
    }
    None
}

fn is_high_risk_app(app_id: &str) -> bool {
    let lower = app_id.to_ascii_lowercase();
    HIGH_RISK_APPS.iter().any(|risk| lower.contains(risk))
}

fn is_submit_or_text_op(args: &SemanticActionArgs) -> bool {
    match args.action {
        SemanticOp::TypeText => true,
        SemanticOp::PressKeys => args.keys.as_ref().is_some_and(|keys| {
            keys.iter()
                .any(|k| matches!(k.to_ascii_lowercase().as_str(), "enter" | "return" | "kp_enter"))
        }),
        _ => false,
    }
}

fn resolve_target_node<'a>(
    snapshot: &'a UiTreeSnapshot,
    args: &SemanticActionArgs,
) -> Option<&'a CompactUiNode> {
    if let Some(id) = args.target_element_id.as_deref() {
        return snapshot.elements.iter().find(|n| n.element_id == id);
    }
    if let Some(pt) = args.target_point {
        return snapshot
            .elements
            .iter()
            .find(|n| point_in_bbox(pt, n.logical_bbox));
    }
    None
}

fn point_in_bbox(pt: [i32; 2], bbox: [i32; 4]) -> bool {
    let [bx, by, bw, bh] = bbox;
    bw > 0 && bh > 0 && pt[0] >= bx && pt[0] < bx + bw && pt[1] >= by && pt[1] < by + bh
}

fn is_node_sensitive(node: &CompactUiNode) -> bool {
    if node.sensitive {
        return true;
    }
    let role_lower = node.role.to_ascii_lowercase();
    if SENSITIVE_ROLES.iter().any(|r| role_lower.contains(r)) {
        return true;
    }
    node.states
        .iter()
        .any(|s| s.eq_ignore_ascii_case("sensitive") || s.eq_ignore_ascii_case("protected"))
}

pub fn find_destructive_keyword(input: &str) -> Option<&'static str> {
    let lower = input.to_ascii_lowercase();
    DESTRUCTIVE_KEYWORDS
        .iter()
        .copied()
        .find(|kw| lower.contains(kw))
}

fn region_within_scope(region: &RegionRect, allowed: &[RegionRect]) -> bool {
    allowed.iter().any(|scope_rect| {
        if let (Some(rd), Some(sd)) = (&region.display_id, &scope_rect.display_id)
            && rd != sd
        {
            return false;
        }
        scope_rect.contains_bbox([
            region.x,
            region.y,
            region.w as i32,
            region.h as i32,
        ])
    })
}

fn rects_intersect(a: [i32; 4], b: [i32; 4]) -> bool {
    if a[2] <= 0 || a[3] <= 0 || b[2] <= 0 || b[3] <= 0 {
        return false;
    }
    let ax2 = a[0].saturating_add(a[2]);
    let ay2 = a[1].saturating_add(a[3]);
    let bx2 = b[0].saturating_add(b[2]);
    let by2 = b[1].saturating_add(b[3]);
    a[0] < bx2 && ax2 > b[0] && a[1] < by2 && ay2 > b[1]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{CompletionPredicate, ExecutionFence};

    fn test_fence() -> ExecutionFence {
        ExecutionFence {
            session_id: "sess_1".into(),
            expected_control_gen: 1,
            expected_display_gen: None,
            source_frame_captured_at_us: None,
            model_dispatched_at_us: None,
            deadline_ms: None,
            advisory_goal_version: None,
        }
    }

    fn base_snapshot() -> UiTreeSnapshot {
        UiTreeSnapshot {
            ui_epoch: 1,
            active_app_id: Some("org.example.Editor".into()),
            active_window_title: Some("Editor".into()),
            cursor_logical_xy: Some([100.0, 100.0]),
            elements: vec![
                CompactUiNode {
                    element_id: "btn_save_draft".into(),
                    role: "push_button".into(),
                    name: "Save Draft".into(),
                    states: vec!["enabled".into()],
                    logical_bbox: [20, 20, 100, 40],
                    sensitive: false,
                },
                CompactUiNode {
                    element_id: "txt_password".into(),
                    role: "password_text".into(),
                    name: "Master Password".into(),
                    states: vec!["editable".into()],
                    logical_bbox: [20, 80, 200, 32],
                    sensitive: false,
                },
                CompactUiNode {
                    element_id: "btn_pay_now".into(),
                    role: "push_button".into(),
                    name: "Pay Now".into(),
                    states: vec!["enabled".into()],
                    logical_bbox: [20, 140, 120, 40],
                    sensitive: false,
                },
            ],
        }
    }

    fn scoped() -> SessionScope {
        SessionScope {
            allowed_app_ids: vec!["org.example.Editor".into()],
            allowed_regions: vec![RegionRect {
                x: 0,
                y: 0,
                w: 400,
                h: 400,
                display_id: None,
            }],
            allow_unverified_targets: false,
        }
    }

    #[test]
    fn allows_verified_benign_element_and_scoped_visual_coordinates() {
        let decision = evaluate_semantic_action(
            &scoped(),
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: Some("btn_save_draft".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert_eq!(decision, SafetyDecision::Allow);

        // Visual coordinate click inside allowed_regions on empty canvas area succeeds.
        let visual = evaluate_semantic_action(
            &scoped(),
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: None,
                target_point: Some([350, 350]),
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert_eq!(visual, SafetyDecision::Allow);

        // Coordinate landing on password box escalates even without target_element_id.
        let visual_pw = evaluate_semantic_action(
            &scoped(),
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: None,
                target_point: Some([50, 90]),
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(visual_pw, SafetyDecision::EscalateSensitive { .. }));
    }

    #[test]
    fn escalates_password_role_and_destructive_labels() {
        let pw = evaluate_semantic_action(
            &scoped(),
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::TypeText,
                target_element_id: Some("txt_password".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: Some("hunter2".into()),
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(pw, SafetyDecision::EscalateSensitive { .. }));

        let pay = evaluate_semantic_action(
            &scoped(),
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: Some("btn_pay_now".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(pay, SafetyDecision::EscalateSensitive { .. }));
    }

    #[test]
    fn escalates_ambiguous_blue_button_without_verified_region() {
        let decision = evaluate_motor_task(
            &scoped(),
            &base_snapshot(),
            &RunMotorMicroTaskArgs {
                fence: test_fence(),
                instruction: "click the blue button".into(),
                max_steps: 5,
                allow_scroll: false,
                target_region: None,
                predicate: CompletionPredicate::InputEmittedUnverified { settle_ms: 50 },
            },
        );
        assert!(matches!(decision, SafetyDecision::EscalateSensitive { .. }));
    }

    #[test]
    fn denies_outside_allowed_app_or_region() {
        let mut snap = base_snapshot();
        snap.active_app_id = Some("org.other.Browser".into());
        let app_decision = evaluate_semantic_action(
            &scoped(),
            &snap,
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: Some("btn_save_draft".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(app_decision, SafetyDecision::DenyScope { .. }));

        let mut narrow_scope = scoped();
        narrow_scope.allowed_regions = vec![RegionRect {
            x: 200,
            y: 200,
            w: 100,
            h: 100,
            display_id: None,
        }];
        let region_decision = evaluate_semantic_action(
            &narrow_scope,
            &base_snapshot(),
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: Some("btn_save_draft".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(region_decision, SafetyDecision::DenyScope { .. }));
    }

    #[test]
    fn escalates_terminal_submit_and_unknown_app() {
        let mut snap = base_snapshot();
        snap.active_app_id = Some("org.gnome.Terminal".into());
        let mut scope = scoped();
        scope.allowed_app_ids.push("org.gnome.Terminal".into());
        let term = evaluate_semantic_action(
            &scope,
            &snap,
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::PressKeys,
                target_element_id: None,
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: Some(vec!["Return".into()]),
                scroll_delta: None,
            },
        );
        assert!(matches!(term, SafetyDecision::EscalateSensitive { .. }));

        snap.active_app_id = None;
        let unknown = evaluate_semantic_action(
            &scope,
            &snap,
            &SemanticActionArgs {
                fence: test_fence(),
                action: SemanticOp::Click,
                target_element_id: Some("btn_save_draft".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
        );
        assert!(matches!(unknown, SafetyDecision::EscalateSensitive { .. }));
    }
}
