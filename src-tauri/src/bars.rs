//! The taskbar as windows of its own. With Orbis full screen, every screen gets a bar at its foot: a thin window
//! that stays on top of everything and never takes the focus. Windows' own taskbar is set to hide itself and kept
//! out of sight meanwhile, so a maximized window fills the whole screen. A bar slides away while a window covers its
//! spot (a maximized one, a full-screen video, a game) and comes back when the mouse touches the bottom edge of that
//! screen, or once nothing covers it any more. With no window there it simply stays.
//!
//! The bar's buttons come from the main page, the way the other screens' bars always have (bar.js): this module
//! only places the windows, hides and shows them, and gives Windows' taskbar back when Orbis leaves full screen or
//! closes (also after a crash, at the next start).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use windows::core::{w, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::UI::Shell::{SHAppBarMessage, ABM_GETSTATE, ABM_SETSTATE, APPBARDATA};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, FindWindowW, GetClassNameW, GetCursorPos, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_HIDE, SW_SHOWNA, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
};

pub const PREFIX: &str = "bar-";
/// the bar on the main window's screen (that page's own buttons go there)
pub const MAIN: &str = "bar-main";
/// the bar's height in logical pixels: the band and the icons
const BAR: f64 = 56.0;
/// with a right-click menu or the window list open, the window grows upward to make room for it
const TALL: f64 = 560.0;
/// after the mouse leaves a bar that something covers, it stays this long before sliding away
const GRACE: Duration = Duration::from_millis(500);

struct Bar {
    hwnd: isize,
    /// the screen, in real pixels
    mon: RECT,
    scale: f64,
    shown: bool,
    tall: bool,
    /// the last moment something wanted it up (the mouse at the edge or over it, a menu open)
    needed: Instant,
}

static BARS: Mutex<Option<HashMap<String, Bar>>> = Mutex::new(None);
static ON: AtomicBool = AtomicBool::new(false);
/// Orbis's own full-screen views (the main window, the other screens'): a window behind one of them covers nothing
static OURS: Mutex<Option<HashSet<isize>>> = Mutex::new(None);
/// the bars themselves and the keyboard, which are never in the way
static SKIP: Mutex<Option<HashSet<isize>>> = Mutex::new(None);
static WATCHER: OnceLock<()> = OnceLock::new();

fn hwnd(v: isize) -> HWND {
    HWND(v as *mut _)
}
fn bar_h(b: &Bar) -> i32 {
    ((if b.tall { TALL } else { BAR }) * b.scale).round() as i32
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
}
#[tauri::command]
pub fn bar_info(window: tauri::WebviewWindow) -> Option<Info> {
    let label = window.label().to_string();
    let bars = BARS.lock().unwrap();
    let b = bars.as_ref()?.get(&label)?;
    Some(Info { x: b.mon.left, y: b.mon.top, w: b.mon.right - b.mon.left, h: b.mon.bottom - b.mon.top, label })
}

/// A right-click menu or the window list opens (the bar grows upward to make room) or closes.
#[tauri::command]
pub fn bar_tall(window: tauri::WebviewWindow, on: bool) {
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

fn place(b: &Bar) {
    let h = bar_h(b);
    unsafe {
        let _ = SetWindowPos(hwnd(b.hwnd), Some(HWND_TOPMOST), b.mon.left, b.mon.bottom - h, b.mon.right - b.mon.left, h, SWP_NOACTIVATE);
    }
}

/// Bring the bars to where they should be: one per screen while Orbis is full screen (and not the screen saver),
/// none otherwise. Cheap when nothing changed; runs with the other screens' views.
pub fn sync(app: &AppHandle) {
    let want = crate::companion::main_up(app) && !crate::companion::saver_on(app);
    let monitors = if want { app.available_monitors().unwrap_or_default() } else { Vec::new() };
    let main_mon = app.get_webview_window("main").and_then(|w| w.current_monitor().ok().flatten()).map(|m| (m.position().x, m.position().y));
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
        let Some(h) = window(app, &label, &mon, m.scale_factor()) else { continue };
        let b = Bar { hwnd: h, mon, scale: m.scale_factor(), shown: true, tall: false, needed: Instant::now() };
        place(&b);
        unsafe {
            let _ = ShowWindow(hwnd(h), SW_SHOWNOACTIVATE);
        }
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
    windows_taskbar(want);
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
fn window(app: &AppHandle, label: &str, mon: &RECT, scale: f64) -> Option<isize> {
    if let Some(w) = app.get_webview_window(label) {
        return w.hwnd().ok().map(|h| h.0 as isize);
    }
    // a new window's place is read in the main screen's units, its size in its own screen's
    let unit = app.primary_monitor().ok().flatten().map(|m| m.scale_factor()).unwrap_or(1.0);
    let w = crate::companion::browser_args(app)
        .into_iter()
        .fold(WebviewWindowBuilder::new(app, label, WebviewUrl::App("bar.html".into())), |b, a| b.additional_browser_args(&a))
        .title("Orbis taskbar")
        .position(mon.left as f64 / unit, (mon.bottom as f64 - BAR * scale) / unit)
        .inner_size((mon.right - mon.left) as f64 / scale, BAR)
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

/// Orbis is closing: Windows' taskbar comes back.
pub fn stop() {
    ON.store(false, Ordering::SeqCst);
    windows_taskbar(false);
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
fn windows_front_to_back() -> Vec<(RECT, bool)> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let out = &mut *(l.0 as *mut (Vec<(RECT, bool)>, HashSet<isize>, HashSet<isize>));
        let id = h.0 as isize;
        if !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() || out.2.contains(&id) {
            return true.into();
        }
        let ours = out.1.contains(&id);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
        if !ours && ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) != 0 {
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
            out.0.push((r, ours));
        }
        true.into()
    }
    let ours = OURS.lock().unwrap().clone().unwrap_or_default();
    let skip = SKIP.lock().unwrap().clone().unwrap_or_default();
    let mut acc: (Vec<(RECT, bool)>, HashSet<isize>, HashSet<isize>) = (Vec::new(), ours, skip);
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut acc as *mut _ as isize));   // front to back
    }
    acc.0
}

