//! Orbis Explorer: a file explorer window of Orbis's own (explorer.html). Folders are read straight from the
//! disk; everything that changes files goes through Windows' own copy engine (IFileOperation), so copying,
//! moving and deleting show Windows' progress and "replace or skip" questions, land in the Recycle Bin and can
//! be undone in Explorer; the clipboard is Explorer's (copy here, paste there, and back); and the right-click
//! menu is Windows' real one (Open with, Send to, 7-Zip, Properties...).

use serde::Serialize;
use std::collections::HashMap;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use windows::core::{Interface, HSTRING, PCSTR, PCWSTR};
use windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_HDROP;
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;

pub const PREFIX: &str = "explorer-";
static NEXT: AtomicU32 = AtomicU32::new(1);

// ---------------------------------------------------------------- windows

/// Open an Orbis Explorer window on a folder (`select`: a file in it to show selected).
pub fn open(app: &AppHandle, path: &str, select: &str) -> Result<(), String> {
    let label = format!("{PREFIX}{}", NEXT.fetch_add(1, Ordering::SeqCst));
    let q = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
    let url = format!("explorer.html?path={}&select={}", q(path), q(select));
    // every webview window has to be made with the main window's browser arguments (WebView2 refuses otherwise)
    let args = app.config().app.windows.iter().find(|w| w.label == "main").and_then(|w| w.additional_browser_args.clone());
    let b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into())).title("Orbis Explorer").inner_size(1180.0, 720.0).min_inner_size(560.0, 360.0).decorations(false).shadow(true).visible(true);
    let b = match args {
        Some(a) => b.additional_browser_args(&a),
        None => b,
    };
    let w = b.build().map_err(|e| e.to_string())?;
    // maximized some other way (Win+Up, dragged to the top) while Orbis is full screen: over the whole screen
    // instead (see fill)
    let (w2, app2) = (w.clone(), app.clone());
    w.on_window_event(move |e| match e {
        tauri::WindowEvent::Resized(_) if w2.is_maximized().unwrap_or(false) && crate::companion::main_up(&app2) => {
            let w3 = w2.clone();
            std::thread::spawn(move || {
                if let Some(h) = win_of(&w3) {
                    unsafe {
                        let _ = ShowWindow(h, SW_RESTORE); // back to its own size first: that's where "back" goes
                    }
                }
                fill(&w3);
                let _ = w3.emit_to(w3.label(), "explorer-maxed", true);
            });
        }
        tauri::WindowEvent::Destroyed => {
            if let (Some(h), Some(m)) = (win_of(&w2), FILLED.lock().unwrap().as_mut()) {
                m.remove(&(h.0 as isize));
            }
        }
        _ => {}
    });
    let _ = w.set_focus();
    Ok(())
}
// Maximized while Orbis is full screen, a window fills its whole screen. Windows keeps its taskbar behind Orbis
// for Orbis's own windows, and a maximized window without Windows' frame is always kept above where that taskbar
// is: a strip of Orbis showed below it. So the window isn't maximized but sized to the screen, and where it was is
// kept for "back".
static FILLED: Mutex<Option<HashMap<isize, (i32, i32, i32, i32)>>> = Mutex::new(None);

