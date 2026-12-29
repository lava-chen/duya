//! Native Linux X11 `PlatformBackend` loaded dynamically via `libc::dlopen`.
//!
//! Zero extra Cargo crates or C development headers are required at build time:
//! `libX11.so.6`, `libXtst.so.6`, and optional `libXext.so.6`, `libXi.so.6`, and
//! `libXfixes.so.3` are resolved dynamically at runtime.

use std::collections::HashSet;
use std::ffi::{CString, c_char, c_int, c_long, c_short, c_uchar, c_uint, c_ulong, c_ushort, c_void};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use tracing::{debug, info, warn};

use crate::backend::{
    GuardState, InputOp, InputPermit, MouseButton, PlatformBackend, RawFrame, UiTreeSnapshot,
};
use crate::protocol::{
    CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, OverlayAnnotationOp, PlatformCapabilities,
    PointerCurveKind, PointerMotionProfile, PreemptionReason, VirtualCursorArgs,
};

const MOUSE_PREEMPT_PX: f64 = 6.0;
const DOUBLE_ESC_WINDOW_MS: u128 = 1000;
const SYNTHETIC_SUPPRESS_WINDOW_US: u64 = 80_000;
const MAX_SCROLL_TICKS: u32 = 20;

const Z_PIXMAP: c_int = 2;
const ALL_PLANES: c_ulong = !0;
const IPC_PRIVATE: c_int = 0;
const IPC_CREAT: c_int = 0o1000;
const IPC_RMID: c_int = 0;
const SHM_PERM_OWNER_RW: c_int = 0o600;
const CW_BACK_PIXEL: c_ulong = 1 << 1;
const CW_BORDER_PIXEL: c_ulong = 1 << 3;
const CW_OVERRIDE_REDIRECT: c_ulong = 1 << 9;
const INPUT_OUTPUT: c_uint = 1;
const SHAPE_SET: c_int = 0;
const SHAPE_INPUT: c_int = 2;
const UNSORTED: c_int = 0;
const MSB_FIRST: c_int = 1;

const GENERIC_EVENT: c_int = 35;
const XI_ALL_MASTER_DEVICES: c_int = 1;
const XI_RAW_KEY_PRESS: c_int = 13;
const XI_RAW_BUTTON_PRESS: c_int = 15;
const XI_RAW_MOTION: c_int = 17;

const XK_ESCAPE: XKeySym = 0xff1b;
const XK_SHIFT_L: XKeySym = 0xffe1;

type XDisplay = c_void;
type XWindow = c_ulong;
type XDrawable = c_ulong;
type XVisual = c_void;
type XColormap = c_ulong;
type XCursor = c_ulong;
type XKeySym = c_ulong;
type XKeyCode = c_uchar;
type XBool = c_int;
type XStatus = c_int;
type XTime = c_ulong;
type ShmSeg = c_ulong;

type XErrorHandler = Option<unsafe extern "C" fn(*mut XDisplay, *mut c_void) -> c_int>;

#[repr(C)]
struct XImageFuncs {
    create_image: Option<unsafe extern "C" fn() -> *mut XImage>,
    destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
    get_pixel: Option<unsafe extern "C" fn(*mut XImage, c_int, c_int) -> c_ulong>,
    put_pixel: Option<unsafe extern "C" fn(*mut XImage, c_int, c_int, c_ulong) -> c_int>,
    sub_image:
        Option<unsafe extern "C" fn(*mut XImage, c_int, c_int, c_uint, c_uint) -> *mut XImage>,
    add_pixel: Option<unsafe extern "C" fn(*mut XImage, c_long) -> c_int>,
}

#[repr(C)]
struct XImage {
    width: c_int,
    height: c_int,
    xoffset: c_int,
    format: c_int,
    data: *mut c_char,
    byte_order: c_int,
    bitmap_unit: c_int,
    bitmap_bit_order: c_int,
    bitmap_pad: c_int,
    depth: c_int,
    bytes_per_line: c_int,
    bits_per_pixel: c_int,
    red_mask: c_ulong,
    green_mask: c_ulong,
    blue_mask: c_ulong,
    obdata: *mut c_char,
    f: XImageFuncs,
}

#[repr(C)]
struct XShmSegmentInfo {
    shmseg: ShmSeg,
    shmid: c_int,
    shmaddr: *mut c_char,
    read_only: XBool,
}

#[repr(C)]
struct XSetWindowAttributes {
    background_pixmap: c_ulong,
    background_pixel: c_ulong,
    border_pixmap: c_ulong,
    border_pixel: c_ulong,
    bit_gravity: c_int,
    win_gravity: c_int,
    backing_store: c_int,
    backing_planes: c_ulong,
    backing_pixel: c_ulong,
    save_under: XBool,
    event_mask: c_long,
    do_not_propagate_mask: c_long,
    override_redirect: XBool,
    colormap: XColormap,
    cursor: XCursor,
}

#[repr(C)]
struct XRectangle {
    x: c_short,
    y: c_short,
    width: c_ushort,
    height: c_ushort,
}

#[repr(C)]
struct XIEventMask {
    deviceid: c_int,
    mask_len: c_int,
    mask: *mut c_uchar,
}

#[repr(C)]
struct XIValuatorState {
    mask_len: c_int,
    mask: *mut c_uchar,
    values: *mut f64,
}

#[repr(C)]
struct XIRawEvent {
    ev_type: c_int,
    serial: c_ulong,
    send_event: XBool,
    display: *mut XDisplay,
    extension: c_int,
    evtype: c_int,
    time: XTime,
    deviceid: c_int,
    sourceid: c_int,
    detail: c_int,
    flags: c_int,
    valuators: XIValuatorState,
    raw_values: *mut f64,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct XGenericEventCookie {
    ev_type: c_int,
    serial: c_ulong,
    send_event: XBool,
    display: *mut XDisplay,
    extension: c_int,
    evtype: c_int,
    cookie: c_uint,
    data: *mut c_void,
}

#[repr(C)]
union XEvent {
    ev_type: c_int,
    xcookie: XGenericEventCookie,
    pad: [c_long; 24],
}

unsafe fn load_symbol<T: Copy>(lib: *mut c_void, name: &str) -> Result<T> {
    let cname = CString::new(name)?;
    let ptr = unsafe { libc::dlsym(lib, cname.as_ptr()) };
    if ptr.is_null() {
        bail!("missing X11 symbol: {name}");
    }
    Ok(unsafe { std::mem::transmute_copy(&ptr) })
}

unsafe fn load_optional_symbol<T: Copy>(lib: *mut c_void, name: &str) -> Option<T> {
    if lib.is_null() {
        return None;
    }
    let cname = CString::new(name).ok()?;
    let ptr = unsafe { libc::dlsym(lib, cname.as_ptr()) };
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { std::mem::transmute_copy(&ptr) })
    }
}

