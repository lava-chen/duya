//! Read only the portal-selected PipeWire node. Native capture negotiates
//! mapped CPU buffers and emits tightly packed RGBA with optional frame-local cursor.
//! GStreamer is a deliberately selected fallback without cursor metadata.

use std::collections::VecDeque;
use std::io::Read;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{SystemTime, UNIX_EPOCH};

use tracing::{debug, warn};

use crate::backend::RawFrame;

const MAX_DIMENSION: u32 = 8192;
const MAX_FRAME_BYTES: usize = 64 << 20;
const CURSOR_HISTORY: usize = 16;

#[derive(Clone, Copy)]
pub enum CaptureBackend {
    Native,
    GStreamer,
}

impl CaptureBackend {
    pub fn configured() -> anyhow::Result<Self> {
        match std::env::var("DUYA_LIVE_LINUX_CAPTURE").as_deref() {
            Ok("gstreamer") => Ok(Self::GStreamer),
            Ok("native") | Err(std::env::VarError::NotPresent)
                if cfg!(feature = "native-pipewire") =>
            {
                Ok(Self::Native)
            }
            Ok("native") | Err(std::env::VarError::NotPresent) => {
                anyhow::bail!(
                    "native PipeWire is not built; build with --features native-pipewire or explicitly select DUYA_LIVE_LINUX_CAPTURE=gstreamer"
                )
            }
            _ => anyhow::bail!("DUYA_LIVE_LINUX_CAPTURE must be native or gstreamer"),
        }
    }

    pub fn requests_cursor_metadata(self) -> bool {
        matches!(self, Self::Native)
    }
}

struct CaptureSlot {
    display_id: String,
    latest: Option<RawFrame>,
    cursor: VecDeque<(u64, [f64; 2])>,
    ended: bool,
    last_at_us: u64,
}

impl CaptureSlot {
    fn new(display_id: String) -> Self {
        Self {
            display_id,
            latest: None,
            cursor: VecDeque::new(),
            ended: false,
            last_at_us: 0,
        }
    }

    fn accept(&mut self, width: u32, height: u32, rgba: Vec<u8>, cursor: Option<[f64; 2]>) {
        if self.ended {
            return;
        }
        let clock = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64;
        let captured_at_us = clock.max(self.last_at_us.saturating_add(1));
        self.last_at_us = captured_at_us;
        if let Some([x, y]) = cursor
            && x >= 0.0
            && y >= 0.0
            && x < f64::from(width)
            && y < f64::from(height)
        {
            if self.cursor.len() >= CURSOR_HISTORY {
                self.cursor.pop_front();
            }
            self.cursor.push_back((captured_at_us, [x, y]));
        }
        self.latest = Some(RawFrame {
            width,
            height,
            rgba,
            captured_at_us,
            display_id: self.display_id.clone(),
        });
    }

    fn end(&mut self) {
        self.ended = true;
        self.latest = None;
        self.cursor.clear();
    }

    fn cursor_for(&self, frame: &RawFrame) -> Option<[f64; 2]> {
        if self.ended || self.display_id != frame.display_id {
            return None;
        }
        self.cursor
            .iter()
            .find_map(|(stamp, position)| (*stamp == frame.captured_at_us).then_some(*position))
    }
}

pub struct PipeWireCapture {
    latest: Arc<Mutex<CaptureSlot>>,
    stop: Arc<AtomicBool>,
    child: Option<Child>,
    worker: Option<JoinHandle<()>>,
}

impl PipeWireCapture {
    pub fn start(
        backend: CaptureBackend,
        pipewire_fd: OwnedFd,
        node_id: u32,
        width: u32,
        height: u32,
        display_id: String,
    ) -> anyhow::Result<Self> {
        let latest = Arc::new(Mutex::new(CaptureSlot::new(display_id)));
        let stop = Arc::new(AtomicBool::new(false));
        match backend {
            CaptureBackend::Native => Self::start_native(pipewire_fd, node_id, latest, stop),
            CaptureBackend::GStreamer => {
                Self::start_gstreamer(pipewire_fd, node_id, width, height, latest, stop)
            }
        }
    }