/// Something covers the strip: the frontmost window over it is another program's (or Orbis Explorer's), not one
/// of Orbis's own full-screen views.
fn covered(wins: &[(RECT, bool)], strip: &RECT) -> bool {
    wins.iter().find(|(r, _)| overlaps(r, strip, 6)).is_some_and(|(_, ours)| !ours)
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
                let full = (BAR * b.scale).round() as i32;
                let strip = RECT { left: b.mon.left, top: b.mon.bottom - full, right: b.mon.right, bottom: b.mon.bottom };
                let covered = covered(&wins, &strip);
                let on_screen = cur.x >= b.mon.left && cur.x < b.mon.right;
                let at_edge = on_screen && cur.y >= b.mon.bottom - 3 && cur.y <= b.mon.bottom;
                let over = b.shown && on_screen && cur.y >= b.mon.bottom - bar_h(b) && cur.y <= b.mon.bottom;
                if at_edge || over || b.tall {
                    b.needed = Instant::now();
                }
                let up = !covered || b.needed.elapsed() < GRACE;
                if up != b.shown {
                    b.shown = up;
                    changes.push((label.clone(), up));
                    unsafe {
                        if up {
                            let _ = ShowWindow(hwnd(b.hwnd), SW_SHOWNOACTIVATE);
                            place(b);
                        }
                    }
                } else if up {
                    // Windows rescales a window that lands on a screen of another scale after it was placed: put
                    // it back exactly (the page inside then has that screen's scale)
                    let mut r = RECT::default();
                    let h = bar_h(b);
                    let want = RECT { left: b.mon.left, top: b.mon.bottom - h, right: b.mon.right, bottom: b.mon.bottom };
                    if !unsafe { IsWindowVisible(hwnd(b.hwnd)) }.as_bool() {
                        // a new window's page, once ready, can hide it again: up means visible
                        unsafe {
                            let _ = ShowWindow(hwnd(b.hwnd), SW_SHOWNOACTIVATE);
                        }
                        place(b);
                    } else if unsafe { GetWindowRect(hwnd(b.hwnd), &mut r) }.is_ok() && r != want {
                        place(b);
                    } else if tick % 16 == 0 {
                        // another always-on-top window may have come in front of it
                        unsafe {
                            let _ = SetWindowPos(hwnd(b.hwnd), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                        }
                    }
                }
            }
        }
        for (label, up) in changes {
            let _ = app.emit_to(label.as_str(), "bar-slide", up);
            if !up {
                // out of the way once it has slid down (unless it came back meanwhile)
                let label2 = label.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(200));
                    let bars = BARS.lock().unwrap();
                    if let Some(b) = bars.as_ref().and_then(|m| m.get(&label2)) {
                        if !b.shown {
                            unsafe {
                                let _ = ShowWindow(hwnd(b.hwnd), SW_HIDE);
                            }
                        }
                    }
                });
            }
        }
        if tick % 25 == 0 {
            windows_taskbar(true); // Explorer restarted brings its taskbar back: out of sight again
        }
    }
}

// ---------- Windows' own taskbar ----------
const BACKUP: &str = r"Software\Orbis";
const BACKUP_VALUE: &str = "TaskbarStateBefore";
const ABS_AUTOHIDE: u32 = 1;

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

/// While Orbis's bars are up: Windows' taskbar hides itself (so maximized windows fill the screen) and stays out of
/// sight. Otherwise it gets its own setting back. What it was is kept in the registry until then, so a crash is
/// mended at the next start.
fn windows_taskbar(hide: bool) {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let Ok((key, _)) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(BACKUP) else { return };
    let saved: Option<u32> = key.get_value(BACKUP_VALUE).ok();
    let trays = tray_windows();
    let Some(main) = trays.first().copied() else { return };
    unsafe {
        let mut abd = APPBARDATA { cbSize: std::mem::size_of::<APPBARDATA>() as u32, hWnd: main, ..Default::default() };
        let now = SHAppBarMessage(ABM_GETSTATE, &mut abd) as u32;
        if hide {
            if saved.is_none() {
                let _ = key.set_value(BACKUP_VALUE, &now);
            }
            if now & ABS_AUTOHIDE == 0 {
                abd.lParam = LPARAM((now | ABS_AUTOHIDE) as isize);
                SHAppBarMessage(ABM_SETSTATE, &mut abd);
            }
            for t in &trays {
                if IsWindowVisible(*t).as_bool() {
                    let _ = ShowWindow(*t, SW_HIDE);
                }
            }
        } else if let Some(before) = saved {
            abd.lParam = LPARAM(before as isize);
            SHAppBarMessage(ABM_SETSTATE, &mut abd);
            for t in &trays {
                let _ = ShowWindow(*t, SW_SHOWNA);
            }
            let _ = key.delete_value(BACKUP_VALUE);
        }
    }
}

/// At start: Windows' taskbar back, if Orbis didn't get to give it back last time.
pub fn mend() {
    windows_taskbar(false);
}