unsafe fn dlopen_lib(soname: &str) -> Option<*mut c_void> {
    let cname = CString::new(soname).ok()?;
    let handle = unsafe { libc::dlopen(cname.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if handle.is_null() {
        None
    } else {
        Some(handle)
    }
}

#[derive(Clone, Copy)]
struct X11Fns {
    init_threads: Option<unsafe extern "C" fn() -> XStatus>,
    open_display: unsafe extern "C" fn(*const c_char) -> *mut XDisplay,
    close_display: unsafe extern "C" fn(*mut XDisplay) -> c_int,
    default_screen: unsafe extern "C" fn(*mut XDisplay) -> c_int,
    root_window: unsafe extern "C" fn(*mut XDisplay, c_int) -> XWindow,
    display_width: unsafe extern "C" fn(*mut XDisplay, c_int) -> c_int,
    display_height: unsafe extern "C" fn(*mut XDisplay, c_int) -> c_int,
    default_visual: unsafe extern "C" fn(*mut XDisplay, c_int) -> *mut XVisual,
    default_depth: unsafe extern "C" fn(*mut XDisplay, c_int) -> c_int,
    flush: unsafe extern "C" fn(*mut XDisplay) -> c_int,
    sync: unsafe extern "C" fn(*mut XDisplay, XBool) -> c_int,
    connection_number: unsafe extern "C" fn(*mut XDisplay) -> c_int,
    pending: unsafe extern "C" fn(*mut XDisplay) -> c_int,
    next_event: unsafe extern "C" fn(*mut XDisplay, *mut XEvent) -> c_int,
    query_extension: unsafe extern "C" fn(
        *mut XDisplay,
        *const c_char,
        *mut c_int,
        *mut c_int,
        *mut c_int,
    ) -> XBool,
    get_event_data: unsafe extern "C" fn(*mut XDisplay, *mut XGenericEventCookie) -> XBool,
    free_event_data: unsafe extern "C" fn(*mut XDisplay, *mut XGenericEventCookie),
    get_image: unsafe extern "C" fn(
        *mut XDisplay,
        XDrawable,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_ulong,
        c_int,
    ) -> *mut XImage,
    destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
    query_pointer: unsafe extern "C" fn(
        *mut XDisplay,
        XWindow,
        *mut XWindow,
        *mut XWindow,
        *mut c_int,
        *mut c_int,
        *mut c_int,
        *mut c_int,
        *mut c_uint,
    ) -> XBool,
    string_to_keysym: unsafe extern "C" fn(*const c_char) -> XKeySym,
    keysym_to_keycode: unsafe extern "C" fn(*mut XDisplay, XKeySym) -> XKeyCode,
    set_error_handler: unsafe extern "C" fn(XErrorHandler) -> XErrorHandler,
    create_window: unsafe extern "C" fn(
        *mut XDisplay,
        XWindow,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_uint,
        c_int,
        c_uint,
        *mut XVisual,
        c_ulong,
        *mut XSetWindowAttributes,
    ) -> XWindow,
    destroy_window: unsafe extern "C" fn(*mut XDisplay, XWindow) -> c_int,
    map_raised: unsafe extern "C" fn(*mut XDisplay, XWindow) -> c_int,
    unmap_window: unsafe extern "C" fn(*mut XDisplay, XWindow) -> c_int,
    move_resize_window:
        unsafe extern "C" fn(*mut XDisplay, XWindow, c_int, c_int, c_uint, c_uint) -> c_int,
}

#[derive(Clone, Copy)]
struct XTestFns {
    fake_motion_event: unsafe extern "C" fn(*mut XDisplay, c_int, c_int, c_int, c_ulong) -> c_int,
    fake_relative_motion_event:
        Option<unsafe extern "C" fn(*mut XDisplay, c_int, c_int, c_ulong) -> c_int>,
    fake_button_event: unsafe extern "C" fn(*mut XDisplay, c_uint, XBool, c_ulong) -> c_int,
    fake_key_event: unsafe extern "C" fn(*mut XDisplay, c_uint, XBool, c_ulong) -> c_int,
}

#[derive(Clone, Copy)]
struct XShmFns {
    query_extension: unsafe extern "C" fn(*mut XDisplay) -> XBool,
    create_image: unsafe extern "C" fn(
        *mut XDisplay,
        *mut XVisual,
        c_uint,
        c_int,
        *mut c_char,
        *mut XShmSegmentInfo,
        c_uint,
        c_uint,
    ) -> *mut XImage,
    attach: unsafe extern "C" fn(*mut XDisplay, *mut XShmSegmentInfo) -> XStatus,
    detach: unsafe extern "C" fn(*mut XDisplay, *mut XShmSegmentInfo) -> XStatus,
    get_image: unsafe extern "C" fn(
        *mut XDisplay,
        XDrawable,
        *mut XImage,
        c_int,
        c_int,
        c_ulong,
    ) -> XStatus,
}

#[derive(Clone, Copy)]
struct XShapeFns {
    combine_rectangles: unsafe extern "C" fn(
        *mut XDisplay,
        XWindow,
        c_int,
        c_int,
        c_int,
        *mut XRectangle,
        c_int,
        c_int,
        c_int,
    ),
}

#[derive(Clone, Copy)]
struct XiFns {
    query_version: unsafe extern "C" fn(*mut XDisplay, *mut c_int, *mut c_int) -> XStatus,
    select_events: unsafe extern "C" fn(*mut XDisplay, XWindow, *mut XIEventMask, c_int) -> c_int,
}

struct X11Libs {
    _x11: *mut c_void,
    _xtst: *mut c_void,
    _xext: Option<*mut c_void>,
    _xi: Option<*mut c_void>,
    _xfixes: Option<*mut c_void>,
    x11: X11Fns,
    xtst: XTestFns,
    xshm: Option<XShmFns>,
    xshape: Option<XShapeFns>,
    xi: Option<XiFns>,
}

// Library handles are process-global read-only tables once loaded via dlopen.
unsafe impl Send for X11Libs {}
unsafe impl Sync for X11Libs {}

impl X11Libs {
    fn load() -> Result<Self> {
        static INIT_THREADS: Once = Once::new();
        let x11_lib = unsafe { dlopen_lib("libX11.so.6") }
            .context("failed to dynamically load libX11.so.6")?;
        let xtst_lib = unsafe { dlopen_lib("libXtst.so.6") }
            .context("failed to dynamically load libXtst.so.6")?;
        let xext_lib = unsafe { dlopen_lib("libXext.so.6") };
        let xi_lib = unsafe { dlopen_lib("libXi.so.6") };
        let xfixes_lib = unsafe { dlopen_lib("libXfixes.so.3") };

        let x11 = unsafe {
            X11Fns {
                init_threads: load_optional_symbol(x11_lib, "XInitThreads"),
                open_display: load_symbol(x11_lib, "XOpenDisplay")?,
                close_display: load_symbol(x11_lib, "XCloseDisplay")?,
                default_screen: load_symbol(x11_lib, "XDefaultScreen")?,
                root_window: load_symbol(x11_lib, "XRootWindow")?,
                display_width: load_symbol(x11_lib, "XDisplayWidth")?,
                display_height: load_symbol(x11_lib, "XDisplayHeight")?,
                default_visual: load_symbol(x11_lib, "XDefaultVisual")?,
                default_depth: load_symbol(x11_lib, "XDefaultDepth")?,
                flush: load_symbol(x11_lib, "XFlush")?,
                sync: load_symbol(x11_lib, "XSync")?,
                connection_number: load_symbol(x11_lib, "XConnectionNumber")?,
                pending: load_symbol(x11_lib, "XPending")?,
                next_event: load_symbol(x11_lib, "XNextEvent")?,
                query_extension: load_symbol(x11_lib, "XQueryExtension")?,
                get_event_data: load_symbol(x11_lib, "XGetEventData")?,
                free_event_data: load_symbol(x11_lib, "XFreeEventData")?,
                get_image: load_symbol(x11_lib, "XGetImage")?,
                destroy_image: load_optional_symbol(x11_lib, "XDestroyImage"),
                query_pointer: load_symbol(x11_lib, "XQueryPointer")?,
                string_to_keysym: load_symbol(x11_lib, "XStringToKeysym")?,
                keysym_to_keycode: load_symbol(x11_lib, "XKeysymToKeycode")?,
                set_error_handler: load_symbol(x11_lib, "XSetErrorHandler")?,
                create_window: load_symbol(x11_lib, "XCreateWindow")?,
                destroy_window: load_symbol(x11_lib, "XDestroyWindow")?,
                map_raised: load_symbol(x11_lib, "XMapRaised")?,
                unmap_window: load_symbol(x11_lib, "XUnmapWindow")?,
                move_resize_window: load_symbol(x11_lib, "XMoveResizeWindow")?,
            }
        };

        if let Some(init_fn) = x11.init_threads {
            INIT_THREADS.call_once(|| unsafe {
                let _ = init_fn();
            });
        }

        let xtst = unsafe {
            XTestFns {
                fake_motion_event: load_symbol(xtst_lib, "XTestFakeMotionEvent")?,
                fake_relative_motion_event: load_optional_symbol(
                    xtst_lib,
                    "XTestFakeRelativeMotionEvent",
                ),
                fake_button_event: load_symbol(xtst_lib, "XTestFakeButtonEvent")?,
                fake_key_event: load_symbol(xtst_lib, "XTestFakeKeyEvent")?,
            }
        };

        let xshm = xext_lib.and_then(|lib| unsafe {
            Some(XShmFns {
                query_extension: load_optional_symbol(lib, "XShmQueryExtension")?,
                create_image: load_optional_symbol(lib, "XShmCreateImage")?,
                attach: load_optional_symbol(lib, "XShmAttach")?,
                detach: load_optional_symbol(lib, "XShmDetach")?,
                get_image: load_optional_symbol(lib, "XShmGetImage")?,
            })
        });

        let xshape = xext_lib.and_then(|lib| unsafe {
            Some(XShapeFns {
                combine_rectangles: load_optional_symbol(lib, "XShapeCombineRectangles")?,
            })
        });

        let xi = xi_lib.and_then(|lib| unsafe {
            Some(XiFns {
                query_version: load_optional_symbol(lib, "XIQueryVersion")?,
                select_events: load_optional_symbol(lib, "XISelectEvents")?,
            })
        });

        Ok(Self {
            _x11: x11_lib,
            _xtst: xtst_lib,
            _xext: xext_lib,
            _xi: xi_lib,
            _xfixes: xfixes_lib,
            x11,
            xtst,
            xshm,
            xshape,
            xi,
        })
    }
}

static X11_ERROR_FLAG: AtomicBool = AtomicBool::new(false);

unsafe extern "C" fn capture_x_error_handler(_dpy: *mut XDisplay, _err: *mut c_void) -> c_int {
    X11_ERROR_FLAG.store(true, Ordering::SeqCst);
    0
}

struct DisplayGuard {
    libs: Arc<X11Libs>,
    ptr: *mut XDisplay,
}

unsafe impl Send for DisplayGuard {}

impl DisplayGuard {
    fn open(libs: Arc<X11Libs>) -> Result<Self> {
        let ptr = unsafe { (libs.x11.open_display)(ptr::null()) };
        if ptr.is_null() {
            bail!("XOpenDisplay returned null (is DISPLAY reachable?)");
        }
        Ok(Self { libs, ptr })
    }

    fn as_ptr(&self) -> *mut XDisplay {
        self.ptr
    }

    fn default_screen(&self) -> c_int {
        unsafe { (self.libs.x11.default_screen)(self.ptr) }
    }

    fn root_window(&self, screen: c_int) -> XWindow {
        unsafe { (self.libs.x11.root_window)(self.ptr, screen) }
    }

    fn flush(&self) {
        unsafe {
            (self.libs.x11.flush)(self.ptr);
        }
    }

    fn sync(&self, discard: bool) {
        unsafe {
            (self.libs.x11.sync)(self.ptr, c_int::from(discard));
        }
    }
}

impl Drop for DisplayGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                (self.libs.x11.close_display)(self.ptr);
            }
            self.ptr = ptr::null_mut();
        }
    }
}

