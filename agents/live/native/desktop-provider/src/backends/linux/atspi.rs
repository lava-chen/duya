//! Pure-Rust `zbus` AT-SPI2 accessibility tree reader with strict per-snapshot timeout budget.

use std::collections::VecDeque;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tokio::sync::Mutex;
use tokio::time::timeout;
use tracing::debug;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

use crate::ax_tree::{RawAxNode, prune_ui_tree};
use crate::backend::UiTreeSnapshot;
use crate::protocol::AxPruneStats;

const A11Y_BUS_SERVICE: &str = "org.a11y.Bus";
const A11Y_BUS_PATH: &str = "/org/a11y/bus";
const A11Y_BUS_INTERFACE: &str = "org.a11y.Bus";

const ATSPI_REGISTRY_SERVICE: &str = "org.a11y.atspi.Registry";
const ATSPI_ROOT_PATH: &str = "/org/a11y/atspi/accessible/root";
const ATSPI_NULL_PATH: &str = "/org/a11y/atspi/null";
const ATSPI_ACCESSIBLE_IFACE: &str = "org.a11y.atspi.Accessible";
const ATSPI_COMPONENT_IFACE: &str = "org.a11y.atspi.Component";
const DBUS_PROPERTIES_IFACE: &str = "org.freedesktop.DBus.Properties";

/// AT-SPI2 `ATSPI_COORD_TYPE_SCREEN` (desktop coordinates).
const ATSPI_COORD_TYPE_DESKTOP: u32 = 0;

const DEFAULT_SNAPSHOT_TIMEOUT: Duration = Duration::from_millis(150);
const AVAILABILITY_PROBE_TIMEOUT: Duration = Duration::from_millis(100);
const AVAILABILITY_CACHE_TTL: Duration = Duration::from_secs(10);
const DEFAULT_MAX_RAW_NODES: usize = 512;
const MAX_EXTENT_MAGNITUDE: i32 = 100_000;

const SELF_OVERLAY_MARKERS: &[&str] = &["duya-live", "liveoverlay", "duya-desktop-provider"];

// Verified against /usr/include/at-spi-2.0/atspi/atspi-constants.h (`AtspiStateType`).
pub const ATSPI_STATE_ACTIVE: u32 = 1;
pub const ATSPI_STATE_ARMED: u32 = 2;
pub const ATSPI_STATE_BUSY: u32 = 3;
pub const ATSPI_STATE_CHECKED: u32 = 4;
pub const ATSPI_STATE_COLLAPSED: u32 = 5;
pub const ATSPI_STATE_DEFUNCT: u32 = 6;
pub const ATSPI_STATE_EDITABLE: u32 = 7;
pub const ATSPI_STATE_ENABLED: u32 = 8;
pub const ATSPI_STATE_EXPANDABLE: u32 = 9;
pub const ATSPI_STATE_EXPANDED: u32 = 10;
pub const ATSPI_STATE_FOCUSABLE: u32 = 11;
pub const ATSPI_STATE_FOCUSED: u32 = 12;
pub const ATSPI_STATE_HAS_TOOLTIP: u32 = 13;
pub const ATSPI_STATE_HORIZONTAL: u32 = 14;
pub const ATSPI_STATE_ICONIFIED: u32 = 15;
pub const ATSPI_STATE_MODAL: u32 = 16;
pub const ATSPI_STATE_MULTI_LINE: u32 = 17;
pub const ATSPI_STATE_MULTISELECTABLE: u32 = 18;
pub const ATSPI_STATE_OPAQUE: u32 = 19;
pub const ATSPI_STATE_PRESSED: u32 = 20;
pub const ATSPI_STATE_RESIZABLE: u32 = 21;
pub const ATSPI_STATE_SELECTABLE: u32 = 22;
pub const ATSPI_STATE_SELECTED: u32 = 23;
pub const ATSPI_STATE_SENSITIVE: u32 = 24;
pub const ATSPI_STATE_SHOWING: u32 = 25;
pub const ATSPI_STATE_SINGLE_LINE: u32 = 26;
pub const ATSPI_STATE_STALE: u32 = 27;
pub const ATSPI_STATE_TRANSIENT: u32 = 28;
pub const ATSPI_STATE_VERTICAL: u32 = 29;
pub const ATSPI_STATE_VISIBLE: u32 = 30;
pub const ATSPI_STATE_MANAGES_DESCENDANTS: u32 = 31;
pub const ATSPI_STATE_INDETERMINATE: u32 = 32;
pub const ATSPI_STATE_REQUIRED: u32 = 33;
pub const ATSPI_STATE_TRUNCATED: u32 = 34;
pub const ATSPI_STATE_INVALID_ENTRY: u32 = 36;
pub const ATSPI_STATE_IS_DEFAULT: u32 = 39;
pub const ATSPI_STATE_VISITED: u32 = 40;
pub const ATSPI_STATE_CHECKABLE: u32 = 41;
pub const ATSPI_STATE_HAS_POPUP: u32 = 42;
pub const ATSPI_STATE_READ_ONLY: u32 = 43;