/// An Orbis Explorer window filling its screen (the taskbar windows treat it as maximized).
pub fn is_filled(h: isize) -> bool {
    FILLED.lock().unwrap().as_ref().is_some_and(|m| m.contains_key(&h))
}
fn win_of(w: &WebviewWindow) -> Option<HWND> {
    w.hwnd().ok().map(|h| HWND(h.0 as *mut _))
}
fn fill(w: &WebviewWindow) {
    let (Ok(Some(m)), Some(h)) = (w.current_monitor(), win_of(w)) else { return };
    let (p, s) = (*m.position(), *m.size());
    let mut r = windows::Win32::Foundation::RECT::default();
    let mut c = windows::Win32::Foundation::RECT::default();
    let mut tl = POINT::default();
    unsafe {
        let _ = GetWindowRect(h, &mut r);
        let _ = GetClientRect(h, &mut c);
        let _ = windows::Win32::Graphics::Gdi::ClientToScreen(h, &mut tl);
    }
    FILLED.lock().unwrap().get_or_insert_with(HashMap::new).entry(h.0 as isize).or_insert((r.left, r.top, r.right - r.left, r.bottom - r.top));
    // the page is the window's client area; the window around it has invisible edges (to resize it by, and its
    // shadow): those go past the screen's edges, so the page itself covers the screen exactly
    let (l, t) = ((tl.x - r.left).clamp(0, 32), (tl.y - r.top).clamp(0, 32));
    let (rr, b) = ((r.right - (tl.x + c.right)).clamp(0, 32), (r.bottom - (tl.y + c.bottom)).clamp(0, 32));
    unsafe {
        let _ = SetWindowPos(h, None, p.x - l, p.y - t, s.width as i32 + l + rr, s.height as i32 + t + b, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
}
/// Back where it was before it filled its screen (false: it wasn't filling it).
fn unfill(w: &WebviewWindow) -> bool {
    let Some(h) = win_of(w) else { return false };
    let Some((x, y, cw, ch)) = FILLED.lock().unwrap().as_mut().and_then(|m| m.remove(&(h.0 as isize))) else { return false };
    unsafe {
        let _ = SetWindowPos(h, None, x, y, cw, ch, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
    true
}
/// Maximized, or filling its screen: the page shows "restore".
#[tauri::command]
pub fn explorer_maxed(window: WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false) || win_of(&window).is_some_and(|h| is_filled(h.0 as isize))
}

/// The window's own buttons: "min", "max" (or back), "close"; and its title (the folder's name).
#[tauri::command]
pub fn explorer_win(window: WebviewWindow, action: String, title: Option<String>) {
    let _ = match action.as_str() {
        "min" => window.minimize(),
        "max" => {
            if unfill(&window) {
                Ok(())
            } else if crate::companion::main_up(window.app_handle()) {
                if let (true, Some(h)) = (window.is_maximized().unwrap_or(false), win_of(&window)) {
                    unsafe {
                        let _ = ShowWindow(h, SW_RESTORE);
                    }
                }
                fill(&window);
                Ok(())
            } else if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "close" => window.destroy(),
        "title" => window.set_title(&format!("{} - Orbis Explorer", title.unwrap_or_default())),
        _ => Ok(()),
    };
}
/// From the page or the main window: a folder (and a file in it) in Orbis Explorer. Async: a window made
/// from a command on the main thread deadlocks on Windows.
#[tauri::command]
pub async fn explorer_open(app: AppHandle, path: String, select: Option<String>) -> Result<(), String> {
    open(&app, &path, &select.unwrap_or_default())
}

// ---------------------------------------------------------------- reading folders

#[derive(Serialize)]
pub struct Entry {
    name: String,
    dir: bool,
    size: u64,
    /// seconds since 1970
    mtime: i64,
    hidden: bool,
    /// a shortcut, junction or symbolic link
    link: bool,
}
#[derive(Serialize)]
pub struct Drive {
    name: String,
    label: String,
    free: u64,
    total: u64,
    /// "system", "fixed", "usb", "net", "cd"
    kind: String,
}
#[derive(Serialize)]
pub struct Listing {
    path: String,
    entries: Vec<Entry>,
    /// "This PC" (path "") lists the drives instead
    drives: Vec<Drive>,
    error: String,
}

/// A folder's contents (hidden and system files only when asked). An empty path is This PC: the drives.
#[tauri::command]
pub async fn fs_list(path: String, hidden: bool) -> Listing {
    tauri::async_runtime::spawn_blocking(move || list(&path, hidden)).await.unwrap_or_else(|e| Listing { path: String::new(), entries: vec![], drives: vec![], error: e.to_string() })
}
fn list(path: &str, hidden: bool) -> Listing {
    if path.is_empty() {
        return Listing { path: String::new(), entries: vec![], drives: drives(), error: String::new() };
    }
    let mut p = PathBuf::from(path);
    if path.len() == 2 && path.ends_with(':') {
        p = PathBuf::from(format!("{path}\\"));
    }
    let rd = match std::fs::read_dir(&p) {
        Ok(r) => r,
        Err(e) => return Listing { path: p.display().to_string(), entries: vec![], drives: vec![], error: plain_error(&e) },
    };
    let mut entries = Vec::new();
    for e in rd.flatten() {
        let Ok(m) = e.metadata() else { continue };
        let attr = m.file_attributes();
        let is_hidden = attr & 0x2 != 0 || attr & 0x4 != 0; // hidden or system
        if is_hidden && !hidden {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let link = attr & 0x400 != 0 || name.to_lowercase().ends_with(".lnk");
        let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs() as i64).unwrap_or(0);
        entries.push(Entry { dir: m.is_dir(), size: if m.is_dir() { 0 } else { m.len() }, mtime, hidden: is_hidden, link, name });
    }
    Listing { path: p.display().to_string(), entries, drives: vec![], error: String::new() }
}
fn plain_error(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "This folder isn't there any more".into(),
        std::io::ErrorKind::PermissionDenied => "Windows doesn't let you open this folder".into(),
        _ => e.to_string(),
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn GetLogicalDrives() -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn GetVolumeInformationW(root: *const u16, name: *mut u16, name_len: u32, serial: *mut u32, max_comp: *mut u32, flags: *mut u32, fs: *mut u16, fs_len: u32) -> i32;
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
fn drives() -> Vec<Drive> {
    let mask = unsafe { GetLogicalDrives() };
    let sys = crate::env::system_drive().to_uppercase();
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .filter_map(|i| {
            let name = format!("{}:", (b'A' + i) as char);
            let root = wide(&format!("{name}\\"));
            let t = unsafe { GetDriveTypeW(root.as_ptr()) };
            let kind = match t {
                2 => "usb",
                3 if name == sys => "system",
                3 if crate::env::external(&name).is_some() => "usb",
                3 => "fixed",
                4 => "net",
                5 => "cd",
                _ => return None,
            };
            let (free, total) = crate::env::drive_space(&name).unwrap_or((0, 0));
            if total == 0 && kind != "cd" {
                return None; // an empty card reader
            }
            let mut label = [0u16; 261];
            let (mut s, mut mc, mut f) = (0u32, 0u32, 0u32);
            unsafe { GetVolumeInformationW(root.as_ptr(), label.as_mut_ptr(), 261, &mut s, &mut mc, &mut f, std::ptr::null_mut(), 0) };
            let label = String::from_utf16_lossy(&label[..label.iter().position(|&c| c == 0).unwrap_or(0)]);
            Some(Drive { name, label, free, total, kind: kind.into() })
        })
        .collect()
}

#[derive(Serialize)]
pub struct Places {
    /// [name, path] of the user's own folders
    folders: Vec<(String, String)>,
    drives: Vec<Drive>,
}
/// The side panel: Home, Desktop, Documents, Downloads, Pictures, Videos, Music, and the drives.
#[tauri::command]
pub async fn fs_places() -> Places {
    tauri::async_runtime::spawn_blocking(|| {
        let f = [("Home", dirs::home_dir()), ("Desktop", dirs::desktop_dir()), ("Documents", dirs::document_dir()), ("Downloads", dirs::download_dir()), ("Pictures", dirs::picture_dir()), ("Videos", dirs::video_dir()), ("Music", dirs::audio_dir())];
        Places { folders: f.into_iter().filter_map(|(n, p)| p.filter(|p| p.exists()).map(|p| (n.to_string(), p.display().to_string()))).collect(), drives: drives() }
    })
    .await
    .unwrap_or(Places { folders: vec![], drives: vec![] })
}

// ---------------------------------------------------------------- changing files: Windows' copy engine

fn hwnd_of(w: &WebviewWindow) -> isize {
    w.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}
/// Copy, move, delete (to the Recycle Bin, or for good), rename, or make a folder or an empty file - through
/// Windows, on a thread of its own so its progress window can show. Returns the name a new item got.
#[tauri::command]
pub async fn fs_op(window: WebviewWindow, op: String, items: Vec<String>, dest: String, name: String) -> Result<String, String> {
    let hwnd = hwnd_of(&window);
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let r = unsafe { file_op(hwnd, &op, &items, &dest, &name) };
        let _ = tx.send(r);
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_else(|_| Err("The operation stopped".into()))).await.map_err(|e| e.to_string())?
}
unsafe fn item(p: &str) -> Result<IShellItem, String> {
    SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(p), None).map_err(|_| format!("{p} isn't there any more"))
}
unsafe fn file_op(hwnd: isize, op: &str, items: &[String], dest: &str, name: &str) -> Result<String, String> {
    let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let fo: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
    let _ = fo.SetOwnerWindow(HWND(hwnd as *mut _));
    const ALLOWUNDO: u32 = 0x40;
    const RENAMEONCOLLISION: u32 = 0x8;
    const NOCONFIRMMKDIR: u32 = 0x200;
    const ADDUNDORECORD: u32 = 0x2000_0000;
    const RECYCLEONDELETE: u32 = 0x0008_0000;
    const WANTNUKEWARNING: u32 = 0x4000;
    let flags = match op {
        "recycle" => ALLOWUNDO | ADDUNDORECORD | RECYCLEONDELETE | WANTNUKEWARNING,
        "delete" => WANTNUKEWARNING,
        "newfolder" | "newfile" => ALLOWUNDO | ADDUNDORECORD | RENAMEONCOLLISION,
        _ => ALLOWUNDO | ADDUNDORECORD | NOCONFIRMMKDIR,
    };
    fo.SetOperationFlags(FILEOPERATION_FLAGS(flags)).map_err(|e| e.to_string())?;
    let mut made = String::new();
    match op {
        "copy" | "move" => {
            let d = item(dest)?;
            for p in items {
                let it = item(p)?;
                if op == "copy" { fo.CopyItem(&it, &d, PCWSTR::null(), None) } else { fo.MoveItem(&it, &d, PCWSTR::null(), None) }.map_err(|e| e.to_string())?;
            }
        }
        "recycle" | "delete" => {
            for p in items {
                fo.DeleteItem(&item(p)?, None).map_err(|e| e.to_string())?;
            }
        }
        "rename" => {
            let p = items.first().ok_or("Nothing to rename")?;
            let n = name.trim();
            if n.is_empty() || n.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
                return Err("A name can't be empty or contain \\ / : * ? \" < > |".into());
            }
            fo.RenameItem(&item(p)?, &HSTRING::from(n), None).map_err(|e| e.to_string())?;
            made = n.to_string();
        }
        "newfolder" | "newfile" => {
            made = free_name(dest, if name.is_empty() { if op == "newfolder" { "New folder" } else { "New Text Document.txt" } } else { name });
            let attr = if op == "newfolder" { 0x10 } else { 0x80 };
            fo.NewItem(&item(dest)?, attr, &HSTRING::from(made.as_str()), PCWSTR::null(), None).map_err(|e| e.to_string())?;
        }
        _ => return Err(format!("Orbis can't {op}")),
    }
    fo.PerformOperations().map_err(|e| if e.code().0 as u32 == 0x8027_0000 { "Cancelled".to_string() } else { e.message().to_string() })?;
    if fo.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false) {
        return Err("Cancelled".into());
    }
    Ok(made)
}
/// "New folder", or "New folder (2)" when that is taken
fn free_name(dir: &str, want: &str) -> String {
    let (stem, ext) = match want.rfind('.') {
        Some(i) if i > 0 && !want.ends_with('.') => (&want[..i], &want[i..]),
        _ => (want, ""),
    };
    let taken = |n: &str| Path::new(dir).join(n).exists();
    if !taken(want) {
        return want.to_string();
    }
    (2..1000).map(|i| format!("{stem} ({i}){ext}")).find(|n| !taken(n)).unwrap_or_else(|| want.to_string())
}

/// Open files with their programs (as a double-click in Explorer does).
#[tauri::command]
pub fn fs_open(paths: Vec<String>) -> Result<(), String> {
    for p in paths.iter().take(15) {
        std::process::Command::new("explorer.exe").arg(p).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------- the clipboard (Explorer's own format)

/// Put files on the clipboard as Explorer does: pasting in Explorer, mail or chat apps works too.
#[tauri::command]
pub fn fs_clip_set(paths: Vec<String>, cut: bool) -> Result<(), String> {
    unsafe {
        OpenClipboard(None).map_err(|e| e.to_string())?;
        let r = (|| -> Result<(), String> {
            EmptyClipboard().map_err(|e| e.to_string())?;
            if paths.is_empty() {
                return Ok(());
            }
            // DROPFILES (20 bytes, wide names) + the names, each ending in 0, the list in two
            let mut names: Vec<u16> = Vec::new();
            for p in &paths {
                names.extend(p.encode_utf16());
                names.push(0);
            }
            names.push(0);
            let size = 20 + names.len() * 2;
            let g = GlobalAlloc(GMEM_MOVEABLE, size).map_err(|e| e.to_string())?;
            let ptr = GlobalLock(g) as *mut u8;
            let head: [u32; 5] = [20, 0, 0, 0, 1]; // pFiles, pt.x, pt.y, fNC, fWide
            std::ptr::copy_nonoverlapping(head.as_ptr() as *const u8, ptr, 20);
            std::ptr::copy_nonoverlapping(names.as_ptr() as *const u8, ptr.add(20), names.len() * 2);
            let _ = GlobalUnlock(g);
            SetClipboardData(CF_HDROP.0 as u32, Some(HANDLE(g.0))).map_err(|e| e.to_string())?;
            let fmt = RegisterClipboardFormatW(&HSTRING::from("Preferred DropEffect"));
            let g2 = GlobalAlloc(GMEM_MOVEABLE, 4).map_err(|e| e.to_string())?;
            *(GlobalLock(g2) as *mut u32) = if cut { 2 } else { 5 }; // move, or copy + link
            let _ = GlobalUnlock(g2);
            SetClipboardData(fmt, Some(HANDLE(g2.0))).map_err(|e| e.to_string())?;
            Ok(())
        })();
        let _ = CloseClipboard();
        r
    }
}
#[derive(Serialize)]
pub struct Clip {
    paths: Vec<String>,
    cut: bool,
}
/// The files on the clipboard (copied here or in Explorer), and whether they were cut.
#[tauri::command]
pub fn fs_clip_get() -> Clip {
    unsafe {
        let mut out = Clip { paths: vec![], cut: false };
        if IsClipboardFormatAvailable(CF_HDROP.0 as u32).is_err() || OpenClipboard(None).is_err() {
            return out;
        }
        if let Ok(h) = GetClipboardData(CF_HDROP.0 as u32) {
            let drop = HDROP(h.0);
            let n = DragQueryFileW(drop, u32::MAX, None);
            for i in 0..n {
                let len = DragQueryFileW(drop, i, None) as usize;
                let mut b = vec![0u16; len + 1];
                DragQueryFileW(drop, i, Some(&mut b));
                out.paths.push(String::from_utf16_lossy(&b[..len]));
            }
        }
        let fmt = RegisterClipboardFormatW(&HSTRING::from("Preferred DropEffect"));
        if let Ok(h) = GetClipboardData(fmt) {
            let p = GlobalLock(HGLOBAL(h.0)) as *const u32;
            if !p.is_null() {
                out.cut = *p & 2 != 0;
                let _ = GlobalUnlock(HGLOBAL(h.0));
            }
        }
        let _ = CloseClipboard();
        out
    }
}

// ---------------------------------------------------------------- Windows' own right-click menu

enum MenuReq {
    /// read the menu for these files (or the folder's empty space) into a list the page draws
    Build { paths: Vec<String>, folder: String, extended: bool, reply: Sender<Result<MenuList, String>> },
    /// run one of its commands
    Run { token: u32, id: u32, reply: Sender<Result<String, String>> },
}
static MENU: OnceLock<Mutex<Sender<MenuReq>>> = OnceLock::new();
static MENU_TOKEN: AtomicU32 = AtomicU32::new(1);
/// the menu the page shows now: its handler, the Windows menu it filled, and the item lists it holds
struct Held {
    token: u32,
    cm: IContextMenu,
    menu: HMENU,
    pidls: Vec<*mut ITEMIDLIST>,
}
thread_local! {
    static HELD: std::cell::RefCell<Option<Held>> = const { std::cell::RefCell::new(None) };
}

/// One line of the menu as Windows has it: a command (`id`), a submenu (`sub`) or a separator.
#[derive(Serialize)]
pub struct MenuItem {
    id: u32,
    text: String,
    /// the command's name for programs ("open", "delete", "rename", "properties"...), "" when it has none
    verb: String,
    sep: bool,
    off: bool,
    bold: bool,
    /// its picture (PNG data URL) when it has one
    icon: String,
    sub: Option<Vec<MenuItem>>,
}
#[derive(Serialize)]
pub struct MenuList {
    token: u32,
    items: Vec<MenuItem>,
}

/// Windows' right-click menu for some files (or, with none, for the folder's empty space), as a list: the
/// page draws it in Orbis's colours and runs a command with fs_menu_run. Everything Windows has is there -
/// Open with, Send to, 7-Zip, WinRAR, Git, Defender... - because it is Windows' own menu, read item by item.
#[tauri::command]
pub async fn fs_menu_items(paths: Vec<String>, folder: String, extended: bool) -> Result<MenuList, String> {
    let tx = MENU.get_or_init(|| Mutex::new(menu_thread())).lock().unwrap_or_else(|e| e.into_inner()).clone();
    let (reply, rx) = channel();
    tx.send(MenuReq::Build { paths, folder, extended, reply }).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_else(|_| Err("No menu".into()))).await.map_err(|e| e.to_string())?
}
/// Run a command of the menu fs_menu_items read. Returns its name ("rename", "delete", "properties"... or
/// "other"), so the page can follow: renaming happens in the page, the rest Windows does.
#[tauri::command]
pub async fn fs_menu_run(token: u32, id: u32) -> Result<String, String> {
    let tx = MENU.get_or_init(|| Mutex::new(menu_thread())).lock().unwrap_or_else(|e| e.into_inner()).clone();
    let (reply, rx) = channel();
    tx.send(MenuReq::Run { token, id, reply }).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_else(|_| Err("No menu".into()))).await.map_err(|e| e.to_string())?
}
/// One thread keeps the menus' owner window and its message loop: dialogs a command opens (Properties,
/// Open with) belong to it and must outlive the menu.
fn menu_thread() -> Sender<MenuReq> {
    let (tx, rx) = channel::<MenuReq>();
    std::thread::spawn(move || unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let class = HSTRING::from("OrbisMenuHost");
        let wc = WNDCLASSW { lpfnWndProc: Some(host_proc), lpszClassName: PCWSTR(class.as_ptr()), ..Default::default() };
        RegisterClassW(&wc);
        let Ok(owner) = CreateWindowExW(WS_EX_TOOLWINDOW, PCWSTR(class.as_ptr()), PCWSTR::null(), WS_POPUP, 0, 0, 0, 0, None, None, None, None) else { return };
        loop {
            let mut m = MSG::default();
            while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&m);
                DispatchMessageW(&m);
            }
            match rx.recv_timeout(Duration::from_millis(30)) {
                Ok(MenuReq::Build { paths, folder, extended, reply }) => {
                    let _ = reply.send(build_menu(owner, &paths, &folder, extended));
                }
                Ok(MenuReq::Run { token, id, reply }) => {
                    let _ = reply.send(run_menu(owner, token, id));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return,
            }
        }
    });
    tx
}
unsafe extern "system" fn host_proc(w: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    DefWindowProcW(w, msg, wp, lp)
}
unsafe fn pidl(p: &str) -> Result<*mut ITEMIDLIST, String> {
    let mut out: *mut ITEMIDLIST = std::ptr::null_mut();
    SHParseDisplayName(&HSTRING::from(p), None, &mut out, 0, None).map_err(|_| format!("{p} isn't there any more"))?;
    Ok(out)
}
unsafe fn free_pidls(list: Vec<*mut ITEMIDLIST>) {
    for p in list {
        CoTaskMemFree(Some(p as *const _));
    }
}
unsafe fn build_menu(owner: HWND, paths: &[String], folder: &str, extended: bool) -> Result<MenuList, String> {
    if let Some(old) = HELD.with(|h| h.borrow_mut().take()) {
        let _ = DestroyMenu(old.menu);
        free_pidls(old.pidls);
    }
    let mut held: Vec<*mut ITEMIDLIST> = Vec::new();
    let made = (|| -> Result<IContextMenu, String> {
        if paths.is_empty() {
            // the folder's empty space: New, Paste, Open in Terminal, Properties...
            let pf = pidl(folder)?;
            held.push(pf);
            let desk = SHGetDesktopFolder().map_err(|e| e.to_string())?;
            let sf: IShellFolder = desk.BindToObject(pf, None).map_err(|e| e.to_string())?;
            sf.CreateViewObject(owner).map_err(|e| e.to_string())
        } else {
            let first = pidl(&paths[0])?;
            held.push(first);
            let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
            let parent: IShellFolder = SHBindToParent(first, Some(&mut child as *mut _ as *mut *mut ITEMIDLIST)).map_err(|e| e.to_string())?;
            let mut children: Vec<*const ITEMIDLIST> = vec![child as *const _];
            for p in &paths[1..] {
                let full = pidl(p)?;
                held.push(full);
                children.push(ILFindLastID(full) as *const _);
            }
            parent.GetUIObjectOf(owner, &children, None).map_err(|e| e.to_string())
        }
    })();
    let cm = match made {
        Ok(c) => c,
        Err(e) => {
            free_pidls(held);
            return Err(e);
        }
    };
    let menu = match CreatePopupMenu() {
        Ok(m) => m,
        Err(e) => {
            free_pidls(held);
            return Err(e.to_string());
        }
    };
    let flags = CMF_NORMAL | CMF_EXPLORE | CMF_CANRENAME | if extended { CMF_EXTENDEDVERBS } else { CMF_NORMAL };
    if let Err(e) = cm.QueryContextMenu(menu, 0, 1, 0x7FFF, flags).ok() {
        let _ = DestroyMenu(menu);
        free_pidls(held);
        return Err(e.to_string());
    }
    let cm3 = cm.cast::<IContextMenu3>().ok();
    let cm2 = cm.cast::<IContextMenu2>().ok();
    let items = read_menu(&cm, cm3.as_ref(), cm2.as_ref(), menu, 0);
    let token = MENU_TOKEN.fetch_add(1, Ordering::SeqCst);
    HELD.with(|h| *h.borrow_mut() = Some(Held { token, cm, menu, pidls: held }));
    Ok(MenuList { token, items })
}
/// Every line of a Windows menu, submenus included (Send to, New and Open with fill themselves when they are
/// about to open, so they are told so first, as Windows would).
unsafe fn read_menu(cm: &IContextMenu, cm3: Option<&IContextMenu3>, cm2: Option<&IContextMenu2>, menu: HMENU, depth: u32) -> Vec<MenuItem> {
    use base64::Engine;
    let mut out: Vec<MenuItem> = Vec::new();
    let n = GetMenuItemCount(Some(menu)).max(0);
    for i in 0..n {
        let mut buf = [0u16; 512];
        let mut mi = MENUITEMINFOW {
            cbSize: std::mem::size_of::<MENUITEMINFOW>() as u32,
            fMask: MIIM_FTYPE | MIIM_STATE | MIIM_ID | MIIM_STRING | MIIM_SUBMENU | MIIM_BITMAP | MIIM_CHECKMARKS | MIIM_DATA,
            dwTypeData: windows::core::PWSTR(buf.as_mut_ptr()),
            cch: 511,
            ..Default::default()
        };
        if GetMenuItemInfoW(menu, i as u32, true, &mut mi).is_err() {
            continue;
        }
        if mi.fType.0 & MFT_SEPARATOR.0 != 0 {
            if out.last().is_some_and(|l| !l.sep) {
                out.push(MenuItem { id: 0, text: String::new(), verb: String::new(), sep: true, off: false, bold: false, icon: String::new(), sub: None });
            }
            continue;
        }
        let text = String::from_utf16_lossy(&buf[..(mi.cch as usize).min(511)]);
        if text.trim().is_empty() {
            continue; // drawn by its program alone: nothing to show
        }
        let sub = if !mi.hSubMenu.is_invalid() {
            if depth >= 3 {
                continue;
            }
            let lp = LPARAM(i as isize);
            if let Some(c) = cm3 {
                let mut r = LRESULT(0);
                let _ = c.HandleMenuMsg2(WM_INITMENUPOPUP, WPARAM(mi.hSubMenu.0 as usize), lp, Some(&mut r));
            } else if let Some(c) = cm2 {
                let _ = c.HandleMenuMsg(WM_INITMENUPOPUP, WPARAM(mi.hSubMenu.0 as usize), lp);
            }
            let s = read_menu(cm, cm3, cm2, mi.hSubMenu, depth + 1);
            if s.is_empty() {
                continue;
            }
            Some(s)
        } else {
            None
        };
        let mut verb = String::new();
        if sub.is_none() && mi.wID >= 1 {
            let mut b = [0u16; 128];
            if cm.GetCommandString((mi.wID - 1) as usize, GCS_VERBW, None, windows::core::PSTR(b.as_mut_ptr() as *mut u8), 128).is_ok() {
                verb = String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(0)]);
            }
        }
        // its picture: the item's own; else the one in the check-mark slot (7-Zip's way); else, when the program
        // paints it itself on request (HBMMENU_CALLBACK), painted onto a hidden canvas here
        let hb = mi.hbmpItem.0 as isize;
        let png = if !(-16..=16).contains(&hb) {
            crate::thumbs::encode_menu(mi.hbmpItem)
        } else if !mi.hbmpUnchecked.is_invalid() {
            crate::thumbs::encode_menu(mi.hbmpUnchecked)
        } else if !mi.hbmpChecked.is_invalid() {
            crate::thumbs::encode_menu(mi.hbmpChecked)
        } else if hb == -1 {
            // (a submenu's entry is known by its submenu's handle while it is drawn)
            let id = if mi.wID != 0 { mi.wID } else { mi.hSubMenu.0 as usize as u32 };
            cm3.and_then(|c| paint_icon(c, menu, id, mi.dwItemData))
        } else {
            None
        };
        let icon = png.map(|png| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png))).unwrap_or_default();
        let st = mi.fState.0;
        out.push(MenuItem { id: if sub.is_some() { 0 } else { mi.wID }, text, verb, sep: false, off: st & MFS_DISABLED.0 != 0, bold: st & MFS_DEFAULT.0 != 0, icon, sub });
    }
    while out.last().is_some_and(|l| l.sep) {
        out.pop();
    }
    out
}
/// A menu entry whose program paints its icon when Windows asks (as it would while drawing the menu): asked
/// for its size, then to paint onto a hidden canvas. Programs that paint without transparency paint over
/// magenta, which then becomes transparent.
unsafe fn paint_icon(cm3: &IContextMenu3, menu: HMENU, id: u32, data: usize) -> Option<Vec<u8>> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ};
    use windows::Win32::UI::Controls::{DRAWITEMSTRUCT, MEASUREITEMSTRUCT, ODA_DRAWENTIRE, ODT_MENU};
    let mut ms = MEASUREITEMSTRUCT { CtlType: ODT_MENU, CtlID: 0, itemID: id, itemWidth: 0, itemHeight: 0, itemData: data };
    let mut r = LRESULT(0);
    let _ = cm3.HandleMenuMsg2(WM_MEASUREITEM, WPARAM(0), LPARAM(&mut ms as *mut _ as isize), Some(&mut r));
    let (w, h) = (ms.itemWidth.clamp(16, 32) as i32, ms.itemHeight.clamp(16, 32) as i32);
    let bi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
        ..Default::default()
    };
    let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
    let dib = CreateDIBSection(None, &bi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
    if bits.is_null() {
        let _ = DeleteObject(HGDIOBJ(dib.0));
        return None;
    }
    let dc = CreateCompatibleDC(None);
    let old = SelectObject(dc, HGDIOBJ(dib.0));
    let px = std::slice::from_raw_parts_mut(bits as *mut u32, (w * h) as usize);
    const KEY: u32 = 0x00FF_00FF; // magenta, no alpha
    px.fill(KEY);
    let mut ds = DRAWITEMSTRUCT { CtlType: ODT_MENU, CtlID: 0, itemID: id, itemAction: ODA_DRAWENTIRE, itemState: windows::Win32::UI::Controls::ODS_FLAGS(0), hwndItem: HWND(menu.0), hDC: dc, rcItem: RECT { left: 0, top: 0, right: w, bottom: h }, itemData: data };
    let painted = cm3.HandleMenuMsg2(WM_DRAWITEM, WPARAM(0), LPARAM(&mut ds as *mut _ as isize), Some(&mut r)).is_ok();
    let _ = GdiFlush();
    let alpha = px.iter().any(|p| p >> 24 != 0);
    let mut seen = false;
    for p in px.iter_mut() {
        if alpha {
            seen |= *p >> 24 != 0;
        } else if *p == KEY {
            *p = 0;
        } else {
            *p |= 0xFF00_0000;
            seen = true;
        }
    }
    // painted with transparency: premultiplied, as icons are; without: made opaque above (straight)
    let out = if painted && seen { crate::thumbs::encode_as(dib, alpha) } else { None };
    SelectObject(dc, old);
    let _ = DeleteDC(dc);
    let _ = DeleteObject(HGDIOBJ(dib.0));
    out
}
unsafe fn run_menu(owner: HWND, token: u32, cmd: u32) -> Result<String, String> {
    let Some(h) = HELD.with(|h| h.borrow_mut().take()) else { return Err("That menu has closed".into()) };
    if h.token != token || cmd == 0 {
        HELD.with(|x| *x.borrow_mut() = Some(h));
        return Err("That menu has closed".into());
    }
    let id = (cmd - 1) as usize;
    let mut verb = String::new();
    let mut b = [0u16; 128];
    if h.cm.GetCommandString(id, GCS_VERBW, None, windows::core::PSTR(b.as_mut_ptr() as *mut u8), 128).is_ok() {
        verb = String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(0)]);
    }
    let mut r = Ok(());
    // renaming happens in the page (Explorer's own rename needs Explorer's view)
    if verb != "rename" {
        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let _ = SetForegroundWindow(owner);
        let info = CMINVOKECOMMANDINFOEX {
            cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
            fMask: 0x4000 | 0x2000_0000, // CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE
            hwnd: owner,
            lpVerb: PCSTR(id as *const u8),
            lpVerbW: PCWSTR(id as *const u16),
            lpDirectoryW: PCWSTR::null(),
            nShow: SW_SHOWNORMAL.0,
            ptInvoke: pt,
            ..Default::default()
        };
        r = h.cm.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO).map_err(|e| e.message().to_string());
    }
    // the handler stays alive for what it opened (Properties keeps working after this); the next menu frees it
    HELD.with(|x| *x.borrow_mut() = Some(h));
    r?;
    Ok(if verb.is_empty() { "other".into() } else { verb })
}

