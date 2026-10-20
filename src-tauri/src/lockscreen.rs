//! The locked PC. Windows turns the screen off one minute after you lock it (its hidden "console lock
//! display off timeout"), and changing that setting stops the lock-screen slideshow. So the Orbis screen
//! saver over a locked PC keeps the display on - the way a playing video does - for as long as your own
//! "turn off my screen after" time, then lets Windows turn it off. Only that copy holds it, and only once
//! it runs: held any earlier, the same request keeps Windows from starting the screen saver at all.

use std::time::{Duration, Instant};

#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);
const SUB_VIDEO: Guid = Guid(0x7516b95f, 0xf776, 0x4464, [0x8c, 0x53, 0x06, 0x16, 0x7f, 0x40, 0xcc, 0x99]);
const VIDEO_IDLE: Guid = Guid(0x3c0bc021, 0xc8a8, 0x4e07, [0xa9, 0x73, 0x6b, 0x14, 0xcb, 0xcb, 0x2b, 0x7e]);
const ES_CONTINUOUS: u32 = 0x8000_0000;
const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;

#[link(name = "wtsapi32")]
extern "system" {
    fn WTSQuerySessionInformationW(server: isize, session: u32, class: i32, buf: *mut *mut u8, bytes: *mut u32) -> i32;
    fn WTSFreeMemory(p: *mut u8);
}
#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(flags: u32) -> u32;
    fn LocalFree(h: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
}
#[link(name = "powrprof")]
extern "system" {
    fn PowerGetActiveScheme(root: isize, scheme: *mut *mut Guid) -> u32;
    fn PowerReadACValueIndex(root: isize, scheme: *const Guid, sub: *const Guid, setting: *const Guid, value: *mut u32) -> u32;
    fn PowerReadDCValueIndex(root: isize, scheme: *const Guid, sub: *const Guid, setting: *const Guid, value: *mut u32) -> u32;
}

/// Is this session locked? (WTSSessionInfoEx: SessionFlags is 0 when locked, 1 when not)
pub fn locked() -> bool {
    let (mut buf, mut n) = (std::ptr::null_mut(), 0u32);
    unsafe {
        if WTSQuerySessionInformationW(0, u32::MAX, 25, &mut buf, &mut n) == 0 || buf.is_null() {
            return false;
        }
        let flags = if n >= 20 { (buf.add(16) as *const i32).read_unaligned() } else { 1 };
        WTSFreeMemory(buf);
        flags == 0
    }
}

/// Your "turn off my screen after" time for the power source in use now, in seconds (0 = never).
fn screen_off_after() -> u32 {
    let battery = crate::sys::on_battery();
    unsafe {
        let mut scheme = std::ptr::null_mut();
        if PowerGetActiveScheme(0, &mut scheme) != 0 || scheme.is_null() {
            return 600;
        }
        let mut v = 600u32;
        let r = if battery {
            PowerReadDCValueIndex(0, scheme, &SUB_VIDEO, &VIDEO_IDLE, &mut v)
        } else {
            PowerReadACValueIndex(0, scheme, &SUB_VIDEO, &VIDEO_IDLE, &mut v)
        };
        LocalFree(scheme.cast());
        if r == 0 {
            v
        } else {
            600
        }
    }
}

/// Watch for the PC being locked, and keep the display on while it is, up to your screen-off time.
pub fn start() {
    std::thread::spawn(|| {
        let (mut since, mut holding): (Option<Instant>, bool) = (None, false);
        loop {
            match (locked(), since) {
                (true, None) => since = Some(Instant::now()),
                (false, Some(_)) => since = None,
                _ => {}
            }
            let want = since.is_some_and(|t| match screen_off_after() {
                0 => true,
                s => t.elapsed() < Duration::from_secs(s as u64),
            });
            if want != holding {
                // the request belongs to this thread, which lives as long as Orbis does
                unsafe { SetThreadExecutionState(if want { ES_CONTINUOUS | ES_DISPLAY_REQUIRED } else { ES_CONTINUOUS }) };
                holding = want;
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}
