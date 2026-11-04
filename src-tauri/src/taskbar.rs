//! The taskbar inside Orbis: the windows open on this PC, as Windows' own taskbar has them (the ones Alt+Tab
//! shows), grouped by app with the app's real icon, the folder each Explorer window shows, and which ones want
//! attention (a window flashing, as a chat app does with a new message). Windows tells Orbis whenever a window
//! opens, closes, comes to the front, changes its title or flashes (a shell hook), so nothing is polled; the
//! page gets the whole list each time ("taskbar").

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use windows::core::{Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::UI::Shell::{IShellWindows, IWebBrowser2, ShellWindows};
use windows::Win32::UI::WindowsAndMessaging::*;

/// One window as the taskbar shows it.
#[derive(Serialize, Clone, PartialEq)]
pub struct Win {
    pub hwnd: isize,
    pub title: String,
    /// the program's full path
    pub exe: String,
    /// Windows' app id when the window has one (Store apps, Chrome, Edge, Office...): it groups and names them
    pub aumid: String,
    /// what groups windows into one button: the app id, else the program
    pub group: String,
    pub active: bool,
    pub minimized: bool,
    /// flashing for attention since it was last in front
    pub flashing: bool,
    /// the folder an Explorer window shows
    pub folder: String,
    /// the Start-menu app it belongs to ("" when Orbis can't tell), its name, and whether it is pinned
    pub app_id: String,
    pub name: String,
    pub pinned: bool,
}

static FLASHING: Mutex<Option<HashSet<isize>>> = Mutex::new(None);
static APP: OnceLock<AppHandle> = OnceLock::new();
static LAST: Mutex<Vec<Win>> = Mutex::new(Vec::new());

fn h(v: isize) -> HWND {
    HWND(v as *mut _)
}

/// The windows on the taskbar now, front-most first.
pub fn windows_now() -> Vec<Win> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let mut found: Vec<HWND> = Vec::new();
        let _ = EnumWindows(Some(collect), LPARAM(&mut found as *mut Vec<HWND> as isize));
        let me = std::process::id();
        let fg = GetForegroundWindow();
        let folders = explorer_folders();
        let flashing = FLASHING.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_default();
        let mut exes: HashMap<u32, String> = HashMap::new();
        found
            .into_iter()
            .filter_map(|w| {
                let mut pid = 0u32;
                GetWindowThreadProcessId(w, Some(&mut pid));
                let mut t = [0u16; 512];
                let n = GetWindowTextW(w, &mut t);
                let title = String::from_utf16_lossy(&t[..n.max(0) as usize]);
                if pid == me && !title.ends_with("Orbis Explorer") {
                    return None; // Orbis itself (its Explorer windows stay: they gather under Orbis Explorer's button)
                }
                let exe = exes.entry(pid).or_insert_with(|| exe_of(pid)).clone();
                let aumid = aumid_of(w);
                let group = if !aumid.is_empty() { aumid.to_lowercase() } else { exe.to_lowercase() };
                let v = w.0 as isize;
                let app = APP.get().and_then(|a| a.try_state::<crate::apps::Apps>()).and_then(|s| s.for_window(&aumid, &exe));
                let (app_id, name, pinned) = match app {
                    Some(a) => (a.id, a.name, a.pinned),
                    None => (String::new(), program_name(&exe), false),
                };
                Some(Win { hwnd: v, folder: folders.get(&v).cloned().unwrap_or_default(), title, exe, aumid, group, active: w == fg, minimized: IsIconic(w).as_bool(), flashing: flashing.contains(&v), app_id, name, pinned })
            })
            .collect()
    }
}

/// Alt+Tab's rule: visible, not cloaked (other desktops, suspended Store apps), not owned, not a tool window, titled.
unsafe extern "system" fn collect(w: HWND, l: LPARAM) -> BOOL {
    let list = &mut *(l.0 as *mut Vec<HWND>);
    if !IsWindowVisible(w).as_bool() || GetWindowTextLengthW(w) == 0 {
        return true.into();
    }
    if GetWindow(w, GW_OWNER).map(|o| !o.is_invalid()).unwrap_or(false) {
        return true.into();
    }
    let ex = GetWindowLongPtrW(w, GWL_EXSTYLE) as u32;
    if ex & WS_EX_TOOLWINDOW.0 != 0 && ex & WS_EX_APPWINDOW.0 == 0 {
        return true.into();
    }
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(w, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4).is_ok() && cloaked != 0 {
        return true.into();
    }
    let mut cls = [0u16; 64];
    let n = GetClassNameW(w, &mut cls);
    let class = String::from_utf16_lossy(&cls[..n.max(0) as usize]);
    if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Windows.UI.Core.CoreWindow") {
        return true.into();
    }
    list.push(w);
    true.into()
}

