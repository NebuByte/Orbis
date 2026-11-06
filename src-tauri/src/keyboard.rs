//! Orbis's on-screen keyboard. It decides by itself whether this PC needs one: with a touch screen it comes up
//! when you touch a text box (in any app) and goes when you press a real key; without one it stays away unless
//! you ask for it (> keyboard, or orbis.exe --keyboard). The setting can also say always or never.
//!
//! In an Orbis window it is part of that window (a panel at its foot, ui/osk.js). Over another app it has to be a
//! floating window of its own, since nothing can be drawn inside someone else's window. Either way a real key puts
//! it away. It types into whichever window you were using: it never takes the focus, and each key goes through
//! Windows as if it were typed. Nothing is recorded. Touches, clicks and real keys are noticed through Windows' raw
//! input, which only says that something happened (no hooks in the way of your typing), and only while it is armed.
//! Windows' own touch keyboard can't be drawn over, so on a touch screen it is told not to show while this one is
//! armed; that setting is put back when Orbis exits. The sign-in screen, the lock screen and administrator prompts
//! remain Windows' own, and Windows does not let a normal program type into an app running as administrator.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationValuePattern, UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_TextPatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, VIRTUAL_KEY, VK_CONTROL, VK_SHIFT,
};
use windows::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RID_INPUT, RIM_TYPEHID, RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetForegroundWindow, GetMessageW, GetSystemMetrics, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, IsWindow,
    IsWindowVisible, KillTimer, PostThreadMessageW, RegisterClassW, SetForegroundWindow, SetTimer, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, WindowFromPoint, GA_ROOT, GWL_EXSTYLE, HWND_MESSAGE,
    HWND_TOPMOST, MSG, SM_DIGITIZER, SM_MAXIMUMTOUCHES, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT, WM_QUIT, WM_TIMER, WNDCLASSW,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
};

const LABEL: &str = "keyboard";
/// how long after the last touch or click to look at what has the focus (the app needs a moment to move it)
const LOOK_AFTER_MS: u32 = 180;

/// the window being typed into
static TARGET: AtomicIsize = AtomicIsize::new(0);
/// this keyboard's own window
static OWN: AtomicIsize = AtomicIsize::new(0);
/// it came up by itself (so it also goes by itself; one you asked for stays until you close it)
static BY_ITSELF: AtomicBool = AtomicBool::new(false);
/// you moved it: it stays where you put it
static MOVED: AtomicBool = AtomicBool::new(false);
/// a click counts as well as a touch (the setting says always)
static ALWAYS: AtomicBool = AtomicBool::new(false);
/// the thread listening for touches (0: none)
static LISTENER: AtomicU32 = AtomicU32::new(0);
/// it listens because it should come up by itself (otherwise only while it is open)
static ARMED: AtomicBool = AtomicBool::new(false);
static LISTENING: AtomicBool = AtomicBool::new(false);
/// the Orbis window it is showing inside, if it is
static INSIDE: Mutex<Option<String>> = Mutex::new(None);
static LOOK: Mutex<Option<Sender<Look>>> = Mutex::new(None);

enum Look {
    Focus,
    RealKey,
}

const fn hwnd(v: isize) -> HWND {
    HWND(v as *mut _)
}

/// How many fingers this PC's touch screen takes (0: it has none, or it isn't ready).
pub fn touch_points() -> i32 {
    const NID_READY: i32 = 0x80;
    unsafe {
        if GetSystemMetrics(SM_DIGITIZER) & NID_READY != 0 {
            GetSystemMetrics(SM_MAXIMUMTOUCHES)
        } else {
            0
        }
    }
}

#[derive(Serialize)]
pub struct Info {
    touch: i32,
    mode: String,
    /// it will come up by itself on this PC
    armed: bool,
    open: bool,
    /// the window it types into
    target: String,
}

fn armed_for(mode: &str) -> bool {
    mode == "always" || (mode == "auto" && touch_points() > 0)
}