// ---------------------------------------------------------------- watching the open folder

static WATCHERS: Mutex<Option<HashMap<String, notify::RecommendedWatcher>>> = Mutex::new(None);
/// Tell the window when its folder changes (anything in it made, renamed, removed), so it stays current.
#[tauri::command]
pub fn fs_watch(window: WebviewWindow, path: String) {
    use notify::{RecursiveMode, Watcher};
    let label = window.label().to_string();
    let mut all = WATCHERS.lock().unwrap_or_else(|e| e.into_inner());
    let map = all.get_or_insert_with(HashMap::new);
    map.remove(&label);
    if path.is_empty() {
        return;
    }
    let (w2, p2) = (window.clone(), path.clone());
    let last = Mutex::new(std::time::Instant::now() - Duration::from_secs(1));
    let Ok(mut watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let mut l = last.lock().unwrap_or_else(|e| e.into_inner());
            if l.elapsed() > Duration::from_millis(250) {
                *l = std::time::Instant::now();
                let _ = w2.emit_to(w2.label(), "fs-changed", p2.clone());
            }
        }
    }) else { return };
    if watcher.watch(Path::new(&path), RecursiveMode::NonRecursive).is_ok() {
        map.insert(label, watcher);
    }
}
/// A closed window stops watching.
pub fn forget(label: &str) {
    if let Some(m) = WATCHERS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        m.remove(label);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn free_names() {
        let dir = std::env::temp_dir().join("orbis-free-name");
        let _ = std::fs::create_dir_all(dir.join("New folder"));
        let d = dir.display().to_string();
        assert_eq!(super::free_name(&d, "New folder"), "New folder (2)");
        assert_eq!(super::free_name(&d, "Notes.txt"), "Notes.txt");
        let _ = std::fs::write(dir.join("Notes.txt"), b"x");
        assert_eq!(super::free_name(&d, "Notes.txt"), "Notes (2).txt");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn lists_a_folder() {
        let l = super::list(&std::env::temp_dir().display().to_string(), false);
        assert!(l.error.is_empty());
        assert!(!super::list("", false).drives.is_empty());
    }
}