/// "C:\...\WINWORD.EXE" -> "Winword", for apps that aren't in the Start menu
fn program_name(exe: &str) -> String {
    let stem = exe.rsplit('\\').next().unwrap_or("").trim_end_matches(".exe").trim_end_matches(".EXE");
    let mut c = stem.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

unsafe fn exe_of(pid: u32) -> String {
    let Ok(p) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
    let mut b = [0u16; 1024];
    let mut n = b.len() as u32;
    let ok = QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, PWSTR(b.as_mut_ptr()), &mut n).is_ok();
    let _ = CloseHandle(p);
    if ok {
        String::from_utf16_lossy(&b[..n as usize])
    } else {
        String::new()
    }
}

unsafe fn aumid_of(w: HWND) -> String {
    let Ok(store) = SHGetPropertyStoreForWindow::<IPropertyStore>(w) else { return String::new() };
    let Ok(v) = store.GetValue(&windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID) else { return String::new() };
    match PropVariantToStringAlloc(&v) {
        Ok(p) => {
            let s = p.to_string().unwrap_or_default();
            CoTaskMemFree(Some(p.0 as *const _));
            s
        }
        Err(_) => String::new(),
    }
}

/// hwnd -> the folder each open Explorer window shows (Shell.Application's window list)
unsafe fn explorer_folders() -> HashMap<isize, String> {
    let mut out = HashMap::new();
    let Ok(sw) = CoCreateInstance::<_, IShellWindows>(&ShellWindows, None, CLSCTX_ALL) else { return out };
    let n = sw.Count().unwrap_or(0);
    for i in 0..n {
        let Ok(d) = sw.Item(&VARIANT::from(i)) else { continue };
        let Ok(wb) = d.cast::<IWebBrowser2>() else { continue };
        let (Ok(hw), Ok(url)) = (wb.HWND(), wb.LocationURL()) else { continue };
        let p = file_url_path(&url.to_string());
        if !p.is_empty() {
            out.insert(hw.0 as isize, p);
        }
    }
    out
}
/// "file:///D:/My%20Folder" -> "D:\My Folder" (special places like This PC have no file URL: "")
fn file_url_path(u: &str) -> String {
    if let Some(rest) = u.strip_prefix("file:///") {
        return crate::thumbs::path_of(&format!("/{rest}")).replace('/', "\\");
    }
    match u.strip_prefix("file://") {
        Some(rest) => format!("\\\\{}", crate::thumbs::path_of(&format!("/{rest}")).replace('/', "\\")), // a network share
        None => String::new(),
    }
}

/// Bring a window to the front (restored if minimised), or minimise it when it is already in front.
#[tauri::command]
pub fn taskbar_activate(hwnd: isize, toggle: bool) -> Result<(), String> {
    unsafe {
        let w = h(hwnd);
        if !IsWindow(Some(w)).as_bool() {
            return Err("That window has closed".into());
        }
        if toggle && GetForegroundWindow() == w && !IsIconic(w).as_bool() {
            let _ = ShowWindow(w, SW_MINIMIZE);
            return Ok(());
        }
        if IsIconic(w).as_bool() {
            let _ = ShowWindow(w, SW_RESTORE);
        }
        let _ = SetForegroundWindow(w);
    }
    clear_flash(hwnd);
    Ok(())
}
/// Ask a window to close (it may ask to save first, as with the taskbar's Close window).
#[tauri::command]
pub fn taskbar_close(hwnd: isize) {
    unsafe {
        let _ = PostMessageW(Some(h(hwnd)), WM_CLOSE, WPARAM(0), LPARAM(0));
    }
}
/// Another window of an app (Shift+click): through its app id when it has one, else the program again.
/// An Explorer window opens on `folder` when given.
#[tauri::command]
pub fn taskbar_new(exe: String, aumid: String, folder: String) -> Result<(), String> {
    use std::process::Command;
    let low = exe.to_lowercase();
    let r = if low.ends_with("\\explorer.exe") {
        Command::new("explorer.exe").arg(if folder.is_empty() { "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}".to_string() } else { folder }).spawn()
    } else if !aumid.is_empty() {
        Command::new("explorer.exe").arg(format!("shell:AppsFolder\\{aumid}")).spawn()
    } else if !exe.is_empty() {
        Command::new(&exe).current_dir(std::path::Path::new(&exe).parent().unwrap_or(std::path::Path::new("."))).spawn()
    } else {
        return Err("Orbis doesn't know how to start that app".into());
    };
    r.map(|_| ()).map_err(|e| e.to_string())
}
/// The app's own icon, in its own colours (a PNG data URL), for a program path or "shell:AppsFolder\<app id>".
#[tauri::command]
pub async fn taskbar_icons(keys: Vec<String>) -> HashMap<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        keys.into_iter()
            .filter_map(|k| {
                let b = crate::thumbs::png(&k, 64)?;
                Some((k, format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b))))
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}
/// The apps pinned to Windows' own taskbar, in its order: (name, app id). Read from the taskbar itself through UI
/// Automation - each button is named "<app>[ - N running windows] pinned" and its automation id is "Appid: <id>",
/// the same id the Start menu uses (or a program's path when the Start menu doesn't have it).
pub fn windows_pins() -> Vec<(String, String)> {
    use windows::Win32::System::Com::CLSCTX_INPROC_SERVER;
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, TreeScope_Descendants, UIA_ClassNamePropertyId};
    let mut out = Vec::new();
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let Ok(tray) = FindWindowW(windows::core::w!("Shell_TrayWnd"), PCWSTR::null()) else { return out };
        let Ok(ua) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else { return out };
        let Ok(root) = ua.ElementFromHandle(tray) else { return out };
        let class = VARIANT::from(windows::core::BSTR::from("Taskbar.TaskListButtonAutomationPeer"));
        let Ok(cond) = ua.CreatePropertyCondition(UIA_ClassNamePropertyId, &class) else { return out };
        let Ok(all) = root.FindAll(TreeScope_Descendants, &cond) else { return out };
        for i in 0..all.Length().unwrap_or(0) {
            let Ok(e) = all.GetElement(i) else { continue };
            let name = e.CurrentName().map(|s| s.to_string()).unwrap_or_default();
            let aid = e.CurrentAutomationId().map(|s| s.to_string()).unwrap_or_default();
            let (Some(name), Some(id)) = (name.strip_suffix(" pinned"), aid.strip_prefix("Appid: ")) else { continue };
            let name = match name.rfind(" - ") {
                Some(p) if name[p + 3..].contains("running window") => &name[..p],
                _ => name,
            };
            if !id.is_empty() {
                out.push((name.to_string(), id.to_string()));
            }
        }
    }
    out
}