fn floating_open() -> bool {
    let own = OWN.load(Ordering::SeqCst);
    own != 0 && unsafe { IsWindowVisible(hwnd(own)).as_bool() }
}
fn is_open() -> bool {
    floating_open() || INSIDE.lock().unwrap().is_some()
}
/// The label of the Orbis window with this handle (the floating keyboard itself doesn't count).
fn orbis_window(app: &AppHandle, h: isize) -> Option<String> {
    app.webview_windows().into_iter().find(|(label, w)| label != LABEL && w.hwnd().map(|x| x.0 as isize == h).unwrap_or(false)).map(|(label, _)| label)
}

#[tauri::command]
pub fn keyboard_info(mode: Option<String>, app: AppHandle) -> Info {
    let mode = mode.unwrap_or_else(|| crate::keyboard_mode(&app));
    if floating_open() {
        // the top line names the app you are in now
        let fg = unsafe { GetForegroundWindow() }.0 as isize;
        if fg != 0 && fg != OWN.load(Ordering::SeqCst) {
            TARGET.store(fg, Ordering::SeqCst);
        }
    }
    let target = TARGET.load(Ordering::SeqCst);
    let mut title = [0u16; 160];
    let n = if target != 0 { unsafe { GetWindowTextW(hwnd(target), &mut title) } } else { 0 };
    Info { touch: touch_points(), armed: armed_for(&mode), mode, open: is_open(), target: String::from_utf16_lossy(&title[..n.max(0) as usize]) }
}

/// Follow the setting: listen for touches or don't, and keep Windows' own keyboard out of the way on a touch PC.
pub fn apply(mode: &str) {
    let armed = armed_for(mode);
    ALWAYS.store(mode == "always", Ordering::SeqCst);
    ARMED.store(armed, Ordering::SeqCst);
    stop_listening();
    if armed || is_open() {
        start_listening();
    }
    quiet_windows_keyboard(armed && touch_points() > 0);
}

/// Orbis is closing: Windows' keyboard gets its setting back.
pub fn stop() {
    stop_listening();
    quiet_windows_keyboard(false);
}

// ---------- Windows' own touch keyboard ----------
const TIP: &str = r"Software\Microsoft\TabletTip\1.7";
const TIP_VALUE: &str = "TouchKeyboardTapInvoke";
const BACKUP: &str = r"Software\Orbis";
const BACKUP_VALUE: &str = "TouchKeyboardTapInvokeBefore";
/// the backup's way of saying the value wasn't set at all
const WAS_UNSET: u32 = u32::MAX;

/// "Show the touch keyboard: never" while armed. What was there is kept in the registry, so it comes back even if
/// Orbis was killed before it could put it back (the next start, or a change of the setting, does it).
fn quiet_windows_keyboard(quiet: bool) {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let hk = RegKey::predef(HKEY_CURRENT_USER);
    let Ok((tip, _)) = hk.create_subkey(TIP) else { return };
    let Ok((orbis, _)) = hk.create_subkey(BACKUP) else { return };
    let saved: Option<u32> = orbis.get_value(BACKUP_VALUE).ok();
    if quiet {
        if saved.is_none() {
            let now: u32 = tip.get_value(TIP_VALUE).unwrap_or(WAS_UNSET);
            let _ = orbis.set_value(BACKUP_VALUE, &now);
        }
        let _ = tip.set_value(TIP_VALUE, &0u32);
    } else if let Some(v) = saved {
        let _ = if v == WAS_UNSET { tip.delete_value(TIP_VALUE) } else { tip.set_value(TIP_VALUE, &v) };
        let _ = orbis.delete_value(BACKUP_VALUE);
    }
}

// ---------- noticing a touch, a click or a real key ----------
fn stop_listening() {
    LISTENING.store(false, Ordering::SeqCst);
    let id = LISTENER.swap(0, Ordering::SeqCst);
    if id != 0 {
        unsafe {
            let _ = PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
    *LOOK.lock().unwrap() = None;
}

fn start_listening() {
    if LISTENING.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(app) = APP.lock().unwrap().clone() else { return };
    let (tx, rx) = channel();
    *LOOK.lock().unwrap() = Some(tx);
    // looking at what has the focus takes a moment and asks other apps: on its own thread
    std::thread::spawn(move || {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED).ok();
        }
        let Ok(uia) = (unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }) else { return };
        while let Ok(what) = rx.recv() {
            match what {
                Look::RealKey => {
                    if is_open() {
                        hide(&app);
                    }
                }
                Look::Focus => looked(&app, &uia),
            }
        }
    });
    std::thread::spawn(listen);
}

