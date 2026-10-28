//! Taking out a USB drive or SD card. Orbis watches every drive it can (live activity), and an open watch
//! is enough for Windows to refuse "Safely remove": so Orbis listens for Windows asking (a removal coming,
//! from any program) and lets the drive go at once, and takes it back if the removal does not happen.
//! It can also eject a drive itself: it lets go, asks Windows, and when something else still holds the drive
//! says what (Windows' own log names the program). Forcing it takes the disk offline until it is unplugged
//! (that needs an administrator: Windows asks), which no program can refuse.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::AppHandle;

#[repr(C)]
#[derive(Clone, Copy)]
struct Guid(u32, u16, u16, [u8; 8]);
#[repr(C)]
struct DevPropKey {
    fmtid: Guid,
    pid: u32,
}
/// CM_NOTIFY_FILTER for one handle (the union holds the handle; it is 400 bytes for the longest member)
#[repr(C)]
struct NotifyFilter {
    size: u32,
    flags: u32,
    kind: u32,
    reserved: u32,
    target: isize,
    rest: [u8; 392],
}
type Callback = unsafe extern "system" fn(isize, *mut c_void, u32, *const c_void, u32) -> u32;

#[link(name = "cfgmgr32")]
extern "system" {
    fn CM_Register_Notification(filter: *const NotifyFilter, ctx: *const c_void, cb: Callback, out: *mut isize) -> u32;
    fn CM_Unregister_Notification(h: isize) -> u32;
    fn CM_Get_Device_Interface_List_SizeW(len: *mut u32, guid: *const Guid, dev: *const u16, flags: u32) -> u32;
    fn CM_Get_Device_Interface_ListW(guid: *const Guid, dev: *const u16, buf: *mut u16, len: u32, flags: u32) -> u32;
    fn CM_Get_Device_Interface_PropertyW(iface: *const u16, key: *const DevPropKey, ty: *mut u32, buf: *mut u8, size: *mut u32, flags: u32) -> u32;
    fn CM_Locate_DevNodeW(dn: *mut u32, id: *const u16, flags: u32) -> u32;
    fn CM_Get_Parent(parent: *mut u32, dn: u32, flags: u32) -> u32;
    fn CM_Get_DevNode_Registry_PropertyW(dn: u32, prop: u32, ty: *mut u32, buf: *mut c_void, len: *mut u32, flags: u32) -> u32;
    fn CM_Get_Device_IDW(dn: u32, buf: *mut u16, len: u32, flags: u32) -> u32;
    fn CM_Request_Device_EjectW(dn: u32, veto: *mut u32, name: *mut u16, len: u32, flags: u32) -> u32;
}
#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(name: *const u16, access: u32, share: u32, sa: *const c_void, disp: u32, flags: u32, template: isize) -> isize;
    fn DeviceIoControl(h: isize, code: u32, inb: *const c_void, inlen: u32, outb: *mut c_void, outlen: u32, ret: *mut u32, ov: *mut c_void) -> i32;
    fn CloseHandle(h: isize) -> i32;
    fn WaitForSingleObject(h: isize, ms: u32) -> u32;
    fn GetExitCodeProcess(h: isize, code: *mut u32) -> i32;
}
#[repr(C)]
struct ShellExecuteInfo {
    size: u32,
    mask: u32,
    hwnd: isize,
    verb: *const u16,
    file: *const u16,
    params: *const u16,
    dir: *const u16,
    show: i32,
    inst: isize,
    idlist: *mut c_void,
    class: *const u16,
    hkey: isize,
    hotkey: u32,
    icon: isize,
    process: isize,
}
#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteExW(info: *mut ShellExecuteInfo) -> i32;
}

const ACTION_QUERYREMOVE: u32 = 2;
const ACTION_QUERYREMOVEFAILED: u32 = 3;
const ACTION_REMOVEPENDING: u32 = 4;
const ACTION_REMOVECOMPLETE: u32 = 5;
const GUID_DEVINTERFACE_DISK: Guid = Guid(0x53f56307, 0xb6bf, 0x11d0, [0x94, 0xf2, 0x00, 0xa0, 0xc9, 0x1e, 0xfb, 0x8b]);
const DEVPKEY_DEVICE_INSTANCEID: DevPropKey = DevPropKey { fmtid: Guid(0x78c34fc8, 0x104a, 0x4aca, [0x9e, 0xa4, 0x52, 0x4d, 0x52, 0x99, 0x6e, 0x57]), pid: 256 };
const IOCTL_STORAGE_GET_DEVICE_NUMBER: u32 = 0x002D_1080;
const IOCTL_DISK_SET_DISK_ATTRIBUTES: u32 = 0x0007_C0F4;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
fn unwide(b: &[u16]) -> String {
    String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())])
}

