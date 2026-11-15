//! Quick settings for the other screen: the sound's volume (next to Now playing), and the battery, the network,
//! the screens' brightness and airplane mode (behind the status at the top right).
//!
//! All Windows' own: the volume of the default output (Core Audio), the battery (GetSystemPowerStatus), the
//! connection Windows uses for the internet (its network information), a laptop panel's brightness (WMI, as the
//! brightness slider in Windows does), another monitor's over its cable (DDC/CI, when the monitor takes it), and
//! airplane mode (Windows' radio management, as its own airplane button does).
//!
//! The commands are async: they run off the main thread, each with COM of its own, and some (WMI, DDC/CI) can
//! take a moment.

use serde::Serialize;
use windows::core::{w, BOOL, BSTR, GUID};
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{eMultimedia, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CLSCTX_ALL, CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE};
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Wmi::{IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_INFINITE};

fn com() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

// ---------------------------------------------------------------- volume

#[derive(Serialize)]
pub struct Volume {
    /// 0-100
    level: u32,
    muted: bool,
}

fn endpoint() -> windows::core::Result<IAudioEndpointVolume> {
    com();
    unsafe {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?.Activate(CLSCTX_ALL, None)
    }
}

/// The default output's volume (None: no output device).
#[tauri::command]
pub async fn volume_get() -> Option<Volume> {
    let v = endpoint().ok()?;
    unsafe { Some(Volume { level: (v.GetMasterVolumeLevelScalar().ok()? * 100.0).round() as u32, muted: v.GetMute().ok()?.as_bool() }) }
}

/// Set the volume (0-100) and/or mute; a volume above 0 also unmutes, as Windows' own slider does.
#[tauri::command]
pub async fn volume_set(level: Option<u32>, muted: Option<bool>) -> Option<Volume> {
    let v = endpoint().ok()?;
    unsafe {
        if let Some(l) = level {
            let _ = v.SetMasterVolumeLevelScalar(l.min(100) as f32 / 100.0, std::ptr::null());
            if l > 0 && muted.is_none() {
                let _ = v.SetMute(false, std::ptr::null());
            }
        }
        if let Some(m) = muted {
            let _ = v.SetMute(m, std::ptr::null());
        }
        Some(Volume { level: (v.GetMasterVolumeLevelScalar().ok()? * 100.0).round() as u32, muted: v.GetMute().ok()?.as_bool() })
    }
}

// ---------------------------------------------------------------- battery, network, airplane mode

#[derive(Serialize)]
pub struct Battery {
    /// 0-100
    pct: u32,
    plugged: bool,
    charging: bool,
    /// battery saver is on
    saver: bool,
    /// minutes left on battery (Windows' estimate; None while plugged in or not known yet)
    left: Option<u32>,
}

#[derive(Serialize)]
pub struct Net {
    /// "wifi", "lan", "mobile", "other", or "none" (no connection to the internet)
    kind: &'static str,
    /// the Wi-Fi network's name, or the connection's
    name: String,
    /// 0-5 (Wi-Fi and mobile)
    bars: Option<u8>,
    /// it reaches the internet (not only the local network)
    internet: bool,
}

#[derive(Serialize)]
pub struct Quick {
    battery: Option<Battery>,
    net: Net,
    /// None: this PC has no radios to switch off
    airplane: Option<bool>,
}

fn battery() -> Option<Battery> {
    let mut s = SYSTEM_POWER_STATUS::default();
    unsafe { GetSystemPowerStatus(&mut s).ok()? };
    if s.BatteryFlag & 128 != 0 || s.BatteryFlag == 255 || s.BatteryLifePercent > 100 {
        return None; // no battery (a desktop), or Windows doesn't know
    }
    let plugged = s.ACLineStatus == 1;
    Some(Battery {
        pct: s.BatteryLifePercent as u32,
        plugged,
        charging: s.BatteryFlag & 8 != 0,
        saver: s.SystemStatusFlag == 1,
        left: (!plugged && s.BatteryLifeTime != u32::MAX).then_some(s.BatteryLifeTime / 60),
    })
}

