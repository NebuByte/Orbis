//! The taskbar as windows of its own. With Orbis full screen, every screen gets a bar at its foot: a thin window
//! that stays on top of everything and never takes the focus. Windows' own taskbar is left alone: the bar floats
//! just above it (at the bottom of the screen's work area), its window only as wide as its icons. It slides away
//! while a window covers its spot, leaving a thin glowing line, and comes back when the mouse rests on that line
//! (or touches the bottom edge, where Windows' taskbar hides itself), or once nothing covers it any more. With no
//! window there it simply stays. A full-screen window (a video, a game) hides it entirely, line and all, as Windows
//! does with its own taskbar.
//!
//! The bar's buttons come from the main page, the way the other screens' bars always have (bar.js): this module
//! only places the windows, hides and shows them.
//!
//! Its windows belong to the main thread, and this module moves them from others: always with the calls that only
//! post the change (SetWindowPos with SWP_ASYNCWINDOWPOS, ShowWindowAsync), never waiting on the main thread while
//! holding the bars' lock - the main thread may be waiting for that lock (the pages' calls), and both would hang.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use windows::core::{w, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::UI::Shell::{SHAppBarMessage, ABM_SETSTATE, APPBARDATA};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, FindWindowW, GetClassNameW, GetCursorPos, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible, IsZoomed,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, ShowWindowAsync, GWL_EXSTYLE, HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SW_HIDE, SW_SHOWNA, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
};

pub const PREFIX: &str = "bar-";
/// the bar on the main window's screen (that page's own buttons go there)
pub const MAIN: &str = "bar-main";
/// the bar window's height in logical pixels: the floating icons on their glass base, and the gap under them
const BAR: f64 = 80.0;
/// slid away, the window is just this tall: the glowing line that says the bar is there
const HINT: f64 = 8.0;
/// and at most this wide (logical pixels)
const HINT_W: f64 = 520.0;
/// the mouse rests on the line this many checks (of 120 ms) before the bar comes back: passing over it on the way
/// to Windows' taskbar doesn't bring it up
const DWELL: u8 = 2;
/// how long sliding away takes before the window shrinks to the line
const SLIDE: Duration = Duration::from_millis(220);
/// the width (logical pixels) a bar starts with, until its page says how wide its icons are
const START_W: f64 = 600.0;
/// with a right-click menu or the window list open, the window grows upward (and across the screen) to make room
const TALL: f64 = 560.0;
/// after the mouse leaves a bar that something covers, it stays this long before sliding away
const GRACE: Duration = Duration::from_millis(500);

struct Bar {
    hwnd: isize,
    /// the screen, in real pixels
    mon: RECT,
    /// where the bar stands: the bottom of the screen's work area (just above Windows' taskbar)
    floor: i32,
    scale: f64,
    /// the icons' width plus a margin, in real pixels (from the page)
    width: i32,
    shown: bool,
    /// when it last slid up or away
    since: Instant,
    /// a full-screen window covers it: no line either, the window is hidden
    full: bool,
    /// no buttons on it (a screen with no windows): the window stays hidden
    empty: bool,
    tall: bool,
    /// the last moment something wanted it up (the mouse at the edge or over it, a menu open)
    needed: Instant,
    /// checks in a row the mouse has been on the line
    hover: u8,
}

static BARS: Mutex<Option<HashMap<String, Bar>>> = Mutex::new(None);
static ON: AtomicBool = AtomicBool::new(false);
/// Orbis's own full-screen views (the main window, the other screens'): a window behind one of them covers nothing
static OURS: Mutex<Option<HashSet<isize>>> = Mutex::new(None);
/// the bars themselves and the keyboard, which are never in the way
static SKIP: Mutex<Option<HashSet<isize>>> = Mutex::new(None);
static WATCHER: OnceLock<()> = OnceLock::new();
/// one sync at a time: two at once would both make a screen's window (two bars of one name, one of them stranded)
static SYNCING: Mutex<()> = Mutex::new(());
static AGAIN: AtomicBool = AtomicBool::new(false);