const STATE_NAMES: &[(u32, &str)] = &[
    (ATSPI_STATE_ACTIVE, "active"),
    (ATSPI_STATE_ARMED, "armed"),
    (ATSPI_STATE_BUSY, "busy"),
    (ATSPI_STATE_CHECKED, "checked"),
    (ATSPI_STATE_COLLAPSED, "collapsed"),
    (ATSPI_STATE_DEFUNCT, "defunct"),
    (ATSPI_STATE_EDITABLE, "editable"),
    (ATSPI_STATE_ENABLED, "enabled"),
    (ATSPI_STATE_EXPANDABLE, "expandable"),
    (ATSPI_STATE_EXPANDED, "expanded"),
    (ATSPI_STATE_FOCUSABLE, "focusable"),
    (ATSPI_STATE_FOCUSED, "focused"),
    (ATSPI_STATE_HAS_TOOLTIP, "has_tooltip"),
    (ATSPI_STATE_HORIZONTAL, "horizontal"),
    (ATSPI_STATE_ICONIFIED, "iconified"),
    (ATSPI_STATE_MODAL, "modal"),
    (ATSPI_STATE_MULTI_LINE, "multi_line"),
    (ATSPI_STATE_MULTISELECTABLE, "multiselectable"),
    (ATSPI_STATE_OPAQUE, "opaque"),
    (ATSPI_STATE_PRESSED, "pressed"),
    (ATSPI_STATE_RESIZABLE, "resizable"),
    (ATSPI_STATE_SELECTABLE, "selectable"),
    (ATSPI_STATE_SELECTED, "selected"),
    // AT-SPI2 `SENSITIVE` means "enabled / responsive to user interaction", NOT
    // security-sensitive data. Emit "responsive" so `ax_tree::prune_ui_tree` rule 7
    // does not misclassify every enabled widget as a secret/password field.
    (ATSPI_STATE_SENSITIVE, "responsive"),
    (ATSPI_STATE_SHOWING, "showing"),
    (ATSPI_STATE_SINGLE_LINE, "single_line"),
    (ATSPI_STATE_STALE, "stale"),
    (ATSPI_STATE_TRANSIENT, "transient"),
    (ATSPI_STATE_VERTICAL, "vertical"),
    (ATSPI_STATE_VISIBLE, "visible"),
    (ATSPI_STATE_MANAGES_DESCENDANTS, "manages_descendants"),
    (ATSPI_STATE_INDETERMINATE, "indeterminate"),
    (ATSPI_STATE_REQUIRED, "required"),
    (ATSPI_STATE_TRUNCATED, "truncated"),
    (ATSPI_STATE_INVALID_ENTRY, "invalid_entry"),
    (ATSPI_STATE_IS_DEFAULT, "default"),
    (ATSPI_STATE_VISITED, "visited"),
    (ATSPI_STATE_CHECKABLE, "checkable"),
    (ATSPI_STATE_HAS_POPUP, "has_popup"),
    (ATSPI_STATE_READ_ONLY, "read_only"),
];

/// Returns true if AT-SPI2 state bit `bit` is set in the D-Bus `au` bitset `words`.
pub fn has_atspi_state(words: &[u32], bit: u32) -> bool {
    let word_idx = (bit / 32) as usize;
    let bit_idx = bit % 32;
    words
        .get(word_idx)
        .is_some_and(|w| (w & (1u32 << bit_idx)) != 0)
}