    fn start_gstreamer(
        pipewire_fd: OwnedFd,
        node_id: u32,
        width: u32,
        height: u32,
        latest: Arc<Mutex<CaptureSlot>>,
        stop: Arc<AtomicBool>,
    ) -> anyhow::Result<Self> {
        let frame_bytes = rgba_bytes(width, height)
            .ok_or_else(|| anyhow::anyhow!("unsupported GStreamer capture size"))?;
        let raw_fd = pipewire_fd.as_raw_fd();
        let mut command = Command::new("gst-launch-1.0");
        command
            .args([
                "-q",
                "pipewiresrc",
                &format!("fd={raw_fd}"),
                &format!("path={node_id}"),
                "keepalive-time=1000",
                "!",
                "videoconvert",
                "!",
                &format!("video/x-raw,format=RGBA,width={width},height={height}"),
                "!",
                "fdsink",
                "fd=1",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // Retain only the portal FD in the intentionally launched fallback process.
        unsafe {
            command.pre_exec(move || {
                let flags = libc::fcntl(raw_fd, libc::F_GETFD);
                if flags < 0 || libc::fcntl(raw_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = command.spawn().map_err(|e| {
            anyhow::anyhow!("failed to start explicitly selected GStreamer capture: {e}")
        })?;
        drop(pipewire_fd);
        let Some(mut stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("missing GStreamer capture pipe");
        };
        let slot = Arc::clone(&latest);
        let worker_stop = Arc::clone(&stop);
        let result = std::thread::Builder::new()
            .name("duya-pw-gstreamer".into())
            .spawn(move || {
                let mut buf = vec![0; frame_bytes];
                while !worker_stop.load(Ordering::Acquire) {
                    if stdout.read_exact(&mut buf).is_err() {
                        if !worker_stop.load(Ordering::Acquire) {
                            warn!("GStreamer capture stream ended");
                        }
                        break;
                    }
                    let mut slot = slot.lock().unwrap();
                    slot.accept(width, height, buf.clone(), None);
                }
                slot.lock().unwrap().end();
            });
        let worker = match result {
            Ok(worker) => worker,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err.into());
            }
        };
        Ok(Self {
            latest,
            stop,
            child: Some(child),
            worker: Some(worker),
        })
    }

    #[cfg(not(feature = "native-pipewire"))]
    fn start_native(
        _: OwnedFd,
        _: u32,
        _: Arc<Mutex<CaptureSlot>>,
        _: Arc<AtomicBool>,
    ) -> anyhow::Result<Self> {
        anyhow::bail!("native PipeWire is not built")
    }

    #[cfg(feature = "native-pipewire")]
    fn start_native(
        pipewire_fd: OwnedFd,
        node_id: u32,
        latest: Arc<Mutex<CaptureSlot>>,
        stop: Arc<AtomicBool>,
    ) -> anyhow::Result<Self> {
        let worker_slot = Arc::clone(&latest);
        let worker_stop = Arc::clone(&stop);
        let worker = std::thread::Builder::new()
            .name("duya-pw-native".into())
            .spawn(move || {
                native::run(pipewire_fd, node_id, &worker_slot, &worker_stop);
                worker_slot.lock().unwrap().end();
            })?;
        Ok(Self {
            latest,
            stop,
            child: None,
            worker: Some(worker),
        })
    }

    pub fn cursor_for(&self, frame: &RawFrame) -> Option<[f64; 2]> {
        self.latest.try_lock().ok()?.cursor_for(frame)
    }

    pub fn frame_size(&self) -> Option<[u32; 2]> {
        self.latest
            .try_lock()
            .ok()?
            .latest
            .as_ref()
            .map(|frame| [frame.width, frame.height])
    }

    pub async fn next_or_latest_frame(&self, timeout_ms: u64) -> anyhow::Result<RawFrame> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        loop {
            {
                let slot = self.latest.lock().unwrap();
                if slot.ended {
                    anyhow::bail!("PipeWire ScreenCast stream ended");
                }
                if let Some(frame) = slot.latest.as_ref() {
                    return Ok(frame.clone());
                }
            }
            if tokio::time::Instant::now() >= deadline {
                anyhow::bail!("timed out waiting for a PipeWire ScreenCast frame");
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    }
}

impl Drop for PipeWireCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.latest.lock().unwrap().end();
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        debug!("PipeWire capture stopped");
    }
}

fn rgba_bytes(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return None;
    }
    let bytes = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    (bytes <= MAX_FRAME_BYTES).then_some(bytes)
}

#[cfg(any(feature = "native-pipewire", test))]
fn copy_native_frame(
    src: &[u8],
    width: u32,
    height: u32,
    stride: u32,
    format: u32,
) -> Option<Vec<u8>> {
    let pixels = rgba_bytes(width, height)?;
    let row = width as usize * 4;
    let stride = stride as usize;
    if stride < row || format > 3 || src.len() > MAX_FRAME_BYTES {
        return None;
    }
    let end = (height as usize - 1)
        .checked_mul(stride)?
        .checked_add(row)?;
    if end > src.len() {
        return None;
    }
    let mut rgba = vec![0; pixels];
    for (y, dest) in rgba.chunks_exact_mut(row).enumerate() {
        let start = y * stride;
        dest.copy_from_slice(&src[start..start + row]);
        for rgb in dest.chunks_exact_mut(4) {
            if (format & 1) != 0 {
                rgb.swap(0, 2);
            }
            // Screen pixels must be opaque; unused/premultiplied alpha must not leak.
            rgb[3] = 255;
        }
    }
    Some(rgba)
}

#[cfg(feature = "native-pipewire")]
mod native {
    use super::*;
    use std::{
        cell::Cell,
        ffi::c_void,
        os::fd::IntoRawFd,
        panic::{AssertUnwindSafe, catch_unwind},
        time::{Duration, Instant},
    };

    struct Worker<'a> {
        slot: &'a Mutex<CaptureSlot>,
        stop: &'a AtomicBool,
        last_copy: Cell<Option<Instant>>,
    }

    unsafe extern "C" {
        fn duya_capture_pipewire(
            fd: i32,
            node_id: u32,
            user: *mut c_void,
            stop: extern "C" fn(*mut c_void) -> bool,
            frame: extern "C" fn(*mut c_void, *const u8, usize, u32, u32, u32, u32, i32, i32),
        ) -> i32;
    }

    extern "C" fn stop(user: *mut c_void) -> bool {
        // User pointer lives on the calling Rust thread until the C loop returns.
        let worker = unsafe { &*user.cast::<Worker>() };
        worker.stop.load(Ordering::Acquire)
    }

    extern "C" fn frame(
        user: *mut c_void,
        data: *const u8,
        size: usize,
        width: u32,
        height: u32,
        stride: u32,
        format: u32,
        cursor_x: i32,
        cursor_y: i32,
    ) {
        if data.is_null() || size > MAX_FRAME_BYTES {
            return;
        }
        let worker = unsafe { &*user.cast::<Worker>() };
        if worker.stop.load(Ordering::Acquire) {
            return;
        }
        // Bound copy bandwidth independently of the offered PipeWire cadence.
        // A dropped sample cannot update the pixels or the associated cursor.
        let now = Instant::now();
        if worker
            .last_copy
            .get()
            .is_some_and(|last| now.duration_since(last) < Duration::from_millis(50))
        {
            return;
        }
        worker.last_copy.set(Some(now));
        // C validates actual mapped plane length/offset. Copy before recycling the buffer.
        let result = catch_unwind(AssertUnwindSafe(|| {
            let src = unsafe { std::slice::from_raw_parts(data, size) };
            if let Some(rgba) = copy_native_frame(src, width, height, stride, format)
                && let Ok(mut slot) = worker.slot.lock()
            {
                slot.accept(
                    width,
                    height,
                    rgba,
                    Some([f64::from(cursor_x), f64::from(cursor_y)]),
                );
            }
        }));
        if result.is_err() {
            worker.stop.store(true, Ordering::Release);
        }
    }

    pub(super) fn run(
        fd: OwnedFd,
        node_id: u32,
        slot: &Mutex<CaptureSlot>,
        stop_signal: &AtomicBool,
    ) {
        let mut worker = Worker {
            slot,
            stop: stop_signal,
            last_copy: Cell::new(None),
        };
        let result = unsafe {
            duya_capture_pipewire(
                fd.into_raw_fd(),
                node_id,
                (&mut worker as *mut Worker).cast(),
                stop,
                frame,
            )
        };
        if result < 0 && !stop_signal.load(Ordering::Acquire) {
            warn!(result, "native PipeWire capture stream ended");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_padded_bgr_rows_and_rejects_short_oversized_or_unknown_buffers() {
        let frame = [1, 2, 3, 0, 90, 91, 92, 93, 5, 6, 7, 0];
        assert_eq!(
            copy_native_frame(&frame, 1, 2, 8, 3).unwrap(),
            [3, 2, 1, 255, 7, 6, 5, 255]
        );
        assert!(copy_native_frame(&frame[..11], 1, 2, 8, 3).is_none());
        assert!(copy_native_frame(&frame, 1, 2, 3, 0).is_none());
        assert!(copy_native_frame(&frame, 8192, 8192, 32768, 0).is_none());
        assert!(copy_native_frame(&frame, 1, 2, 8, 4).is_none());
    }

    #[test]
    fn cursor_is_bound_to_the_exact_frame_and_never_invented() {
        let mut slot = CaptureSlot::new("display".into());
        slot.accept(2, 2, vec![0; 16], Some([1.0, 0.0]));
        let with = slot.latest.clone().unwrap();
        slot.accept(2, 2, vec![0; 16], None);
        let without = slot.latest.clone().unwrap();
        assert_eq!(slot.cursor_for(&with), Some([1.0, 0.0]));
        assert_eq!(slot.cursor_for(&without), None);
        slot.accept(2, 2, vec![0; 16], Some([2.0, 0.0]));
        assert_eq!(slot.cursor_for(slot.latest.as_ref().unwrap()), None);
        assert_eq!(
            slot.cursor_for(&RawFrame {
                display_id: "other".into(),
                ..with.clone()
            }),
            None
        );
        slot.end();
        assert_eq!(slot.cursor_for(&with), None);
        assert!(slot.latest.is_none());
    }
}
