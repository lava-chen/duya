//! Cross-platform accessibility tree 9-rule simplifier and incremental diff engine.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::backend::UiTreeSnapshot;
use crate::protocol::{AxPruneStats, CompactUiNode, UiTreeDiff};

const MAX_NODE_NAME_CHARS: usize = 160;
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0100_0000_01b3;

const SELF_OVERLAY_MARKERS: &[&str] = &["duya-live", "liveoverlay", "duya-desktop-provider"];

/// Platform-agnostic raw accessibility node before simplification.
#[derive(Debug, Clone, Default)]
pub struct RawAxNode {
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub url: Option<String>,
    pub states: Vec<String>,
    pub bbox: [i32; 4],
    pub visible: bool,
    pub showing: bool,
    pub defunct: bool,
    pub sensitive: bool,
    pub app_id: Option<String>,
    pub children: Vec<RawAxNode>,
}

struct CandidateNode {
    node: CompactUiNode,
    priority: u8,
    order: usize,
    interactive: bool,
}

/// Applies all 9 simplification rules to `roots`, returning compact nodes and pruning stats.
pub fn prune_ui_tree(
    roots: &[RawAxNode],
    viewport: Option<[i32; 4]>,
    max_nodes: usize,
) -> (Vec<CompactUiNode>, AxPruneStats) {
    let mut stats = AxPruneStats {
        raw_nodes: roots.iter().map(count_raw_nodes).sum(),
        ..AxPruneStats::default()
    };

    if max_nodes == 0 || roots.is_empty() {
        stats.pruned_invisible = stats.raw_nodes;
        return (Vec::new(), stats);
    }

    let mut candidates = Vec::new();
    for (idx, root) in roots.iter().enumerate() {
        let path = idx.to_string();
        visit_node(root, &path, viewport, None, &mut candidates, &mut stats);
    }

    // Rule 8: Deduplicate overlapping identical interactive hit-regions.
    // Prefer a focused node when two identical interactive regions collide.
    let mut deduped: Vec<CandidateNode> = Vec::with_capacity(candidates.len());
    let mut seen_regions: HashMap<(String, String, [i32; 4]), usize> = HashMap::new();
    for cand in candidates {
        if cand.interactive {
            let key = (
                cand.node.role.clone(),
                cand.node.name.clone(),
                cand.node.logical_bbox,
            );
            if let Some(&existing_idx) = seen_regions.get(&key) {
                stats.deduped_regions += 1;
                if cand.priority < deduped[existing_idx].priority {
                    let order = deduped[existing_idx].order;
                    deduped[existing_idx] = cand;
                    deduped[existing_idx].order = order;
                }
                continue;
            }
            seen_regions.insert(key, deduped.len());
        }
        deduped.push(cand);
    }

    // Rule 9 (budget): Prioritize focused and interactive elements over passive labels,
    // while preserving original tree order among the kept nodes.
    let kept = if deduped.len() > max_nodes {
        deduped.sort_by_key(|c| (c.priority, c.order));
        deduped.truncate(max_nodes);
        deduped.sort_by_key(|c| c.order);
        deduped
    } else {
        deduped
    };

    let nodes: Vec<CompactUiNode> = kept.into_iter().map(|c| c.node).collect();
    stats.kept_nodes = nodes.len();
    (nodes, stats)
}

fn count_raw_nodes(node: &RawAxNode) -> usize {
    1 + node.children.iter().map(count_raw_nodes).sum::<usize>()
}