/// Decodes an AT-SPI2 `GetState()` bitset into canonical lowercase state names.
pub fn decode_atspi_states(words: &[u32]) -> Vec<String> {
    let mut out = Vec::new();
    for &(bit, name) in STATE_NAMES {
        if has_atspi_state(words, bit) {
            out.push(name.to_string());
        }
    }
    out
}

/// Sanitizes an AT-SPI2 `(x, y, w, h)` tuple, collapsing invalid or sentinel rects to zero.
pub fn sanitize_extents(ext: (i32, i32, i32, i32)) -> [i32; 4] {
    let (x, y, w, h) = ext;
    if w <= 0
        || h <= 0
        || x.unsigned_abs() > MAX_EXTENT_MAGNITUDE as u32
        || y.unsigned_abs() > MAX_EXTENT_MAGNITUDE as u32
        || w > MAX_EXTENT_MAGNITUDE
        || h > MAX_EXTENT_MAGNITUDE
    {
        return [0, 0, 0, 0];
    }
    [x, y, w, h]
}

fn availability_cache() -> &'static Mutex<Option<(Instant, bool)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, bool)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

#[derive(Clone)]
struct AccessibleRef {
    service: String,
    path: OwnedObjectPath,
}

struct ReadNodeMeta {
    name: String,
    role: String,
    state_words: Vec<u32>,
    bbox: [i32; 4],
}

/// Pure-Rust `zbus` reader for the Linux AT-SPI2 accessibility bus.
pub struct AtspiReader {
    timeout: Duration,
    max_raw_nodes: usize,
    ui_epoch: AtomicU64,
    conn: Mutex<Option<zbus::Connection>>,
}

impl Default for AtspiReader {
    fn default() -> Self {
        Self::new()
    }
}