/// One drive Orbis listens on: Windows' registration, and the handle it is tied to (closed when asked to go).
struct Guard {
    notify: isize,
    dir: isize,
}
static APP: OnceLock<(AppHandle, fn(&AppHandle))> = OnceLock::new();
/// drives being taken out: live activity leaves them alone
static LEAVING: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static GUARDS: Mutex<Option<HashMap<String, Guard>>> = Mutex::new(None);

/// Start listening. `rewatch` restarts live activity on the drives that are there (and not leaving).
pub fn init(app: AppHandle, rewatch: fn(&AppHandle)) {
    let _ = APP.set((app, rewatch));
    guard_all();
}

/// True while a drive ("E:") is being taken out.
pub fn leaving(d: &str) -> bool {
    LEAVING.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains(&d.to_uppercase()))
}
fn set_leaving(d: &str, on: bool) {
    let mut l = LEAVING.lock().unwrap_or_else(|e| e.into_inner());
    let s = l.get_or_insert_with(HashSet::new);
    if on {
        s.insert(d.to_uppercase());
    } else {
        s.remove(&d.to_uppercase());
    }
}
fn rewatch() {
    if let Some((app, f)) = APP.get() {
        f(app);
    }
}

/// Listen on every external drive plugged in now; stop listening on the ones gone. Call when drives change.
pub fn guard_all() {
    let here: Vec<String> = crate::env::plugged().into_iter().map(|p| p.name.to_uppercase()).collect();
    {
        // a drive that is gone is not leaving any more (the letter may come back with another disk)
        let mut l = LEAVING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = l.as_mut() {
            s.retain(|d| here.contains(d));
        }
    }
    let known: Vec<String> = GUARDS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|g| g.keys().cloned().collect()).unwrap_or_default();
    for d in known.iter().filter(|d| !here.contains(d)) {
        unguard(d);
    }
    for d in here.iter().filter(|d| !known.contains(d) && !leaving(d)) {
        if let Some(g) = register(d) {
            GUARDS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(d.clone(), g);
        }
    }
}
fn register(d: &str) -> Option<Guard> {
    // the drive's top folder, opened only to tie the registration to it (FILE_READ_ATTRIBUTES, backup semantics)
    let dir = unsafe { CreateFileW(wide(&format!("{d}\\")).as_ptr(), 0x80, 7, std::ptr::null(), 3, 0x0200_0000, 0) };
    if dir == -1 {
        return None;
    }
    let filter = NotifyFilter { size: std::mem::size_of::<NotifyFilter>() as u32, flags: 0, kind: 1, reserved: 0, target: dir, rest: [0; 392] };
    let ctx = Box::into_raw(Box::new(d.to_string())) as *const c_void; // lives as long as Orbis: a few bytes a drive
    let mut notify = 0isize;
    if unsafe { CM_Register_Notification(&filter, ctx, on_event, &mut notify) } != 0 {
        unsafe { CloseHandle(dir) };
        return None;
    }
    Some(Guard { notify, dir })
}
/// Stop listening on a drive. Never from inside Windows' call (it waits for that call to end).
fn unguard(d: &str) {
    let g = GUARDS.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(d));
    if let Some(g) = g {
        unsafe {
            CM_Unregister_Notification(g.notify);
            if g.dir != 0 {
                CloseHandle(g.dir);
            }
        }
    }
}

/// Windows asks about a drive going (from Safely Remove, Explorer's Eject, or Orbis).
unsafe extern "system" fn on_event(_h: isize, ctx: *mut c_void, action: u32, _data: *const c_void, _size: u32) -> u32 {
    let d = (*(ctx as *const String)).clone();
    match action {
        ACTION_QUERYREMOVE => let_go(&d),
        ACTION_QUERYREMOVEFAILED => {
            std::thread::spawn(move || take_back(&d));
        }
        ACTION_REMOVEPENDING | ACTION_REMOVECOMPLETE => {
            std::thread::spawn(move || unguard(&d));
        }
        _ => {}
    }
    0 // never refuse
}

/// Close everything Orbis holds on a drive, before Windows checks.
fn let_go(d: &str) {
    set_leaving(d, true);
    if let Some(g) = GUARDS.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.get_mut(d)) {
        if g.dir != 0 {
            unsafe { CloseHandle(g.dir) };
            g.dir = 0;
        }
    }
    if let Some((app, _)) = APP.get() {
        crate::watch::stop(app);
    }
    // the watcher closes its folders on its own thread: give it a moment, then watch the other drives again
    std::thread::sleep(Duration::from_millis(400));
    std::thread::spawn(rewatch);
}
/// The drive stays after all: watch it again.
fn take_back(d: &str) {
    set_leaving(d, false);
    unguard(d);
    guard_all();
    rewatch();
}