/// The list now (the page asks once at start; after that "taskbar" events bring it).
#[tauri::command]
pub async fn taskbar_list() -> Vec<Win> {
    tauri::async_runtime::spawn_blocking(windows_now).await.unwrap_or_default()
}

fn clear_flash(hwnd: isize) {
    if let Some(s) = FLASHING.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        s.remove(&hwnd);
    }
}

static SHELLHOOK: OnceLock<u32> = OnceLock::new();
static DIRTY: Mutex<Option<Instant>> = Mutex::new(None);

/// Listen to Windows' taskbar messages and send the page the list whenever it changes.
pub fn start(app: AppHandle) {
    let _ = APP.set(app);
    std::thread::spawn(|| unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let class = HSTRING::from("OrbisShellHook");
        let wc = WNDCLASSW { lpfnWndProc: Some(hook_proc), lpszClassName: PCWSTR(class.as_ptr()), ..Default::default() };
        RegisterClassW(&wc);
        let Ok(w) = CreateWindowExW(WINDOW_EX_STYLE(0), PCWSTR(class.as_ptr()), PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None) else { return };
        let _ = SHELLHOOK.set(RegisterWindowMessageW(&HSTRING::from("SHELLHOOK")));
        let _ = RegisterShellHookWindow(w);
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    });
    // changes come in bursts (a window opening sends several): send the list 120 ms after the last one, and
    // check every 2 s too, for the changes Windows doesn't announce (a title changing in some apps)
    std::thread::spawn(|| {
        let mut quiet_for = 0u32;
        loop {
            std::thread::sleep(Duration::from_millis(60));
            quiet_for += 1;
            let due = DIRTY.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| t.elapsed() > Duration::from_millis(120));
            if due || quiet_for > 33 {
                *DIRTY.lock().unwrap_or_else(|e| e.into_inner()) = None;
                quiet_for = 0;
                let now = windows_now();
                let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
                if *last != now {
                    *last = now.clone();
                    if let Some(app) = APP.get() {
                        let _ = app.emit("taskbar", now);
                    }
                }
            }
        }
    });
}
unsafe extern "system" fn hook_proc(w: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if Some(&msg) == SHELLHOOK.get() {
        const ACTIVATED: usize = 4;
        const RUDE_ACTIVATED: usize = 0x8004;
        const FLASH: usize = 0x8006;
        let target = lp.0;
        match wp.0 {
            FLASH => {
                FLASHING.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashSet::new).insert(target);
            }
            ACTIVATED | RUDE_ACTIVATED => clear_flash(target),
            _ => {}
        }
        *DIRTY.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        return LRESULT(0);
    }
    DefWindowProcW(w, msg, wp, lp)
}

#[cfg(test)]
mod tests {
    #[test]
    fn folder_urls() {
        assert_eq!(super::file_url_path("file:///D:/My%20Folder/x"), "D:\\My Folder\\x");
        assert_eq!(super::file_url_path("file://server/share/a"), "\\\\server\\share\\a");
        assert_eq!(super::file_url_path(""), "");
    }
    #[test]
    fn lists_windows() {
        // runs on a desktop session: at least it must not crash, and nothing is untitled
        assert!(super::windows_now().iter().all(|w| !w.title.is_empty()));
    }
}
