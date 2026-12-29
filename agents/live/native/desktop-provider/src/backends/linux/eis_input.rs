//! Pure-Rust libei (`reis 0.7`) input emitter over XDG Portal `ConnectToEIS`.
//!
//! Runs `EiConvertEventStream` on a dedicated current-thread tokio runtime
//! (since `reis::EiConvertEventStream` is `!Send`) and dispatches input ops
//! cleanly over an async command channel.
//!
//! GNOME 51 Rules:
//! - Waits for `DeviceResumed` before emitting any input.
//! - `release_all_inputs()` releases ONLY pressed buttons/keys and NEVER moves
//!   the cursor to `(0, 0)` (which would trigger the GNOME Activities hot corner).

use std::collections::HashSet;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use reis::ei;
use reis::event::{DeviceCapability, EiEvent};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, warn};

use crate::backend::{GuardState, InputOp, InputPermit, MouseButton};
use crate::motion::{MotionStep, plan_pointer_trajectory, segment_text_for_safe_typing};
use crate::protocol::{InputBackendKind, PointerMotionProfile};

const BTN_LEFT: u32 = 0x110;
const BTN_RIGHT: u32 = 0x111;
const BTN_MIDDLE: u32 = 0x112;

enum EisCommand {
    Emit(InputOp, InputPermit, oneshot::Sender<anyhow::Result<()>>),
    ReleaseAll(oneshot::Sender<anyhow::Result<()>>),
}

struct EisWorkerState {
    context: ei::Context,
    pointer_device: Option<reis::event::Device>,
    relative_pointer_device: Option<reis::event::Device>,
    keyboard_device: Option<reis::event::Device>,
    text_device: Option<reis::event::Device>,
    resumed: bool,
    last_serial: u32,
    sequence: u32,
    // reis buffers until flush(). A cancelled partial batch must be discarded
    // with its connection, never flushed by the next action or cleanup call.
    dirty_batch: bool,
    pressed_buttons: HashSet<u32>,
    pressed_keys: HashSet<u32>,
}

pub struct EisInputEmitter {
    cmd_tx: mpsc::Sender<EisCommand>,
}

