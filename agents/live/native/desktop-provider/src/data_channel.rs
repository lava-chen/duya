//! Authorized Real-Time Perception Data Channel (read-only + preemption telemetry).
//!
//! Strictly separated from Kernel control-plane UDS:
//! - Authenticated by `(session_id, stream_token)` minted during `/ext/desktop/session:acquire`.
//! - Streams change-gated visual events and preemption notices; the hardware guard never depends on this queue.
//! - Rejects any non-read-only client request (never accepts input injection).

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use duya_protocol::MAX_FRAME_BYTES;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::ax_tree::compute_ui_tree_diff;
use crate::backend::{GuardState, PlatformBackend, UiTreeSnapshot};
use crate::frame_ring::{
    CursorHistoryRing, FrameRing, THUMB_LEN, crop_cursor_224_jpeg_base64, diff_ratio,
    encode_jpeg_base64,
};
use crate::protocol::{
    CaptureFrameBundleResponse, CursorTick, DataChannelClientMessage, DataChannelServerMessage,
    FrameDeltaEvent, PreemptionReason, RawVisualFrameEvent, StitchLayout, UiTreeDiff,
    VisualEncoding,
};
use crate::session::SessionManager;
use crate::stitch::stitch_displays;
use crate::visual::{
    cursor_local, encode, geometry, map_to_logical, matching_display, select_encoding,
};

pub const DEFAULT_DATA_CHANNEL_FPS: f32 = 1.0;
pub const DEFAULT_DIFF_THRESHOLD: f32 = 0.015;
pub const DEFAULT_MAX_EDGE_PX: u32 = 1024;
const HEARTBEAT_IDLE_INTERVAL: Duration = Duration::from_secs(5);
type VisualBaseline = (String, [u8; THUMB_LEN], Option<[f32; 2]>);

#[cfg(unix)]
pub struct DataChannelTransport {
    listener: tokio::net::UnixListener,
    socket_path: std::path::PathBuf,
}

#[cfg(unix)]
impl DataChannelTransport {
    pub fn bind(socket_path: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        use std::os::unix::fs::PermissionsExt;

        let path = socket_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        let listener = tokio::net::UnixListener::bind(&path)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        Ok(Self {
            listener,
            socket_path: path,
        })
    }

    pub async fn accept(&self) -> anyhow::Result<tokio::net::UnixStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }
}

#[cfg(unix)]
impl Drop for DataChannelTransport {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

pub struct DataChannelServer {
    backend: Arc<dyn PlatformBackend>,
    guard: Arc<GuardState>,
    sessions: Arc<SessionManager>,
    frame_ring: Arc<Mutex<FrameRing>>,
    cursor_history: Arc<Mutex<CursorHistoryRing>>,
    last_stitch_layout: Arc<Mutex<Option<StitchLayout>>>,
}

impl DataChannelServer {
    pub fn new(
        backend: Arc<dyn PlatformBackend>,
        guard: Arc<GuardState>,
        sessions: Arc<SessionManager>,
        frame_ring: Arc<Mutex<FrameRing>>,
        cursor_history: Arc<Mutex<CursorHistoryRing>>,
    ) -> Self {
        Self {
            backend,
            guard,
            sessions,
            frame_ring,
            cursor_history,
            last_stitch_layout: Arc::new(Mutex::new(None)),
        }
    }

    pub fn with_stitch_layout(mut self, layout: Arc<Mutex<Option<StitchLayout>>>) -> Self {
        self.last_stitch_layout = layout;
        self
    }

    pub fn last_stitch_layout(&self) -> &Arc<Mutex<Option<StitchLayout>>> {
        &self.last_stitch_layout
    }

    pub async fn serve_stream<S>(self: Arc<Self>, stream: S, shutdown: CancellationToken)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (read_half, mut write_half) = tokio::io::split(stream);
        let (out_tx, mut out_rx) = mpsc::channel::<DataChannelServerMessage>(6);