impl AtspiReader {
    pub fn new() -> Self {
        Self::with_timeout(DEFAULT_SNAPSHOT_TIMEOUT)
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            timeout,
            max_raw_nodes: DEFAULT_MAX_RAW_NODES,
            ui_epoch: AtomicU64::new(0),
            conn: Mutex::new(None),
        }
    }

    /// Quickly probes whether `org.a11y.Bus` answers `GetAddress`, caching briefly.
    pub async fn is_available() -> bool {
        {
            let guard = availability_cache().lock().await;
            if let Some((checked_at, ok)) = *guard
                && checked_at.elapsed() < AVAILABILITY_CACHE_TTL
            {
                return ok;
            }
        }

        let ok = timeout(AVAILABILITY_PROBE_TIMEOUT, fetch_a11y_bus_address())
            .await
            .is_ok_and(|res| res.is_ok());

        let mut guard = availability_cache().lock().await;
        *guard = Some((Instant::now(), ok));
        ok
    }

    /// Captures and simplifies the active window's accessibility tree. Fails soft on error.
    pub async fn inspect(&self, max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        let (snapshot, _stats) = self.inspect_with_stats(max_nodes).await?;
        Ok(snapshot)
    }

    /// Captures the active window's accessibility tree along with pruning metrics.
    pub async fn inspect_with_stats(
        &self,
        max_nodes: usize,
    ) -> anyhow::Result<(UiTreeSnapshot, AxPruneStats)> {
        if max_nodes == 0 {
            return Ok((UiTreeSnapshot::default(), AxPruneStats::default()));
        }

        let deadline = Instant::now() + self.timeout;
        let conn = match self.get_or_connect(deadline).await {
            Ok(c) => c,
            Err(err) => {
                debug!(error = %err, "AT-SPI2 bus unavailable; returning empty UI snapshot");
                return Ok((UiTreeSnapshot::default(), AxPruneStats::default()));
            }
        };

        let read_budget = self.max_raw_nodes.min(max_nodes.saturating_mul(6).max(64));
        match self.read_active_snapshot(&conn, deadline, read_budget, max_nodes).await {
            Ok(result) => Ok(result),
            Err(err) => {
                debug!(error = %err, "AT-SPI2 snapshot failed; resetting cached connection");
                let mut guard = self.conn.lock().await;
                *guard = None;
                Ok((UiTreeSnapshot::default(), AxPruneStats::default()))
            }
        }
    }

    async fn get_or_connect(&self, deadline: Instant) -> anyhow::Result<zbus::Connection> {
        {
            let guard = self.conn.lock().await;
            if let Some(existing) = guard.as_ref() {
                return Ok(existing.clone());
            }
        }

        let remaining = remaining_budget(deadline)?;
        let addr = timeout(remaining, fetch_a11y_bus_address())
            .await
            .map_err(|_| anyhow::anyhow!("timed out fetching AT-SPI2 bus address"))??;

        let remaining = remaining_budget(deadline)?;
        let conn = timeout(
            remaining,
            zbus::connection::Builder::address(addr.as_str())?.build(),
        )
        .await
        .map_err(|_| anyhow::anyhow!("timed out connecting to AT-SPI2 bus"))??;

        let mut guard = self.conn.lock().await;
        *guard = Some(conn.clone());
        Ok(conn)
    }

    async fn read_active_snapshot(
        &self,
        conn: &zbus::Connection,
        deadline: Instant,
        max_raw_nodes: usize,
        max_nodes: usize,
    ) -> anyhow::Result<(UiTreeSnapshot, AxPruneStats)> {
        let root_path = OwnedObjectPath::try_from(ATSPI_ROOT_PATH)?;
        let root_ref = AccessibleRef {
            service: ATSPI_REGISTRY_SERVICE.to_string(),
            path: root_path,
        };

        let apps = call_get_children(conn, &root_ref, deadline).await?;
        let Some((active_app_name, active_win_ref, active_win_meta)) =
            find_active_window(conn, &apps, deadline).await?
        else {
            return Ok((UiTreeSnapshot::default(), AxPruneStats::default()));
        };

        let mut visited = 0usize;
        let window_tree = build_bfs_subtree(
            conn,
            &active_win_ref,
            active_win_meta,
            &active_app_name,
            deadline,
            max_raw_nodes,
            &mut visited,
        )
        .await;

        let active_window_title = if window_tree.name.is_empty() {
            None
        } else {
            Some(window_tree.name.clone())
        };
        let active_app_id = if active_app_name.is_empty() {
            None
        } else {
            Some(active_app_name)
        };

        let (elements, stats) = prune_ui_tree(&[window_tree], None, max_nodes);
        let ui_epoch = self.ui_epoch.fetch_add(1, Ordering::AcqRel) + 1;

        Ok((
            UiTreeSnapshot {
                ui_epoch,
                active_app_id,
                active_window_title,
                cursor_logical_xy: None,
                elements,
            },
            stats,
        ))
    }
}

async fn fetch_a11y_bus_address() -> anyhow::Result<String> {
    let session = zbus::Connection::session().await?;
    let reply = session
        .call_method(
            Some(A11Y_BUS_SERVICE),
            A11Y_BUS_PATH,
            Some(A11Y_BUS_INTERFACE),
            "GetAddress",
            &(),
        )
        .await?;
    let address: String = reply.body().deserialize()?;
    anyhow::ensure!(!address.trim().is_empty(), "empty AT-SPI2 bus address");
    Ok(address)
}

fn remaining_budget(deadline: Instant) -> anyhow::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| anyhow::anyhow!("AT-SPI2 snapshot deadline exceeded"))
}

fn is_self_overlay_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SELF_OVERLAY_MARKERS.iter().any(|m| lower.contains(m))
}