impl EisInputEmitter {
    pub async fn connect(eis_fd: OwnedFd, guard: Arc<GuardState>) -> anyhow::Result<Self> {
        let stream = UnixStream::from(eis_fd);
        stream.set_nonblocking(true)?;

        let (init_tx, init_rx) = oneshot::channel::<anyhow::Result<()>>();
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<EisCommand>(1);
        let guard_worker = Arc::clone(&guard);

        std::thread::Builder::new()
            .name("duya-eis-input".into())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_current_thread()
                    .enable_io()
                    .enable_time()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        let _ = init_tx.send(Err(anyhow::anyhow!("create EIS runtime: {e}")));
                        return;
                    }
                };

                rt.block_on(async move {
                    let context = match ei::Context::new(stream) {
                        Ok(c) => c,
                        Err(e) => {
                            let _ = init_tx.send(Err(anyhow::anyhow!("create ei::Context: {e}")));
                            return;
                        }
                    };
                    let (_connection, mut events) = match context
                        .handshake_tokio("duya-live-desktopd", ei::handshake::ContextType::Sender)
                        .await
                    {
                        Ok(pair) => pair,
                        Err(e) => {
                            let _ = init_tx.send(Err(anyhow::anyhow!("EIS handshake failed: {e:?}")));
                            return;
                        }
                    };

                    let mut st = EisWorkerState {
                        context,
                        pointer_device: None,
                        relative_pointer_device: None,
                        keyboard_device: None,
                        text_device: None,
                        resumed: false,
                        last_serial: 0,
                        sequence: 1,
                        dirty_batch: false,
                        pressed_buttons: HashSet::new(),
                        pressed_keys: HashSet::new(),
                    };

                    // Pump initial seat/device negotiation up to 1.5s before marking ready.
                    let ready_deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(1500);
                    while !st.resumed || st.pointer_device.is_none() {
                        let wait = tokio::time::timeout_at(ready_deadline, events.next()).await;
                        match wait {
                            Ok(Some(Ok(ev))) => {
                                if !handle_ei_event(&mut st, ev) {
                                    break;
                                }
                            }
                            Ok(Some(Err(e))) => {
                                debug!(error = ?e, "EIS stream error during startup");
                                break;
                            }
                            Ok(None) | Err(_) => break,
                        }
                    }

                    if !st.resumed || st.pointer_device.is_none() {
                        let _ = init_tx.send(Err(anyhow::anyhow!("EIS input handshake incomplete")));
                        return;
                    }
                    let mut stops = guard_worker.subscribe_preempt();
                    if init_tx.send(Ok(())).is_err() { return; }

                    loop {
                        tokio::select! {
                            biased;
                            _ = stops.recv() => {
                                if release_held(&mut st).is_err() { break; }
                            }
                            ev_opt = events.next() => {
                                match ev_opt {
                                    Some(Ok(ev)) => {
                                        if !handle_ei_event(&mut st, ev) {
                                            break;
                                        }
                                    }
                                    Some(Err(e)) => {
                                        warn!(error = ?e, "EIS event stream error");
                                        break;
                                    }
                                    None => break,
                                }
                            }
                            cmd_opt = cmd_rx.recv() => {
                                match cmd_opt {
                                    Some(EisCommand::Emit(op, permit, reply)) => {
                                        let res = dispatch_pending(op, &permit, &reply, |op| execute_input_op(&mut st, &permit, op));
                                        let failed = res.is_err();
                                        let _ = reply.send(res);
                                        if st.dirty_batch || (failed && release_held(&mut st).is_err()) { break; }
                                    }
                                    Some(EisCommand::ReleaseAll(reply)) => {
                                        let res = release_held(&mut st);
                                        let _ = reply.send(res);
                                    }
                                    None => break,
                                }
                            }
                        }
                    }
                    if !st.dirty_batch && let Err(error) = release_held(&mut st) {
                        warn!(%error, "EIS shutdown release unconfirmed");
                    }
                    guard_worker.trigger_preempt_with_reason(crate::protocol::PreemptionReason::SessionRevoked);
                });
            })?;

        init_rx
            .await
            .map_err(|_| anyhow::anyhow!("EIS input worker exited during init"))??;

        Ok(Self { cmd_tx })
    }

    pub async fn emit(&self, op: InputOp, permit: InputPermit) -> anyhow::Result<()> {
        permit.check()?;
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .try_send(EisCommand::Emit(op, permit, tx))
            .map_err(|_| anyhow::anyhow!("EIS input worker closed or busy"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("EIS input worker dropped reply"))?
    }

    /// Never turn a lost acknowledgement into proof of a successful release.
    pub async fn release_all_inputs(&self) -> anyhow::Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(EisCommand::ReleaseAll(tx))
            .await
            .map_err(|_| anyhow::anyhow!("EIS input worker closed during release"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("EIS release acknowledgement lost"))?
    }
}

fn dispatch_pending(
    op: InputOp,
    permit: &InputPermit,
    reply: &oneshot::Sender<anyhow::Result<()>>,
    post: impl FnOnce(InputOp) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    // Dropping the async caller is cancellation even if the command is queued.
    if reply.is_closed() {
        anyhow::bail!("EIS caller gone");
    }
    permit.check()?;
    post(op)
}

