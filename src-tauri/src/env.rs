//! What this PC is: drives, user folders and hardware - read once from Windows (registry and
//! kernel32, no PowerShell), so Orbis can pick sensible defaults on any machine and the first-run
//! setup can explain them.

use serde::Serialize;
use std::path::PathBuf;
use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};

#[link(name = "kernel32")]
extern "system" {
    fn GetLogicalDrives() -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    fn GetVolumeInformationW(root: *const u16, name: *mut u16, name_len: u32, serial: *mut u32, max_comp: *mut u32, flags: *mut u32, fs: *mut u16, fs_len: u32) -> i32;
    fn GetVolumeNameForVolumeMountPointW(mount: *const u16, name: *mut u16, len: u32) -> i32;
    fn CreateFileW(name: *const u16, access: u32, share: u32, sa: *const std::ffi::c_void, disp: u32, flags: u32, template: isize) -> isize;
    fn DeviceIoControl(h: isize, code: u32, inb: *const std::ffi::c_void, inlen: u32, outb: *mut std::ffi::c_void, outlen: u32, ret: *mut u32, ov: *mut std::ffi::c_void) -> i32;
    fn CloseHandle(h: isize) -> i32;
}
const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// Every fixed (internal) drive: "C:", "D:"... USB sticks, network and optical drives are left out.
pub fn fixed_drives() -> Vec<String> {
    let mask = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| format!("{}:", (b'A' + i) as char))
        .filter(|d| unsafe { GetDriveTypeW(wide(&format!("{d}\\")).as_ptr()) } == DRIVE_FIXED)
        .collect()
}

/// The letters present now, as a bit mask (cheap: for noticing that a drive came or went).
pub fn drive_mask() -> u32 {
    unsafe { GetLogicalDrives() }
}

/// How a drive is attached, when it is one that comes and goes: "USB", "SD card", "FireWire" or
/// "removable". None for an internal disk (SATA, NVMe), even when it is not the Windows one.
pub fn external(d: &str) -> Option<String> {
    let kind = unsafe { GetDriveTypeW(wide(&format!("{d}\\")).as_ptr()) };
    if kind != DRIVE_FIXED && kind != DRIVE_REMOVABLE {
        return None; // network, optical, RAM disks
    }
    let bus = storage_info(d).map(|(bus, _)| bus).unwrap_or(0);
    match bus {
        7 => Some("USB".into()),
        12 | 13 => Some("SD card".into()),
        4 => Some("FireWire".into()),
        _ if kind == DRIVE_REMOVABLE => Some("removable".into()),
        _ => None,
    }
}
/// (bytes read, bytes written) through a drive letter since Windows started (IOCTL_DISK_PERFORMANCE; no admin
/// needed). Free space can't stand in for this: a copy reserves a file's whole size the moment it starts it.
pub fn drive_bytes(d: &str) -> Option<(u64, u64)> {
    const IOCTL_DISK_PERFORMANCE: u32 = 0x0007_0020;
    let h = unsafe { CreateFileW(wide(&format!("\\\\.\\{d}")).as_ptr(), 0, 3, std::ptr::null(), 3, 0, 0) };
    if h == -1 {
        return None;
    }
    let mut buf = [0u8; 88]; // DISK_PERFORMANCE: BytesRead at 0, BytesWritten at 8
    let mut got = 0u32;
    let ok = unsafe { DeviceIoControl(h, IOCTL_DISK_PERFORMANCE, std::ptr::null(), 0, buf.as_mut_ptr() as *mut _, buf.len() as u32, &mut got, std::ptr::null_mut()) };
    unsafe { CloseHandle(h) };
    if ok == 0 || got < 16 {
        return None;
    }
    let at = |o: usize| u64::from_le_bytes(buf[o..o + 8].try_into().unwrap());
    Some((at(0), at(8)))
}
/// (bus type, "vendor product") from the disk under a drive letter (IOCTL_STORAGE_QUERY_PROPERTY)
fn storage_info(d: &str) -> Option<(u32, String)> {
    const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;
    let h = unsafe { CreateFileW(wide(&format!("\\\\.\\{d}")).as_ptr(), 0, 3, std::ptr::null(), 3, 0, 0) };
    if h == -1 {
        return None;
    }
    // STORAGE_PROPERTY_QUERY: StorageDeviceProperty, PropertyStandardQuery
    let query = [0u32; 3];
    let mut buf = [0u8; 1024];
    let mut got = 0u32;
    let ok = unsafe { DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, query.as_ptr() as *const _, 12, buf.as_mut_ptr() as *mut _, buf.len() as u32, &mut got, std::ptr::null_mut()) };
    unsafe { CloseHandle(h) };
    if ok == 0 || got < 32 {
        return None;
    }
    let u32_at = |o: usize| u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]);
    let text_at = |o: u32| -> String {
        let o = o as usize;
        if o == 0 || o >= got as usize {
            return String::new();
        }
        let end = buf[o..got as usize].iter().position(|&b| b == 0).map_or(got as usize, |e| o + e);
        String::from_utf8_lossy(&buf[o..end]).trim().to_string()
    };
    // STORAGE_DEVICE_DESCRIPTOR: VendorIdOffset at 12, ProductIdOffset at 16, BusType at 28
    let model = format!("{} {}", text_at(u32_at(12)), text_at(u32_at(16))).trim().to_string();
    Some((u32_at(28), model))
}