/// A touch or click just ended: a text box has the focus now, or it doesn't.
fn looked(app: &AppHandle, uia: &IUIAutomation) {
    let fg = unsafe { GetForegroundWindow() }.0 as isize;
    if fg == 0 || fg == OWN.load(Ordering::SeqCst) {
        return;
    }
    if unsafe { focus_takes_text(uia) } {
        TARGET.store(fg, Ordering::SeqCst);
        // also when it is open in the wrong place: it follows you from Orbis to another app and back
        let by_itself = !is_open() || BY_ITSELF.load(Ordering::SeqCst);
        show(app, by_itself);
    } else if BY_ITSELF.load(Ordering::SeqCst) && is_open() {
        hide(app);
    }
}

/// Whether what has the focus is somewhere to type: an edit box that isn't read-only, or a document that takes
/// text (Word, Notepad). A web page's own document has the focus when you tap its background: that isn't.
unsafe fn focus_takes_text(uia: &IUIAutomation) -> bool {
    let Ok(e) = uia.GetFocusedElement() else { return false };
    let Ok(kind) = e.CurrentControlType() else { return false };
    let read_only = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).ok().and_then(|v| v.CurrentIsReadOnly().ok()).map(|b| b.as_bool());
    if kind == UIA_EditControlTypeId {
        read_only != Some(true)
    } else if kind == UIA_ComboBoxControlTypeId {
        read_only == Some(false)
    } else if kind == UIA_DocumentControlTypeId {
        if read_only == Some(false) {
            return true;
        }
        let web = e.CurrentFrameworkId().map(|f| f.to_string() == "Chrome").unwrap_or(false);
        !web && read_only.is_none() && e.GetCurrentPattern(UIA_TextPatternId).is_ok()
    } else {
        false
    }
}

fn send_look(l: Look) {
    if let Some(tx) = LOOK.lock().unwrap().as_ref() {
        let _ = tx.send(l);
    }
}

unsafe extern "system" fn on_message(win: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_INPUT => {
            let mut raw = RAWINPUT::default();
            let mut size = std::mem::size_of::<RAWINPUT>() as u32;
            let got = GetRawInputData(HRAWINPUT(l.0 as *mut _), RID_INPUT, Some(&mut raw as *mut _ as *mut _), &mut size, std::mem::size_of::<RAWINPUTHEADER>() as u32);
            // a touch packet can be larger than RAWINPUT: that a packet came is all that matters, and its header says so
            let kind = if got == u32::MAX { RIM_TYPEHID.0 } else { raw.header.dwType };
            if kind == RIM_TYPEHID.0 {
                let _ = SetTimer(Some(win), 1, LOOK_AFTER_MS, None);
            } else if kind == RIM_TYPEKEYBOARD.0 {
                // keys sent by a program (this keyboard's own) have no device
                const KEY_UP: u16 = 1;
                if !raw.header.hDevice.is_invalid() && raw.data.keyboard.Flags & KEY_UP == 0 {
                    send_look(Look::RealKey);
                }
            } else if kind == RIM_TYPEMOUSE.0 {
                const LEFT_UP: u16 = 0x0002;
                if raw.data.mouse.Anonymous.Anonymous.usButtonFlags & LEFT_UP != 0 && !over_own_window() {
                    let _ = SetTimer(Some(win), 1, LOOK_AFTER_MS, None);
                }
            }
            DefWindowProcW(win, msg, w, l)
        }
        WM_TIMER => {
            let _ = KillTimer(Some(win), 1);
            send_look(Look::Focus);
            LRESULT(0)
        }
        _ => DefWindowProcW(win, msg, w, l),
    }
}

unsafe fn over_own_window() -> bool {
    let mut p = Default::default();
    if GetCursorPos(&mut p).is_err() {
        return false;
    }
    let at = WindowFromPoint(p);
    windows::Win32::UI::WindowsAndMessaging::GetAncestor(at, GA_ROOT).0 as isize == OWN.load(Ordering::SeqCst)
}