fn net() -> Net {
    use windows::Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation};
    com();
    let none = || Net { kind: "none", name: String::new(), bars: None, internet: false };
    let Ok(p) = NetworkInformation::GetInternetConnectionProfile() else { return none() };
    let level = p.GetNetworkConnectivityLevel().unwrap_or(NetworkConnectivityLevel::None);
    if level == NetworkConnectivityLevel::None {
        return none();
    }
    let wifi = p.IsWlanConnectionProfile().unwrap_or(false);
    let mobile = p.IsWwanConnectionProfile().unwrap_or(false);
    let iana = p.NetworkAdapter().and_then(|a| a.IanaInterfaceType()).unwrap_or(0);
    let kind = if wifi || iana == 71 {
        "wifi"
    } else if mobile || iana == 243 || iana == 244 {
        "mobile"
    } else if iana == 6 {
        "lan"
    } else {
        "other"
    };
    let ssid = if wifi { p.WlanConnectionProfileDetails().and_then(|d| d.GetConnectedSsid()).map(|s| s.to_string()).unwrap_or_default() } else { String::new() };
    let name = if ssid.is_empty() { p.ProfileName().map(|s| s.to_string()).unwrap_or_default() } else { ssid };
    let bars = if wifi || mobile { p.GetSignalBars().ok().and_then(|r| r.Value().ok()) } else { None };
    Net { kind, name, bars, internet: level == NetworkConnectivityLevel::InternetAccess }
}

/// Airplane mode as Windows keeps it (None: no radio management on this PC).
fn airplane() -> Option<bool> {
    use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
    let key = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SYSTEM\CurrentControlSet\Control\RadioManagement\SystemRadioState").ok()?;
    let v: u32 = key.get_value("").ok()?;
    Some(v == 1)
}

/// The battery, the internet connection and airplane mode, for the status at the top right.
#[tauri::command]
pub async fn quick_status() -> Quick {
    Quick { battery: battery(), net: net(), airplane: airplane() }
}

// Windows' radio management, the one its own airplane button uses. Not in the published headers: the interface
// is declared here as Windows has it (only the two calls Orbis needs are used).
#[allow(non_snake_case)]
mod radio {
    use windows::core::{IUnknown, IUnknown_Vtbl, HRESULT};
    #[windows::core::interface("DB3AFBFB-08E6-46C6-AA70-BF9A34C30AB7")]
    pub unsafe trait IRadioManager: IUnknown {
        fn IsRMSupported(&self, state: *mut u32) -> HRESULT;
        fn GetUIRadioInstances(&self, out: *mut *mut core::ffi::c_void) -> HRESULT;
        fn GetSystemRadioState(&self, enabled: *mut i32, p2: *mut i32, reason: *mut i32) -> HRESULT;
        fn SetSystemRadioState(&self, enabled: i32) -> HRESULT;
        fn Refresh(&self) -> HRESULT;
        fn OnHardwareSliderChange(&self, a: i32, b: i32) -> HRESULT;
    }
    /// 1: radios on (airplane mode off), 0: airplane mode on
    pub fn set(rm: &IRadioManager, enabled: i32) -> HRESULT {
        unsafe { rm.SetSystemRadioState(enabled) }
    }
    pub fn get(rm: &IRadioManager) -> Option<i32> {
        let (mut on, mut a, mut b) = (0i32, 0i32, 0i32);
        unsafe { rm.GetSystemRadioState(&mut on, &mut a, &mut b) }.ok().ok()?;
        Some(on)
    }
}
use radio::IRadioManager;
const RADIO_MANAGEMENT: GUID = GUID::from_u128(0x581333f6_28db_41be_bc7a_ff201f12f3f6);

fn radios() -> windows::core::Result<IRadioManager> {
    com();
    unsafe { CoCreateInstance(&RADIO_MANAGEMENT, None, CLSCTX_LOCAL_SERVER) }
}