fn hwnd(v: isize) -> HWND {
    HWND(v as *mut _)
}
fn px(v: f64, b: &Bar) -> i32 {
    (v * b.scale).round() as i32
}
/// Where a bar's window goes, centred on its screen and standing on the work area's bottom: up, the icons' width;
/// slid away, the line's height and width; with a menu open, the whole width and room above.
fn want_rect(b: &Bar) -> RECT {
    let mw = b.mon.right - b.mon.left;
    let (w, h) = if b.tall {
        (mw, px(TALL, b))
    } else if b.shown || b.since.elapsed() < SLIDE {
        (b.width.min(mw), px(BAR, b))
    } else {
        (b.width.min(mw).min(px(HINT_W, b)), px(HINT, b))
    };
    let left = b.mon.left + (mw - w) / 2;
    RECT { left, top: b.floor - h, right: left + w, bottom: b.floor }
}
/// The bar's spot when up (what a window has to overlap to cover it).
fn spot(b: &Bar) -> RECT {
    let mw = b.mon.right - b.mon.left;
    let w = b.width.min(mw);
    let left = b.mon.left + (mw - w) / 2;
    RECT { left, top: b.floor - px(BAR, b), right: left + w, bottom: b.floor }
}
/// The bottom of a screen's work area: the top of Windows' taskbar when it is at the bottom and stays up.
fn floor_of(mon: &RECT) -> i32 {
    let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    let centre = POINT { x: (mon.left + mon.right) / 2, y: (mon.top + mon.bottom) / 2 };
    let ok = unsafe { GetMonitorInfoW(MonitorFromPoint(centre, MONITOR_DEFAULTTONEAREST), &mut mi) }.as_bool();
    let work = mi.rcWork.bottom;
    if ok && mi.rcMonitor == *mon && work > mon.top + (mon.bottom - mon.top) / 2 && work <= mon.bottom {
        work
    } else {
        mon.bottom
    }
}
fn inside(p: &POINT, r: &RECT) -> bool {
    p.x >= r.left && p.x < r.right && p.y >= r.top && p.y <= r.bottom
}

/// Whether Orbis's bars are up (the other screens' views leave the bar to them then).
#[tauri::command]
pub fn bars_on() -> bool {
    ON.load(Ordering::SeqCst)
}

#[derive(serde::Serialize)]
pub struct Info {
    label: String,
    /// the screen, in real pixels: the main page puts the windows on this screen on this bar
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    /// up or slid away right now (a page that loads late missed the news)
    up: bool,
}
#[tauri::command]
pub async fn bar_info(window: tauri::WebviewWindow) -> Option<Info> {
    let label = window.label().to_string();
    let bars = BARS.lock().unwrap();
    let b = bars.as_ref()?.get(&label)?;
    Some(Info { x: b.mon.left, y: b.mon.top, w: b.mon.right - b.mon.left, h: b.mon.bottom - b.mon.top, up: b.shown, label })
}

/// The page's icons (and a margin for their glow) take this many logical pixels across: the window fits them.
#[tauri::command]
pub async fn bar_width(window: tauri::WebviewWindow, w: f64) {
    let label = window.label().to_string();
    let mut bars = BARS.lock().unwrap();
    let Some(b) = bars.as_mut().and_then(|m| m.get_mut(&label)) else { return };
    b.empty = w <= 0.0;
    let w = px(w.max(80.0), b).min(b.mon.right - b.mon.left);
    if w != b.width && !b.empty {
        b.width = w;
        place(b);
    }
}

/// A right-click menu or the window list opens (the bar grows upward to make room) or closes.
#[tauri::command]
pub async fn bar_tall(window: tauri::WebviewWindow, on: bool) {
    let label = window.label().to_string();
    let mut bars = BARS.lock().unwrap();
    let Some(b) = bars.as_mut().and_then(|m| m.get_mut(&label)) else { return };
    if b.tall == on {
        return;
    }
    b.tall = on;
    b.needed = Instant::now();
    place(b);
}