struct XImageGuard {
    libs: Arc<X11Libs>,
    ptr: *mut XImage,
}

impl XImageGuard {
    fn new(libs: Arc<X11Libs>, ptr: *mut XImage) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self { libs, ptr })
        }
    }

    fn as_ref(&self) -> &XImage {
        unsafe { &*self.ptr }
    }
}

impl Drop for XImageGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                if let Some(destroy) = (*self.ptr).f.destroy_image {
                    destroy(self.ptr);
                } else if let Some(destroy) = self.libs.x11.destroy_image {
                    destroy(self.ptr);
                }
            }
            self.ptr = ptr::null_mut();
        }
    }
}

struct ShmCaptureBuffer {
    libs: Arc<X11Libs>,
    shm: XShmFns,
    dpy: *mut XDisplay,
    width: u32,
    height: u32,
    image: *mut XImage,
    info: Box<XShmSegmentInfo>,
    attached: bool,
    buf_len: usize,
}

unsafe impl Send for ShmCaptureBuffer {}

impl ShmCaptureBuffer {
    fn create(
        libs: Arc<X11Libs>,
        dpy: *mut XDisplay,
        screen: c_int,
        width: u32,
        height: u32,
    ) -> Option<Self> {
        let shm = libs.xshm?;
        let has_shm = unsafe { (shm.query_extension)(dpy) } != 0;
        if !has_shm {
            debug!("MIT-SHM extension unavailable on X server; using XGetImage fallback");
            return None;
        }

        let visual = unsafe { (libs.x11.default_visual)(dpy, screen) };
        let depth = unsafe { (libs.x11.default_depth)(dpy, screen) };
        let mut info = Box::new(XShmSegmentInfo {
            shmseg: 0,
            shmid: -1,
            shmaddr: ptr::null_mut(),
            read_only: 0,
        });

        let image = unsafe {
            (shm.create_image)(
                dpy,
                visual,
                depth as c_uint,
                Z_PIXMAP,
                ptr::null_mut(),
                info.as_mut(),
                width,
                height,
            )
        };
        if image.is_null() {
            return None;
        }

        let bytes_per_line = unsafe { (*image).bytes_per_line.max(0) as usize };
        let buf_len = bytes_per_line.checked_mul(height as usize)?;
        if buf_len == 0 {
            let _ = XImageGuard::new(Arc::clone(&libs), image);
            return None;
        }

        let shmid = unsafe { libc::shmget(IPC_PRIVATE, buf_len, IPC_CREAT | SHM_PERM_OWNER_RW) };
        if shmid < 0 {
            let _ = XImageGuard::new(Arc::clone(&libs), image);
            return None;
        }
        info.shmid = shmid;

        let shmaddr = unsafe { libc::shmat(shmid, ptr::null(), 0) };
        if shmaddr == (-1isize) as *mut c_void {
            unsafe {
                libc::shmctl(shmid, IPC_RMID, ptr::null_mut());
            }
            let _ = XImageGuard::new(Arc::clone(&libs), image);
            return None;
        }

        info.shmaddr = shmaddr.cast::<c_char>();
        unsafe {
            (*image).data = info.shmaddr;
        }

        X11_ERROR_FLAG.store(false, Ordering::SeqCst);
        let prev_handler = unsafe { (libs.x11.set_error_handler)(Some(capture_x_error_handler)) };
        let status = unsafe { (shm.attach)(dpy, info.as_mut()) };
        unsafe {
            (libs.x11.sync)(dpy, 0);
            (libs.x11.set_error_handler)(prev_handler);
        }

        if status == 0 || X11_ERROR_FLAG.load(Ordering::SeqCst) {
            unsafe {
                libc::shmdt(shmaddr);
                libc::shmctl(shmid, IPC_RMID, ptr::null_mut());
            }
            let _ = XImageGuard::new(Arc::clone(&libs), image);
            debug!("XShmAttach failed; falling back to XGetImage");
            return None;
        }

        // Mark segment for automatic removal once detached or if the process exits unexpectedly.
        unsafe {
            libc::shmctl(shmid, IPC_RMID, ptr::null_mut());
        }

        Some(Self {
            libs,
            shm,
            dpy,
            width,
            height,
            image,
            info,
            attached: true,
            buf_len,
        })
    }

    fn capture(&mut self, root: XWindow) -> Option<Vec<u8>> {
        X11_ERROR_FLAG.store(false, Ordering::SeqCst);
        let prev_handler =
            unsafe { (self.libs.x11.set_error_handler)(Some(capture_x_error_handler)) };
        let status = unsafe { (self.shm.get_image)(self.dpy, root, self.image, 0, 0, ALL_PLANES) };
        unsafe {
            (self.libs.x11.set_error_handler)(prev_handler);
        }
        if status == 0 || X11_ERROR_FLAG.load(Ordering::SeqCst) {
            return None;
        }
        let img = unsafe { &*self.image };
        let slice = unsafe { std::slice::from_raw_parts(img.data.cast::<u8>(), self.buf_len) };
        convert_ximage_to_rgba(
            slice,
            img.width.max(0) as usize,
            img.height.max(0) as usize,
            img.bytes_per_line.max(0) as usize,
            img.bits_per_pixel.max(0) as u32,
            img.red_mask,
            img.green_mask,
            img.blue_mask,
            img.byte_order == MSB_FIRST,
        )
        .ok()
    }

    fn dispose(&mut self) {
        if self.attached {
            unsafe {
                (self.shm.detach)(self.dpy, self.info.as_mut());
                (self.libs.x11.sync)(self.dpy, 0);
            }
            self.attached = false;
        }
        if !self.info.shmaddr.is_null() {
            unsafe {
                libc::shmdt(self.info.shmaddr.cast::<c_void>());
            }
            self.info.shmaddr = ptr::null_mut();
        }
        if self.info.shmid >= 0 {
            unsafe {
                libc::shmctl(self.info.shmid, IPC_RMID, ptr::null_mut());
            }
            self.info.shmid = -1;
        }
        if !self.image.is_null() {
            let _ = XImageGuard::new(Arc::clone(&self.libs), self.image);
            self.image = ptr::null_mut();
        }
    }
}

impl Drop for ShmCaptureBuffer {
    fn drop(&mut self) {
        self.dispose();
    }
}

#[derive(Debug, Default)]
struct SyntheticSuppression {
    last_injected_at_us: AtomicU64,
    last_injected_esc_us: AtomicU64,
    injected_counter: AtomicU64,
}

impl SyntheticSuppression {
    fn mark_injected(&self, now_us: u64, is_esc: bool) {
        self.last_injected_at_us.store(now_us, Ordering::SeqCst);
        if is_esc {
            self.last_injected_esc_us.store(now_us, Ordering::SeqCst);
        }
        self.injected_counter.fetch_add(1, Ordering::Relaxed);
    }

    fn should_suppress(&self, now_us: u64, window_us: u64, is_esc: bool) -> bool {
        let last = if is_esc {
            self.last_injected_esc_us.load(Ordering::SeqCst)
        } else {
            self.last_injected_at_us.load(Ordering::SeqCst)
        };
        last > 0 && now_us.saturating_sub(last) <= window_us
    }
}

#[derive(Clone)]
struct FrameCursorMeta {
    display_id: String,
    captured_at_us: u64,
    pixel_xy: [f64; 2],
}

struct X11Inner {
    display: DisplayGuard,
    screen: c_int,
    root: XWindow,
    shm: Option<ShmCaptureBuffer>,
    shm_disabled: bool,
    pressed_buttons: HashSet<c_uint>,
    pressed_keys: HashSet<XKeyCode>,
    overlay_window: Option<XWindow>,
    overlay_mapped: bool,
    overlay_capture_excluded: bool,
}

impl Drop for X11Inner {
    fn drop(&mut self) {
        // Dispose SHM buffer before DisplayGuard closes the X11 connection.
        if let Some(mut shm) = self.shm.take() {
            shm.dispose();
        }
        if let Some(win) = self.overlay_window.take() {
            unsafe {
                (self.display.libs.x11.destroy_window)(self.display.as_ptr(), win);
            }
        }
    }
}

/// Native Linux X11 backend implementing screen capture (MIT-SHM + `XGetImage` fallback),
/// XTest input injection, XInput2 physical preemption detection, and click-through overlay hooks.
pub struct X11Backend {
    libs: Arc<X11Libs>,
    inner: Mutex<X11Inner>,
    suppression: Arc<SyntheticSuppression>,
    xi2_active: Arc<AtomicBool>,
    last_cursor: Mutex<Option<FrameCursorMeta>>,
    guard: Mutex<Option<Arc<GuardState>>>,
}

