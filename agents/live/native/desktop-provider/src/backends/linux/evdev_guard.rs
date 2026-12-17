//! Physical hardware preemption monitor via `/dev/input/event*` (`evdev`).
//!
//! Filters known virtual devices. No readable device means input is unavailable.

use std::os::fd::AsRawFd;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use evdev::{Device, EventSummary, KeyCode, RelativeAxisCode};
use tracing::{info, warn};

use crate::backend::GuardState;
use crate::protocol::PreemptionReason;

const MOUSE_PREEMPT_PX: f64 = 6.0;
const DOUBLE_ESC_WINDOW_MS: u128 = 1000;

fn is_virtual_device_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("uinput")
        || lower.contains("libei")
        || lower.contains("ei ")
        || lower.contains("mutter")
        || lower.contains("portal")
        || lower.contains("virtual")
        || lower.contains("ydotool")
}

pub fn spawn_evdev_guard(guard: Arc<GuardState>, available_flag: Arc<AtomicBool>) {
    std::thread::Builder::new()
        .name("duya-evdev-guard".into())
        .spawn(move || {
            let mut devices: Vec<Device> = Vec::new();
            let mut has_stop_key = false;
            let mut has_pointer = false;
            let mut saw_permission_denied = false;

            if let Ok(entries) = std::fs::read_dir("/dev/input") {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if !fname.starts_with("event") {
                        continue;
                    }
                    match Device::open(&path) {
                        Ok(dev) => {
                            let name = dev.name().unwrap_or("");
                            if is_virtual_device_name(name) {
                                continue;
                            }
                            let has_mouse = dev
                                .supported_relative_axes()
                                .is_some_and(|axes| axes.contains(RelativeAxisCode::REL_X));
                            let has_esc = dev
                                .supported_keys()
                                .is_some_and(|keys| keys.contains(KeyCode::KEY_ESC));
                            if (has_mouse || has_esc) && dev.set_nonblocking(true).is_ok() {
                                has_stop_key |= has_esc;
                                has_pointer |= has_mouse;
                                devices.push(dev);
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                            saw_permission_denied = true;
                        }
                        Err(_) => {}
                    }
                }
            }

            if !has_stop_key || !has_pointer {
                available_flag.store(false, Ordering::SeqCst);
                if saw_permission_denied {
                    warn!("Physical input devices are not readable; automated desktop input is disabled.");
                } else {
                    warn!("Both physical pointer and Escape key monitoring are required; automated desktop input is disabled.");
                }
                return;
            }

            available_flag.store(true, Ordering::SeqCst);
            info!(device_count = devices.len(), "physical evdev preemption guard active");

            let mut detector = TakeoverDetector::default();

            loop {
                let mut pollfds: Vec<libc::pollfd> = devices
                    .iter()
                    .map(|d| libc::pollfd {
                        fd: d.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    })
                    .collect();

                let ret = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, 250) };
                if ret < 0 {
                    if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    disable_monitor(&guard, &available_flag);
                    return;
                }

                if pollfds.iter().any(|pfd| {
                    pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0
                }) {
                    // A hot-unplug may remove the user's stop device. Do not guess which one
                    // still works or continue the active lease after losing that guarantee.
                    disable_monitor(&guard, &available_flag);
                    return;
                }

                for (idx, pfd) in pollfds.iter().enumerate() {
                    if pfd.revents & libc::POLLIN == 0 {
                        continue;
                    }
                    let events = match devices[idx].fetch_events() {
                        Ok(events) => events,
                        Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted) => continue,
                        Err(_) => {
                            disable_monitor(&guard, &available_flag);
                            return;
                        }
                    };
                    for ev in events {
                        detector.feed(&guard, ev.destructure(), Instant::now());
                    }
                }
            }
        })
        .ok();
}

fn disable_monitor(guard: &GuardState, available: &AtomicBool) {
    available.store(false, Ordering::SeqCst);
    guard.trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
    warn!("Physical input monitor disconnected; desktop input is disabled until restart.");
}

