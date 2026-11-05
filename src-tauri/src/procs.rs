//! The other screen's live panels: how fast the network is moving (down and up) and the programs working
//! hardest, as Task Manager counts them (a program's processes together), with End task.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use windows::Win32::Foundation::{CloseHandle, FILETIME};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ};

/// Bytes a second, down and up, over the network adapters (not the virtual ones Windows layers on them).
#[derive(Serialize, Default, Clone)]
pub struct Net {
    pub down: f64,
    pub up: f64,
}
static NET: Mutex<Option<(u64, u64, Instant, Net)>> = Mutex::new(None);

#[tauri::command]
pub fn net_speed() -> Net {
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    let (mut down, mut up) = (0u64, 0u64);
    unsafe {
        let mut t: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        if GetIfTable2(&mut t).is_err() || t.is_null() {
            return Net::default();
        }
        let rows = std::slice::from_raw_parts((*t).Table.as_ptr(), (*t).NumEntries as usize);
        for r in rows {
            let f = r.InterfaceAndOperStatusFlags._bitfield;
            // a real adapter (hardware, not a filter layered on one), connected and up: each byte once
            if f & 1 == 0 || f & 2 != 0 || r.OperStatus != IfOperStatusUp {
                continue;
            }
            down += r.InOctets;
            up += r.OutOctets;
        }
        FreeMibTable(t as *const _);
    }
    let now = Instant::now();
    let mut last = NET.lock().unwrap_or_else(|e| e.into_inner());
    let out = match last.as_ref() {
        // asked again within a second (two screens): the same reading
        Some((_, _, at, n)) if at.elapsed().as_millis() < 900 => return n.clone(),
        Some((d0, u0, at, _)) => {
            let s = at.elapsed().as_secs_f64().max(0.001);
            Net { down: down.saturating_sub(*d0) as f64 / s, up: up.saturating_sub(*u0) as f64 / s }
        }
        None => Net::default(),
    };
    *last = Some((down, up, now, out.clone()));
    out
}

/// A program and its processes together: its share of the processor since the last look, its memory.
#[derive(Serialize, Clone)]
pub struct Proc {
    /// the program file ("brave.exe"): End task takes this
    pub exe: String,
    pub cpu: f32,
    pub mem: u64,
    /// how many processes
    pub n: u32,
}
static PROCS: Mutex<Option<(HashMap<u32, u64>, Instant)>> = Mutex::new(None);
/// Windows' own and Orbis: End task refuses these (ending them logs you out, crashes Windows or closes Orbis)
const KEEP: &[&str] = &["system", "registry", "smss.exe", "csrss.exe", "wininit.exe", "winlogon.exe", "services.exe", "lsass.exe", "svchost.exe", "dwm.exe", "explorer.exe", "fontdrvhost.exe", "sihost.exe", "ctfmon.exe", "orbis.exe", "memory compression", "secure system", "lsaiso.exe", "audiodg.exe", "spoolsv.exe", "msmpeng.exe", "searchhost.exe", "startmenuexperiencehost.exe", "shellexperiencehost.exe", "textinputhost.exe", "taskhostw.exe", "runtimebroker.exe", "conhost.exe", "system idle process"];

fn exes() -> Vec<(u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            out.push((e.th32ProcessID, String::from_utf16_lossy(&e.szExeFile[..n])));
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}

/// The programs working hardest now (the busiest first; the page also sorts them by memory).
#[tauri::command]
pub async fn top_procs() -> Vec<Proc> {
    tauri::async_runtime::spawn_blocking(read_procs).await.unwrap_or_default()
}
fn read_procs() -> Vec<Proc> {
    let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let mut times: HashMap<u32, u64> = HashMap::new();
    let mut by: HashMap<String, Proc> = HashMap::new();
    let mut last = PROCS.lock().unwrap_or_else(|e| e.into_inner());
    let span = last.as_ref().map(|(_, at)| at.elapsed().as_secs_f64() * 1e7 * cpus).unwrap_or(0.0); // in 100 ns
    for (pid, exe) in exes() {
        if pid == 0 {
            continue;
        }
        let (mut cpu, mut mem) = (0f32, 0u64);
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid).or_else(|_| OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
            let Ok(h) = h else { continue };
            let (mut c, mut x, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            if GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u).is_ok() {
                let t = ft(k) + ft(u);
                times.insert(pid, t);
                if let Some(t0) = last.as_ref().and_then(|(m, _)| m.get(&pid)) {
                    if span > 0.0 {
                        cpu = (t.saturating_sub(*t0) as f64 / span * 100.0) as f32;
                    }
                }
            }
            let mut pm = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..Default::default() };
            if GetProcessMemoryInfo(h, &mut pm, pm.cb).is_ok() {
                mem = pm.WorkingSetSize as u64;
            }
            let _ = CloseHandle(h);
        }
        let p = by.entry(exe.to_lowercase()).or_insert(Proc { exe: exe.clone(), cpu: 0.0, mem: 0, n: 0 });
        p.cpu += cpu;
        p.mem += mem;
        p.n += 1;
    }
    *last = Some((times, Instant::now()));
    let mut v: Vec<Proc> = by.into_values().filter(|p| !p.exe.eq_ignore_ascii_case("orbis.exe")).collect();
    v.sort_by(|a, b| b.cpu.partial_cmp(&a.cpu).unwrap_or(std::cmp::Ordering::Equal).then(b.mem.cmp(&a.mem)));
    let mut top: Vec<Proc> = v.iter().take(8).cloned().collect();
    v.sort_by(|a, b| b.mem.cmp(&a.mem));
    for p in v.into_iter().take(8) {
        if !top.iter().any(|t| t.exe == p.exe) {
            top.push(p);
        }
    }
    top
}

/// End a program: all its processes (Task Manager's End task). Windows' own parts and Orbis are refused.
#[tauri::command]
pub fn end_task(exe: String) -> Result<u32, String> {
    let low = exe.to_lowercase();
    if KEEP.contains(&low.as_str()) {
        return Err(format!("{exe} is part of Windows: Orbis won't end it"));
    }
    let mut ended = 0;
    for (pid, e) in exes() {
        if !e.eq_ignore_ascii_case(&exe) {
            continue;
        }
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                if TerminateProcess(h, 1).is_ok() {
                    ended += 1;
                }
                let _ = CloseHandle(h);
            }
        }
    }
    if ended == 0 {
        return Err(format!("Windows didn't let Orbis end {exe} (it may need an administrator)"));
    }
    Ok(ended)
}