impl X11Backend {
    /// Verifies that `DISPLAY` is non-empty, `libX11.so.6` and `libXtst.so.6` load cleanly,
    /// and an X11 display connection can be opened.
    pub fn probe() -> Result<()> {
        let display_env = std::env::var("DISPLAY").unwrap_or_default();
        if display_env.trim().is_empty() {
            bail!("DISPLAY environment variable is empty");
        }
        let libs = Arc::new(X11Libs::load()?);
        let _dpy = DisplayGuard::open(libs)?;
        Ok(())
    }

    pub fn connect() -> Result<Self> {
        let display_env = std::env::var("DISPLAY").unwrap_or_default();
        if display_env.trim().is_empty() {
            bail!("DISPLAY environment variable is empty");
        }
        let libs = Arc::new(X11Libs::load()?);
        let display = DisplayGuard::open(Arc::clone(&libs))?;
        let screen = display.default_screen();
        let root = display.root_window(screen);
        Ok(Self {
            libs,
            inner: Mutex::new(X11Inner {
                display,
                screen,
                root,
                shm: None,
                shm_disabled: false,
                pressed_buttons: HashSet::new(),
                pressed_keys: HashSet::new(),
                overlay_window: None,
                overlay_mapped: false,
                overlay_capture_excluded: true,
            }),
            suppression: Arc::new(SyntheticSuppression::default()),
            xi2_active: Arc::new(AtomicBool::new(false)),
            last_cursor: Mutex::new(None),
            guard: Mutex::new(None),
        })
    }

    fn resolve_keycode(&self, inner: &X11Inner, key_name: &str) -> Result<(XKeyCode, XKeySym)> {
        let sym_name = key_name_to_keysym_name(key_name)
            .ok_or_else(|| anyhow::anyhow!("unsupported X11 key name: {key_name}"))?;
        let cname = CString::new(sym_name)?;
        let keysym = unsafe { (self.libs.x11.string_to_keysym)(cname.as_ptr()) };
        if keysym == 0 {
            bail!("XStringToKeysym returned NoSymbol for {key_name}");
        }
        let keycode = unsafe { (self.libs.x11.keysym_to_keycode)(inner.display.as_ptr(), keysym) };
        if keycode == 0 {
            bail!("XKeysymToKeycode returned 0 for {key_name} (keysym 0x{keysym:x})");
        }
        Ok((keycode, keysym))
    }

    fn ensure_overlay_window(&self, inner: &mut X11Inner, x: i32, y: i32, w: u32, h: u32) -> Option<XWindow> {
        let shape = self.libs.xshape?;
        let dpy = inner.display.as_ptr();
        if let Some(win) = inner.overlay_window {
            unsafe {
                (self.libs.x11.move_resize_window)(
                    dpy,
                    win,
                    x,
                    y,
                    w.max(1),
                    h.max(1),
                );
            }
            return Some(win);
        }

        let visual = unsafe { (self.libs.x11.default_visual)(dpy, inner.screen) };
        let depth = unsafe { (self.libs.x11.default_depth)(dpy, inner.screen) };
        let mut attrs = XSetWindowAttributes {
            background_pixmap: 0,
            background_pixel: 0x003fb950,
            border_pixmap: 0,
            border_pixel: 0x003fb950,
            bit_gravity: 0,
            win_gravity: 0,
            backing_store: 0,
            backing_planes: 0,
            backing_pixel: 0,
            save_under: 0,
            event_mask: 0,
            do_not_propagate_mask: 0,
            override_redirect: 1,
            colormap: 0,
            cursor: 0,
        };
        let mask = CW_OVERRIDE_REDIRECT | CW_BACK_PIXEL | CW_BORDER_PIXEL;
        let win = unsafe {
            (self.libs.x11.create_window)(
                dpy,
                inner.root,
                x,
                y,
                w.max(1),
                h.max(1),
                2,
                depth,
                INPUT_OUTPUT,
                visual,
                mask,
                &mut attrs,
            )
        };
        if win == 0 {
            return None;
        }
        // Empty input shape makes the overlay window fully click-through and non-activating.
        unsafe {
            (shape.combine_rectangles)(
                dpy,
                win,
                SHAPE_INPUT,
                0,
                0,
                ptr::null_mut(),
                0,
                SHAPE_SET,
                UNSORTED,
            );
        }
        inner.overlay_window = Some(win);
        Some(win)
    }