fn listen() {
    unsafe {
        LISTENER.store(GetCurrentThreadId(), Ordering::SeqCst);
        let class = w!("OrbisKeyboardListener");
        let wc = WNDCLASSW { lpfnWndProc: Some(on_message), lpszClassName: class, ..Default::default() };
        RegisterClassW(&wc); // the second start finds it registered, which is fine
        let Ok(win) = CreateWindowExW(WINDOW_EX_STYLE(0), class, w!(""), WINDOW_STYLE(0), 0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None) else { return };
        let dev = |page: u16, usage: u16| RAWINPUTDEVICE { usUsagePage: page, usUsage: usage, dwFlags: RIDEV_INPUTSINK, hwndTarget: win };
        let mut wanted = vec![dev(0x0D, 0x04), dev(0x0D, 0x02), dev(0x01, 0x06)]; // touch screen, pen, keyboard
        if ALWAYS.load(Ordering::SeqCst) {
            wanted.push(dev(0x01, 0x02)); // mouse
        }
        let _ = RegisterRawInputDevices(&wanted, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
        let _ = DestroyWindow(win);
    }
}

// ---------- the window ----------
static APP: Mutex<Option<AppHandle>> = Mutex::new(None);
pub fn init(app: &AppHandle) {
    *APP.lock().unwrap() = Some(app.clone());
}

fn window(app: &AppHandle) -> Option<isize> {
    if let Some(w) = app.get_webview_window(LABEL) {
        return w.hwnd().ok().map(|h| h.0 as isize);
    }
    let w = crate::companion::browser_args(app)
        .into_iter()
        .fold(WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("keyboard.html".into())), |b, a| b.additional_browser_args(&a))
        .title("Orbis keyboard")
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
        .map_err(|e| eprintln!("keyboard: {e}"))
        .ok()?;
    let h = w.hwnd().ok()?.0 as isize;
    unsafe {
        let ex = GetWindowLongPtrW(hwnd(h), GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd(h), GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0) as isize);
    }
    OWN.store(h, Ordering::SeqCst);
    Some(h)
}

/// Bottom middle of the screen the app being typed into is on, about two thirds of its width.
fn place(own: isize) {
    let target = TARGET.load(Ordering::SeqCst);
    unsafe {
        let mon = MonitorFromWindow(hwnd(target), MONITOR_DEFAULTTOPRIMARY);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(mon, &mut mi).as_bool() {
            return;
        }
        let r = mi.rcWork;
        let (sw, sh) = (r.right - r.left, r.bottom - r.top);
        let width = ((sw as f64 * 0.64) as i32).clamp(640.min(sw), 1500.min(sw));
        let height = ((width as f64 * 0.36) as i32).min(sh / 2);
        let _ = SetWindowPos(hwnd(own), Some(HWND_TOPMOST), r.left + (sw - width) / 2, r.bottom - height - 10, width, height, SWP_NOACTIVATE);
    }
}