fn handle_ei_event(st: &mut EisWorkerState, ev: EiEvent) -> bool {
    match ev {
        EiEvent::SeatAdded(seat_ev) => {
            seat_ev.seat.bind_capabilities(
                DeviceCapability::PointerAbsolute
                    | DeviceCapability::Pointer
                    | DeviceCapability::Button
                    | DeviceCapability::Scroll
                    | DeviceCapability::Keyboard
                    | DeviceCapability::Text,
            );
            let _ = st.context.flush();
        }
        EiEvent::DeviceAdded(dev_ev) => {
            let dev = dev_ev.device;
            if dev.has_capability(DeviceCapability::Pointer) {
                st.relative_pointer_device = Some(dev.clone());
            }
            if dev.has_capability(DeviceCapability::PointerAbsolute)
                || dev.has_capability(DeviceCapability::Pointer)
                || dev.has_capability(DeviceCapability::Button)
            {
                st.pointer_device = Some(dev.clone());
            }
            if dev.has_capability(DeviceCapability::Keyboard) {
                st.keyboard_device = Some(dev.clone());
            }
            if dev.has_capability(DeviceCapability::Text) {
                st.text_device = Some(dev);
            }
        }
        EiEvent::DeviceResumed(resumed_ev) => {
            st.last_serial = resumed_ev.serial;
            st.resumed = true;
        }
        EiEvent::DevicePaused(_) => {
            st.resumed = false;
        }
        EiEvent::Disconnected(_) => {
            st.resumed = false;
            return false;
        }
        _ => {}
    }
    true
}