#[derive(Default)]
struct TakeoverDetector {
    dx: f64,
    dy: f64,
    last_esc: Option<Instant>,
    generation: u64,
}

impl TakeoverDetector {
    fn feed(&mut self, guard: &GuardState, event: EventSummary, now: Instant) {
        if self.generation != guard.current_gen() {
            self.generation = guard.current_gen();
            self.dx = 0.;
            self.dy = 0.;
            self.last_esc = None;
        }
        let reason = match event {
            EventSummary::Key(_, KeyCode::KEY_ESC, 1) => {
                if self.last_esc.is_some_and(|prev| {
                    now.duration_since(prev).as_millis() <= DOUBLE_ESC_WINDOW_MS
                }) {
                    self.last_esc = None;
                    PreemptionReason::DoubleEsc
                } else {
                    self.last_esc = Some(now);
                    return;
                }
            }
            _ if !guard.monitors_takeover() => return,
            EventSummary::Key(_, key, 1 | 2) if key != KeyCode::KEY_ESC => {
                if (KeyCode::BTN_LEFT.code()..=KeyCode::BTN_TASK.code()).contains(&key.code()) {
                    PreemptionReason::PointerInput
                } else {
                    PreemptionReason::KeyboardInput
                }
            }
            EventSummary::RelativeAxis(_, axis, value) if value != 0 => {
                match axis {
                    RelativeAxisCode::REL_X => self.dx += f64::from(value),
                    RelativeAxisCode::REL_Y => self.dy += f64::from(value),
                    _ => {
                        guard.trigger_preempt_with_reason(PreemptionReason::PointerInput);
                        return;
                    }
                }
                if self.dx.hypot(self.dy) <= MOUSE_PREEMPT_PX {
                    return;
                }
                PreemptionReason::MouseMove
            }
            _ => return,
        };
        guard.trigger_preempt_with_reason(reason);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use evdev::{EventType, InputEvent};
    use std::time::Duration;

    #[test]
    fn physical_detector_stops_on_keys_button_motion_wheel_and_double_escape() {
        let g = GuardState::new();
        let mut d = TakeoverDetector::default();
        let t = Instant::now();
        let key = |code: KeyCode, value| {
            InputEvent::new(EventType::KEY.0, code.code(), value).destructure()
        };
        let rel = |axis: RelativeAxisCode, value| {
            InputEvent::new(EventType::RELATIVE.0, axis.0, value).destructure()
        };
        let mut rx = g.subscribe_preempt();
        d.feed(&g, key(KeyCode::KEY_A, 1), t);
        assert!(rx.try_recv().is_err()); // Read-only sessions have no input lane.
        for (event, expected) in [
            (key(KeyCode::KEY_A, 1), PreemptionReason::KeyboardInput),
            (key(KeyCode::BTN_LEFT, 1), PreemptionReason::PointerInput),
            (
                rel(RelativeAxisCode::REL_WHEEL, -1),
                PreemptionReason::PointerInput,
            ),
            (rel(RelativeAxisCode::REL_Y, 7), PreemptionReason::MouseMove),
        ] {
            g.arm_takeover(g.current_gen());
            d.feed(&g, event, t);
            assert_eq!(rx.try_recv().unwrap().reason, expected);
            assert!(!g.monitors_takeover());
        }
        d.feed(&g, key(KeyCode::KEY_ESC, 1), t);
        d.feed(&g, key(KeyCode::KEY_ESC, 2), t);
        assert!(rx.try_recv().is_err());
        d.feed(&g, key(KeyCode::KEY_ESC, 1), t + Duration::from_millis(500));
        assert_eq!(rx.try_recv().unwrap().reason, PreemptionReason::DoubleEsc);
        let available = AtomicBool::new(true);
        disable_monitor(&g, &available);
        assert!(!available.load(Ordering::SeqCst));
        assert_eq!(
            rx.try_recv().unwrap().reason,
            PreemptionReason::SessionRevoked
        );
    }
}