/// The disk number under a drive letter ("E:" -> 3).
pub fn disk_number(d: &str) -> Option<u32> {
    let h = unsafe { CreateFileW(wide(&format!("\\\\.\\{d}")).as_ptr(), 0, 3, std::ptr::null(), 3, 0, 0) };
    if h == -1 {
        return None;
    }
    let n = number_of(h);
    unsafe { CloseHandle(h) };
    n
}
fn number_of(h: isize) -> Option<u32> {
    let mut out = [0u32; 3]; // STORAGE_DEVICE_NUMBER: type, number, partition
    let mut got = 0u32;
    let ok = unsafe { DeviceIoControl(h, IOCTL_STORAGE_GET_DEVICE_NUMBER, std::ptr::null(), 0, out.as_mut_ptr() as *mut _, 12, &mut got, std::ptr::null_mut()) };
    (ok != 0 && got >= 8).then_some(out[1])
}
/// The device Windows ejects for a drive: the disk, or the first one above it that can be removed (the USB
/// enclosure, the card reader).
fn removable_device(d: &str) -> Option<u32> {
    let num = disk_number(d)?;
    let mut len = 0u32;
    if unsafe { CM_Get_Device_Interface_List_SizeW(&mut len, &GUID_DEVINTERFACE_DISK, std::ptr::null(), 0) } != 0 || len == 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize];
    if unsafe { CM_Get_Device_Interface_ListW(&GUID_DEVINTERFACE_DISK, std::ptr::null(), buf.as_mut_ptr(), len, 0) } != 0 {
        return None;
    }
    for path in buf.split(|&c| c == 0).filter(|p| !p.is_empty()) {
        let p: Vec<u16> = path.iter().copied().chain(Some(0)).collect();
        let h = unsafe { CreateFileW(p.as_ptr(), 0, 3, std::ptr::null(), 3, 0, 0) };
        if h == -1 {
            continue;
        }
        let n = number_of(h);
        unsafe { CloseHandle(h) };
        if n != Some(num) {
            continue;
        }
        let mut id = [0u16; 400];
        let (mut ty, mut size) = (0u32, (id.len() * 2) as u32);
        if unsafe { CM_Get_Device_Interface_PropertyW(p.as_ptr(), &DEVPKEY_DEVICE_INSTANCEID, &mut ty, id.as_mut_ptr() as *mut u8, &mut size, 0) } != 0 {
            return None;
        }
        let mut dn = 0u32;
        if unsafe { CM_Locate_DevNodeW(&mut dn, id.as_ptr(), 0) } != 0 {
            return None;
        }
        for _ in 0..8 {
            let (mut caps, mut ty, mut l) = (0u32, 0u32, 4u32);
            let got = unsafe { CM_Get_DevNode_Registry_PropertyW(dn, 0x10, &mut ty, &mut caps as *mut u32 as *mut c_void, &mut l, 0) } == 0; // CM_DRP_CAPABILITIES
            if got && caps & 0x4 != 0 {
                return Some(dn); // CM_DEVCAP_REMOVABLE
            }
            let mut parent = 0u32;
            if unsafe { CM_Get_Parent(&mut parent, dn, 0) } != 0 {
                break;
            }
            dn = parent;
        }
        return None;
    }
    None
}
fn device_id(dn: u32) -> String {
    let mut b = [0u16; 400];
    unsafe { CM_Get_Device_IDW(dn, b.as_mut_ptr(), b.len() as u32, 0) };
    unwide(&b)
}

/// Eject a drive ("F:"). Ok: it can be unplugged. Err: why not, in words, naming what holds it when Windows says.
pub fn eject(d: &str) -> Result<(), String> {
    let d = d.trim_end_matches('\\').to_uppercase();
    let dn = removable_device(&d).ok_or_else(|| format!("Windows can't eject {d}: it isn't a drive that comes out"))?;
    let_go(&d);
    let mut veto = 0u32;
    let mut name = [0u16; 260];
    let cr = unsafe { CM_Request_Device_EjectW(dn, &mut veto, name.as_mut_ptr(), name.len() as u32, 0) };
    if cr == 0 && veto == 0 {
        return Ok(());
    }
    take_back(&d);
    let who = blockers(&device_id(dn));
    Err(if who.is_empty() {
        format!("Windows won't let {d} go: something is still using it")
    } else {
        format!("Windows won't let {d} go: {} is still using it", who.join(" and "))
    })
}