fn visit_node(
    node: &RawAxNode,
    path: &str,
    viewport: Option<[i32; 4]>,
    parent_text: Option<&str>,
    out: &mut Vec<CandidateNode>,
    stats: &mut AxPruneStats,
) {
    // Rule 1: Exclude self-overlay / Duya HUD subtrees.
    if is_self_overlay(node) {
        stats.pruned_invisible += count_raw_nodes(node);
        return;
    }

    // Rule 2: Prune invisible, non-showing, defunct, zero/negative-area, or off-viewport subtrees.
    if !node.visible
        || !node.showing
        || node.defunct
        || !has_positive_area(node.bbox)
        || viewport.is_some_and(|vp| !intersects_viewport(node.bbox, vp))
    {
        stats.pruned_invisible += count_raw_nodes(node);
        return;
    }

    // Rule 4: Normalize OS-specific role to canonical OS-agnostic role.
    let role = normalize_role(&node.role);

    let normalized_states = normalize_states(&node.states);
    let raw_name = collapse_whitespace(&node.name);

    // Rule 7: Automatically mark security-sensitive nodes.
    let sensitive = is_sensitive_node(node, &role, &normalized_states, &raw_name);

    // Rule 6: Compact hyperlinks to concise Markdown and cap name length.
    let (name, compacted_link) = format_node_name(
        &role,
        &raw_name,
        node.url.as_deref(),
        sensitive,
        MAX_NODE_NAME_CHARS,
    );
    if compacted_link {
        stats.compacted_links += 1;
    }

    let interactive = is_interactive(&role, &normalized_states);

    // Rule 5: Collapse duplicate nested static text matching parent text.
    if role == "label"
        && !interactive
        && !sensitive
        && !name.is_empty()
        && let Some(pt) = parent_text
        && name.eq_ignore_ascii_case(pt)
    {
        stats.flattened_containers += 1;
        for (idx, child) in node.children.iter().enumerate() {
            let child_path = format!("{path}/{idx}");
            visit_node(child, &child_path, viewport, parent_text, out, stats);
        }
        return;
    }

    // Rule 3: Flatten redundant non-interactive single-child or generic layout containers.
    if is_redundant_container(&role, &name, &normalized_states, sensitive, &node.children) {
        stats.flattened_containers += 1;
        for (idx, child) in node.children.iter().enumerate() {
            let child_path = format!("{path}/{idx}");
            visit_node(child, &child_path, viewport, parent_text, out, stats);
        }
        return;
    }

    // Rule 9 (ID): Deterministic FNV-1a 64-bit element_id.
    let element_id = compute_element_id(&role, path, &name);
    let priority = compute_priority(&role, &normalized_states, interactive, sensitive);
    let order = out.len();

    out.push(CandidateNode {
        node: CompactUiNode {
            element_id,
            role,
            name,
            states: normalized_states,
            logical_bbox: node.bbox,
            sensitive,
        },
        priority,
        order,
        interactive,
    });

    let next_parent_text = if raw_name.is_empty() {
        parent_text
    } else {
        Some(raw_name.as_str())
    };
    for (idx, child) in node.children.iter().enumerate() {
        let child_path = format!("{path}/{idx}");
        visit_node(child, &child_path, viewport, next_parent_text, out, stats);
    }
}

fn is_self_overlay(node: &RawAxNode) -> bool {
    let app_match = node.app_id.as_deref().is_some_and(|id| {
        let lower = id.to_ascii_lowercase();
        SELF_OVERLAY_MARKERS.iter().any(|m| lower.contains(m))
    });
    if app_match {
        return true;
    }
    let name_lower = node.name.to_ascii_lowercase();
    SELF_OVERLAY_MARKERS.iter().any(|m| name_lower.contains(m))
}

fn has_positive_area(bbox: [i32; 4]) -> bool {
    bbox[2] > 0 && bbox[3] > 0
}

fn intersects_viewport(bbox: [i32; 4], viewport: [i32; 4]) -> bool {
    if !has_positive_area(viewport) {
        return false;
    }
    let nx0 = i64::from(bbox[0]);
    let ny0 = i64::from(bbox[1]);
    let nx1 = nx0 + i64::from(bbox[2]);
    let ny1 = ny0 + i64::from(bbox[3]);

    let vx0 = i64::from(viewport[0]);
    let vy0 = i64::from(viewport[1]);
    let vx1 = vx0 + i64::from(viewport[2]);
    let vy1 = vy0 + i64::from(viewport[3]);

    nx1 > vx0 && nx0 < vx1 && ny1 > vy0 && ny0 < vy1
}