fn execute_input_op(
    st: &mut EisWorkerState,
    permit: &InputPermit,
    op: InputOp,
) -> anyhow::Result<()> {
    if !st.resumed {
        anyhow::bail!("EIS device is paused or not resumed yet");
    }
    permit.check()?;

    let now_us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64;

    match op {
        InputOp::MoveMouse { x, y, .. } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let ptr = dev
                .interface::<ei::PointerAbsolute>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer_absolute"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            ptr.motion_absolute(x as f32, y as f32);
            dev.device().frame(serial, now_us);
            dev.device().stop_emulating(serial);
        }
        InputOp::MoveMouseRelative { dx, dy } => {
            let dev = st
                .relative_pointer_device
                .clone()
                .or_else(|| st.pointer_device.clone())
                .ok_or_else(|| anyhow::anyhow!("no EIS relative pointer device"))?;
            let ptr = dev
                .interface::<ei::Pointer>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            ptr.motion_relative(dx, dy);
            dev.device().frame(serial, now_us);
            dev.device().stop_emulating(serial);
        }
        InputOp::MouseDown { x, y, button } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let btn = dev
                .interface::<ei::Button>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_button"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            if let (Some(px), Some(py)) = (x, y) {
                let ptr = dev
                    .interface::<ei::PointerAbsolute>()
                    .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer_absolute"))?;
                ptr.motion_absolute(px as f32, py as f32);
                dev.device().frame(serial, now_us);
            }
            let code = track_button_down(&mut st.pressed_buttons, button);
            btn.button(code, ei::button::ButtonState::Press);
            dev.device().frame(serial, now_us.saturating_add(5_000));
            dev.device().stop_emulating(serial);
        }
        InputOp::MouseUp { x, y, button } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let btn = dev
                .interface::<ei::Button>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_button"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            if let (Some(px), Some(py)) = (x, y) {
                let ptr = dev
                    .interface::<ei::PointerAbsolute>()
                    .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer_absolute"))?;
                ptr.motion_absolute(px as f32, py as f32);
                dev.device().frame(serial, now_us);
            }
            let code = track_button_up(&mut st.pressed_buttons, button);
            btn.button(code, ei::button::ButtonState::Released);
            dev.device().frame(serial, now_us.saturating_add(5_000));
            dev.device().stop_emulating(serial);
        }
        InputOp::KeyDown { key } => {
            let dev = st
                .keyboard_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS keyboard device"))?;
            let kb = dev
                .interface::<ei::Keyboard>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_keyboard"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            let code = track_key_down(&mut st.pressed_keys, &key)?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            kb.key(code, ei::keyboard::KeyState::Press);
            dev.device().frame(serial, now_us);
            dev.device().stop_emulating(serial);
        }
        InputOp::KeyUp { key } => {
            let dev = st
                .keyboard_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS keyboard device"))?;
            let kb = dev
                .interface::<ei::Keyboard>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_keyboard"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            let code = track_key_up(&mut st.pressed_keys, &key)?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            kb.key(code, ei::keyboard::KeyState::Released);
            dev.device().frame(serial, now_us);
            dev.device().stop_emulating(serial);
        }
        InputOp::Drag {
            from,
            to,
            button,
            motion,
        } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let ptr = dev
                .interface::<ei::PointerAbsolute>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer_absolute"))?;
            let btn = dev
                .interface::<ei::Button>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_button"))?;
            let rel_ptr = st
                .relative_pointer_device
                .as_ref()
                .and_then(|d| d.interface::<ei::Pointer>())
                .or_else(|| dev.interface::<ei::Pointer>());
            let use_relative = motion
                .as_ref()
                .is_some_and(|m| m.backend == InputBackendKind::RelativeHid)
                && rel_ptr.is_some();
            let steps = plan_drag_steps(from, to, motion.as_ref());

            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            ptr.motion_absolute(from[0] as f32, from[1] as f32);
            dev.device().frame(serial, now_us);

            let code = track_button_down(&mut st.pressed_buttons, button);
            btn.button(code, ei::button::ButtonState::Press);
            let mut ts = now_us.saturating_add(5_000);
            dev.device().frame(serial, ts);

            for step in steps {
                if permit.check().is_err() {
                    // Keep button tracked in `st.pressed_buttons` so `release_held()`
                    // can clean up if this connection ever flushes or recovers.
                    dev.device().stop_emulating(serial);
                    anyhow::bail!("preempted mid-drag");
                }
                if use_relative && let Some(ref rel) = rel_ptr {
                    rel.motion_relative(step.dx, step.dy);
                } else {
                    ptr.motion_absolute(step.x, step.y);
                }
                ts = ts.saturating_add(step.dt_us.max(1));
                dev.device().frame(serial, ts);
            }

            let _ = track_button_up(&mut st.pressed_buttons, button);
            btn.button(code, ei::button::ButtonState::Released);
            dev.device().frame(serial, ts.saturating_add(5_000));
            dev.device().stop_emulating(serial);
        }
        InputOp::Click {
            x,
            y,
            button,
            count,
        } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let ptr = dev
                .interface::<ei::PointerAbsolute>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_pointer_absolute"))?;
            let btn = dev
                .interface::<ei::Button>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_button"))?;
            let code = mouse_button_code(button);
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            ptr.motion_absolute(x as f32, y as f32);
            dev.device().frame(serial, now_us);
            for _ in 0..count.max(1) {
                if permit.check().is_err() {
                    dev.device().stop_emulating(serial);
                    anyhow::bail!("preempted mid-click");
                }
                btn.button(code, ei::button::ButtonState::Press);
                st.pressed_buttons.insert(code);
                dev.device().frame(serial, now_us + 5_000);
                btn.button(code, ei::button::ButtonState::Released);
                st.pressed_buttons.remove(&code);
                dev.device().frame(serial, now_us + 15_000);
            }
            dev.device().stop_emulating(serial);
        }
        InputOp::Scroll { dx, dy } => {
            let dev = st
                .pointer_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS pointer device"))?;
            let scroll = dev
                .interface::<ei::Scroll>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_scroll"))?;
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            scroll.scroll(dx as f32, dy as f32);
            dev.device().frame(serial, now_us);
            dev.device().stop_emulating(serial);
        }
        InputOp::TypeText { text } => {
            let chunks = segment_text_for_safe_typing(&text, true, 16);
            if let Some(dev) = st.text_device.clone()
                && let Some(ei_text) = dev.interface::<ei::Text>()
            {
                let seq = st.sequence;
                st.sequence += 1;
                let serial = st.last_serial;
                permit.check()?;
                st.dirty_batch = true;
                dev.device().start_emulating(seq, serial);
                let mut ts = now_us;
                for chunk in chunks {
                    if permit.check().is_err() {
                        dev.device().stop_emulating(serial);
                        anyhow::bail!("preempted mid-typing");
                    }
                    ei_text.utf8(&chunk);
                    dev.device().frame(serial, ts);
                    ts = ts.saturating_add(4_000);
                }
                dev.device().stop_emulating(serial);
            } else {
                let dev = st
                    .keyboard_device
                    .clone()
                    .ok_or_else(|| anyhow::anyhow!("no EIS text or keyboard device"))?;
                let kb = dev
                    .interface::<ei::Keyboard>()
                    .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_keyboard"))?;
                let seq = st.sequence;
                st.sequence += 1;
                let serial = st.last_serial;
                permit.check()?;
                st.dirty_batch = true;
                dev.device().start_emulating(seq, serial);
                let mut ts = now_us;
                for chunk in chunks {
                    if permit.check().is_err() {
                        dev.device().stop_emulating(serial);
                        anyhow::bail!("preempted mid-typing");
                    }
                    for ch in chunk.chars() {
                        if let Some((code, shift)) = ascii_to_evdev_keycode(ch) {
                            if permit.check().is_err() {
                                dev.device().stop_emulating(serial);
                                anyhow::bail!("preempted mid-typing");
                            }
                            if shift {
                                kb.key(42, ei::keyboard::KeyState::Press);
                                st.pressed_keys.insert(42);
                            }
                            kb.key(code, ei::keyboard::KeyState::Press);
                            st.pressed_keys.insert(code);
                            ts = ts.saturating_add(4_000);
                            dev.device().frame(serial, ts);
                            kb.key(code, ei::keyboard::KeyState::Released);
                            st.pressed_keys.remove(&code);
                            if shift {
                                kb.key(42, ei::keyboard::KeyState::Released);
                                st.pressed_keys.remove(&42);
                            }
                            ts = ts.saturating_add(4_000);
                            dev.device().frame(serial, ts);
                        }
                    }
                }
                dev.device().stop_emulating(serial);
            }
        }
        InputOp::KeyCombo { keys } => {
            let dev = st
                .keyboard_device
                .clone()
                .ok_or_else(|| anyhow::anyhow!("no EIS keyboard device"))?;
            let kb = dev
                .interface::<ei::Keyboard>()
                .ok_or_else(|| anyhow::anyhow!("EIS device lacks ei_keyboard"))?;
            let codes: Vec<u32> = keys.iter().filter_map(|k| key_name_to_evdev(k)).collect();
            if codes.is_empty() {
                anyhow::bail!("no recognized keycodes in key combo: {keys:?}");
            }
            let seq = st.sequence;
            st.sequence += 1;
            let serial = st.last_serial;
            permit.check()?;
            st.dirty_batch = true;
            dev.device().start_emulating(seq, serial);
            for &code in &codes {
                if permit.check().is_err() {
                    dev.device().stop_emulating(serial);
                    anyhow::bail!("preempted mid-combo");
                }
                kb.key(code, ei::keyboard::KeyState::Press);
                st.pressed_keys.insert(code);
            }
            dev.device().frame(serial, now_us + 5_000);
            for &code in codes.iter().rev() {
                kb.key(code, ei::keyboard::KeyState::Released);
                st.pressed_keys.remove(&code);
            }
            dev.device().frame(serial, now_us + 15_000);
            dev.device().stop_emulating(serial);
        }
        InputOp::FocusApp { .. } => {}
    }

    // Press/release pairs are submitted together. If interrupted before commit,
    // the worker must drop the unsent buffer, including any queued key downs.
    permit.check()?;
    st.context.flush()?;
    st.dirty_batch = false;
    Ok(())
}