        let writer_admission = Arc::new(OnceLock::<(String, String)>::new());
        let write_grant = Arc::clone(&writer_admission);
        let sessions = Arc::clone(&self.sessions);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if matches!(
                    &msg,
                    DataChannelServerMessage::FrameDelta(_)
                        | DataChannelServerMessage::RawVisualFrame(_)
                        | DataChannelServerMessage::FrameBundle { .. }
                ) {
                    let Some((session, token)) = write_grant.get() else {
                        continue;
                    };
                    if !sessions
                        .validate_stream_token(session, token, SessionManager::now_ms())
                        .await
                    {
                        continue;
                    }
                }
                match serde_json::to_string(&msg) {
                    Ok(mut line) => {
                        line.push('\n');
                        if line.len() > MAX_FRAME_BYTES {
                            warn!(bytes = line.len(), "data channel frame > MAX_FRAME_BYTES");
                            continue;
                        }
                        if !matches!(
                            tokio::time::timeout(
                                Duration::from_millis(500),
                                write_half.write_all(line.as_bytes())
                            )
                            .await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                    Err(e) => warn!(error = %e, "failed to serialize data channel message"),
                }
            }
        });

        let mut reader = BufReader::new(read_half);
        let mut line = String::new();

        let handshake_res =
            tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line)).await;

        let Ok(Ok(n)) = handshake_res else {
            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                code: "HANDSHAKE_TIMEOUT".into(),
                message: "expected initial data channel handshake".into(),
            });
            drop(out_tx);
            let _ = writer_task.await;
            return;
        };
        if n == 0 {
            drop(out_tx);
            let _ = writer_task.await;
            return;
        }

        let Ok(DataChannelClientMessage::Handshake {
            session_id,
            stream_token,
            max_fps,
            diff_threshold,
            max_edge_px,
            encodings,
            display_id,
            stitch_monitors,
            include_ui_tree_diff,
        }) = serde_json::from_str::<DataChannelClientMessage>(line.trim())
        else {
            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                code: "INVALID_HANDSHAKE".into(),
                message: "first message must be handshake".into(),
            });
            drop(out_tx);
            let _ = writer_task.await;
            return;
        };

        if !self
            .sessions
            .validate_stream_token(&session_id, &stream_token, SessionManager::now_ms())
            .await
        {
            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                code: "UNAUTHORIZED".into(),
                message: "invalid or expired session stream_token".into(),
            });
            drop(out_tx);
            let _ = writer_task.await;
            return;
        }

        let Some(codec) = select_encoding(encodings.as_deref()) else {
            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                code: "NO_COMPATIBLE_ENCODING".into(),
                message: "provider supports JPEG and bounded RGBA8".into(),
            });
            drop(out_tx);
            let _ = writer_task.await;
            return;
        };
        if let Some(target) = &display_id
            && (target.len() > 128
                || !self
                    .backend
                    .list_displays()
                    .await
                    .unwrap_or_default()
                    .iter()
                    .any(|d| &d.display_id == target))
        {
            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                code: "UNAVAILABLE_DISPLAY".into(),
                message: "display is not in the active capture session".into(),
            });
            drop(out_tx);
            let _ = writer_task.await;
            return;
        }

        let effective_fps = max_fps.unwrap_or(DEFAULT_DATA_CHANNEL_FPS).clamp(0.2, 30.0);
        let effective_threshold = diff_threshold
            .unwrap_or(DEFAULT_DIFF_THRESHOLD)
            .clamp(0.0, 1.0);
        let effective_max_edge = max_edge_px.unwrap_or(DEFAULT_MAX_EDGE_PX).clamp(64, 1024);
        let want_stitch = stitch_monitors == Some(true);
        let want_ui_diff = include_ui_tree_diff == Some(true);

        let mut preempt_rx = self.guard.subscribe_preempt();
        let mut nack_rx = self.guard.subscribe_nack();

        let _ = writer_admission.set((session_id.clone(), stream_token.clone()));
        let _ = out_tx.try_send(DataChannelServerMessage::Ready {
            session_id: session_id.clone(),
            max_fps: effective_fps,
            encoding: encodings.map(|_| codec),
        });

        let tick_ms = (1000.0 / effective_fps).round().max(33.0) as u64;
        let mut frame_interval = tokio::time::interval(Duration::from_millis(tick_ms));
        frame_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut last_sent_thumb: Option<VisualBaseline> = None;
        let mut last_sent_at = Instant::now() - HEARTBEAT_IDLE_INTERVAL;
        let mut last_display_gen: u64 = 0;
        let mut last_ui_tree: Option<UiTreeSnapshot> = None;

        loop {
            line.clear();
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => break,
                preempt = preempt_rx.recv() => {
                    match preempt {
                        Ok(ev) => {
                            let revoked = ev.reason == PreemptionReason::SessionRevoked;
                            if out_tx.try_send(DataChannelServerMessage::Preemption(ev)).is_err() || revoked {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                nack = nack_rx.recv() => {
                    match nack {
                        Ok(ev) => {
                            if out_tx.try_send(DataChannelServerMessage::ActionNack(ev)).is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = frame_interval.tick() => {
                    if !self
                        .sessions
                        .validate_stream_token(&session_id, &stream_token, SessionManager::now_ms())
                        .await
                    {
                        while let Ok(ev) = nack_rx.try_recv() {
                            if out_tx.try_send(DataChannelServerMessage::ActionNack(ev)).is_err() {
                                break;
                            }
                        }
                        let _ = out_tx.try_send(DataChannelServerMessage::Error {
                            code: "SESSION_EXPIRED".into(),
                            message: "session expired or released".into(),
                        });
                        break;
                    }

                    // Keep a slot reserved for control/closure status. Dropping an observation is safe.
                    if out_tx.capacity() <= 1 { continue; }
                    let (delta, ui_diff) = self
                        .sample_frame_delta(
                            &mut last_sent_thumb,
                            &mut last_sent_at,
                            &mut last_display_gen,
                            &mut last_ui_tree,
                            effective_threshold,
                            effective_max_edge,
                            display_id.as_deref(),
                            codec,
                            want_stitch,
                            want_ui_diff,
                        )
                        .await;
                    if let Some(delta) = delta {
                        let _ = out_tx.try_send(delta);
                    }
                    if let Some(diff) = ui_diff
                        && out_tx.capacity() > 1
                    {
                        let _ = out_tx.try_send(DataChannelServerMessage::UiTreeDelta(diff));
                    }
                }
                read_res = reader.read_line(&mut line) => {
                    match read_res {
                        Ok(0) => break,
                        Ok(_) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            match serde_json::from_str::<DataChannelClientMessage>(trimmed) {
                                Ok(DataChannelClientMessage::CaptureFrameBundle {
                                    request_id,
                                    history_offset_ms,
                                    max_edge_px,
                                }) => {
                                    if !self.sessions.validate_stream_token(&session_id, &stream_token, SessionManager::now_ms()).await {
                                        let _ = out_tx.try_send(DataChannelServerMessage::Error {
                                            code: "SESSION_EXPIRED".into(),
                                            message: "session expired or released".into(),
                                        });
                                        break;
                                    }
                                    match self
                                        .build_frame_bundle(
                                            history_offset_ms,
                                            max_edge_px.unwrap_or(effective_max_edge),
                                            display_id.as_deref(),
                                        )
                                        .await
                                    {
                                        Ok(bundle) => {
                                            let _ = out_tx.try_send(DataChannelServerMessage::FrameBundle {
                                                request_id,
                                                bundle,
                                            });
                                        }
                                        Err(e) => {
                                            let _ = out_tx.try_send(DataChannelServerMessage::Error {
                                                code: "BUNDLE_ERROR".into(),
                                                message: e.to_string(),
                                            });
                                        }
                                    }
                                }
                                Ok(DataChannelClientMessage::Handshake { .. }) | Err(_) => {
                                    let _ = out_tx.try_send(DataChannelServerMessage::Error {
                                        code: "READ_ONLY_VIOLATION".into(),
                                        message: "data channel accepts only read-only capture_frame_bundle requests".into(),
                                    });
                                }
                            }
                        }
                        Err(e) => {
                            debug!(error = %e, "data channel read error");
                            break;
                        }
                    }
                }
            }
        }

        drop(out_tx);
        let _ = writer_task.await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn sample_frame_delta(
        &self,
        last_sent_thumb: &mut Option<VisualBaseline>,
        last_sent_at: &mut Instant,
        last_display_gen: &mut u64,
        last_ui_tree: &mut Option<UiTreeSnapshot>,
        diff_threshold: f32,
        max_edge_px: u32,
        display_id: Option<&str>,
        codec: VisualEncoding,
        want_stitch: bool,
        want_ui_diff: bool,
    ) -> (Option<DataChannelServerMessage>, Option<UiTreeDiff>) {
        let displays = self.backend.list_displays().await.unwrap_or_default();
        let display_gen = self.guard.current_display_gen();
        let ui = self
            .backend
            .inspect_ui_tree(if want_ui_diff { 128 } else { 16 })
            .await
            .ok();

        let ui_diff = if want_ui_diff && let Some(curr) = ui.as_ref() {
            let diff = match last_ui_tree.as_ref() {
                Some(prev)
                    if prev.ui_epoch != curr.ui_epoch
                        || prev.active_app_id != curr.active_app_id
                        || prev.active_window_title != curr.active_window_title
                        || prev.elements != curr.elements =>
                {
                    Some(compute_ui_tree_diff(prev, curr, None))
                }
                _ => None,
            };
            *last_ui_tree = Some(curr.clone());
            diff
        } else {
            None
        };

        let (frame, stitch_layout, geo, logical_size, scale_factor, cursor_xy) =
            if want_stitch && displays.len() >= 2 {
                let Ok(frames) = self.backend.capture_all_displays().await else {
                    return (None, ui_diff);
                };
                if frames.is_empty() {
                    return (None, ui_diff);
                }
                let active_id = self
                    .sessions
                    .active_display_id()
                    .await
                    .filter(|id| displays.iter().any(|d| &d.display_id == id))
                    .or_else(|| displays.iter().find(|d| d.primary).map(|d| d.display_id.clone()))
                    .unwrap_or_else(|| displays[0].display_id.clone());
                let Ok((stitched, layout)) =
                    stitch_displays(&frames, &displays, &active_id, display_gen, max_edge_px)
                else {
                    return (None, ui_diff);
                };
                *self.last_stitch_layout.lock().await = Some(layout.clone());
                let active_disp = displays.iter().find(|d| d.display_id == active_id);
                let (ls, sf) = active_disp
                    .map(|d| (d.logical_size, d.scale_factor))
                    .unwrap_or(([stitched.width, stitched.height], 1.0));
                let cursor_xy = ui
                    .as_ref()
                    .and_then(|u| u.cursor_logical_xy)
                    .filter(|xy| active_disp.is_some_and(|d| cursor_local(d, *xy).is_some()));
                (stitched, Some(layout), None, ls, sf, cursor_xy)
            } else {
                let Ok(frame) = self.backend.capture_frame(display_id).await else {
                    return (None, ui_diff);
                };
                if display_id.is_some_and(|requested| requested != frame.display_id) {
                    return (None, ui_diff);
                }
                let display = matching_display(&frame, &displays);
                let (ls, sf) = display
                    .map(|d| (d.logical_size, d.scale_factor))
                    .unwrap_or(([frame.width, frame.height], 1.0));
                let geo = display.map(|d| geometry(&frame, d, [frame.width, frame.height]));
                let native_cursor = geo.as_ref().and_then(|g| {
                    self.backend
                        .frame_cursor_pixel(&frame)
                        .and_then(|xy| map_to_logical(g, xy, g.capture_size))
                });
                let cursor_xy = native_cursor.or_else(|| {
                    ui.as_ref()
                        .and_then(|u| u.cursor_logical_xy)
                        .filter(|xy| display.is_some_and(|d| cursor_local(d, *xy).is_some()))
                });
                (frame, None, geo, ls, sf, cursor_xy)
            };

        if let Some([cx, cy]) = cursor_xy {
            self.cursor_history.lock().await.push_for(
                &frame.display_id,
                CursorTick {
                    x: cx,
                    y: cy,
                    ts_us: frame.captured_at_us,
                },
            );
        }

        let mut ring = self.frame_ring.lock().await;
        let slot = ring.push(frame);
        let computed_diff = match last_sent_thumb {
            Some((id, prev, _)) if *id == slot.frame.display_id => {
                diff_ratio(prev, &slot.thumb_luma, 10)
            }
            _ => 1.0,
        };
        // When the cursor is separate metadata, movement alone need not change pixels.
        let cursor_changed = last_sent_thumb
            .as_ref()
            .is_some_and(|(_, _, previous)| *previous != cursor_xy);
        let display_gen_changed = *last_display_gen != display_gen;
        if computed_diff < diff_threshold
            && !cursor_changed
            && !display_gen_changed
            && last_sent_at.elapsed() < HEARTBEAT_IDLE_INTERVAL
        {
            return (None, ui_diff);
        }
        let Ok((pixel_size, payload)) = encode(&slot.frame, codec, max_edge_px) else {
            return (None, ui_diff);
        };
        let geometry = geo.map(|mut g| {
            g.encoded_size = pixel_size;
            g
        });
        *last_sent_thumb = Some((slot.frame.display_id.clone(), slot.thumb_luma, cursor_xy));
        *last_sent_at = Instant::now();
        *last_display_gen = display_gen;

        let frame_msg = match codec {
            VisualEncoding::Jpeg => Some(DataChannelServerMessage::FrameDelta(FrameDeltaEvent {
                frame_seq: slot.frame_seq,
                captured_at_us: slot.frame.captured_at_us,
                diff_ratio: computed_diff,
                logical_size,
                scale_factor,
                cursor_logical_xy: cursor_xy,
                active_app_id: ui.and_then(|u| u.active_app_id),
                geometry,
                display_gen: Some(display_gen),
                stitch_layout,
                jpeg_base64: payload,
            })),
            VisualEncoding::Rgba8 => Some(DataChannelServerMessage::RawVisualFrame(
                RawVisualFrameEvent {
                    frame_seq: slot.frame_seq,
                    captured_at_us: slot.frame.captured_at_us,
                    pixel_size,
                    rgba_base64: payload,
                    diff_ratio: computed_diff,
                    geometry,
                    cursor_logical_xy: cursor_xy,
                    display_gen: Some(display_gen),
                    stitch_layout,
                },
            )),
            VisualEncoding::H264 => None,
        };
        (frame_msg, ui_diff)
    }

    async fn build_frame_bundle(
        &self,
        history_offset_ms: u32,
        max_edge_px: u32,
        display_id: Option<&str>,
    ) -> anyhow::Result<CaptureFrameBundleResponse> {
        let frame = self.backend.capture_frame(display_id).await?;
        anyhow::ensure!(
            !display_id.is_some_and(|requested| requested != frame.display_id),
            "wrong display for frame bundle"
        );
        let displays = self.backend.list_displays().await.unwrap_or_default();
        let ui = self.backend.inspect_ui_tree(8).await.ok();
        let display = matching_display(&frame, &displays);
        let (logical_size, scale_factor) = display
            .map(|d| (d.logical_size, d.scale_factor))
            .unwrap_or(([frame.width, frame.height], 1.0));
        let global = display
            .and_then(|d| {
                self.backend.frame_cursor_pixel(&frame).and_then(|xy| {
                    let g = geometry(&frame, d, [frame.width, frame.height]);
                    map_to_logical(&g, xy, g.capture_size)
                })
            })
            .or_else(|| ui.and_then(|u| u.cursor_logical_xy));
        let cursor_xy = global.and_then(|xy| display.and_then(|d| cursor_local(d, xy)));
        let captured_display = frame.display_id.clone();

        let mut ring = self.frame_ring.lock().await;
        ring.push(frame);
        let current = ring
            .latest()
            .ok_or_else(|| anyhow::anyhow!("missing current frame"))?;
        let current_jpeg_base64 = encode_jpeg_base64(&current.frame, max_edge_px, 78)?;
        let history = ring.get_by_history_offset_ms(history_offset_ms);
        let history_frame_seq = history.map(|h| h.frame_seq);
        let history_jpeg_base64 =
            history.and_then(|h| encode_jpeg_base64(&h.frame, max_edge_px, 72).ok());
        let cursor_crop_224_base64 = cursor_xy
            .and_then(|xy| crop_cursor_224_jpeg_base64(&current.frame, xy, logical_size).ok());
        let current_frame_seq = current.frame_seq;
        drop(ring);

        let cursor_history = self
            .cursor_history
            .lock()
            .await
            .snapshot_for(&captured_display);
        Ok(CaptureFrameBundleResponse {
            current_frame_seq,
            current_jpeg_base64,
            history_frame_seq,
            history_jpeg_base64,
            cursor_crop_224_base64,
            cursor_history,
            logical_size,
            scale_factor,
        })
    }
}