async fn find_active_window(
    conn: &zbus::Connection,
    apps: &[AccessibleRef],
    deadline: Instant,
) -> anyhow::Result<Option<(String, AccessibleRef, ReadNodeMeta)>> {
    let mut fallback: Option<(String, AccessibleRef, ReadNodeMeta)> = None;
    let mut focused_candidate: Option<(String, AccessibleRef, ReadNodeMeta)> = None;

    for app in apps {
        if remaining_budget(deadline).is_err() {
            break;
        }
        let app_name = call_get_name(conn, app, deadline)
            .await
            .unwrap_or_default();
        if is_self_overlay_name(&app_name) {
            continue;
        }

        let Ok(windows) = call_get_children(conn, app, deadline).await else {
            continue;
        };

        for win in windows {
            if remaining_budget(deadline).is_err() {
                break;
            }
            let Ok(meta) = read_node_meta(conn, &win, deadline).await else {
                continue;
            };
            if is_self_overlay_name(&meta.name) {
                continue;
            }
            if has_atspi_state(&meta.state_words, ATSPI_STATE_DEFUNCT) {
                continue;
            }
            if has_atspi_state(&meta.state_words, ATSPI_STATE_ACTIVE) {
                return Ok(Some((app_name, win, meta)));
            }
            if has_atspi_state(&meta.state_words, ATSPI_STATE_FOCUSED) && focused_candidate.is_none()
            {
                focused_candidate = Some((app_name.clone(), win, meta));
                continue;
            }
            if has_atspi_state(&meta.state_words, ATSPI_STATE_SHOWING)
                && has_atspi_state(&meta.state_words, ATSPI_STATE_VISIBLE)
                && fallback.is_none()
            {
                fallback = Some((app_name.clone(), win, meta));
            }
        }
    }

    Ok(focused_candidate.or(fallback))
}

async fn build_bfs_subtree(
    conn: &zbus::Connection,
    root_ref: &AccessibleRef,
    root_meta: ReadNodeMeta,
    app_id: &str,
    deadline: Instant,
    max_raw_nodes: usize,
    visited: &mut usize,
) -> RawAxNode {
    // Store flat arena indices during BFS, then assemble into nested `RawAxNode` tree.
    struct ArenaEntry {
        node: RawAxNode,
        child_indices: Vec<usize>,
    }

    let mut arena: Vec<ArenaEntry> = Vec::new();
    let mut queue: VecDeque<(usize, AccessibleRef)> = VecDeque::new();

    arena.push(ArenaEntry {
        node: meta_to_raw(root_meta, Some(app_id)),
        child_indices: Vec::new(),
    });
    *visited += 1;
    queue.push_back((0, root_ref.clone()));

    while let Some((parent_idx, parent_ref)) = queue.pop_front() {
        if *visited >= max_raw_nodes || remaining_budget(deadline).is_err() {
            break;
        }
        let Ok(children) = call_get_children(conn, &parent_ref, deadline).await else {
            continue;
        };
        for child_ref in children {
            if *visited >= max_raw_nodes || remaining_budget(deadline).is_err() {
                break;
            }
            let Ok(meta) = read_node_meta(conn, &child_ref, deadline).await else {
                continue;
            };
            let defunct = has_atspi_state(&meta.state_words, ATSPI_STATE_DEFUNCT);
            let child_idx = arena.len();
            arena.push(ArenaEntry {
                node: meta_to_raw(meta, None),
                child_indices: Vec::new(),
            });
            arena[parent_idx].child_indices.push(child_idx);
            *visited += 1;

            if !defunct {
                queue.push_back((child_idx, child_ref));
            }
        }
    }

    let mut slots: Vec<Option<RawAxNode>> = arena.iter().map(|e| Some(e.node.clone())).collect();
    for idx in (0..arena.len()).rev() {
        let mut children = Vec::with_capacity(arena[idx].child_indices.len());
        for &child_idx in &arena[idx].child_indices {
            if let Some(child_node) = slots[child_idx].take() {
                children.push(child_node);
            }
        }
        if let Some(node) = slots[idx].as_mut() {
            node.children = children;
            // Some Wayland/GTK shells omit top-level window extents; derive a union bbox
            // so `ax_tree::prune_ui_tree` rule 2 does not drop valid descendants.
            if idx == 0
                && (node.bbox[2] <= 0 || node.bbox[3] <= 0)
                && let Some(union) = union_positive_bboxes(&node.children)
            {
                node.bbox = union;
            }
        }
    }

    slots[0].take().unwrap_or_default()
}