fn mouse_button_code(button: MouseButton) -> u32 {
    match button {
        MouseButton::Left => BTN_LEFT,
        MouseButton::Right => BTN_RIGHT,
        MouseButton::Middle => BTN_MIDDLE,
    }
}

fn track_button_down(pressed: &mut HashSet<u32>, button: MouseButton) -> u32 {
    let code = mouse_button_code(button);
    pressed.insert(code);
    code
}

fn track_button_up(pressed: &mut HashSet<u32>, button: MouseButton) -> u32 {
    let code = mouse_button_code(button);
    pressed.remove(&code);
    code
}

fn track_key_down(pressed: &mut HashSet<u32>, key: &str) -> anyhow::Result<u32> {
    let code = key_name_to_evdev(key)
        .ok_or_else(|| anyhow::anyhow!("unrecognized key name for KeyDown: {key}"))?;
    pressed.insert(code);
    Ok(code)
}

fn track_key_up(pressed: &mut HashSet<u32>, key: &str) -> anyhow::Result<u32> {
    let code = key_name_to_evdev(key)
        .ok_or_else(|| anyhow::anyhow!("unrecognized key name for KeyUp: {key}"))?;
    pressed.remove(&code);
    Ok(code)
}

fn plan_drag_steps(
    from: [i32; 2],
    to: [i32; 2],
    motion: Option<&PointerMotionProfile>,
) -> Vec<MotionStep> {
    let default_profile;
    let profile = match motion {
        Some(p) => p,
        None => {
            default_profile = PointerMotionProfile::default();
            &default_profile
        }
    };
    plan_pointer_trajectory(
        [from[0] as f32, from[1] as f32],
        [to[0] as f32, to[1] as f32],
        profile,
    )
}