/// Normalizes OS-specific accessibility role names to canonical OS-agnostic identifiers.
pub fn normalize_role(raw: &str) -> String {
    let slug: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c == ' ' || c == '-' { '_' } else { c })
        .collect();

    match slug.as_str() {
        "push_button" | "button" | "command_button" | "axbutton" => "button",
        "toggle_button" | "switch" | "axswitch" => "toggle_button",
        "radio_button" | "radio" | "axradiobutton" => "radio",
        "entry" | "text" | "single_line_text" | "text_field" | "textbox" | "edit"
        | "search_entry" | "axtextfield" | "axtextarea" => "textbox",
        "password_text" | "password" | "password_entry" | "password_field" => "password_text",
        "link" | "hypertext" | "hyperlink" | "axlink" => "link",
        "check_box" | "checkbox" | "axcheckbox" => "checkbox",
        "menu_item" | "menuitem" | "check_menu_item" | "radio_menu_item" | "axmenuitem" => {
            "menuitem"
        }
        "page_tab" | "tab" | "tab_item" | "axtab" => "tab",
        "page_tab_list" | "tab_list" | "tab_group" | "axtabgroup" => "tablist",
        "list_item" | "listitem" | "row" => "list_item",
        "window" | "dialog" | "alert" | "axwindow" => "window",
        "label" | "static_text" | "statictext" | "axstatictext" => "label",
        "combo_box" | "combobox" | "dropdown" | "axcombobox" | "axpopupbutton" => "combobox",
        "menu_bar" | "menubar" => "menubar",
        "tool_bar" | "toolbar" => "toolbar",
        "tree_item" | "treeitem" => "tree_item",
        "table_cell" | "cell" => "cell",
        "slider" | "scale" => "slider",
        "heading" | "header" => "heading",
        "image" | "icon" | "graphic" => "image",
        "scroll_bar" | "scrollbar" => "scrollbar",
        "scroll_pane" | "scrollpane" | "scroll_area" => "scroll_pane",
        "document_web" | "document" | "web_area" => "document",
        "application" | "app" => "application",
        "panel" | "pane" => "panel",
        "grouping" | "group" => "grouping",
        "filler" => "filler",
        "section" => "section",
        "frame" => "frame",
        "unknown" | "" => "unknown",
        other => return other.to_string(),
    }
    .to_string()
}

fn normalize_states(states: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(states.len());
    for state in states {
        let s: String = state
            .trim()
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c == ' ' || c == '-' { '_' } else { c })
            .collect();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn is_generic_container_role(role: &str) -> bool {
    matches!(
        role,
        "panel" | "filler" | "grouping" | "section" | "frame" | "scroll_pane" | "unknown"
    )
}

fn is_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "button"
            | "toggle_button"
            | "radio"
            | "textbox"
            | "password_text"
            | "link"
            | "checkbox"
            | "menuitem"
            | "tab"
            | "combobox"
            | "slider"
            | "list_item"
            | "tree_item"
            | "cell"
            | "scrollbar"
    )
}

fn has_interactive_state(states: &[String]) -> bool {
    states.iter().any(|s| {
        matches!(
            s.as_str(),
            "focused"
                | "focusable"
                | "editable"
                | "clickable"
                | "checked"
                | "selected"
                | "pressed"
                | "expandable"
                | "expanded"
                | "selectable"
                | "checkable"
                | "has_popup"
                | "required"
                | "modal"
        )
    })
}

fn is_interactive(role: &str, states: &[String]) -> bool {
    is_interactive_role(role) || has_interactive_state(states)
}

fn is_redundant_container(
    role: &str,
    name: &str,
    states: &[String],
    sensitive: bool,
    children: &[RawAxNode],
) -> bool {
    if sensitive || !is_generic_container_role(role) || has_interactive_state(states) {
        return false;
    }
    if name.is_empty() {
        return true;
    }
    if children.len() == 1 {
        let child_name = collapse_whitespace(&children[0].name);
        if !child_name.is_empty() && name.eq_ignore_ascii_case(&child_name) {
            return true;
        }
    }
    false
}