    fn emit_sync(&self, op: InputOp, permit: InputPermit) -> Result<()> {
        permit.check()?;
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;

        match op {
            InputOp::MoveMouse { x, y, .. } => {
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                unsafe {
                    (self.libs.xtst.fake_motion_event)(
                        inner.display.as_ptr(),
                        inner.screen,
                        x,
                        y,
                        0,
                    );
                }
                inner.display.flush();
            }
            InputOp::MoveMouseRelative { dx, dy } => {
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                if let Some(rel_fn) = self.libs.xtst.fake_relative_motion_event {
                    unsafe {
                        rel_fn(
                            inner.display.as_ptr(),
                            dx.round() as c_int,
                            dy.round() as c_int,
                            0,
                        );
                    }
                } else if let Some([cx, cy]) = query_pointer_xy(&self.libs, &inner.display, inner.root)
                {
                    unsafe {
                        (self.libs.xtst.fake_motion_event)(
                            inner.display.as_ptr(),
                            inner.screen,
                            (cx + f64::from(dx)).round() as c_int,
                            (cy + f64::from(dy)).round() as c_int,
                            0,
                        );
                    }
                }
                inner.display.flush();
            }
            InputOp::MouseDown { x, y, button } => {
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                if let (Some(px), Some(py)) = (x, y) {
                    unsafe {
                        (self.libs.xtst.fake_motion_event)(
                            inner.display.as_ptr(),
                            inner.screen,
                            px,
                            py,
                            0,
                        );
                    }
                }
                let btn = mouse_button_to_x11(button);
                unsafe {
                    (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 1, 0);
                }
                inner.pressed_buttons.insert(btn);
                inner.display.flush();
            }
            InputOp::MouseUp { x, y, button } => {
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                if let (Some(px), Some(py)) = (x, y) {
                    unsafe {
                        (self.libs.xtst.fake_motion_event)(
                            inner.display.as_ptr(),
                            inner.screen,
                            px,
                            py,
                            0,
                        );
                    }
                }
                let btn = mouse_button_to_x11(button);
                unsafe {
                    (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 0, 0);
                }
                inner.pressed_buttons.remove(&btn);
                inner.display.flush();
            }
            InputOp::Click {
                x,
                y,
                button,
                count,
            } => {
                let btn = mouse_button_to_x11(button);
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                unsafe {
                    (self.libs.xtst.fake_motion_event)(
                        inner.display.as_ptr(),
                        inner.screen,
                        x,
                        y,
                        0,
                    );
                }
                inner.display.flush();
                for _ in 0..count.max(1) {
                    if permit.check().is_err() {
                        release_held_inner(&self.libs, &mut inner, &self.suppression);
                        bail!("preempted mid-click");
                    }
                    self.suppression.mark_injected(now_us(), false);
                    unsafe {
                        (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 1, 0);
                    }
                    inner.pressed_buttons.insert(btn);
                    inner.display.flush();
                    std::thread::sleep(Duration::from_millis(8));
                    self.suppression.mark_injected(now_us(), false);
                    unsafe {
                        (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 0, 0);
                    }
                    inner.pressed_buttons.remove(&btn);
                    inner.display.flush();
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            InputOp::Drag {
                from,
                to,
                button,
                motion,
            } => {
                let btn = mouse_button_to_x11(button);
                let steps = plan_drag_steps_local(from, to, motion.as_ref());
                permit.check()?;
                self.suppression.mark_injected(now_us(), false);
                unsafe {
                    (self.libs.xtst.fake_motion_event)(
                        inner.display.as_ptr(),
                        inner.screen,
                        from[0],
                        from[1],
                        0,
                    );
                    (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 1, 0);
                }
                inner.pressed_buttons.insert(btn);
                inner.display.flush();

                for (px, py, dt_ms) in steps {
                    if permit.check().is_err() {
                        release_held_inner(&self.libs, &mut inner, &self.suppression);
                        bail!("preempted mid-drag");
                    }
                    self.suppression.mark_injected(now_us(), false);
                    unsafe {
                        (self.libs.xtst.fake_motion_event)(
                            inner.display.as_ptr(),
                            inner.screen,
                            px,
                            py,
                            0,
                        );
                    }
                    inner.display.flush();
                    if dt_ms > 0 {
                        std::thread::sleep(Duration::from_millis(u64::from(dt_ms)));
                    }
                }

                self.suppression.mark_injected(now_us(), false);
                unsafe {
                    (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 0, 0);
                }
                inner.pressed_buttons.remove(&btn);
                inner.display.flush();
            }
            InputOp::Scroll { dx, dy } => {
                let vertical = if dy < 0 {
                    Some((4u32, (-dy).min(MAX_SCROLL_TICKS as i32) as u32))
                } else if dy > 0 {
                    Some((5u32, dy.min(MAX_SCROLL_TICKS as i32) as u32))
                } else {
                    None
                };
                let horizontal = if dx < 0 {
                    Some((6u32, (-dx).min(MAX_SCROLL_TICKS as i32) as u32))
                } else if dx > 0 {
                    Some((7u32, dx.min(MAX_SCROLL_TICKS as i32) as u32))
                } else {
                    None
                };

                for (btn, ticks) in [vertical, horizontal].into_iter().flatten() {
                    for _ in 0..ticks {
                        permit.check()?;
                        self.suppression.mark_injected(now_us(), false);
                        unsafe {
                            (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 1, 0);
                            (self.libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 0, 0);
                        }
                        inner.display.flush();
                    }
                }
            }
            InputOp::TypeText { text } => {
                let shift_code =
                    unsafe { (self.libs.x11.keysym_to_keycode)(inner.display.as_ptr(), XK_SHIFT_L) };
                for segment in segment_text_local(&text) {
                    for ch in segment.chars() {
                        if permit.check().is_err() {
                            release_held_inner(&self.libs, &mut inner, &self.suppression);
                            bail!("preempted mid-typing");
                        }
                        let ch_str = ch.to_string();
                        let Ok((keycode, keysym)) = self.resolve_keycode(&inner, &ch_str) else {
                            debug!(char = %ch, "skipping unmapped character in X11 TypeText");
                            continue;
                        };
                        let need_shift = char_needs_shift(ch) && shift_code != 0;
                        let is_esc = keysym == XK_ESCAPE;
                        self.suppression.mark_injected(now_us(), is_esc);
                        if need_shift {
                            unsafe {
                                (self.libs.xtst.fake_key_event)(
                                    inner.display.as_ptr(),
                                    u32::from(shift_code),
                                    1,
                                    0,
                                );
                            }
                            inner.pressed_keys.insert(shift_code);
                        }
                        unsafe {
                            (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 1, 0);
                        }
                        inner.pressed_keys.insert(keycode);
                        inner.display.flush();

                        self.suppression.mark_injected(now_us(), is_esc);
                        unsafe {
                            (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 0, 0);
                        }
                        inner.pressed_keys.remove(&keycode);
                        if need_shift {
                            unsafe {
                                (self.libs.xtst.fake_key_event)(
                                    inner.display.as_ptr(),
                                    u32::from(shift_code),
                                    0,
                                    0,
                                );
                            }
                            inner.pressed_keys.remove(&shift_code);
                        }
                        inner.display.flush();
                    }
                }
            }
            InputOp::KeyDown { key } => {
                permit.check()?;
                let (keycode, keysym) = self.resolve_keycode(&inner, &key)?;
                self.suppression.mark_injected(now_us(), keysym == XK_ESCAPE);
                unsafe {
                    (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 1, 0);
                }
                inner.pressed_keys.insert(keycode);
                inner.display.flush();
            }
            InputOp::KeyUp { key } => {
                permit.check()?;
                let (keycode, keysym) = self.resolve_keycode(&inner, &key)?;
                self.suppression.mark_injected(now_us(), keysym == XK_ESCAPE);
                unsafe {
                    (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 0, 0);
                }
                inner.pressed_keys.remove(&keycode);
                inner.display.flush();
            }
            InputOp::KeyCombo { keys } => {
                let mut resolved = Vec::with_capacity(keys.len());
                for k in &keys {
                    resolved.push(self.resolve_keycode(&inner, k)?);
                }
                if resolved.is_empty() {
                    bail!("empty key combo");
                }
                for &(keycode, keysym) in &resolved {
                    if permit.check().is_err() {
                        release_held_inner(&self.libs, &mut inner, &self.suppression);
                        bail!("preempted mid-combo");
                    }
                    self.suppression.mark_injected(now_us(), keysym == XK_ESCAPE);
                    unsafe {
                        (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 1, 0);
                    }
                    inner.pressed_keys.insert(keycode);
                }
                inner.display.flush();
                std::thread::sleep(Duration::from_millis(8));
                for &(keycode, keysym) in resolved.iter().rev() {
                    self.suppression.mark_injected(now_us(), keysym == XK_ESCAPE);
                    unsafe {
                        (self.libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(keycode), 0, 0);
                    }
                    inner.pressed_keys.remove(&keycode);
                }
                inner.display.flush();
            }
            InputOp::FocusApp { .. } => {}
        }

        Ok(())
    }
}

#[async_trait]
impl PlatformBackend for X11Backend {
    fn name(&self) -> &'static str {
        "linux_x11"
    }

    fn capabilities(&self) -> PlatformCapabilities {
        PlatformCapabilities {
            can_capture_screen: true,
            can_read_ui_tree: false,
            can_read_global_cursor: true,
            can_monitor_physical_input: self.xi2_active.load(Ordering::Acquire),
            can_position_overlay: self.libs.xshape.is_some(),
            coordinate_space: CoordinateSpaceKind::UnifiedLogical,
        }
    }

    async fn list_displays(&self) -> Result<Vec<DisplayInfo>> {
        let inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        let w = unsafe { (self.libs.x11.display_width)(inner.display.as_ptr(), inner.screen) }
            .max(1) as u32;
        let h = unsafe { (self.libs.x11.display_height)(inner.display.as_ptr(), inner.screen) }
            .max(1) as u32;
        Ok(vec![DisplayInfo {
            display_id: format!("x11-screen-{}", inner.screen),
            origin_logical_xy: [0, 0],
            logical_size: [w, h],
            physical_size: [w, h],
            scale_factor: 1.0,
            primary: true,
        }])
    }

    async fn capture_frame(&self, display_id: Option<&str>) -> Result<RawFrame> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        let active_id = format!("x11-screen-{}", inner.screen);
        if let Some(requested) = display_id
            && requested != active_id
        {
            bail!("unknown X11 display_id: {requested}");
        }

        let width = unsafe { (self.libs.x11.display_width)(inner.display.as_ptr(), inner.screen) }
            .max(1) as u32;
        let height = unsafe { (self.libs.x11.display_height)(inner.display.as_ptr(), inner.screen) }
            .max(1) as u32;

        // Temporarily hide self-owned overlay while grabbing pixels when exclusion is enabled.
        let restore_overlay = if inner.overlay_capture_excluded && inner.overlay_mapped {
            if let Some(win) = inner.overlay_window {
                unsafe {
                    (self.libs.x11.unmap_window)(inner.display.as_ptr(), win);
                }
                inner.display.sync(false);
                Some(win)
            } else {
                None
            }
        } else {
            None
        };

        let rgba = capture_rgba_locked(&self.libs, &mut inner, width, height);
        let cursor_xy = query_pointer_xy(&self.libs, &inner.display, inner.root);

        if let Some(win) = restore_overlay {
            unsafe {
                (self.libs.x11.map_raised)(inner.display.as_ptr(), win);
            }
            inner.display.flush();
        }

        let rgba = rgba?;
        let captured_at_us = now_us();
        if let Some(pixel_xy) = cursor_xy
            && let Ok(mut meta) = self.last_cursor.lock()
        {
            *meta = Some(FrameCursorMeta {
                display_id: active_id.clone(),
                captured_at_us,
                pixel_xy,
            });
        }

        Ok(RawFrame {
            width,
            height,
            rgba,
            captured_at_us,
            display_id: active_id,
        })
    }

    fn frame_cursor_pixel(&self, frame: &RawFrame) -> Option<[f64; 2]> {
        let meta = self.last_cursor.lock().ok()?;
        let cursor = meta.as_ref()?;
        if cursor.display_id == frame.display_id && cursor.captured_at_us == frame.captured_at_us {
            Some(cursor.pixel_xy)
        } else {
            None
        }
    }

    async fn inspect_ui_tree(&self, _max_nodes: usize) -> Result<UiTreeSnapshot> {
        Ok(UiTreeSnapshot::default())
    }

    async fn emit_input(&self, op: InputOp, permit: InputPermit) -> Result<()> {
        permit.check()?;
        self.emit_sync(op, permit)
    }