fn emit_releases(codes: &HashSet<u32>, mut release: impl FnMut(u32)) {
    for &code in codes {
        release(code);
    }
}

fn release_held(st: &mut EisWorkerState) -> anyhow::Result<()> {
    if st.pressed_buttons.is_empty() && st.pressed_keys.is_empty() {
        return Ok(());
    }
    let now_us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64;
    let serial = st.last_serial;

    if !st.pressed_buttons.is_empty()
        && let Some(dev) = st.pointer_device.clone()
        && let Some(btn) = dev.interface::<ei::Button>()
    {
        let seq = st.sequence;
        st.sequence += 1;
        dev.device().start_emulating(seq, serial);
        emit_releases(&st.pressed_buttons, |code| {
            btn.button(code, ei::button::ButtonState::Released)
        });
        dev.device().frame(serial, now_us);
        dev.device().stop_emulating(serial);
    }

    if !st.pressed_keys.is_empty()
        && let Some(dev) = st.keyboard_device.clone()
        && let Some(kb) = dev.interface::<ei::Keyboard>()
    {
        let seq = st.sequence;
        st.sequence += 1;
        dev.device().start_emulating(seq, serial);
        emit_releases(&st.pressed_keys, |code| {
            kb.key(code, ei::keyboard::KeyState::Released)
        });
        dev.device().frame(serial, now_us);
        dev.device().stop_emulating(serial);
    }

    st.context.flush()?;
    if !st.pressed_keys.is_empty()
        && st
            .keyboard_device
            .as_ref()
            .and_then(|d| d.interface::<ei::Keyboard>())
            .is_none()
        || !st.pressed_buttons.is_empty()
            && st
                .pointer_device
                .as_ref()
                .and_then(|d| d.interface::<ei::Button>())
                .is_none()
    {
        anyhow::bail!("held input has no available release device");
    }
    st.pressed_keys.clear();
    st.pressed_buttons.clear();
    Ok(())
}