/// Put a bar where it belongs (only posted to the window's thread: see the top of this file).
fn place(b: &Bar) {
    let r = want_rect(b);
    unsafe {
        let _ = SetWindowPos(hwnd(b.hwnd), Some(HWND_TOPMOST), r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
}
fn show(h: isize, on: bool) {
    unsafe {
        let _ = ShowWindowAsync(hwnd(h), if on { SW_SHOWNOACTIVATE } else { SW_HIDE });
    }
}

/// Bring the bars to where they should be: one per screen while Orbis is full screen (and not the screen saver),
/// none otherwise. Cheap when nothing changed; runs with the other screens' views.
pub fn sync(app: &AppHandle) {
    let Ok(_one) = SYNCING.try_lock() else {
        AGAIN.store(true, Ordering::SeqCst); // the one running goes round again when it's done
        return;
    };
    loop {
        sync_once(app);
        if !AGAIN.swap(false, Ordering::SeqCst) {
            break;
        }
    }
}

fn sync_once(app: &AppHandle) {
    let want = crate::companion::main_up(app) && !crate::companion::saver_on(app);
    let monitors = if want { app.available_monitors().unwrap_or_default() } else { Vec::new() };
    let main_mon = app.get_webview_window("main").and_then(|w| w.current_monitor().ok().flatten()).map(|m| (m.position().x, m.position().y));
    // which screen is the main window's isn't known just now (it is moving, going full screen): next time, rather
    // than giving its bar a wrong name (its own buttons would go nowhere)
    if want && main_mon.is_none_or(|p| !monitors.iter().any(|m| (m.position().x, m.position().y) == p)) {
        return;
    }
    let mut keep: HashSet<String> = HashSet::new();
    for (i, m) in monitors.iter().enumerate() {
        let (pos, size) = (m.position(), m.size());
        let label = if main_mon == Some((pos.x, pos.y)) { MAIN.to_string() } else { format!("{PREFIX}{i}") };
        let mon = RECT { left: pos.x, top: pos.y, right: pos.x + size.width as i32, bottom: pos.y + size.height as i32 };
        keep.insert(label.clone());
        let known = BARS.lock().unwrap().as_ref().and_then(|m| m.get(&label).map(|b| (b.mon, b.scale)));
        if known == Some((mon, m.scale_factor())) && app.get_webview_window(&label).is_some() {
            continue;
        }
        let scale = m.scale_factor();
        let width = BARS.lock().unwrap().as_ref().and_then(|m| m.get(&label).map(|b| b.width)).unwrap_or((START_W * scale).round() as i32);
        let mut b = Bar { hwnd: 0, mon, floor: floor_of(&mon), scale, width, shown: true, since: Instant::now(), full: false, empty: false, tall: false, needed: Instant::now(), hover: 0 };
        let Some(h) = window(app, &label, &want_rect(&b), scale) else { continue };
        b.hwnd = h;
        place(&b);
        show(h, true);
        BARS.lock().unwrap().get_or_insert_with(HashMap::new).insert(label, b);
    }
    // bars of screens that went away (or all of them, when Orbis leaves full screen)
    let gone: Vec<String> = BARS.lock().unwrap().as_ref().map(|m| m.keys().filter(|k| !keep.contains(*k)).cloned().collect()).unwrap_or_default();
    for label in gone {
        if let Some(m) = BARS.lock().unwrap().as_mut() {
            m.remove(&label);
        }
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.destroy();
        }
    }
    // Orbis's own windows, which never count as covering a bar (Orbis Explorer's do: they are windows like any other)
    let handles = |f: &dyn Fn(&str) -> bool| -> HashSet<isize> { app.webview_windows().into_iter().filter(|(l, _)| f(l)).filter_map(|(_, w)| w.hwnd().ok().map(|h| h.0 as isize)).collect() };
    *OURS.lock().unwrap() = Some(handles(&|l| l == "main" || l.starts_with(crate::companion::PREFIX)));
    *SKIP.lock().unwrap() = Some(handles(&|l| l == "keyboard" || l.starts_with(PREFIX)));
    if ON.swap(want, Ordering::SeqCst) != want {
        let _ = app.emit("bars-on", want);
    }
    if want {
        WATCHER.get_or_init(|| {
            let app = app.clone();
            std::thread::spawn(move || watch(app));
        });
    }
}

/// The bar's window, made on its own screen from the start: made elsewhere and moved, the page inside would keep
/// the first screen's scale (small icons on a 150% laptop screen).
fn window(app: &AppHandle, label: &str, r: &RECT, scale: f64) -> Option<isize> {
    if let Some(w) = app.get_webview_window(label) {
        return w.hwnd().ok().map(|h| h.0 as isize);
    }
    // a new window's place is read in the main screen's units, its size in its own screen's
    let unit = app.primary_monitor().ok().flatten().map(|m| m.scale_factor()).unwrap_or(1.0);
    let w = crate::companion::browser_args(app)
        .into_iter()
        .fold(WebviewWindowBuilder::new(app, label, WebviewUrl::App("bar.html".into())), |b, a| b.additional_browser_args(&a))
        .title("Orbis taskbar")
        .position(r.left as f64 / unit, r.top as f64 / unit)
        .inner_size((r.right - r.left) as f64 / scale, (r.bottom - r.top) as f64 / scale)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .resizable(false)
        .visible(false)
        .focused(false)
        .focusable(false)
        .build()
        .map_err(|e| eprintln!("taskbar window: {e}"))
        .ok()?;
    let h = w.hwnd().ok()?.0 as isize;
    unsafe {
        let ex = GetWindowLongPtrW(hwnd(h), GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd(h), GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0) as isize);
    }
    Some(h)
}

