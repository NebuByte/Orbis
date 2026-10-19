//! Other screens. With Orbis full screen and more screens connected, each of them gets a companion view
//! (companion.html), full screen, in its own window, sized and scaled for that screen: big or small,
//! any resolution or scaling, left, right, above or below, landscape or portrait. The globe stays on
//! the main screen and keeps its shape whatever the others are like. With one other screen it shows
//! all the panels; with more, they share them out (the biggest gets the preview of what the main screen
//! points at and today's activity, the next the PC's health and the news, any further ones a clock).
//! During the screen saver every one of them shows a clock and the PC's health, so no screen is left
//! showing the desktop. A watcher follows screens being plugged in, unplugged, turned or rearranged,
//! the main window going to the tray or out of full screen, and the setting.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Monitor, WebviewUrl, WebviewWindowBuilder};

pub const PREFIX: &str = "companion-";
/// more screens than this get nothing (a wall of eight monitors is not what this is for)
const MAX: usize = 6;

/// the other screens, biggest (in real pixels) first; ties go to the left-most, then the top-most
fn other_screens(app: &AppHandle) -> Vec<Monitor> {
    let Some(main) = app.get_webview_window("main") else { return Vec::new() };
    let Some(here) = main.current_monitor().ok().flatten() else { return Vec::new() };
    let mut v: Vec<Monitor> = app.available_monitors().unwrap_or_default().into_iter().filter(|m| m.position() != here.position()).collect();
    v.sort_by_key(|m| (std::cmp::Reverse(m.size().width as u64 * m.size().height as u64), m.position().x, m.position().y));
    v.truncate(MAX);
    v
}

/// the role each window was last given
fn roles() -> &'static Mutex<HashMap<String, &'static str>> {
    static R: OnceLock<Mutex<HashMap<String, &'static str>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

fn saver_on(app: &AppHandle) -> bool {
    app.state::<crate::Saver>().active.load(std::sync::atomic::Ordering::SeqCst)
}
fn wanted(app: &AppHandle) -> bool {
    if saver_on(app) {
        return true; // every screen is covered while the screen saver runs
    }
    let s = crate::settings_of(app);
    let Some(main) = app.get_webview_window("main") else { return false };
    s.companion && s.kiosk && main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(true)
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

/// All of Orbis's windows share one WebView2 browser, which only starts once: every window must ask for
/// it with the same switches as the main one (tauri.conf.json), or WebView2 refuses to make it.
fn browser_args(app: &AppHandle) -> Option<String> {
    app.config().app.windows.iter().find(|w| w.label == "main").and_then(|w| w.additional_browser_args.clone())
}

/// Bring every companion to where it should be (or put them away). Cheap when nothing changed.
pub fn sync(app: &AppHandle) {
    let screens = if wanted(app) { other_screens(app) } else { Vec::new() };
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
        let before = roles().lock().unwrap().insert(label.clone(), role);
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
    // screens that went away (or a companion no longer wanted): hide their windows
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

/// Watch screens, the main window and the setting, every second and a half.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3)); // the main window first (it starts the browser)
        loop {
            sync(&app);
            std::thread::sleep(Duration::from_millis(1500));
        }
    });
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
