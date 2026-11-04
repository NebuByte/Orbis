//! Timers and alarms: "set an alarm for 10 minutes", "alarm at 7:30". Kept in %LOCALAPPDATA%\Orbis\timers.json
//! so an alarm set for tomorrow survives a restart. When one is due Orbis rings: Windows' alarm sound on a loop,
//! a Windows notification that stays until answered (Stop / Snooze 5 min), and a card in Orbis ("timer-ring").
//! It stops by itself after a few minutes. Orbis hidden in the tray still rings.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Deserialize, Clone)]
pub struct Timer {
    pub id: u64,
    /// "timer" (for a duration) or "alarm" (at a time of day)
    pub kind: String,
    pub label: String,
    /// when it rings, ms since 1970
    pub due: i64,
    /// when it was set or last snoozed, ms (a timer's progress runs from here)
    pub set_at: i64,
    #[serde(default)]
    pub ringing: bool,
    /// when it started ringing, ms (it gives up after RING_FOR)
    #[serde(default)]
    pub rang_at: i64,
}

const RING_FOR: i64 = 3 * 60 * 1000;
const AUMID: &str = "com.nebubyte.orbis";
static TIMERS: Mutex<Vec<Timer>> = Mutex::new(Vec::new());
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}
fn file() -> std::path::PathBuf {
    crate::data_dir().join("timers.json")
}
fn save(list: &[Timer]) {
    if let Ok(s) = serde_json::to_string(list) {
        let _ = std::fs::write(file(), s);
    }
}
fn lock() -> std::sync::MutexGuard<'static, Vec<Timer>> {
    TIMERS.lock().unwrap_or_else(|e| e.into_inner())
}
fn changed(list: &[Timer]) {
    save(list);
    if let Some(app) = APP.get() {
        let _ = app.emit("timers", list.to_vec());
    }
}

/// Load the saved timers and start the clock that rings them.
pub fn start(app: AppHandle) {
    let _ = APP.set(app.clone());
    register_aumid();
    if let Ok(s) = std::fs::read_to_string(file()) {
        if let Ok(mut v) = serde_json::from_str::<Vec<Timer>>(&s) {
            // one that rang while Orbis was closed and is long past: forget it, but say so
            let t = now_ms();
            for x in v.iter_mut() {
                x.ringing = false;
            }
            v.retain(|x| x.due > t - RING_FOR);
            *lock() = v;
        }
    }
    std::thread::spawn(move || {
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
        }
        loop {
            std::thread::sleep(Duration::from_millis(250));
            let t = now_ms();
            let (due, expired): (Vec<Timer>, Vec<u64>) = {
                let mut list = lock();
                let mut due = Vec::new();
                for x in list.iter_mut().filter(|x| !x.ringing && x.due <= t) {
                    x.ringing = true;
                    x.rang_at = t;
                    due.push(x.clone());
                }
                let expired: Vec<u64> = list.iter().filter(|x| x.ringing && t - x.rang_at > RING_FOR).map(|x| x.id).collect();
                if !due.is_empty() || !expired.is_empty() {
                    list.retain(|x| !expired.contains(&x.id));
                    changed(&list);
                }
                (due, expired)
            };
            for x in &due {
                let _ = app.emit("timer-ring", x.clone());
                notify(x);
            }
            if !due.is_empty() {
                sound(true);
            }
            if !expired.is_empty() {
                for id in &expired {
                    let _ = app.emit("timer-done", *id);
                }
                quiet_if_none();
            }
        }
    });
}

fn quiet_if_none() {
    if !lock().iter().any(|x| x.ringing) {
        sound(false);
    }
}

#[link(name = "winmm")]
extern "system" {
    fn PlaySoundW(sound: *const u16, module: isize, flags: u32) -> i32;
}
/// Windows' own alarm sound, on a loop (or silence)
fn sound(on: bool) {
    const ASYNC: u32 = 0x1;
    const NODEFAULT: u32 = 0x2;
    const LOOP: u32 = 0x8;
    const FILENAME: u32 = 0x0002_0000;
    unsafe {
        if on {
            let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".into());
            let f = [r"Media\Alarm01.wav", r"Media\Windows Notify System Generic.wav", r"Media\notify.wav"]
                .iter()
                .map(|n| std::path::Path::new(&windir).join(n))
                .find(|p| p.exists());
            if let Some(f) = f {
                let w: Vec<u16> = f.as_os_str().encode_wide_z();
                PlaySoundW(w.as_ptr(), 0, ASYNC | NODEFAULT | LOOP | FILENAME);
            }
        } else {
            PlaySoundW(std::ptr::null(), 0, 0);
        }
    }
}
trait WideZ {
    fn encode_wide_z(&self) -> Vec<u16>;
}
impl WideZ for std::ffi::OsStr {
    fn encode_wide_z(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        self.encode_wide().chain(Some(0)).collect()
    }
}