/// Orbis is closing.
pub fn stop() {
    ON.store(false, Ordering::SeqCst);
    give_back();
}

// ---------- sliding away and back ----------

#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(hwnd: isize, attr: u32, value: *mut core::ffi::c_void, size: u32) -> i32;
}
const DWMWA_CLOAKED: u32 = 14;

/// The windows that can be in a bar's way, front to back: real windows (Orbis Explorer's too) and Orbis's own
/// full-screen views (marked), shown, not minimised, not hidden by Windows (another virtual desktop, a suspended
/// app), not tool windows or the desktop.
struct Win {
    r: RECT,
    /// one of Orbis's own full-screen views
    ours: bool,
    /// maximized (a window that fills the screen without being maximized is a full-screen one)
    zoomed: bool,
}
fn windows_front_to_back() -> Vec<Win> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let out = &mut *(l.0 as *mut (Vec<Win>, HashSet<isize>, HashSet<isize>));
        let id = h.0 as isize;
        if !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() || out.2.contains(&id) {
            return true.into();
        }
        let ours = out.1.contains(&id);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
        if !ours && ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0 | WS_EX_TRANSPARENT.0) != 0 {
            return true.into();
        }
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(id, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4) == 0 && cloaked != 0 {
            return true.into();
        }
        let mut class = [0u16; 64];
        let n = GetClassNameW(h, &mut class) as usize;
        let class = String::from_utf16_lossy(&class[..n]);
        if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Windows.UI.Core.CoreWindow" | "XamlExplorerHostIslandWindow" | "TopLevelWindowForOverflowXamlIsland") {
            return true.into();
        }
        let mut r = RECT::default();
        if GetWindowRect(h, &mut r).is_ok() && r.right - r.left > 40 && r.bottom - r.top > 40 {
            out.0.push(Win { r, ours, zoomed: IsZoomed(h).as_bool() });
        }
        true.into()
    }
    let ours = OURS.lock().unwrap().clone().unwrap_or_default();
    let skip = SKIP.lock().unwrap().clone().unwrap_or_default();
    let mut acc: (Vec<Win>, HashSet<isize>, HashSet<isize>) = (Vec::new(), ours, skip);
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut acc as *mut _ as isize));   // front to back
    }
    acc.0
}

/// The frontmost window over a bar's spot, when it is another program's (or Orbis Explorer's), not one of Orbis's
/// own full-screen views.
fn covering<'a>(wins: &'a [Win], spot: &RECT) -> Option<&'a Win> {
    wins.iter().find(|w| overlaps(&w.r, spot, 6)).filter(|w| !w.ours)
}

fn overlaps(a: &RECT, b: &RECT, min_h: i32) -> bool {
    let w = a.right.min(b.right) - a.left.max(b.left);
    let h = a.bottom.min(b.bottom) - a.top.max(b.top);
    w > 40 && h >= min_h
}