    async fn release_all_inputs(&self) -> Result<()> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        release_held_inner(&self.libs, &mut inner, &self.suppression);
        Ok(())
    }

    fn spawn_preempt_guard(&self, state: Arc<GuardState>) -> Result<()> {
        if let Ok(mut g) = self.guard.lock() {
            *g = Some(Arc::clone(&state));
        }

        let Some(xi) = self.libs.xi else {
            self.xi2_active.store(false, Ordering::SeqCst);
            warn!("libXi.so.6 unavailable; XInput2 preemption guard inactive");
            return Ok(());
        };

        let libs = Arc::clone(&self.libs);
        let suppression = Arc::clone(&self.suppression);
        let active_flag = Arc::clone(&self.xi2_active);
        let (init_tx, init_rx) = std::sync::mpsc::channel::<bool>();

        std::thread::Builder::new()
            .name("duya-x11-xi2-guard".into())
            .spawn(move || {
                run_xi2_listener(libs, xi, state, suppression, active_flag, init_tx);
            })?;

        let _ = init_rx.recv_timeout(Duration::from_millis(500));
        Ok(())
    }

    async fn update_overlay(&self, cmd: HudUpdateArgs) -> Result<()> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        if let Some([x, y, w, h]) = cmd.highlight_box {
            if let Some(win) = self.ensure_overlay_window(&mut inner, x, y, w.max(4) as u32, h.max(4) as u32)
            {
                unsafe {
                    (self.libs.x11.map_raised)(inner.display.as_ptr(), win);
                }
                inner.overlay_mapped = true;
                inner.display.flush();
            }
        }
        Ok(())
    }

    async fn clear_overlay(&self) -> Result<()> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        if let Some(win) = inner.overlay_window {
            unsafe {
                (self.libs.x11.unmap_window)(inner.display.as_ptr(), win);
            }
            inner.overlay_mapped = false;
            inner.display.flush();
        }
        Ok(())
    }

    async fn set_overlay_capture_excluded(&self, excluded: bool) -> Result<()> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        inner.overlay_capture_excluded = excluded;
        Ok(())
    }

    async fn update_virtual_cursor(&self, cmd: VirtualCursorArgs) -> Result<()> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        if !cmd.visible {
            if let Some(win) = inner.overlay_window
                && inner.overlay_mapped
            {
                unsafe {
                    (self.libs.x11.unmap_window)(inner.display.as_ptr(), win);
                }
                inner.overlay_mapped = false;
                inner.display.flush();
            }
            return Ok(());
        }
        if let Some(win) =
            self.ensure_overlay_window(&mut inner, cmd.x.round() as i32, cmd.y.round() as i32, 16, 16)
        {
            unsafe {
                (self.libs.x11.map_raised)(inner.display.as_ptr(), win);
            }
            inner.overlay_mapped = true;
            inner.display.flush();
        }
        Ok(())
    }

    async fn push_overlay_annotation(
        &self,
        _session_id: &str,
        op: OverlayAnnotationOp,
    ) -> Result<()> {
        let Some([x, y, w, h]) = op.bbox else {
            return Ok(());
        };
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 state mutex poisoned"))?;
        if let Some(win) =
            self.ensure_overlay_window(&mut inner, x, y, w.max(4) as u32, h.max(4) as u32)
        {
            unsafe {
                (self.libs.x11.map_raised)(inner.display.as_ptr(), win);
            }
            inner.overlay_mapped = true;
            inner.display.flush();
        }
        Ok(())
    }
}

fn capture_rgba_locked(
    libs: &Arc<X11Libs>,
    inner: &mut X11Inner,
    width: u32,
    height: u32,
) -> Result<Vec<u8>> {
    if !inner.shm_disabled {
        let needs_new = inner
            .shm
            .as_ref()
            .is_none_or(|buf| buf.width != width || buf.height != height);
        if needs_new {
            inner.shm = ShmCaptureBuffer::create(
                Arc::clone(libs),
                inner.display.as_ptr(),
                inner.screen,
                width,
                height,
            );
            if inner.shm.is_none() {
                inner.shm_disabled = true;
            }
        }
        if let Some(shm) = inner.shm.as_mut() {
            if let Some(rgba) = shm.capture(inner.root) {
                return Ok(rgba);
            }
            debug!("MIT-SHM XShmGetImage failed; disabling SHM and falling back to XGetImage");
            inner.shm = None;
            inner.shm_disabled = true;
        }
    }

    let raw = unsafe {
        (libs.x11.get_image)(
            inner.display.as_ptr(),
            inner.root,
            0,
            0,
            width,
            height,
            ALL_PLANES,
            Z_PIXMAP,
        )
    };
    let img_guard =
        XImageGuard::new(Arc::clone(libs), raw).context("XGetImage returned null")?;
    let img = img_guard.as_ref();
    let bytes_per_line = img.bytes_per_line.max(0) as usize;
    let img_h = img.height.max(0) as usize;
    let len = bytes_per_line
        .checked_mul(img_h)
        .context("XImage byte size overflow")?;
    if img.data.is_null() || len == 0 {
        bail!("XGetImage returned empty buffer");
    }
    let data = unsafe { std::slice::from_raw_parts(img.data.cast::<u8>(), len) };
    convert_ximage_to_rgba(
        data,
        img.width.max(0) as usize,
        img_h,
        bytes_per_line,
        img.bits_per_pixel.max(0) as u32,
        img.red_mask,
        img.green_mask,
        img.blue_mask,
        img.byte_order == MSB_FIRST,
    )
}

fn query_pointer_xy(libs: &Arc<X11Libs>, display: &DisplayGuard, root: XWindow) -> Option<[f64; 2]> {
    let mut root_ret: XWindow = 0;
    let mut child_ret: XWindow = 0;
    let mut root_x: c_int = 0;
    let mut root_y: c_int = 0;
    let mut win_x: c_int = 0;
    let mut win_y: c_int = 0;
    let mut mask: c_uint = 0;
    let ok = unsafe {
        (libs.x11.query_pointer)(
            display.as_ptr(),
            root,
            &mut root_ret,
            &mut child_ret,
            &mut root_x,
            &mut root_y,
            &mut win_x,
            &mut win_y,
            &mut mask,
        )
    };
    if ok != 0 {
        Some([f64::from(root_x), f64::from(root_y)])
    } else {
        None
    }
}

/// Releases ONLY buttons/keys previously pressed by this backend; never moves the cursor to (0, 0).
fn release_held_inner(
    libs: &Arc<X11Libs>,
    inner: &mut X11Inner,
    suppression: &SyntheticSuppression,
) {
    if inner.pressed_buttons.is_empty() && inner.pressed_keys.is_empty() {
        return;
    }
    suppression.mark_injected(now_us(), false);
    for &btn in &inner.pressed_buttons {
        unsafe {
            (libs.xtst.fake_button_event)(inner.display.as_ptr(), btn, 0, 0);
        }
    }
    for &key in &inner.pressed_keys {
        unsafe {
            (libs.xtst.fake_key_event)(inner.display.as_ptr(), u32::from(key), 0, 0);
        }
    }
    inner.pressed_buttons.clear();
    inner.pressed_keys.clear();
    inner.display.flush();
}

fn run_xi2_listener(
    libs: Arc<X11Libs>,
    xi: XiFns,
    guard: Arc<GuardState>,
    suppression: Arc<SyntheticSuppression>,
    active_flag: Arc<AtomicBool>,
    init_tx: std::sync::mpsc::Sender<bool>,
) {
    let Ok(dpy) = DisplayGuard::open(Arc::clone(&libs)) else {
        active_flag.store(false, Ordering::SeqCst);
        let _ = init_tx.send(false);
        return;
    };

    let ext_name = CString::new("XInputExtension").expect("static string");
    let mut xi_opcode: c_int = 0;
    let mut xi_event: c_int = 0;
    let mut xi_error: c_int = 0;
    let has_xi = unsafe {
        (libs.x11.query_extension)(
            dpy.as_ptr(),
            ext_name.as_ptr(),
            &mut xi_opcode,
            &mut xi_event,
            &mut xi_error,
        )
    } != 0;
    if !has_xi {
        active_flag.store(false, Ordering::SeqCst);
        let _ = init_tx.send(false);
        return;
    }

    let mut major: c_int = 2;
    let mut minor: c_int = 2;
    if unsafe { (xi.query_version)(dpy.as_ptr(), &mut major, &mut minor) } != 0 || major < 2 {
        active_flag.store(false, Ordering::SeqCst);
        let _ = init_tx.send(false);
        return;
    }

    let screen = dpy.default_screen();
    let root = dpy.root_window(screen);
    let mut mask_bytes = [0u8; 4];
    xi_set_mask(&mut mask_bytes, XI_RAW_KEY_PRESS);
    xi_set_mask(&mut mask_bytes, XI_RAW_BUTTON_PRESS);
    xi_set_mask(&mut mask_bytes, XI_RAW_MOTION);
    let mut ev_mask = XIEventMask {
        deviceid: XI_ALL_MASTER_DEVICES,
        mask_len: mask_bytes.len() as c_int,
        mask: mask_bytes.as_mut_ptr(),
    };

    X11_ERROR_FLAG.store(false, Ordering::SeqCst);
    let prev = unsafe { (libs.x11.set_error_handler)(Some(capture_x_error_handler)) };
    unsafe {
        (xi.select_events)(dpy.as_ptr(), root, &mut ev_mask, 1);
    }
    dpy.sync(false);
    unsafe {
        (libs.x11.set_error_handler)(prev);
    }

    if X11_ERROR_FLAG.load(Ordering::SeqCst) {
        active_flag.store(false, Ordering::SeqCst);
        let _ = init_tx.send(false);
        return;
    }

    let esc_keycode = unsafe { (libs.x11.keysym_to_keycode)(dpy.as_ptr(), XK_ESCAPE) };
    let fd = unsafe { (libs.x11.connection_number)(dpy.as_ptr()) };

    active_flag.store(true, Ordering::SeqCst);
    let _ = init_tx.send(true);
    info!(xi_major = major, xi_minor = minor, "XInput2 preemption guard active");

    let mut dx_acc = 0.0_f64;
    let mut dy_acc = 0.0_f64;
    let mut last_esc: Option<Instant> = None;
    let mut tracked_gen = guard.current_gen();

    loop {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 200) };
        if rc < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
            break;
        }

        while unsafe { (libs.x11.pending)(dpy.as_ptr()) } > 0 {
            let mut ev = XEvent { pad: [0; 24] };
            unsafe {
                (libs.x11.next_event)(dpy.as_ptr(), &mut ev);
            }
            let ev_type = unsafe { ev.ev_type };
            if ev_type != GENERIC_EVENT {
                continue;
            }
            let cookie = unsafe { &mut ev.xcookie };
            if cookie.extension != xi_opcode {
                continue;
            }
            if unsafe { (libs.x11.get_event_data)(dpy.as_ptr(), cookie) } == 0 {
                continue;
            }

            let cur_gen = guard.current_gen();
            if cur_gen != tracked_gen {
                tracked_gen = cur_gen;
                dx_acc = 0.0;
                dy_acc = 0.0;
                last_esc = None;
            }

            if !cookie.data.is_null() {
                let raw = unsafe { &*cookie.data.cast::<XIRawEvent>() };
                let event_ts_us = now_us();
                match raw.evtype {
                    XI_RAW_KEY_PRESS => {
                        let is_esc = esc_keycode != 0 && raw.detail == c_int::from(esc_keycode);
                        if !suppression.should_suppress(
                            event_ts_us,
                            SYNTHETIC_SUPPRESS_WINDOW_US,
                            is_esc,
                        ) {
                            if is_esc {
                                let now = Instant::now();
                                if last_esc.is_some_and(|prev_esc| {
                                    now.duration_since(prev_esc).as_millis() <= DOUBLE_ESC_WINDOW_MS
                                }) {
                                    last_esc = None;
                                    guard.trigger_preempt_with_reason(PreemptionReason::DoubleEsc);
                                } else {
                                    last_esc = Some(now);
                                }
                            } else if guard.monitors_takeover() {
                                guard.trigger_preempt_with_reason(PreemptionReason::KeyboardInput);
                            }
                        }
                    }
                    XI_RAW_BUTTON_PRESS => {
                        if !suppression.should_suppress(
                            event_ts_us,
                            SYNTHETIC_SUPPRESS_WINDOW_US,
                            false,
                        ) && guard.monitors_takeover()
                        {
                            guard.trigger_preempt_with_reason(PreemptionReason::PointerInput);
                        }
                    }
                    XI_RAW_MOTION
                        if !suppression.should_suppress(
                            event_ts_us,
                            SYNTHETIC_SUPPRESS_WINDOW_US,
                            false,
                        ) && guard.monitors_takeover() =>
                    {
                        let (dx, dy) = extract_xi_motion_deltas(raw);
                        dx_acc += dx;
                        dy_acc += dy;
                        if dx_acc.hypot(dy_acc) > MOUSE_PREEMPT_PX {
                            guard.trigger_preempt_with_reason(PreemptionReason::MouseMove);
                        }
                    }
                    _ => {}
                }
            }

            unsafe {
                (libs.x11.free_event_data)(dpy.as_ptr(), cookie);
            }
        }
    }

    active_flag.store(false, Ordering::SeqCst);
    guard.trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
    warn!("XInput2 preemption guard disconnected; desktop input monitoring disabled");
}