/// Windows shows notifications only from an app it knows by name: say who com.nebubyte.orbis is (no installer
/// needed, this user only).
fn register_aumid() {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    if let Ok((k, _)) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(format!(r"Software\Classes\AppUserModelId\{AUMID}")) {
        let _ = k.set_value("DisplayName", &"Orbis");
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}
/// A Windows notification that stays until answered: Stop or Snooze 5 min (answered here, while Orbis runs).
fn notify(x: &Timer) {
    use windows::core::{Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager};
    let title = if x.kind == "alarm" { "Alarm" } else { "Time's up" };
    let body = if x.label.is_empty() { when_text(x) } else { format!("{} · {}", x.label, when_text(x)) };
    let xml = format!(
        r#"<toast scenario="alarm" launch="open"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual><audio silent="true"/><actions><action content="Stop" arguments="stop" activationType="foreground"/><action content="Snooze 5 min" arguments="snooze" activationType="foreground"/></actions></toast>"#,
        title,
        xml_escape(&body)
    );
    let id = x.id;
    let shown = (|| -> windows::core::Result<()> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        toast.SetTag(&HSTRING::from(id.to_string()))?;
        toast.Activated(&TypedEventHandler::new(move |_, args: windows::core::Ref<windows::core::IInspectable>| {
            let arg = args.as_ref().and_then(|a| a.cast::<ToastActivatedEventArgs>().ok()).and_then(|a| a.Arguments().ok()).map(|s| s.to_string()).unwrap_or_default();
            if arg == "snooze" {
                let _ = timer_snooze(id, 5);
            } else {
                stop(id);
                if arg != "stop" {
                    if let Some(app) = APP.get() {
                        let _ = app.emit("timer-open", id); // a click on the notification itself: show Orbis
                        crate::show_main(app);
                    }
                }
            }
            Ok(())
        }))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))?.Show(&toast)?;
        Ok(())
    })();
    if shown.is_err() {
        if let Some(app) = APP.get() {
            crate::show_main(app); // no notification possible: Orbis itself shows the ringing card
        }
    }
}
/// "7:30 AM" for an alarm, "10 min" for a timer
fn when_text(x: &Timer) -> String {
    if x.kind == "alarm" {
        return String::new();
    }
    let ms = (x.due - x.set_at).max(0);
    let (h, m, s) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    match (h, m, s) {
        (0, 0, s) => format!("{s} s timer"),
        (0, m, 0) => format!("{m} min timer"),
        (0, m, s) => format!("{m} min {s} s timer"),
        (h, 0, _) => format!("{h} h timer"),
        (h, m, _) => format!("{h} h {m} min timer"),
    }
}
fn hide_toast(id: u64) {
    use windows::core::HSTRING;
    use windows::UI::Notifications::ToastNotificationManager;
    if let Ok(h) = ToastNotificationManager::History() {
        let _ = h.RemoveGroupedTagWithId(&HSTRING::from(id.to_string()), &HSTRING::new(), &HSTRING::from(AUMID));
    }
}

/// Every timer and alarm, the soonest first.
#[tauri::command]
pub fn timers_list() -> Vec<Timer> {
    let mut v = lock().clone();
    v.sort_by_key(|x| x.due);
    v
}
/// Set one. `due` is ms since 1970 (the page reads "10 minutes" and "7:30 tomorrow").
#[tauri::command]
pub fn timer_add(kind: String, label: String, due: i64) -> Result<Timer, String> {
    let t = now_ms();
    if due <= t {
        return Err("That time has already passed".into());
    }
    if due - t > 7 * 24 * 3600 * 1000 {
        return Err("Orbis sets timers and alarms up to a week ahead".into());
    }
    let mut list = lock();
    if list.len() >= 50 {
        return Err("50 timers is the most Orbis keeps".into());
    }
    let id = list.iter().map(|x| x.id).max().unwrap_or(0).max(t as u64) + 1;
    let x = Timer { id, kind: if kind == "alarm" { "alarm".into() } else { "timer".into() }, label: label.trim().chars().take(80).collect(), due, set_at: t, ringing: false, rang_at: 0 };
    list.push(x.clone());
    changed(&list);
    Ok(x)
}
/// Remove one, ringing or not.
#[tauri::command]
pub fn timer_cancel(id: u64) {
    stop(id);
}
fn stop(id: u64) {
    {
        let mut list = lock();
        list.retain(|x| x.id != id);
        changed(&list);
    }
    hide_toast(id);
    quiet_if_none();
}
/// Ring again in `minutes`.
#[tauri::command]
pub fn timer_snooze(id: u64, minutes: i64) -> Result<(), String> {
    {
        let mut list = lock();
        let t = now_ms();
        let x = list.iter_mut().find(|x| x.id == id).ok_or("That timer is gone")?;
        x.ringing = false;
        x.set_at = t;
        x.due = t + minutes.clamp(1, 120) * 60_000;
        changed(&list);
    }
    hide_toast(id);
    quiet_if_none();
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn timer_text() {
        let t = |ms: i64| super::when_text(&super::Timer { id: 1, kind: "timer".into(), label: String::new(), due: ms, set_at: 0, ringing: false, rang_at: 0 });
        assert_eq!(t(600_000), "10 min timer");
        assert_eq!(t(90_000), "1 min 30 s timer");
        assert_eq!(t(45_000), "45 s timer");
        assert_eq!(t(5_400_000), "1 h 30 min timer");
    }
}