/// A drive that comes and goes, plugged in right now.
#[derive(Serialize, Clone)]
pub struct Plugged {
    /// "F:"
    pub name: String,
    pub label: String,
    /// Windows' name for the volume (\\?\Volume{...}\): the same disk keeps it under any letter, so
    /// "yes, index it" is remembered for the disk, not the letter
    pub volume: String,
    pub bus: String,
    pub model: String,
    pub free: u64,
    pub total: u64,
}
/// Every external drive with something in it (an empty card reader is left out).
pub fn plugged() -> Vec<Plugged> {
    let mask = drive_mask();
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| format!("{}:", (b'A' + i) as char))
        .filter_map(|d| {
            let bus = external(&d)?;
            let (free, total) = drive_space(&d)?;
            let root = wide(&format!("{d}\\"));
            let mut vol = [0u16; 64];
            if unsafe { GetVolumeNameForVolumeMountPointW(root.as_ptr(), vol.as_mut_ptr(), vol.len() as u32) } == 0 {
                return None;
            }
            let mut label = [0u16; 261];
            let (mut serial, mut maxc, mut flags) = (0u32, 0u32, 0u32);
            unsafe { GetVolumeInformationW(root.as_ptr(), label.as_mut_ptr(), label.len() as u32, &mut serial, &mut maxc, &mut flags, std::ptr::null_mut(), 0) };
            let s = |b: &[u16]| String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())]);
            Some(Plugged { label: s(&label), volume: s(&vol), model: storage_info(&d).map(|x| x.1).unwrap_or_default(), name: d, bus, free, total })
        })
        .collect()
}

/// (free, total) bytes of a drive like "C:"
pub fn drive_space(d: &str) -> Option<(u64, u64)> {
    let (mut a, mut t, mut f) = (0u64, 0u64, 0u64);
    (unsafe { GetDiskFreeSpaceExW(wide(&format!("{d}\\")).as_ptr(), &mut a, &mut t, &mut f) } != 0).then_some((a, t))
}

/// The drive Windows runs from ("C:").
pub fn system_drive() -> String {
    std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into())
}

/// The user's own folders wherever they live (they may have been moved to another drive).
pub fn user_folders() -> Vec<PathBuf> {
    [dirs::desktop_dir(), dirs::document_dir(), dirs::download_dir(), dirs::picture_dir(), dirs::video_dir(), dirs::audio_dir()]
        .into_iter()
        .flatten()
        .filter(|p| p.exists())
        .collect()
}