fn meta_to_raw(meta: ReadNodeMeta, app_id: Option<&str>) -> RawAxNode {
    let visible = has_atspi_state(&meta.state_words, ATSPI_STATE_VISIBLE);
    let showing = has_atspi_state(&meta.state_words, ATSPI_STATE_SHOWING);
    let defunct = has_atspi_state(&meta.state_words, ATSPI_STATE_DEFUNCT);
    let states = decode_atspi_states(&meta.state_words);

    RawAxNode {
        role: meta.role,
        name: meta.name,
        value: None,
        url: None,
        states,
        bbox: meta.bbox,
        visible,
        showing,
        defunct,
        // Never set `sensitive` from AT-SPI2's `ATSPI_STATE_SENSITIVE` (which means
        // "enabled"). Security sensitivity is classified by `ax_tree::prune_ui_tree`.
        sensitive: false,
        app_id: app_id.map(str::to_string),
        children: Vec::new(),
    }
}

fn union_positive_bboxes(nodes: &[RawAxNode]) -> Option<[i32; 4]> {
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    let mut found = false;

    for n in nodes {
        let candidate = if n.bbox[2] > 0 && n.bbox[3] > 0 {
            Some(n.bbox)
        } else {
            union_positive_bboxes(&n.children)
        };
        if let Some([x, y, w, h]) = candidate {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x.saturating_add(w));
            max_y = max_y.max(y.saturating_add(h));
            found = true;
        }
    }

    if found && max_x > min_x && max_y > min_y {
        Some([min_x, min_y, max_x - min_x, max_y - min_y])
    } else {
        None
    }
}