fn xi_set_mask(mask: &mut [u8], event: c_int) {
    let idx = (event as usize) >> 3;
    if idx < mask.len() {
        mask[idx] |= 1u8 << ((event as usize) & 7);
    }
}

fn extract_xi_motion_deltas(raw: &XIRawEvent) -> (f64, f64) {
    if raw.valuators.mask.is_null() || raw.raw_values.is_null() || raw.valuators.mask_len <= 0 {
        return (0.0, 0.0);
    }
    let mask = unsafe {
        std::slice::from_raw_parts(raw.valuators.mask, raw.valuators.mask_len as usize)
    };
    let mut dx = 0.0_f64;
    let mut dy = 0.0_f64;
    let mut val_idx = 0usize;
    let max_bits = mask.len() * 8;
    for bit in 0..max_bits.min(8) {
        if (mask[bit >> 3] & (1u8 << (bit & 7))) != 0 {
            let v = unsafe { *raw.raw_values.add(val_idx) };
            if bit == 0 {
                dx = v;
            } else if bit == 1 {
                dy = v;
            }
            val_idx += 1;
        }
    }
    (dx, dy)
}

fn mouse_button_to_x11(button: MouseButton) -> c_uint {
    match button {
        MouseButton::Left => 1,
        MouseButton::Middle => 2,
        MouseButton::Right => 3,
    }
}

fn now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

fn scale_channel(val: u32, mask: u64) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let max_val = (mask >> shift) as u32;
    if max_val == 0 {
        return 0;
    }
    let raw = (val >> shift) & max_val;
    if max_val == 255 {
        raw as u8
    } else {
        ((raw * 255) / max_val) as u8
    }
}

#[allow(clippy::too_many_arguments)]
fn convert_ximage_to_rgba(
    data: &[u8],
    width: usize,
    height: usize,
    bytes_per_line: usize,
    bits_per_pixel: u32,
    red_mask: u64,
    green_mask: u64,
    blue_mask: u64,
    byte_order_msb: bool,
) -> Result<Vec<u8>> {
    if width == 0 || height == 0 {
        bail!("cannot convert empty XImage");
    }
    let bpp = (bits_per_pixel / 8) as usize;
    if !(2..=4).contains(&bpp) {
        bail!("unsupported XImage bits_per_pixel: {bits_per_pixel}");
    }
    let min_stride = width.checked_mul(bpp).context("row stride overflow")?;
    if bytes_per_line < min_stride {
        bail!("XImage bytes_per_line ({bytes_per_line}) smaller than row width ({min_stride})");
    }
    let required = bytes_per_line
        .checked_mul(height)
        .context("XImage buffer size overflow")?;
    if data.len() < required {
        bail!("XImage buffer truncated: got {}, need {required}", data.len());
    }

    let mut out = vec![0u8; width.checked_mul(height).and_then(|n| n.checked_mul(4)).context("RGBA size overflow")?];

    let fast_bgrx = bits_per_pixel == 32
        && !byte_order_msb
        && (red_mask == 0x00ff_0000 || (red_mask == 0 && green_mask == 0 && blue_mask == 0))
        && (green_mask == 0x0000_ff00 || (red_mask == 0 && green_mask == 0 && blue_mask == 0))
        && (blue_mask == 0x0000_00ff || (red_mask == 0 && green_mask == 0 && blue_mask == 0));

    if fast_bgrx {
        for y in 0..height {
            let src_row = &data[y * bytes_per_line..y * bytes_per_line + width * 4];
            let dst_row = &mut out[y * width * 4..(y + 1) * width * 4];
            for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                dst[0] = src[2];
                dst[1] = src[1];
                dst[2] = src[0];
                dst[3] = 255;
            }
        }
        return Ok(out);
    }

    let r_mask = if red_mask == 0 { 0x00ff_0000 } else { red_mask };
    let g_mask = if green_mask == 0 { 0x0000_ff00 } else { green_mask };
    let b_mask = if blue_mask == 0 { 0x0000_00ff } else { blue_mask };

    for y in 0..height {
        let src_row = &data[y * bytes_per_line..y * bytes_per_line + width * bpp];
        let dst_row = &mut out[y * width * 4..(y + 1) * width * 4];
        for (src, dst) in src_row.chunks_exact(bpp).zip(dst_row.chunks_exact_mut(4)) {
            let pixel = match (bpp, byte_order_msb) {
                (4, false) => u32::from_le_bytes([src[0], src[1], src[2], src[3]]),
                (4, true) => u32::from_be_bytes([src[0], src[1], src[2], src[3]]),
                (3, false) => u32::from_le_bytes([src[0], src[1], src[2], 0]),
                (3, true) => u32::from_be_bytes([0, src[0], src[1], src[2]]),
                (2, false) => u32::from(u16::from_le_bytes([src[0], src[1]])),
                (2, true) => u32::from(u16::from_be_bytes([src[0], src[1]])),
                _ => 0,
            };
            dst[0] = scale_channel(pixel, r_mask);
            dst[1] = scale_channel(pixel, g_mask);
            dst[2] = scale_channel(pixel, b_mask);
            dst[3] = 255;
        }
    }

    Ok(out)
}

fn char_needs_shift(ch: char) -> bool {
    ch.is_ascii_uppercase()
        || matches!(
            ch,
            '~' | '!'
                | '@'
                | '#'
                | '$'
                | '%'
                | '^'
                | '&'
                | '*'
                | '('
                | ')'
                | '_'
                | '+'
                | '{'
                | '}'
                | '|'
                | ':'
                | '"'
                | '<'
                | '>'
                | '?'
        )
}