fn key_name_to_evdev(name: &str) -> Option<u32> {
    match name.to_ascii_lowercase().as_str() {
        "esc" | "escape" => Some(1),
        "backspace" => Some(14),
        "tab" => Some(15),
        "enter" | "return" | "kp_enter" => Some(28),
        "ctrl" | "control" | "ctrl_l" | "lctrl" => Some(29),
        "shift" | "shift_l" | "lshift" => Some(42),
        "alt" | "alt_l" | "lalt" => Some(56),
        "space" => Some(57),
        "super" | "meta" | "super_l" => Some(125),
        "up" => Some(103),
        "left" => Some(105),
        "right" => Some(106),
        "down" => Some(108),
        s if s.len() == 1 => ascii_to_evdev_keycode(s.chars().next()?).map(|(c, _)| c),
        _ => None,
    }
}

fn ascii_to_evdev_keycode(ch: char) -> Option<(u32, bool)> {
    let pair = match ch {
        'a' => (30, false),
        'A' => (30, true),
        'b' => (48, false),
        'B' => (48, true),
        'c' => (46, false),
        'C' => (46, true),
        'd' => (32, false),
        'D' => (32, true),
        'e' => (18, false),
        'E' => (18, true),
        'f' => (33, false),
        'F' => (33, true),
        'g' => (34, false),
        'G' => (34, true),
        'h' => (35, false),
        'H' => (35, true),
        'i' => (23, false),
        'I' => (23, true),
        'j' => (36, false),
        'J' => (36, true),
        'k' => (37, false),
        'K' => (37, true),
        'l' => (38, false),
        'L' => (38, true),
        'm' => (50, false),
        'M' => (50, true),
        'n' => (49, false),
        'N' => (49, true),
        'o' => (24, false),
        'O' => (24, true),
        'p' => (25, false),
        'P' => (25, true),
        'q' => (16, false),
        'Q' => (16, true),
        'r' => (19, false),
        'R' => (19, true),
        's' => (31, false),
        'S' => (31, true),
        't' => (20, false),
        'T' => (20, true),
        'u' => (22, false),
        'U' => (22, true),
        'v' => (47, false),
        'V' => (47, true),
        'w' => (17, false),
        'W' => (17, true),
        'x' => (45, false),
        'X' => (45, true),
        'y' => (21, false),
        'Y' => (21, true),
        'z' => (44, false),
        'Z' => (44, true),
        '1' => (2, false),
        '!' => (2, true),
        '2' => (3, false),
        '@' => (3, true),
        '3' => (4, false),
        '#' => (4, true),
        '4' => (5, false),
        '$' => (5, true),
        '5' => (6, false),
        '%' => (6, true),
        '6' => (7, false),
        '^' => (7, true),
        '7' => (8, false),
        '&' => (8, true),
        '8' => (9, false),
        '*' => (9, true),
        '9' => (10, false),
        '(' => (10, true),
        '0' => (11, false),
        ')' => (11, true),
        '-' => (12, false),
        '_' => (12, true),
        '=' => (13, false),
        '+' => (13, true),
        ' ' => (57, false),
        '\n' => (28, false),
        '.' => (52, false),
        ',' => (51, false),
        '/' => (53, false),
        '?' => (53, true),
        ':' => (39, true),
        ';' => (39, false),
        _ => return None,
    };
    Some(pair)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_util::sync::CancellationToken;

    fn permit() -> InputPermit {
        InputPermit {
            guard: Arc::new(GuardState::new()),
            expected_gen: 0,
            expires_at_ms: u64::MAX,
            cancel: CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn worker_rejects_stale_motion_and_text_queued_before_takeover() {
        for op in [
            InputOp::MoveMouse {
                x: 10,
                y: 8,
                display_id: None,
            },
            InputOp::TypeText {
                text: "fixture".into(),
            },
        ] {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(1);
            let emitter = EisInputEmitter { cmd_tx };
            let ticket = permit();
            let sent = tokio::spawn({
                let original = ticket.clone();
                async move { emitter.emit(op, original).await }
            });
            let Some(EisCommand::Emit(op, original, reply)) = cmd_rx.recv().await else {
                panic!()
            };
            ticket.guard.trigger_preempt();
            let result = dispatch_pending(op, &original, &reply, |_| panic!("stale post"));
            assert!(result.is_err());
            reply.send(result).unwrap();
            assert!(sent.await.unwrap().is_err());
        }
    }

    #[test]
    fn cancelled_expired_and_abandoned_posts_never_reach_backend() {
        let op = InputOp::Scroll { dx: 0, dy: 5 };
        let (reply, recv) = oneshot::channel();
        let mut ticket = permit();
        ticket.cancel.cancel();
        assert!(
            dispatch_pending(op.clone(), &ticket, &reply, |_| panic!("cancelled post")).is_err()
        );
        ticket = permit();
        ticket.expires_at_ms = 1;
        assert!(dispatch_pending(op.clone(), &ticket, &reply, |_| panic!("expired post")).is_err());
        drop(recv);
        assert!(dispatch_pending(op, &permit(), &reply, |_| panic!("orphan post")).is_err());
    }

    #[test]
    fn release_only_owned_codes_and_never_move_pointer() {
        let mut posted = vec![];
        emit_releases(&HashSet::from([BTN_LEFT]), |code| {
            posted.push(("button_up", code))
        });
        emit_releases(&HashSet::from([42]), |code| posted.push(("key_up", code)));
        emit_releases(&HashSet::new(), |_| panic!("phantom release"));
        assert_eq!(posted, [("button_up", BTN_LEFT), ("key_up", 42)]);
    }

    #[test]
    fn held_button_and_key_tracking_cleans_up_properly() {
        let mut buttons = HashSet::new();
        assert_eq!(track_button_down(&mut buttons, MouseButton::Left), BTN_LEFT);
        assert_eq!(
            track_button_down(&mut buttons, MouseButton::Right),
            BTN_RIGHT
        );
        assert!(buttons.contains(&BTN_LEFT) && buttons.contains(&BTN_RIGHT));
        assert_eq!(track_button_up(&mut buttons, MouseButton::Left), BTN_LEFT);
        assert!(!buttons.contains(&BTN_LEFT));

        let mut released_btns = vec![];
        emit_releases(&buttons, |code| released_btns.push(code));
        assert_eq!(released_btns, vec![BTN_RIGHT]);

        let mut keys = HashSet::new();
        let ctrl = track_key_down(&mut keys, "ctrl").unwrap();
        let shift = track_key_down(&mut keys, "shift").unwrap();
        assert!(keys.contains(&ctrl) && keys.contains(&shift));
        assert!(track_key_down(&mut keys, "unknown_key_xyz").is_err());
        assert_eq!(track_key_up(&mut keys, "ctrl").unwrap(), ctrl);
        assert!(!keys.contains(&ctrl));

        let mut released_keys = vec![];
        emit_releases(&keys, |code| released_keys.push(code));
        assert_eq!(released_keys, vec![shift]);
    }

    #[test]
    fn drag_planning_uses_motion_profile_and_relative_deltas_sum_to_displacement() {
        let profile = PointerMotionProfile {
            backend: InputBackendKind::RelativeHid,
            duration_ms: 120,
            sample_hz: 120,
            ..Default::default()
        };
        let steps = plan_drag_steps([100, 150], [420, 310], Some(&profile));
        assert!(steps.len() >= 2);
        let sum_dx: f32 = steps.iter().map(|s| s.dx).sum();
        let sum_dy: f32 = steps.iter().map(|s| s.dy).sum();
        assert!((sum_dx - 320.0).abs() < 1e-2);
        assert!((sum_dy - 160.0).abs() < 1e-2);
        let last = steps.last().unwrap();
        assert_eq!(last.x, 420.0);
        assert_eq!(last.y, 310.0);
    }
}