async fn read_node_meta(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<ReadNodeMeta> {
    let name = call_get_name(conn, node, deadline)
        .await
        .unwrap_or_default();
    let role = call_get_role_name(conn, node, deadline)
        .await
        .unwrap_or_default();
    let state_words = call_get_state(conn, node, deadline).await?;
    let bbox = call_get_extents(conn, node, deadline)
        .await
        .unwrap_or([0, 0, 0, 0]);

    Ok(ReadNodeMeta {
        name,
        role,
        state_words,
        bbox,
    })
}

async fn call_get_children(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<Vec<AccessibleRef>> {
    let remaining = remaining_budget(deadline)?;
    let reply = timeout(
        remaining,
        conn.call_method(
            Some(node.service.as_str()),
            node.path.as_str(),
            Some(ATSPI_ACCESSIBLE_IFACE),
            "GetChildren",
            &(),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AT-SPI2 GetChildren timed out"))??;

    let raw: Vec<(String, OwnedObjectPath)> = reply.body().deserialize()?;
    Ok(raw
        .into_iter()
        .filter(|(svc, path)| !svc.is_empty() && path.as_str() != ATSPI_NULL_PATH)
        .map(|(service, path)| AccessibleRef { service, path })
        .collect())
}

async fn call_get_name(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<String> {
    let remaining = remaining_budget(deadline)?;
    let reply = timeout(
        remaining,
        conn.call_method(
            Some(node.service.as_str()),
            node.path.as_str(),
            Some(DBUS_PROPERTIES_IFACE),
            "Get",
            &(ATSPI_ACCESSIBLE_IFACE, "Name"),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AT-SPI2 Name property timed out"))??;

    let value: OwnedValue = reply.body().deserialize()?;
    String::try_from(value).map_err(|e| anyhow::anyhow!("invalid AT-SPI2 Name value: {e}"))
}

async fn call_get_role_name(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<String> {
    let remaining = remaining_budget(deadline)?;
    let reply = timeout(
        remaining,
        conn.call_method(
            Some(node.service.as_str()),
            node.path.as_str(),
            Some(ATSPI_ACCESSIBLE_IFACE),
            "GetRoleName",
            &(),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AT-SPI2 GetRoleName timed out"))??;

    Ok(reply.body().deserialize()?)
}

async fn call_get_state(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<Vec<u32>> {
    let remaining = remaining_budget(deadline)?;
    let reply = timeout(
        remaining,
        conn.call_method(
            Some(node.service.as_str()),
            node.path.as_str(),
            Some(ATSPI_ACCESSIBLE_IFACE),
            "GetState",
            &(),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AT-SPI2 GetState timed out"))??;

    Ok(reply.body().deserialize()?)
}

async fn call_get_extents(
    conn: &zbus::Connection,
    node: &AccessibleRef,
    deadline: Instant,
) -> anyhow::Result<[i32; 4]> {
    let remaining = remaining_budget(deadline)?;
    let reply = timeout(
        remaining,
        conn.call_method(
            Some(node.service.as_str()),
            node.path.as_str(),
            Some(ATSPI_COMPONENT_IFACE),
            "GetExtents",
            &(ATSPI_COORD_TYPE_DESKTOP,),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AT-SPI2 GetExtents timed out"))??;

    let ext: (i32, i32, i32, i32) = reply.body().deserialize()?;
    Ok(sanitize_extents(ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set_bit(words: &mut [u32], bit: u32) {
        let idx = (bit / 32) as usize;
        words[idx] |= 1u32 << (bit % 32);
    }

    #[test]
    fn decodes_primary_and_high_word_state_bits() {
        let mut words = [0u32; 2];
        set_bit(&mut words, ATSPI_STATE_ACTIVE);
        set_bit(&mut words, ATSPI_STATE_FOCUSED);
        set_bit(&mut words, ATSPI_STATE_VISIBLE);
        set_bit(&mut words, ATSPI_STATE_SHOWING);
        set_bit(&mut words, ATSPI_STATE_SENSITIVE);
        set_bit(&mut words, ATSPI_STATE_READ_ONLY);

        assert!(has_atspi_state(&words, ATSPI_STATE_ACTIVE));
        assert!(has_atspi_state(&words, ATSPI_STATE_FOCUSED));
        assert!(has_atspi_state(&words, ATSPI_STATE_VISIBLE));
        assert!(has_atspi_state(&words, ATSPI_STATE_SHOWING));
        assert!(has_atspi_state(&words, ATSPI_STATE_SENSITIVE));
        assert!(!has_atspi_state(&words, ATSPI_STATE_DEFUNCT));

        let decoded = decode_atspi_states(&words);
        assert!(decoded.contains(&"active".to_string()));
        assert!(decoded.contains(&"focused".to_string()));
        assert!(decoded.contains(&"visible".to_string()));
        assert!(decoded.contains(&"showing".to_string()));
        assert!(decoded.contains(&"responsive".to_string()));
        assert!(!decoded.contains(&"sensitive".to_string()));
        assert!(decoded.contains(&"read_only".to_string()));
    }

    #[test]
    fn defunct_and_out_of_range_bits_handled_safely() {
        let mut words = [0u32; 1];
        set_bit(&mut words, ATSPI_STATE_DEFUNCT);

        assert!(has_atspi_state(&words, ATSPI_STATE_DEFUNCT));
        assert!(!has_atspi_state(&words, ATSPI_STATE_READ_ONLY));
        assert!(!has_atspi_state(&[], ATSPI_STATE_ACTIVE));

        let meta = ReadNodeMeta {
            name: "Submit".to_string(),
            role: "push button".to_string(),
            state_words: vec![
                (1u32 << ATSPI_STATE_VISIBLE)
                    | (1u32 << ATSPI_STATE_SHOWING)
                    | (1u32 << ATSPI_STATE_SENSITIVE),
            ],
            bbox: [10, 20, 100, 32],
        };
        let raw = meta_to_raw(meta, Some("org.example.App"));
        assert!(raw.visible);
        assert!(raw.showing);
        assert!(!raw.defunct);
        assert!(!raw.sensitive);
    }

    #[test]
    fn sanitizes_extents_against_negative_zero_and_sentinels() {
        assert_eq!(sanitize_extents((100, 200, 320, 240)), [100, 200, 320, 240]);
        assert_eq!(sanitize_extents((-1920, 0, 1920, 1080)), [-1920, 0, 1920, 1080]);
        assert_eq!(sanitize_extents((0, 0, 0, 50)), [0, 0, 0, 0]);
        assert_eq!(sanitize_extents((10, 10, -20, 30)), [0, 0, 0, 0]);
        assert_eq!(sanitize_extents((i32::MIN, 0, 100, 100)), [0, 0, 0, 0]);
        assert_eq!(sanitize_extents((0, 0, i32::MAX, 100)), [0, 0, 0, 0]);
        assert_eq!(sanitize_extents((0, 0, 200_000, 100)), [0, 0, 0, 0]);
    }
}