fn show(app: &AppHandle, by_itself: bool) {
    let fg = unsafe { GetForegroundWindow() }.0 as isize;
    if fg != 0 && fg != OWN.load(Ordering::SeqCst) {
        TARGET.store(fg, Ordering::SeqCst);
    }
    BY_ITSELF.store(by_itself, Ordering::SeqCst);
    start_listening();
    // in one of Orbis's own windows it is part of that window
    if let Some(label) = orbis_window(app, TARGET.load(Ordering::SeqCst)) {
        show_inside(app, &label);
        return;
    }
    close_inside(app);
    let was_open = floating_open();
    let Some(own) = window(app) else { return };
    if !MOVED.load(Ordering::SeqCst) && !was_open {
        place(own);
    }
    unsafe {
        let _ = ShowWindow(hwnd(own), SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(hwnd(own), Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

fn show_inside(app: &AppHandle, label: &str) {
    hide_floating();
    let mut inside = INSIDE.lock().unwrap();
    if let Some(old) = inside.as_ref().filter(|old| old.as_str() != label) {
        let _ = app.emit_to(old.as_str(), "keyboard-panel", false);
    }
    *inside = Some(label.to_string());
    let _ = app.emit_to(label, "keyboard-panel", true);
}

fn close_inside(app: &AppHandle) {
    if let Some(old) = INSIDE.lock().unwrap().take() {
        let _ = app.emit_to(old.as_str(), "keyboard-panel", false);
    }
}

fn hide_floating() {
    let own = OWN.load(Ordering::SeqCst);
    if own != 0 {
        unsafe {
            let _ = ShowWindow(hwnd(own), SW_HIDE);
        }
    }
}

fn hide(app: &AppHandle) {
    BY_ITSELF.store(false, Ordering::SeqCst);
    close_inside(app);
    hide_floating();
    // on a PC where it doesn't come up by itself, nothing is listened for while it is away
    if !ARMED.load(Ordering::SeqCst) {
        stop_listening();
    }
}

/// Bring it up on request, whatever this PC has (making a window waits on the window thread: never from it).
pub fn show_on_request(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || show(&app, false));
}

/// orbis.exe --keyboard: Orbis to the front, with the keyboard in it.
pub fn show_in_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    BY_ITSELF.store(false, Ordering::SeqCst);
    start_listening();
    show_inside(app, "main");
}

#[tauri::command]
pub fn keyboard_toggle(app: AppHandle) {
    if is_open() {
        hide(&app);
    } else {
        show_on_request(&app);
    }
}

#[tauri::command]
pub fn keyboard_hide(app: AppHandle) {
    hide(&app);
}

/// A page just loaded: whether the keyboard should be showing in it.
#[tauri::command]
pub fn keyboard_here(window: tauri::WebviewWindow) -> bool {
    INSIDE.lock().unwrap().as_deref() == Some(window.label())
}

/// Its grip was dragged (real pixels).
#[tauri::command]
pub fn keyboard_move(dx: i32, dy: i32) {
    let own = OWN.load(Ordering::SeqCst);
    if own == 0 {
        return;
    }
    unsafe {
        let mut r = RECT::default();
        if GetWindowRect(hwnd(own), &mut r).is_ok() {
            MOVED.store(true, Ordering::SeqCst);
            let _ = SetWindowPos(hwnd(own), None, r.left + dx, r.top + dy, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
}

// ---------- typing ----------
/// The app being typed into is at the front: if the floating window somehow took the front (a browser engine can), it goes
/// back; if you moved to another app, that app is the one typed into now.
fn aim() {
    let (fg, own, target) = (unsafe { GetForegroundWindow() }.0 as isize, OWN.load(Ordering::SeqCst), TARGET.load(Ordering::SeqCst));
    if fg != 0 && fg != own {
        TARGET.store(fg, Ordering::SeqCst);
    } else if target != 0 && unsafe { IsWindow(Some(hwnd(target))).as_bool() } {
        unsafe {
            let _ = SetForegroundWindow(hwnd(target));
        }
    }
}

fn key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

/// One press: text (any language, it needs no keyboard layout), or a key by its code (Enter, the arrows, Ctrl+C...).
#[tauri::command]
pub fn keyboard_key(text: Option<String>, vk: Option<u16>, ctrl: bool, shift: bool) -> Result<(), String> {
    aim();
    let mut seq: Vec<INPUT> = Vec::new();
    let none = KEYBD_EVENT_FLAGS(0);
    if let Some(code) = vk {
        if ctrl {
            seq.push(key(VK_CONTROL.0, 0, none));
        }
        if shift {
            seq.push(key(VK_SHIFT.0, 0, none));
        }
        seq.push(key(code, 0, none));
        seq.push(key(code, 0, KEYEVENTF_KEYUP));
        if shift {
            seq.push(key(VK_SHIFT.0, 0, KEYEVENTF_KEYUP));
        }
        if ctrl {
            seq.push(key(VK_CONTROL.0, 0, KEYEVENTF_KEYUP));
        }
    } else if let Some(t) = text {
        for u in t.encode_utf16() {
            seq.push(key(0, u, KEYEVENTF_UNICODE));
            seq.push(key(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        }
    }
    if seq.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize == seq.len() {
        Ok(())
    } else {
        Err("Windows didn't take that key (an app running as administrator can't be typed into from here).".into())
    }
}

#[cfg(test)]
mod tests {
    use super::armed_for;
    #[test]
    fn the_setting_decides() {
        assert!(armed_for("always"));
        assert!(!armed_for("never"));
    }
}
