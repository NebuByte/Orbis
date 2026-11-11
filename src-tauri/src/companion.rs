//! Other screens. In full screen the globe stays on the main screen; each other screen you turn on gets
//! a companion view (companion.html), full screen in its own window, sized and scaled for that screen:
//! big or small, any resolution or scaling, left, right, above or below, landscape or portrait.
//! - Which screens: the first time Orbis goes full screen with more than one screen (or with a set of
//!   screens it hasn't seen), the page asks, showing the screens as they are arranged. The choice is
//!   kept per set of screens, so F11 brings back the same screens until one is added or removed.
//! - In a window, Orbis is on its own screen only.
//! - One other screen shows all the panels; more share them out (the biggest gets the preview of what
//!   the main screen points at and today's activity, the next the PC's health and the news, any further
//!   ones a clock).
//! - The screen saver covers every screen, chosen or not, with a clock and the PC's health.
//! A watcher follows screens being plugged in, unplugged, turned or rearranged, the main window going to
//! the tray or out of full screen, and the choice.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Monitor, WebviewUrl, WebviewWindowBuilder};

pub const PREFIX: &str = "companion-";
/// more screens than this get nothing (a wall of eight monitors is not what this is for)
const MAX: usize = 6;

/// a screen, by where it is and its size in real pixels
pub fn sid(m: &Monitor) -> String {
    format!("{},{},{},{}", m.position().x, m.position().y, m.size().width, m.size().height)
}
/// the set of screens connected now (the key a choice is kept under)
fn config_of(all: &[Monitor]) -> String {
    let mut v: Vec<String> = all.iter().map(sid).collect();
    v.sort();
    v.join(";")
}
/// the main window's screen and every screen
fn layout(app: &AppHandle) -> Option<(Monitor, Vec<Monitor>)> {
    let main = app.get_webview_window("main")?;
    let here = main.current_monitor().ok().flatten()?;
    let all = app.available_monitors().ok()?;
    Some((here, all))
}

struct Mem {
    /// the role each window was last given
    roles: HashMap<String, &'static str>,
    /// the last set of screens the page was asked about (asked once per set)
    asked: String,
    /// other screens are showing Orbis's panels (the main screen then leaves its side panels to them)
    others: bool,
}
fn mem() -> &'static Mutex<Mem> {
    static M: OnceLock<Mutex<Mem>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(Mem { roles: HashMap::new(), asked: String::new(), others: false }))
}

pub(crate) fn saver_on(app: &AppHandle) -> bool {
    app.state::<crate::Saver>().active.load(std::sync::atomic::Ordering::SeqCst)
}
/// the main window is full screen and on show
pub(crate) fn main_up(app: &AppHandle) -> bool {
    let Some(main) = app.get_webview_window("main") else { return false };
    crate::settings_of(app).kiosk && main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(true)
}
/// what each screen shows: everything when there is one other screen, otherwise shared out
fn role(i: usize, n: usize) -> &'static str {
    match (n, i) {
        (1, _) => "all",
        (_, 0) => "focus",
        (_, 1) => "status",
        _ => "clock",
    }
}

/// the screens that get a view now, biggest first (ties: left-most, then top-most)
fn active(app: &AppHandle) -> Vec<Monitor> {
    let Some((here, all)) = layout(app) else { return Vec::new() };
    let saver = saver_on(app);
    if !saver && !main_up(app) {
        return Vec::new();
    }
    let s = crate::settings_of(app);
    let cfg = config_of(&all);
    let chosen = s.screens.get(&cfg);
    let others: Vec<Monitor> = all.into_iter().filter(|m| m.position() != here.position()).collect();
    if !saver && chosen.is_none() && !others.is_empty() {
        // a set of screens not seen before: ask which ones (once)
        let mut m = mem().lock().unwrap();
        if m.asked != cfg {
            m.asked = cfg.clone();
            let _ = app.emit_to("main", "screens-ask", ());
        }
    }
    let mut v: Vec<Monitor> = others.into_iter().filter(|m| saver || chosen.is_some_and(|c| c.contains(&sid(m)))).collect();
    v.sort_by_key(|m| (std::cmp::Reverse(m.size().width as u64 * m.size().height as u64), m.position().x, m.position().y));
    v.truncate(MAX);
    v
}

/// The browser switches for a new window: the same as the main window's (tauri.conf.json). All of
/// Orbis's windows share one WebView2 browser, which starts only once, and WebView2 refuses a window
/// that asks for it with different switches.
pub(crate) fn browser_args(app: &AppHandle) -> Option<String> {
    app.config().app.windows.iter().find(|w| w.label == "main").and_then(|w| w.additional_browser_args.clone())
}