/// Airplane mode on (every radio off: Wi-Fi, Bluetooth, mobile data) or off. Returns it as it is afterwards.
#[tauri::command]
pub async fn airplane_set(on: bool) -> Result<bool, String> {
    let rm = radios().map_err(|e| format!("Windows' radio management isn't available: {e}"))?;
    radio::set(&rm, if on { 0 } else { 1 }).ok().map_err(|e| format!("Windows refused: {e}"))?;
    // Windows applies it in a moment
    for _ in 0..20 {
        if airplane() == Some(on) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(airplane().unwrap_or(on))
}

/// Airplane mode as the radio manager reports it (a check that the two agree; not used by the page).
#[allow(dead_code)]
pub fn airplane_from_radios() -> Option<bool> {
    let rm = radios().ok()?;
    Some(radio::get(&rm)? == 0)
}

// ---------------------------------------------------------------- brightness

#[derive(Serialize)]
pub struct Screen {
    /// "panel" (the laptop's own screen, through WMI) or "ddc:<n>" (a monitor over its cable)
    id: String,
    name: String,
    /// 0-100
    level: u32,
}

fn wmi() -> windows::core::Result<IWbemServices> {
    com();
    unsafe {
        let loc: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)?;
        let svc = loc.ConnectServer(&BSTR::from("ROOT\\WMI"), &BSTR::new(), &BSTR::new(), &BSTR::new(), 0, &BSTR::new(), None)?;
        CoSetProxyBlanket(&svc, 10 /* WINNT */, 0 /* no authz */, None, RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE, None, EOAC_NONE)?;
        Ok(svc)
    }
}

/// The laptop panel's brightness and its WMI instance name.
fn panel() -> Option<(u32, String)> {
    let svc = wmi().ok()?;
    unsafe {
        let rows = svc.ExecQuery(&BSTR::from("WQL"), &BSTR::from("SELECT InstanceName, CurrentBrightness FROM WmiMonitorBrightness WHERE Active = TRUE"), WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, None).ok()?;
        let mut row = [None];
        let mut n = 0u32;
        let _ = rows.Next(WBEM_INFINITE, &mut row, &mut n);
        let o: IWbemClassObject = row[0].take()?;
        let mut v = VARIANT::default();
        o.Get(w!("CurrentBrightness"), 0, &mut v, None, None).ok()?;
        let level = i32::try_from(&v).map(|x| x.max(0) as u32).ok()?;
        let mut name = VARIANT::default();
        o.Get(w!("InstanceName"), 0, &mut name, None, None).ok()?;
        Some((level, BSTR::try_from(&name).ok()?.to_string()))
    }
}

fn panel_set(level: u32) -> windows::core::Result<()> {
    let Some((_, instance)) = panel() else { return Err(windows::core::Error::empty()) };
    let svc = wmi()?;
    unsafe {
        let mut class = None;
        svc.GetObject(&BSTR::from("WmiMonitorBrightnessMethods"), Default::default(), None, Some(&mut class), None)?;
        let class = class.ok_or_else(windows::core::Error::empty)?;
        let mut sig = None;
        class.GetMethod(w!("WmiSetBrightness"), 0, &mut sig, std::ptr::null_mut())?;
        let args = sig.ok_or_else(windows::core::Error::empty)?.SpawnInstance(0)?;
        args.Put(w!("Timeout"), 0, &VARIANT::from(0i32), 0)?;
        args.Put(w!("Brightness"), 0, &VARIANT::from(level.min(100) as u8), 0)?;
        let path = format!("WmiMonitorBrightnessMethods.InstanceName=\"{}\"", instance.replace('\\', "\\\\"));
        svc.ExecMethod(&BSTR::from(path), &BSTR::from("WmiSetBrightness"), Default::default(), None, &args, None, None)?;
    }
    Ok(())
}

