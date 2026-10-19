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
}
fn mem() -> &'static Mutex<Mem> {
    static M: OnceLock<Mutex<Mem>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(Mem { roles: HashMap::new(), asked: String::new() }))
}

fn saver_on(app: &AppHandle) -> bool {
    app.state::<crate::Saver>().active.load(std::sync::atomic::Ordering::SeqCst)
}
/// the main window is full screen and on show
fn main_up(app: &AppHandle) -> bool {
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
fn browser_args(app: &AppHandle) -> Option<String> {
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
    // showing them must not take the keyboard from the main screen
    if shown_new && !saver {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
    }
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

#[derive(Serialize)]
pub struct Screen {
    pub id: String,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub scale: f64,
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
            .map(|m| Screen {
                id: sid(m),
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