/// Bring every view to where it should be (or put them away). Cheap when nothing changed.
pub fn sync(app: &AppHandle) {
    let screens = active(app);
    let saver = saver_on(app);
    let n = screens.len();
    let mut shown_new = false;
    for (i, m) in screens.iter().enumerate() {
        let label = format!("{PREFIX}{i}");
        let role = role(i, n);
        let w = match app.get_webview_window(&label) {
            Some(w) => w,
            None => match browser_args(app)
                .into_iter()
                .fold(WebviewWindowBuilder::new(app, &label, WebviewUrl::App(format!("companion.html?role={role}").into())), |b, a| b.additional_browser_args(&a))
                .title("Orbis")
                .decorations(false)
                .skip_taskbar(true)
                .visible(false)
                .focused(false)
                .build()
            {
                Ok(w) => w,
                Err(e) => {
                    eprintln!("other screen: {e}");
                    continue;
                }
            },
        };
        // the same window may change role when a screen comes or goes (a new one has it in its address)
        let before = mem().lock().unwrap().roles.insert(label.clone(), role);
        if before.is_some_and(|b| b != role) {
            let _ = app.emit_to(label.as_str(), "companion-role", role);
        }
        let on_it = w.current_monitor().ok().flatten().map(|c| c.position() == m.position() && c.size() == m.size()).unwrap_or(false);
        if !on_it || !w.is_fullscreen().unwrap_or(false) {
            let _ = w.set_fullscreen(false);
            let _ = w.set_position(*m.position());
            let _ = w.set_fullscreen(true);
        }
        let _ = w.set_always_on_top(saver);
        if !w.is_visible().unwrap_or(false) {
            let _ = w.show();
            shown_new = true;
        }
    }
    for i in n..MAX {
        if let Some(w) = app.get_webview_window(&format!("{PREFIX}{i}")) {
            if w.is_visible().unwrap_or(false) {
                let _ = w.hide();
            }
        }
    }
    // the main screen hands its stats and apps to the other screens while they show Orbis
    let others = n > 0 && !saver;
    let changed = {
        let mut m = mem().lock().unwrap();
        std::mem::replace(&mut m.others, others) != others
    };
    if changed {
        let _ = app.emit_to("main", "others", others);
    }
    // showing them must not take the keyboard from the main screen
    if shown_new && !saver {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
    }
    // the taskbar's own windows follow the same screens
    crate::bars::sync(app);
}

/// Watch screens, the main window and the choice, every second and a half.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3)); // the main window first (it starts the browser)
        loop {
            sync(&app);
            std::thread::sleep(Duration::from_millis(1500));
        }
    });
}

// ---------------------------------------------------------------- real sizes
// The chooser draws the screens at their real size (a 16" laptop with many pixels is still smaller
// than a 27" monitor). Every monitor tells Windows its size in its EDID; Windows keeps that under the
// monitor's device key in the registry.
#[repr(C)]
struct DisplayDevice {
    cb: u32,
    name: [u16; 32],
    string: [u16; 128],
    flags: u32,
    id: [u16; 128],
    key: [u16; 128],
}
#[link(name = "user32")]
extern "system" {
    fn EnumDisplayDevicesW(device: *const u16, num: u32, dd: *mut DisplayDevice, flags: u32) -> i32;
}
const EDD_GET_DEVICE_INTERFACE_NAME: u32 = 1;
/// the screen's visible width and height in millimetres, as its EDID says
fn edid_mm(m: &Monitor) -> Option<(u32, u32)> {
    let name: Vec<u16> = m.name()?.encode_utf16().chain(Some(0)).collect();
    let mut dd = DisplayDevice { cb: std::mem::size_of::<DisplayDevice>() as u32, name: [0; 32], string: [0; 128], flags: 0, id: [0; 128], key: [0; 128] };
    if unsafe { EnumDisplayDevicesW(name.as_ptr(), 0, &mut dd, EDD_GET_DEVICE_INTERFACE_NAME) } == 0 {
        return None;
    }
    // \?\DISPLAY#BOE0A9C#4&2f4c7b1b&0&UID8388688#{e6f07b5f-...} -> Enum\DISPLAY\BOE0A9C\4&2f4c7b1b&0&UID8388688
    let id = String::from_utf16_lossy(&dd.id[..dd.id.iter().position(|&c| c == 0).unwrap_or(dd.id.len())]);
    let parts: Vec<&str> = id.split('#').collect();
    if parts.len() < 3 {
        return None;
    }
    let key = format!(r"SYSTEM\CurrentControlSet\Enum\DISPLAY\{}\{}\Device Parameters", parts[1], parts[2]);
    let edid: Vec<u8> = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(key).ok()?.get_raw_value("EDID").ok()?.bytes;
    if edid.len() < 128 {
        return None;
    }
    // the first detailed timing block says it in millimetres; the basic block only in whole centimetres
    let (w, h) = ((edid[66] as u32) | ((edid[68] as u32 & 0xF0) << 4), (edid[67] as u32) | ((edid[68] as u32 & 0x0F) << 8));
    if w >= 100 && h >= 60 {
        return Some((w, h));
    }
    let (w, h) = (edid[21] as u32 * 10, edid[22] as u32 * 10);
    (w >= 100 && h >= 60).then_some((w, h))
}
/// real size in millimetres, matched to how the screen is turned (an EDID describes it in landscape);
/// without an EDID, a guess from the pixels and Windows' scaling (Windows scales to about 96 dots an inch)
fn size_mm(m: &Monitor) -> (u32, u32, bool) {
    let (pw, ph) = (m.size().width, m.size().height);
    if let Some((a, b)) = edid_mm(m) {
        let (w, h) = if (pw >= ph) == (a >= b) { (a, b) } else { (b, a) };
        return (w, h, true);
    }
    let k = 25.4 / 96.0 / m.scale_factor();
    ((pw as f64 * k) as u32, (ph as f64 * k) as u32, false)
}