/// Who stopped the last removal of a device, from Windows' own log (Kernel-PnP event 225, the last minute).
fn blockers(device: &str) -> Vec<String> {
    use std::os::windows::process::CommandExt;
    let q = "*[System[Provider[@Name='Microsoft-Windows-Kernel-PnP'] and (EventID=225) and TimeCreated[timediff(@SystemTime) <= 60000]]]";
    let Ok(out) = std::process::Command::new("wevtutil").args(["qe", "System", &format!("/q:{q}"), "/rd:true", "/c:8", "/f:text"]).creation_flags(0x0800_0000).output() else {
        return vec![];
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut who = Vec::new();
    for ev in text.split("Event[").skip(1) {
        if !device.is_empty() && !ev.to_lowercase().contains(&device.to_lowercase()) {
            continue;
        }
        let Some(i) = ev.find("The application ") else { continue };
        let rest = &ev[i + 16..];
        let Some(j) = rest.find(" with process id") else { continue };
        let app = rest[..j].rsplit('\\').next().unwrap_or("").to_string();
        let app = match app.as_str() {
            "System" => "Windows itself (often Windows Security still checking new files)".to_string(),
            a if a.eq_ignore_ascii_case("orbis.exe") => "Orbis".to_string(),
            a => a.trim_end_matches(".exe").trim_end_matches(".EXE").to_string(),
        };
        if !app.is_empty() && !who.contains(&app) {
            who.push(app);
        }
    }
    who
}

/// Force it: take the disk offline until it is unplugged (Windows asks for an administrator), then eject.
pub fn force(d: &str) -> Result<(), String> {
    let d = d.trim_end_matches('\\').to_uppercase();
    let num = disk_number(&d).ok_or_else(|| format!("{d} isn't there any more"))?;
    let_go(&d);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let (verb, file, params) = (wide("runas"), wide(&exe.display().to_string()), wide(&format!("--offline-disk {num}")));
    let mut info = ShellExecuteInfo {
        size: std::mem::size_of::<ShellExecuteInfo>() as u32,
        mask: 0x40, // SEE_MASK_NOCLOSEPROCESS
        hwnd: 0,
        verb: verb.as_ptr(),
        file: file.as_ptr(),
        params: params.as_ptr(),
        dir: std::ptr::null(),
        show: 0,
        inst: 0,
        idlist: std::ptr::null_mut(),
        class: std::ptr::null(),
        hkey: 0,
        hotkey: 0,
        icon: 0,
        process: 0,
    };
    if unsafe { ShellExecuteExW(&mut info) } == 0 || info.process == 0 {
        take_back(&d);
        return Err("Not forced: Windows didn't get an administrator's OK".into());
    }
    let mut code = 1u32;
    unsafe {
        WaitForSingleObject(info.process, 30_000);
        GetExitCodeProcess(info.process, &mut code);
        CloseHandle(info.process);
    }
    if code != 0 {
        take_back(&d);
        return Err(format!("Windows couldn't take {d} offline"));
    }
    // offline: nothing can hold it now. Ejecting too lets the USB port power it down (fine if it doesn't).
    if let Some(dn) = removable_device(&d) {
        let mut veto = 0u32;
        unsafe { CM_Request_Device_EjectW(dn, &mut veto, std::ptr::null_mut(), 0, 0) };
    }
    Ok(())
}

/// The administrator half of `force` (orbis.exe --offline-disk N): disk N goes offline until it is unplugged
/// or Windows restarts (not remembered, so it comes back by itself next time). The exit code says how it went.
pub fn offline_disk(num: u32) -> i32 {
    let h = unsafe { CreateFileW(wide(&format!("\\\\.\\PhysicalDrive{num}")).as_ptr(), 0xC000_0000, 3, std::ptr::null(), 3, 0, 0) };
    if h == -1 {
        return 2;
    }
    // SET_DISK_ATTRIBUTES: Version, Persist (no), Attributes = OFFLINE, AttributesMask = OFFLINE
    let mut a = [0u8; 40];
    a[0..4].copy_from_slice(&40u32.to_le_bytes());
    a[8..16].copy_from_slice(&1u64.to_le_bytes());
    a[16..24].copy_from_slice(&1u64.to_le_bytes());
    let mut got = 0u32;
    let ok = unsafe { DeviceIoControl(h, IOCTL_DISK_SET_DISK_ATTRIBUTES, a.as_ptr() as *const _, 40, std::ptr::null_mut(), 0, &mut got, std::ptr::null_mut()) };
    unsafe { CloseHandle(h) };
    if ok != 0 { 0 } else { 3 }
}

#[cfg(test)]
mod tests {
    #[test]
    fn filter_is_the_size_windows_expects() {
        assert_eq!(std::mem::size_of::<super::NotifyFilter>(), 416);
        assert_eq!(std::mem::size_of::<super::ShellExecuteInfo>(), 112);
    }
}