fn watch(app: AppHandle) {
    let mut tick: u32 = 0;
    loop {
        std::thread::sleep(Duration::from_millis(120));
        if !ON.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(400));
            continue;
        }
        tick = tick.wrapping_add(1);
        let wins = windows_front_to_back();
        let mut cur = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut cur);
        }
        let mut changes: Vec<(String, bool)> = Vec::new();
        {
            let mut bars = BARS.lock().unwrap();
            let Some(map) = bars.as_mut() else { continue };
            for (label, b) in map.iter_mut() {
                if tick % 25 == 1 {
                    b.floor = floor_of(&b.mon); // Windows' taskbar moved, grew, or was set to hide itself
                }
                let front = covering(&wins, &spot(b));
                let covered = front.is_some();
                // a full-screen window (a video, a game): no line and no coming back at the edge, as with Windows'
                // own taskbar
                b.full = front.is_some_and(|w| !w.zoomed && w.r.left <= b.mon.left && w.r.top <= b.mon.top && w.r.right >= b.mon.right && w.r.bottom >= b.mon.bottom);
                let on_screen = cur.x >= b.mon.left && cur.x < b.mon.right;
                // the screen's bottom edge, only where Windows' taskbar isn't (going to it mustn't bring this up)
                let at_edge = on_screen && b.floor >= b.mon.bottom - 2 && cur.y >= b.mon.bottom - 3 && cur.y <= b.mon.bottom;
                // over the bar, or resting on the line it left
                let on = !b.full && !b.empty && inside(&cur, &want_rect(b));
                b.hover = if on && !b.shown { b.hover.saturating_add(1) } else { 0 };
                let over = on && (b.shown || b.hover >= DWELL);
                if !b.full && !b.empty && (at_edge || over || b.tall) {
                    b.needed = Instant::now();
                }
                let up = !covered || (!b.full && b.needed.elapsed() < GRACE);
                if up != b.shown {
                    b.shown = up;
                    b.since = Instant::now();
                    changes.push((label.clone(), up));
                    if up && !b.empty {
                        show(b.hwnd, true);
                        place(b);
                    }
                    continue;
                }
                // slid away under a full-screen window, it goes out of sight once the slide is over
                let visible = !b.empty && (b.shown || !b.full || b.since.elapsed() < SLIDE);
                let is_visible = unsafe { IsWindowVisible(hwnd(b.hwnd)) }.as_bool();
                let mut r = RECT::default();
                if visible != is_visible {
                    // (also: a new window's page, once ready, can hide it again)
                    show(b.hwnd, visible);
                    if visible {
                        place(b);
                    }
                } else if visible && unsafe { GetWindowRect(hwnd(b.hwnd), &mut r) }.is_ok() && r != want_rect(b) {
                    // the slide is over: down to the line. And Windows rescales a window that lands on a screen of
                    // another scale after it was placed: put it back exactly (the page inside then has that
                    // screen's scale)
                    place(b);
                } else if visible && tick % 16 == 0 {
                    // another always-on-top window may have come in front of it
                    unsafe {
                        let _ = SetWindowPos(hwnd(b.hwnd), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                    }
                }
            }
        }
        for (label, up) in changes {
            let _ = app.emit_to(label.as_str(), "bar-slide", up);
        }
        if tick % 25 == 0 {
            // now and then each page hears it again: one that missed the news (still loading, say) catches up
            let now: Vec<(String, bool)> = BARS.lock().unwrap().as_ref().map(|m| m.iter().map(|(l, b)| (l.clone(), b.shown)).collect()).unwrap_or_default();
            for (label, up) in now {
                let _ = app.emit_to(label.as_str(), "bar-slide", up);
            }
        }
    }
}

// ---------- Windows' own taskbar ----------
const BACKUP: &str = r"Software\Orbis";
const BACKUP_VALUE: &str = "TaskbarStateBefore";

fn tray_windows() -> Vec<HWND> {
    let mut v = Vec::new();
    unsafe {
        if let Ok(t) = FindWindowW(w!("Shell_TrayWnd"), None) {
            v.push(t);
        }
        let mut after: Option<HWND> = None;
        while let Ok(t) = FindWindowExW(None, after, w!("Shell_SecondaryTrayWnd"), None) {
            if t.is_invalid() {
                break;
            }
            v.push(t);
            after = Some(t);
        }
    }
    v
}

/// Earlier versions set Windows' taskbar to hide itself while the bars were up, keeping what it was in the
/// registry. Orbis doesn't touch it any more: if that note is still there (a crash, a version that never got to
/// give it back), the taskbar gets its own setting back, once.
fn give_back() {
    use winreg::{enums::HKEY_CURRENT_USER, enums::KEY_READ, enums::KEY_WRITE, RegKey};
    let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(BACKUP, KEY_READ | KEY_WRITE) else { return };
    let Ok(before) = key.get_value::<u32, _>(BACKUP_VALUE) else { return };
    let trays = tray_windows();
    if let Some(main) = trays.first().copied() {
        unsafe {
            let mut abd = APPBARDATA { cbSize: std::mem::size_of::<APPBARDATA>() as u32, hWnd: main, lParam: LPARAM(before as isize), ..Default::default() };
            SHAppBarMessage(ABM_SETSTATE, &mut abd);
            for t in &trays {
                if !IsWindowVisible(*t).as_bool() {
                    let _ = ShowWindow(*t, SW_SHOWNA);
                }
            }
        }
    }
    let _ = key.delete_value(BACKUP_VALUE);
}

/// At start: Windows' taskbar back, if an earlier version left it hidden.
pub fn mend() {
    give_back();
}