#[derive(Serialize, Clone)]
pub struct DriveInfo {
    pub name: String,
    pub free: u64,
    pub total: u64,
    pub system: bool,
}

#[derive(Serialize, Clone)]
pub struct Profile {
    pub os: String,
    pub arch: String,
    pub cpu: String,
    pub cores: usize,
    pub ram_gb: f64,
    pub gpus: Vec<String>,
    /// AI accelerators Windows knows about (Intel AI Boost, AMD/Qualcomm NPUs)
    pub npus: Vec<String>,
    /// an NPU the descriptive search can use (OpenVINO runs on Intel NPUs)
    pub npu_usable: bool,
    /// an Intel GPU the descriptive search can use instead
    pub intel_gpu: bool,
    pub battery: bool,
    pub drives: Vec<DriveInfo>,
    pub user_folders: Vec<String>,
}

fn reg_str(k: &RegKey, name: &str) -> Option<String> {
    k.get_value::<String, _>(name).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Device names of one device class (display adapters, compute accelerators...).
fn class_devices(class_guid: &str) -> Vec<String> {
    let Ok(cls) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(format!(r"SYSTEM\CurrentControlSet\Control\Class\{class_guid}")) else { return vec![] };
    let mut out: Vec<String> = cls
        .enum_keys()
        .flatten()
        .filter(|k| k.chars().all(|c| c.is_ascii_digit()))
        .filter_map(|k| cls.open_subkey(&k).ok().and_then(|s| reg_str(&s, "DriverDesc")))
        .filter(|n| !n.contains("Basic Display") && !n.contains("Virtual") && !n.contains("Remote Display"))
        .collect();
    out.sort();
    out.dedup();
    out
}

pub fn profile(battery: bool, ram_bytes: u64) -> Profile {
    let hk = RegKey::predef(HKEY_LOCAL_MACHINE);
    let os = hk
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .ok()
        .map(|k| {
            let build: u32 = reg_str(&k, "CurrentBuildNumber").and_then(|b| b.parse().ok()).unwrap_or(0);
            let name = if build >= 22000 { "Windows 11" } else { "Windows 10" };
            format!("{name} {} (build {build})", reg_str(&k, "DisplayVersion").unwrap_or_default())
        })
        .unwrap_or_else(|| "Windows".into());
    let cpu = hk
        .open_subkey(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
        .ok()
        .and_then(|k| reg_str(&k, "ProcessorNameString"))
        .unwrap_or_else(|| "Unknown processor".into());
    // display adapters, minus virtual ones (vendor display apps, remote/virtual monitors)
    let real = ["intel", "nvidia", "geforce", "quadro", "radeon", "amd", "arc", "adreno", "qualcomm", "snapdragon", "matrox", "moore threads"];
    let gpus: Vec<String> = class_devices("{4d36e968-e325-11ce-bfc1-08002be10318}")
        .into_iter()
        .filter(|g| real.iter().any(|v| g.to_lowercase().contains(v)))
        .collect();
    let npus = class_devices("{f01a9d53-3ff6-48d2-9f97-c8a7004be10c}");
    let sys = system_drive();
    let drives = fixed_drives()
        .into_iter()
        .filter_map(|d| drive_space(&d).map(|(free, total)| DriveInfo { system: d.eq_ignore_ascii_case(&sys), name: d, free, total }))
        .collect();
    Profile {
        os,
        arch: std::env::consts::ARCH.into(),
        cores: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        ram_gb: (ram_bytes as f64 / 1e9 * 10.0).round() / 10.0,
        npu_usable: npus.iter().any(|n| n.contains("Intel") && (n.contains("AI Boost") || n.contains("NPU"))),
        intel_gpu: gpus.iter().any(|g| g.contains("Intel") && (g.contains("Arc") || g.contains("Graphics"))),
        cpu,
        gpus,
        npus,
        battery,
        drives,
        user_folders: user_folders().iter().map(|p| p.display().to_string()).collect(),
    }
}