/// Monitors that take brightness over their cable (DDC/CI): each screen's monitors, in screen order.
fn monitors() -> Vec<(windows::Win32::Graphics::Gdi::HMONITOR, RECT, bool)> {
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
    unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, l: LPARAM) -> BOOL {
        let out = &mut *(l.0 as *mut Vec<(HMONITOR, RECT, bool)>);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(m, &mut mi).as_bool() {
            out.push((m, mi.rcMonitor, mi.dwFlags & 1 != 0));
        }
        true.into()
    }
    let mut v: Vec<(HMONITOR, RECT, bool)> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut v as *mut _ as isize));
    }
    v
}

/// Run `f` on each monitor that answers over DDC/CI, with its index among all screens.
fn with_ddc<T>(mut f: impl FnMut(usize, windows::Win32::Foundation::HANDLE, RECT, bool) -> Option<T>) -> Vec<T> {
    use windows::Win32::Devices::Display::{DestroyPhysicalMonitors, GetNumberOfPhysicalMonitorsFromHMONITOR, GetPhysicalMonitorsFromHMONITOR, PHYSICAL_MONITOR};
    let mut out = Vec::new();
    for (i, (m, r, primary)) in monitors().into_iter().enumerate() {
        unsafe {
            let mut n = 0u32;
            if GetNumberOfPhysicalMonitorsFromHMONITOR(m, &mut n).is_err() || n == 0 {
                continue;
            }
            let mut phys = vec![PHYSICAL_MONITOR::default(); n as usize];
            if GetPhysicalMonitorsFromHMONITOR(m, &mut phys).is_err() {
                continue;
            }
            if let Some(t) = f(i, phys[0].hPhysicalMonitor, r, primary) {
                out.push(t);
            }
            let _ = DestroyPhysicalMonitors(&phys);
        }
    }
    out
}

/// The screens whose brightness Orbis can set, and how bright each is.
#[tauri::command]
pub async fn brightness_get() -> Vec<Screen> {
    use windows::Win32::Devices::Display::GetMonitorBrightness;
    let mut v = Vec::new();
    if let Some((level, _)) = panel() {
        v.push(Screen { id: "panel".into(), name: "Laptop screen".into(), level });
    }
    v.extend(with_ddc(|i, h, r, primary| {
        let (mut lo, mut cur, mut hi) = (0u32, 0u32, 0u32);
        if unsafe { GetMonitorBrightness(h, &mut lo, &mut cur, &mut hi) } == 0 || hi <= lo {
            return None; // it doesn't take brightness over its cable (or this is the laptop's own screen)
        }
        let name = format!("{} ({}×{})", if primary { "Main screen" } else { "Monitor" }, r.right - r.left, r.bottom - r.top);
        Some(Screen { id: format!("ddc:{i}"), name, level: ((cur.saturating_sub(lo)) * 100 + (hi - lo) / 2) / (hi - lo) })
    }));
    v
}

/// Set one screen's brightness (0-100).
#[tauri::command]
pub async fn brightness_set(id: String, level: u32) -> Result<(), String> {
    use windows::Win32::Devices::Display::{GetMonitorBrightness, SetMonitorBrightness};
    let level = level.min(100);
    if id == "panel" {
        return panel_set(level).map_err(|e| format!("Windows didn't take the brightness: {e}"));
    }
    let want: usize = id.strip_prefix("ddc:").and_then(|n| n.parse().ok()).ok_or("no such screen")?;
    let done = with_ddc(|i, h, _, _| {
        if i != want {
            return None;
        }
        let (mut lo, mut cur, mut hi) = (0u32, 0u32, 0u32);
        unsafe {
            if GetMonitorBrightness(h, &mut lo, &mut cur, &mut hi) == 0 || hi <= lo {
                return Some(false);
            }
            Some(SetMonitorBrightness(h, lo + (hi - lo) * level / 100) != 0)
        }
    });
    if done.first() == Some(&true) {
        Ok(())
    } else {
        Err("that monitor didn't take it".into())
    }
}