#[derive(Serialize)]
pub struct Screen {
    pub id: String,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub scale: f64,
    /// real size in millimetres (exact: from the monitor itself; otherwise a guess)
    pub mm_w: u32,
    pub mm_h: u32,
    pub exact: bool,
    /// Orbis's own screen (the globe)
    pub main: bool,
    pub on: bool,
}
#[derive(Serialize)]
pub struct Screens {
    /// a choice was already made for this set of screens
    pub chosen: bool,
    pub list: Vec<Screen>,
}
/// The screens connected now, as they are arranged, and which ones are on.
#[tauri::command]
pub fn screens(app: AppHandle) -> Screens {
    let Some((here, all)) = layout(&app) else { return Screens { chosen: false, list: Vec::new() } };
    let s = crate::settings_of(&app);
    let chosen = s.screens.get(&config_of(&all));
    Screens {
        chosen: chosen.is_some(),
        list: all
            .iter()
            .map(|m| (m, size_mm(m)))
            .map(|(m, (mm_w, mm_h, exact))| Screen {
                id: sid(m),
                mm_w,
                mm_h,
                exact,
                x: m.position().x,
                y: m.position().y,
                w: m.size().width,
                h: m.size().height,
                scale: m.scale_factor(),
                main: m.position() == here.position(),
                on: chosen.is_some_and(|c| c.contains(&sid(m))),
            })
            .collect(),
    }
}
/// Which other screens get Orbis's panels with the screens connected now (kept for this set of screens).
#[tauri::command]
pub fn set_screens(on: Vec<String>, app: AppHandle) -> Result<(), String> {
    let (_, all) = layout(&app).ok_or("No screens found.")?;
    let mut map = crate::settings_of(&app).screens;
    map.insert(config_of(&all), on.into_iter().filter(|id| all.iter().any(|m| &sid(m) == id)).collect());
    crate::update_settings(serde_json::json!({ "screens": map }), app.clone())?;
    Ok(())
}
/// A view closed with Alt+F4: that screen is turned off for this set of screens.
pub fn closed(app: &AppHandle, w: &tauri::Window) {
    let Some(m) = w.current_monitor().ok().flatten() else { return };
    let Some((_, all)) = layout(app) else { return };
    let mut map = crate::settings_of(app).screens;
    if let Some(on) = map.get_mut(&config_of(&all)) {
        on.retain(|id| id != &sid(&m));
    }
    let _ = crate::update_settings(serde_json::json!({ "screens": map }), app.clone());
}

/// The TURN OFF button on another screen: Orbis leaves that screen (for this set of screens).
#[tauri::command]
pub fn companion_off(window: tauri::Window, app: AppHandle) {
    closed(&app, &window);
}

/// Typing on another screen goes to the main screen's search box.
#[tauri::command]
pub fn companion_type(key: String, app: AppHandle) {
    if key.chars().count() != 1 {
        return;
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focus();
    }
    let _ = app.emit_to("main", "type-key", key);
}