fn key_name_to_keysym_name(name: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    if name.chars().count() == 1 {
        let ch = name.chars().next()?;
        let mapped = match ch {
            ' ' => "space",
            '\n' | '\r' => "Return",
            '\t' => "Tab",
            '!' => "exclam",
            '"' => "quotedbl",
            '#' => "numbersign",
            '$' => "dollar",
            '%' => "percent",
            '&' => "ampersand",
            '\'' => "apostrophe",
            '(' => "parenleft",
            ')' => "parenright",
            '*' => "asterisk",
            '+' => "plus",
            ',' => "comma",
            '-' => "minus",
            '.' => "period",
            '/' => "slash",
            ':' => "colon",
            ';' => "semicolon",
            '<' => "less",
            '=' => "equal",
            '>' => "greater",
            '?' => "question",
            '@' => "at",
            '[' => "bracketleft",
            '\\' => "backslash",
            ']' => "bracketright",
            '^' => "asciicircum",
            '_' => "underscore",
            '`' => "grave",
            '{' => "braceleft",
            '|' => "bar",
            '}' => "braceright",
            '~' => "asciitilde",
            c if c.is_ascii_alphanumeric() => return Some(c.to_string()),
            c if c.is_ascii() => return Some(format!("U{:04X}", c as u32)),
            c => return Some(format!("U{:04X}", c as u32)),
        };
        return Some(mapped.to_string());
    }

    let lower = name.to_ascii_lowercase();
    let sym = match lower.as_str() {
        "esc" | "escape" => "Escape",
        "enter" | "return" => "Return",
        "kp_enter" => "KP_Enter",
        "tab" => "Tab",
        "space" => "space",
        "backspace" | "bs" => "BackSpace",
        "delete" | "del" => "Delete",
        "insert" | "ins" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" | "page_up" | "pgup" => "Page_Up",
        "pagedown" | "page_down" | "pgdn" => "Page_Down",
        "up" => "Up",
        "down" => "Down",
        "left" => "Left",
        "right" => "Right",
        "ctrl" | "control" | "ctrl_l" | "lctrl" => "Control_L",
        "ctrl_r" | "rctrl" => "Control_R",
        "shift" | "shift_l" | "lshift" => "Shift_L",
        "shift_r" | "rshift" => "Shift_R",
        "alt" | "alt_l" | "lalt" => "Alt_L",
        "alt_r" | "ralt" => "Alt_R",
        "super" | "meta" | "win" | "super_l" | "lsuper" => "Super_L",
        "super_r" | "rsuper" => "Super_R",
        "capslock" | "caps_lock" => "Caps_Lock",
        "numlock" | "num_lock" => "Num_Lock",
        s if s.starts_with('f') => {
            if let Ok(n) = s[1..].parse::<u8>()
                && (1..=24).contains(&n)
            {
                return Some(format!("F{n}"));
            }
            return None;
        }
        _ => return Some(name.to_string()),
    };
    Some(sym.to_string())
}

// Local compatible helper until Wave 3 wires `crate::motion::plan_pointer_trajectory`.
fn plan_drag_steps_local(
    from: [i32; 2],
    to: [i32; 2],
    motion: Option<&PointerMotionProfile>,
) -> Vec<(i32, i32, u16)> {
    let default_profile = PointerMotionProfile::default();
    let profile = motion.unwrap_or(&default_profile);
    if matches!(profile.curve, PointerCurveKind::Instant) || profile.duration_ms == 0 {
        return vec![(to[0], to[1], 0)];
    }
    let duration_ms = profile.duration_ms.clamp(16, 1500);
    let hz = f32::from(profile.sample_hz.clamp(30, 240));
    let steps = ((duration_ms as f32 / 1000.0) * hz).round().clamp(2.0, 120.0) as usize;
    let dt_ms = ((duration_ms as f32) / steps as f32).round().clamp(1.0, 50.0) as u16;
    let dx = (to[0] - from[0]) as f32;
    let dy = (to[1] - from[1]) as f32;

    let mut out = Vec::with_capacity(steps);
    for i in 1..=steps {
        let t = i as f32 / steps as f32;
        let eased = match profile.curve {
            PointerCurveKind::Instant => 1.0,
            PointerCurveKind::Linear => t,
            PointerCurveKind::MinimumJerk => t * t * t * (10.0 - 15.0 * t + 6.0 * t * t),
            PointerCurveKind::SystemAccel => {
                if t < 0.5 {
                    2.0 * t * t
                } else {
                    1.0 - (-2.0 * t + 2.0).powi(2) / 2.0
                }
            }
        };
        let px = (from[0] as f32 + dx * eased).round() as i32;
        let py = (from[1] as f32 + dy * eased).round() as i32;
        out.push((px, py, dt_ms));
    }
    out
}

// Local compatible helper until Wave 3 wires `crate::motion::segment_text_for_safe_typing`.
fn segment_text_local(text: &str) -> Vec<&str> {
    let mut segments = Vec::new();
    let mut start = 0usize;
    for (idx, ch) in text.char_indices() {
        if ch == '\n' || ch == '\r' || ch == '\t' {
            if idx > start {
                segments.push(&text[start..idx]);
            }
            segments.push(&text[idx..idx + ch.len_utf8()]);
            start = idx + ch.len_utf8();
        }
    }
    if start < text.len() {
        segments.push(&text[start..]);
    }
    segments
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keysym_name_mapping_covers_modifiers_arrows_fkeys_and_shifted_symbols() {
        assert_eq!(key_name_to_keysym_name("ctrl").as_deref(), Some("Control_L"));
        assert_eq!(key_name_to_keysym_name("ESC").as_deref(), Some("Escape"));
        assert_eq!(key_name_to_keysym_name("enter").as_deref(), Some("Return"));
        assert_eq!(key_name_to_keysym_name("pageup").as_deref(), Some("Page_Up"));
        assert_eq!(key_name_to_keysym_name("f12").as_deref(), Some("F12"));
        assert_eq!(key_name_to_keysym_name("f25"), None);
        assert_eq!(key_name_to_keysym_name("A").as_deref(), Some("A"));
        assert_eq!(key_name_to_keysym_name("!").as_deref(), Some("exclam"));
        assert_eq!(key_name_to_keysym_name("@").as_deref(), Some("at"));
        assert_eq!(key_name_to_keysym_name(" ").as_deref(), Some("space"));
        assert!(char_needs_shift('Z'));
        assert!(char_needs_shift('!'));
        assert!(!char_needs_shift('z'));
        assert!(!char_needs_shift('1'));
    }

    #[test]
    fn bgrx_and_masked_ximage_convert_to_opaque_rgba() {
        // 2x1 BGRX with row padding (stride = 12)
        let bgrx = [
            10u8, 20, 30, 0, // pixel 0: R=30, G=20, B=10
            40, 50, 60, 128, // pixel 1: R=60, G=50, B=40
            99, 99, 99, 99, // padding
        ];
        let rgba = convert_ximage_to_rgba(
            &bgrx,
            2,
            1,
            12,
            32,
            0x00ff_0000,
            0x0000_ff00,
            0x0000_00ff,
            false,
        )
        .unwrap();
        assert_eq!(rgba, vec![30, 20, 10, 255, 60, 50, 40, 255]);

        // 1x1 RGBX big-endian custom mask
        let rgbx_be = [200u8, 100, 50, 0];
        let rgba_be = convert_ximage_to_rgba(
            &rgbx_be,
            1,
            1,
            4,
            32,
            0xff00_0000,
            0x00ff_0000,
            0x0000_ff00,
            true,
        )
        .unwrap();
        assert_eq!(rgba_be, vec![200, 100, 50, 255]);
    }

    #[test]
    fn synthetic_suppression_window_distinguishes_ai_and_physical_events() {
        let sup = SyntheticSuppression::default();
        assert!(!sup.should_suppress(1_000_000, SYNTHETIC_SUPPRESS_WINDOW_US, false));

        sup.mark_injected(1_000_000, false);
        assert!(sup.should_suppress(1_040_000, SYNTHETIC_SUPPRESS_WINDOW_US, false));
        assert!(!sup.should_suppress(1_100_000, SYNTHETIC_SUPPRESS_WINDOW_US, false));
        // A physical Escape is NOT suppressed when the injected event was not Escape.
        assert!(!sup.should_suppress(1_010_000, SYNTHETIC_SUPPRESS_WINDOW_US, true));

        sup.mark_injected(2_000_000, true);
        assert!(sup.should_suppress(2_020_000, SYNTHETIC_SUPPRESS_WINDOW_US, true));
        assert!(!sup.should_suppress(2_100_000, SYNTHETIC_SUPPRESS_WINDOW_US, true));
        assert_eq!(sup.injected_counter.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn drag_interpolation_respects_instant_linear_and_curved_profiles() {
        let instant = PointerMotionProfile {
            curve: PointerCurveKind::Instant,
            ..Default::default()
        };
        assert_eq!(
            plan_drag_steps_local([0, 0], [100, 50], Some(&instant)),
            vec![(100, 50, 0)]
        );

        let linear = PointerMotionProfile {
            curve: PointerCurveKind::Linear,
            duration_ms: 100,
            sample_hz: 100,
            ..Default::default()
        };
        let steps = plan_drag_steps_local([0, 0], [100, 0], Some(&linear));
        assert!(steps.len() >= 2);
        assert_eq!(steps.last().map(|s| (s.0, s.1)), Some((100, 0)));

        let jerk = PointerMotionProfile {
            curve: PointerCurveKind::MinimumJerk,
            duration_ms: 120,
            sample_hz: 60,
            ..Default::default()
        };
        let jsteps = plan_drag_steps_local([10, 20], [210, 120], Some(&jerk));
        assert!(jsteps.len() >= 2);
        assert_eq!(jsteps.last().map(|s| (s.0, s.1)), Some((210, 120)));
    }

    #[test]
    fn text_segmentation_splits_control_chars_cleanly() {
        assert_eq!(
            segment_text_local("hello\nworld\t!"),
            vec!["hello", "\n", "world", "\t", "!"]
        );
        assert_eq!(segment_text_local(""), Vec::<&str>::new());
    }
}