fn is_sensitive_node(node: &RawAxNode, role: &str, states: &[String], name: &str) -> bool {
    if node.sensitive {
        return true;
    }
    if matches!(
        role,
        "password_text" | "password" | "secret" | "pin" | "credential"
    ) || role.contains("password")
        || role.contains("secret")
        || role.contains("credential")
    {
        return true;
    }
    if states.iter().any(|s| {
        matches!(
            s.as_str(),
            "protected" | "sensitive" | "secret" | "password" | "masked"
        )
    }) {
        return true;
    }
    is_sensitive_field_name(name)
}

fn is_sensitive_field_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    const PHRASES: &[&str] = &[
        "password",
        "passwd",
        "passcode",
        "passphrase",
        "secret",
        "credential",
        "api key",
        "apikey",
        "api_key",
        "access token",
        "auth token",
        "bearer token",
        "private key",
        "verification code",
        "security code",
        "one-time",
        "social security",
        "credit card",
        "card number",
    ];
    if PHRASES.iter().any(|p| lower.contains(p)) {
        return true;
    }
    // Match short terms on alphanumeric token boundaries to avoid false positives
    // such as "spin", "desktop", or "keyboard".
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| matches!(tok, "pin" | "token" | "otp" | "cvv" | "cvc" | "ssn"))
}

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(MAX_NODE_NAME_CHARS * 2));
    let mut last_ws = true;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !last_ws {
                out.push(' ');
                last_ws = true;
            }
        } else {
            out.push(ch);
            last_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    if max_chars <= 3 {
        return s.chars().take(max_chars).collect();
    }
    let mut out: String = s.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

fn format_node_name(
    role: &str,
    name: &str,
    url: Option<&str>,
    sensitive: bool,
    max_chars: usize,
) -> (String, bool) {
    // Never embed URLs inside sensitive nodes.
    if role == "link"
        && !sensitive
        && let Some(raw_url) = url
    {
        let clean_url = collapse_whitespace(raw_url);
        if !clean_url.is_empty() {
            let formatted = if name.is_empty() {
                truncate_chars(&clean_url, max_chars)
            } else {
                let candidate = format!("[{name}]({clean_url})");
                if candidate.chars().count() <= max_chars {
                    candidate
                } else {
                    // Reserve space for `[]()` wrapper plus URL when possible.
                    let url_len = clean_url.chars().count();
                    let overhead = 4 + url_len;
                    if overhead + 4 <= max_chars {
                        let name_budget = max_chars - overhead;
                        let short_name = truncate_chars(name, name_budget);
                        format!("[{short_name}]({clean_url})")
                    } else {
                        truncate_chars(&candidate, max_chars)
                    }
                }
            };
            return (formatted, true);
        }
    }
    (truncate_chars(name, max_chars), false)
}

fn compute_element_id(role: &str, path: &str, name: &str) -> String {
    let mut hash = FNV_OFFSET_BASIS;
    for byte in role
        .bytes()
        .chain(std::iter::once(0))
        .chain(path.bytes())
        .chain(std::iter::once(0))
        .chain(name.bytes())
    {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("ax_{hash:016x}")
}

fn compute_priority(role: &str, states: &[String], interactive: bool, sensitive: bool) -> u8 {
    if states.iter().any(|s| s == "focused") {
        0
    } else if interactive || sensitive {
        1
    } else if matches!(
        role,
        "window" | "heading" | "menubar" | "toolbar" | "tablist" | "document" | "application"
    ) {
        2
    } else {
        3
    }
}

/// Computes an incremental accessibility tree delta from `prev` to `curr`.
pub fn compute_ui_tree_diff(
    prev: &UiTreeSnapshot,
    curr: &UiTreeSnapshot,
    stats: Option<AxPruneStats>,
) -> UiTreeDiff {
    let prev_map: HashMap<&str, &CompactUiNode> = prev
        .elements
        .iter()
        .map(|e| (e.element_id.as_str(), e))
        .collect();
    let curr_ids: HashSet<&str> = curr
        .elements
        .iter()
        .map(|e| e.element_id.as_str())
        .collect();

    let mut added = Vec::new();
    let mut updated = Vec::new();
    for node in &curr.elements {
        match prev_map.get(node.element_id.as_str()) {
            None => added.push(node.clone()),
            Some(&old) if old != node => updated.push(node.clone()),
            Some(_) => {}
        }
    }

    let removed_ids: Vec<String> = prev
        .elements
        .iter()
        .filter(|e| !curr_ids.contains(e.element_id.as_str()))
        .map(|e| e.element_id.clone())
        .collect();

    UiTreeDiff {
        base_ui_epoch: prev.ui_epoch,
        ui_epoch: curr.ui_epoch,
        active_app_id: curr.active_app_id.clone(),
        active_window_title: curr.active_window_title.clone(),
        added,
        updated,
        removed_ids,
        pruned_stats: stats,
    }
}

/// Reconstructs a `UiTreeSnapshot` by applying `diff` on top of `base`.
pub fn apply_ui_tree_diff(base: &UiTreeSnapshot, diff: &UiTreeDiff) -> UiTreeSnapshot {
    let removed: HashSet<&str> = diff.removed_ids.iter().map(String::as_str).collect();
    let updated: HashMap<&str, &CompactUiNode> = diff
        .updated
        .iter()
        .map(|n| (n.element_id.as_str(), n))
        .collect();

    let mut elements = Vec::with_capacity(
        base.elements.len().saturating_sub(removed.len()) + diff.added.len(),
    );
    for node in &base.elements {
        if removed.contains(node.element_id.as_str()) {
            continue;
        }
        if let Some(&replacement) = updated.get(node.element_id.as_str()) {
            elements.push(replacement.clone());
        } else {
            elements.push(node.clone());
        }
    }
    elements.extend(diff.added.iter().cloned());

    UiTreeSnapshot {
        ui_epoch: diff.ui_epoch,
        active_app_id: diff.active_app_id.clone(),
        active_window_title: diff.active_window_title.clone(),
        cursor_logical_xy: base.cursor_logical_xy,
        elements,
    }
}

/// Formats a compact human/model-readable listing of the snapshot up to `max_nodes`.
pub fn format_compact_tree(snapshot: &UiTreeSnapshot, max_nodes: usize) -> String {
    let mut out = String::new();
    let app = snapshot.active_app_id.as_deref().unwrap_or("-");
    let title = snapshot.active_window_title.as_deref().unwrap_or("-");
    let _ = writeln!(
        out,
        "ui_epoch={} app={} window=\"{}\" nodes={}",
        snapshot.ui_epoch,
        app,
        title,
        snapshot.elements.len()
    );

    let limit = max_nodes.min(snapshot.elements.len());
    for node in &snapshot.elements[..limit] {
        let [x, y, w, h] = node.logical_bbox;
        let _ = write!(
            out,
            "[{}] {} \"{}\" bbox=[{},{},{},{}]",
            node.element_id, node.role, node.name, x, y, w, h
        );
        if !node.states.is_empty() {
            let _ = write!(out, " states=[{}]", node.states.join(","));
        }
        if node.sensitive {
            out.push_str(" [SENSITIVE]");
        }
        out.push('\n');
    }

    if snapshot.elements.len() > limit {
        let _ = writeln!(out, "... (+{} more)", snapshot.elements.len() - limit);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(role: &str, name: &str, bbox: [i32; 4]) -> RawAxNode {
        RawAxNode {
            role: role.to_string(),
            name: name.to_string(),
            bbox,
            visible: true,
            showing: true,
            ..RawAxNode::default()
        }
    }

    #[test]
    fn rule1_excludes_self_overlay_subtrees() {
        let mut hud = node("window", "LiveOverlay HUD", [0, 0, 400, 100]);
        hud.children.push(node("push_button", "Stop", [10, 10, 60, 30]));
        let mut app_hud = node("application", "Normal", [0, 0, 400, 100]);
        app_hud.app_id = Some("duya-desktop-provider".to_string());
        app_hud.children.push(node("label", "Hidden", [10, 10, 50, 20]));
        let mut live_hud = node("window", "duya-live", [0, 0, 200, 80]);
        live_hud.children.push(node("push_button", "Badge", [0, 0, 20, 20]));
        let real = node("push_button", "Save", [50, 50, 80, 32]);

        let (nodes, stats) = prune_ui_tree(&[hud, app_hud, live_hud, real], None, 50);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "Save");
        assert_eq!(stats.raw_nodes, 7);
        assert_eq!(stats.pruned_invisible, 6);
        assert_eq!(stats.kept_nodes, 1);
    }

    #[test]
    fn rule2_prunes_invisible_defunct_empty_and_off_viewport() {
        let mut invisible = node("push_button", "Invisible", [10, 10, 50, 20]);
        invisible.visible = false;

        let mut not_showing = node("push_button", "NotShowing", [10, 10, 50, 20]);
        not_showing.showing = false;

        let mut defunct = node("push_button", "Defunct", [10, 10, 50, 20]);
        defunct.defunct = true;

        let zero_area = node("push_button", "Zero", [10, 10, 0, 20]);
        let neg_area = node("push_button", "Neg", [10, 10, 20, -5]);
        let off_vp = node("push_button", "OffViewport", [2000, 10, 80, 30]);
        let on_vp = node("push_button", "Visible", [980, 10, 80, 30]);

        let (nodes, stats) = prune_ui_tree(
            &[invisible, not_showing, defunct, zero_area, neg_area, off_vp, on_vp],
            Some([0, 0, 1000, 800]),
            50,
        );
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "Visible");
        assert_eq!(stats.pruned_invisible, 6);
    }

    #[test]
    fn rule3_flattens_redundant_containers() {
        let mut panel = node("panel", "", [0, 0, 300, 200]);
        let mut filler = node("filler", "", [0, 0, 300, 200]);
        let mut section = node("section", "Save", [10, 10, 100, 40]);
        section.children.push(node("push_button", "Save", [10, 10, 100, 40]));
        filler.children.push(section);
        panel.children.push(filler);

        let mut named_interactive = node("panel", "Toolbar", [0, 0, 300, 40]);
        named_interactive.states = vec!["focusable".to_string()];

        let (nodes, stats) = prune_ui_tree(&[panel, named_interactive], None, 50);
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].role, "button");
        assert_eq!(nodes[0].name, "Save");
        assert_eq!(nodes[1].role, "panel");
        assert_eq!(nodes[1].name, "Toolbar");
        assert_eq!(stats.flattened_containers, 3);
    }

    #[test]
    fn rule4_normalizes_os_roles() {
        let samples = vec![
            node("push_button", "A", [0, 0, 10, 10]),
            node("entry", "B", [0, 10, 10, 10]),
            node("text", "C", [0, 20, 10, 10]),
            node("single_line_text", "D", [0, 30, 10, 10]),
            node("password_text", "E", [0, 40, 10, 10]),
            node("hypertext", "F", [0, 50, 10, 10]),
            node("check_box", "G", [0, 60, 10, 10]),
            node("menu_item", "H", [0, 70, 10, 10]),
            node("page_tab", "I", [0, 80, 10, 10]),
            node("list_item", "J", [0, 90, 10, 10]),
            node("dialog", "K", [0, 100, 10, 10]),
            node("static_text", "L", [0, 110, 10, 10]),
        ];
        let (nodes, _) = prune_ui_tree(&samples, None, 50);
        let roles: Vec<&str> = nodes.iter().map(|n| n.role.as_str()).collect();
        assert_eq!(
            roles,
            vec![
                "button",
                "textbox",
                "textbox",
                "textbox",
                "password_text",
                "link",
                "checkbox",
                "menuitem",
                "tab",
                "list_item",
                "window",
                "label",
            ]
        );
    }

    #[test]
    fn rule5_collapses_duplicate_nested_static_text() {
        let mut btn = node("push_button", "Submit", [10, 10, 100, 40]);
        btn.children.push(node("static_text", "  submit  ", [10, 10, 100, 40]));
        btn.children.push(node("label", "Subtitle", [10, 30, 100, 10]));

        let (nodes, stats) = prune_ui_tree(&[btn], None, 50);
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].role, "button");
        assert_eq!(nodes[1].role, "label");
        assert_eq!(nodes[1].name, "Subtitle");
        assert_eq!(stats.flattened_containers, 1);
    }

    #[test]
    fn rule6_compacts_links_and_caps_name_length() {
        let mut link = node("link", "  Duya   Docs \n ", [0, 0, 100, 20]);
        link.url = Some("https://duya.dev/docs".to_string());

        let mut url_only = node("hypertext", "", [0, 20, 100, 20]);
        url_only.url = Some("https://example.com/path".to_string());

        let long_name = "x".repeat(260);
        let long_label = node("label", &long_name, [0, 40, 200, 20]);

        let (nodes, stats) = prune_ui_tree(&[link, url_only, long_label], None, 50);
        assert_eq!(nodes[0].name, "[Duya Docs](https://duya.dev/docs)");
        assert_eq!(nodes[1].name, "https://example.com/path");
        assert_eq!(nodes[2].name.chars().count(), MAX_NODE_NAME_CHARS);
        assert!(nodes[2].name.ends_with("..."));
        assert_eq!(stats.compacted_links, 2);
    }

    #[test]
    fn rule7_marks_sensitive_nodes() {
        let pw = node("password_text", "Field", [0, 0, 100, 24]);

        let mut protected = node("entry", "Code", [0, 24, 100, 24]);
        protected.states = vec!["protected".to_string()];

        let token_field = node("entry", "API Token", [0, 48, 100, 24]);
        let secret_field = node("entry", "Client Secret", [0, 72, 100, 24]);
        let pin_field = node("entry", "PIN", [0, 96, 100, 24]);
        let mut flag_sensitive = node("entry", "Input", [0, 120, 100, 24]);
        flag_sensitive.sensitive = true;

        // Ensure ordinary words containing "pin" or "key" do not false-positive.
        let normal_spin = node("button", "Spin wheel", [0, 144, 100, 24]);
        let normal_kbd = node("button", "Keyboard settings", [0, 168, 100, 24]);

        let (nodes, _) = prune_ui_tree(
            &[
                pw,
                protected,
                token_field,
                secret_field,
                pin_field,
                flag_sensitive,
                normal_spin,
                normal_kbd,
            ],
            None,
            50,
        );
        for sensitive_node in &nodes[..6] {
            assert!(
                sensitive_node.sensitive,
                "expected sensitive=true for {:?}",
                sensitive_node
            );
        }
        assert!(!nodes[6].sensitive);
        assert!(!nodes[7].sensitive);
    }

    #[test]
    fn rule8_deduplicates_overlapping_identical_interactive_regions() {
        let btn1 = node("push_button", "OK", [10, 10, 80, 30]);
        let mut btn2 = node("button", "OK", [10, 10, 80, 30]);
        btn2.states = vec!["focused".to_string()];
        let btn3 = node("button", "OK", [10, 10, 80, 30]);

        let (nodes, stats) = prune_ui_tree(&[btn1, btn2, btn3], None, 50);
        assert_eq!(nodes.len(), 1);
        assert!(nodes[0].states.contains(&"focused".to_string()));
        assert_eq!(stats.deduped_regions, 2);
    }

    #[test]
    fn rule9_deterministic_ids_and_budget_prioritization() {
        let tree = vec![
            node("label", "Passive 1", [0, 0, 100, 20]),
            node("label", "Passive 2", [0, 20, 100, 20]),
            node("push_button", "Action", [0, 40, 100, 30]),
            {
                let mut f = node("entry", "Search", [0, 70, 200, 30]);
                f.states = vec!["focused".to_string()];
                f
            },
            node("label", "Passive 3", [0, 100, 100, 20]),
        ];

        let (first, _) = prune_ui_tree(&tree, None, 2);
        let (second, _) = prune_ui_tree(&tree, None, 2);
        assert_eq!(first, second);
        assert_eq!(first.len(), 2);
        assert!(first[0].element_id.starts_with("ax_"));
        assert_eq!(first[0].element_id.len(), 3 + 16);
        // Preserves original relative order after picking highest-priority nodes.
        assert_eq!(first[0].name, "Action");
        assert_eq!(first[1].name, "Search");
    }

    #[test]
    fn ui_tree_diff_round_trip() {
        let prev_roots = vec![
            node("push_button", "Back", [0, 0, 60, 30]),
            node("entry", "Address", [70, 0, 300, 30]),
            node("label", "Status", [0, 40, 100, 20]),
        ];
        let (prev_els, _) = prune_ui_tree(&prev_roots, None, 50);
        let prev = UiTreeSnapshot {
            ui_epoch: 1,
            active_app_id: Some("firefox".to_string()),
            active_window_title: Some("Tab 1".to_string()),
            cursor_logical_xy: Some([10.0, 20.0]),
            elements: prev_els,
        };

        let mut curr_roots = prev_roots;
        curr_roots[1].states = vec!["focused".to_string()]; // updated
        curr_roots.remove(2); // removed ("Status")
        curr_roots.push(node("push_button", "Reload", [380, 0, 60, 30])); // added
        // Re-derive element at index 2 for Reload by using same structural path rules:
        let mut curr_els = prune_ui_tree(&curr_roots, None, 50).0;
        // Keep ids aligned with prev for updated/removed check if needed:
        let curr = UiTreeSnapshot {
            ui_epoch: 2,
            active_app_id: Some("firefox".to_string()),
            active_window_title: Some("Tab 2".to_string()),
            cursor_logical_xy: Some([10.0, 20.0]),
            elements: std::mem::take(&mut curr_els),
        };

        let diff = compute_ui_tree_diff(&prev, &curr, None);
        assert_eq!(diff.base_ui_epoch, 1);
        assert_eq!(diff.ui_epoch, 2);
        assert_eq!(diff.updated.len(), 1);
        assert_eq!(diff.removed_ids.len(), 1);
        assert_eq!(diff.added.len(), 1);

        let rebuilt = apply_ui_tree_diff(&prev, &diff);
        assert_eq!(rebuilt.ui_epoch, curr.ui_epoch);
        assert_eq!(rebuilt.active_app_id, curr.active_app_id);
        assert_eq!(rebuilt.active_window_title, curr.active_window_title);
        assert_eq!(rebuilt.cursor_logical_xy, prev.cursor_logical_xy);
        assert_eq!(rebuilt.elements, curr.elements);
    }

    #[test]
    fn format_compact_tree_includes_metadata_and_truncates() {
        let mut pw = node("password_text", "Password", [10, 20, 120, 28]);
        pw.states = vec!["focused".to_string()];
        let (els, _) = prune_ui_tree(&[pw, node("label", "Help", [10, 60, 80, 20])], None, 10);
        let snap = UiTreeSnapshot {
            ui_epoch: 4,
            active_app_id: Some("app.test".to_string()),
            active_window_title: Some("Login".to_string()),
            cursor_logical_xy: None,
            elements: els,
        };

        let rendered = format_compact_tree(&snap, 1);
        assert!(rendered.contains("ui_epoch=4 app=app.test window=\"Login\" nodes=2"));
        assert!(rendered.contains("password_text \"Password\" bbox=[10,20,120,28] states=[focused] [SENSITIVE]"));
        assert!(rendered.contains("... (+1 more)"));
    }
}
