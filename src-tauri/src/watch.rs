//! Live activity: Windows tells Orbis about every file created, changed, renamed or removed in the watched
//! folders (the data drives, and the user's own folders when they are on the Windows drive). Orbis gathers
//! them for 400 ms and sends two things to the map:
//! - "fs-activity": the folders it happened in, which pulse;
//! - "fs-flow": what is being done, as operations between folders. A file renamed into another folder, or
//!   removed in one place and created with the same name in another, is a move; a new file with the name of
//!   one already somewhere else is a copy; one removed and not seen again is a delete; anything else new is
//!   new. The map draws a copy or a move as a beam from where the files come from to where they go.
//!
//! Nothing is scanned: the notifications come from Windows (ReadDirectoryChangesW), so it costs next to nothing.

use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// churn nobody needs to see: caches, version control, build output, the recycle bin
const SKIP: &[&str] = &[
    "\\appdata\\", "\\$recycle.bin", "\\system volume information", "\\.git\\", "\\node_modules\\", "\\__pycache__\\",
    "\\.vs\\", "\\obj\\", "\\bin\\", "\\target\\", "\\.next\\", "\\.cache\\", "\\.gradle\\", "\\.venv\\", "\\.claude\\",
];
const MAX_PER_BATCH: usize = 24;
/// names looked up in the index per batch, to tell copies from new files (the rest of a big copy counts
/// along with the folder pair those decided)
const LOOKUPS: usize = 200;

#[derive(Clone, Copy, PartialEq)]
enum Ch {
    New,
    Gone,
    Changed,
    RenamedFrom,
    RenamedTo,
}

/// One operation seen in a batch: `n` files going from one folder to another (copy, move), or in one
/// folder (delete: `from`; new: `to`).
#[derive(Serialize, Clone)]
pub struct Flow {
    op: &'static str,
    from: String,
    to: String,
    n: usize,
    /// the size of the files as they were when Windows reported them (a copy still running counts what
    /// was there by then)
    bytes: u64,
}

/// A drive's speeds, in bytes a second: written and read (Windows' own counters), and space freed.
#[derive(Serialize, Clone)]
pub struct DriveIo {
    drive: String,
    free: u64,
    total: u64,
    rate: f64,
    read: f64,
    freed: f64,
}
/// the watcher's generation: a restart ends the old one's speed thread
static GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// keeps the watcher alive for as long as Orbis runs
#[derive(Default)]
pub struct Live(Mutex<Option<notify::RecommendedWatcher>>);

pub fn stop(app: &AppHandle) {
    *app.state::<Live>().0.lock().unwrap_or_else(|e| e.into_inner()) = None;   // dropping the watcher ends it
    GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

pub fn start(app: AppHandle, roots: Vec<PathBuf>) {
    // a drive being taken out is let go of, not watched (an open watch is enough for Windows to refuse)
    let roots: Vec<PathBuf> = roots.into_iter().filter(|r| !r.to_str().is_some_and(|s| s.len() >= 2 && crate::eject::leaving(&s[..2]))).collect();
    let (tx, rx) = channel::<(Ch, PathBuf)>();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        let kinds: Vec<Ch> = match ev.kind {
            EventKind::Create(_) => vec![Ch::New; ev.paths.len()],
            EventKind::Remove(_) => vec![Ch::Gone; ev.paths.len()],
            EventKind::Modify(ModifyKind::Name(RenameMode::From)) => vec![Ch::RenamedFrom; ev.paths.len()],
            EventKind::Modify(ModifyKind::Name(RenameMode::To)) => vec![Ch::RenamedTo; ev.paths.len()],
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => vec![Ch::RenamedFrom, Ch::RenamedTo],
            EventKind::Modify(_) => vec![Ch::Changed; ev.paths.len()],
            _ => return,
        };
        for (k, p) in kinds.into_iter().zip(ev.paths) {
            let _ = tx.send((k, p));
        }
    });
    let Ok(mut w) = watcher else { return };
    for r in &roots {
        if r.exists() {
            let _ = w.watch(r, RecursiveMode::Recursive);
        }
    }
    *app.state::<Live>().0.lock().unwrap_or_else(|e| e.into_inner()) = Some(w);
    // each watched drive's write speed, once a second ("fs-io")
    {
        let (app, gen) = (app.clone(), GEN.load(std::sync::atomic::Ordering::SeqCst));
        let drives: Vec<String> = roots.iter().filter_map(|r| r.to_str()).filter(|r| r.len() == 3 && r.ends_with(":\\")).map(|r| r[..2].to_string()).collect();
        std::thread::spawn(move || {
            // (free, read, written, when)
            let mut before: HashMap<String, (u64, Option<(u64, u64)>, Instant)> = HashMap::new();
            while GEN.load(std::sync::atomic::Ordering::SeqCst) == gen {
                let mut out = Vec::new();
                for d in &drives {
                    let Some((free, total)) = crate::env::drive_space(d) else { continue };
                    let bytes = crate::env::drive_bytes(d);
                    let now = Instant::now();
                    let (mut rate, mut read, mut freed) = (0.0, 0.0, 0.0);
                    if let Some((f0, b0, t0)) = before.get(d) {
                        let secs = now.duration_since(*t0).as_secs_f64().max(0.001);
                        let shrink = (*f0 as f64 - free as f64) / secs;
                        freed = (-shrink).max(0.0);
                        match (b0, bytes) {
                            (Some((r0, w0)), Some((r, w))) => {
                                read = r.saturating_sub(*r0) as f64 / secs;
                                rate = w.saturating_sub(*w0) as f64 / secs;
                            }
                            _ => rate = shrink.max(0.0), // no counters: the old guess from free space
                        }
                    }
                    before.insert(d.clone(), (free, bytes, now));
                    out.push(DriveIo { drive: d.clone(), free, total, rate, read, freed });
                }
                let _ = app.emit("fs-io", out);
                std::thread::sleep(Duration::from_secs(1));
            }
        });
    }
    std::thread::spawn(move || {
    // the operation each folder is receiving files for, lately: a big file announces itself once and is then
    // only "changed" while it grows, so changes there keep its operation going (and its beam on the map)
    let mut recent: HashMap<String, (&'static str, String, Instant)> = HashMap::new();
    // files that appeared lately: one gone again within two minutes was a program's lock or scratch file
    // (a watcher's .lock, a build's temp), not something deleted
    let mut born: HashMap<PathBuf, Instant> = HashMap::new();
    loop {
        let Ok(first) = rx.recv() else { return };
        let mut events: Vec<(Ch, PathBuf)> = Vec::new();
        let mut take = |e: (Ch, PathBuf)| {
            let low = e.1.to_string_lossy().to_lowercase();
            if !SKIP.iter().any(|s| low.contains(s)) {
                events.push(e);
            }
        };
        take(first);
        let until = Instant::now() + Duration::from_millis(400);
        loop {
            match rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(e) => take(e),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        if events.is_empty() {
            continue;
        }
        let t = Instant::now();
        born.retain(|_, b| t.duration_since(*b) < Duration::from_secs(120));
        if born.len() > 100_000 {
            born.clear(); // a huge copy: forget rather than grow
        }
        for (k, p) in &events {
            if *k == Ch::New {
                born.insert(p.clone(), t);
            }
        }
        events.retain(|(k, p)| !(*k == Ch::Gone && born.remove(p).is_some()));
        let dirs: HashSet<String> = events.iter().map(|(_, p)| parent(p)).filter(|d| !d.is_empty()).collect();
        let _ = app.emit("fs-activity", dirs.into_iter().take(MAX_PER_BATCH).collect::<Vec<_>>());
        let changed: HashSet<String> = events.iter().filter(|(k, _)| *k == Ch::Changed).map(|(_, p)| parent(p)).collect();
        let mut flows = classify(&app, events);
        let now = Instant::now();
        for f in flows.iter().filter(|f| !f.to.is_empty() && f.n > 0 && f.op != "delete") {
            recent.insert(f.to.clone(), (f.op, f.from.clone(), now));
        }
        recent.retain(|_, v| now.duration_since(v.2) < Duration::from_secs(600));
        for d in changed {
            if flows.iter().any(|f| f.to == d) {
                continue;
            }
            if let Some((op, from, t)) = recent.get_mut(&d) {
                *t = now;
                flows.push(Flow { op, from: from.clone(), to: d, n: 0, bytes: 0 }); // still going: no new files
            }
        }
        if !flows.is_empty() {
            let _ = app.emit("fs-flow", flows);
        }
    }
    });
}

fn parent(p: &Path) -> String {
    p.parent().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default()
}
fn name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
}
/// a lowercased file name that programs use for a moment while saving or downloading
fn scratch(n: &str) -> bool {
    n.ends_with(".tmp") || n.ends_with(".lock") || n.ends_with('~') || n.starts_with("~$") || n.starts_with(".~") || n.contains(".tmp.") || n.ends_with(".swp")
        || n.ends_with(".crdownload") || n.ends_with(".part") || n.ends_with(".partial")
}

/// One batch of changes -> the operations behind them, the biggest first.
fn classify(app: &AppHandle, events: Vec<(Ch, PathBuf)>) -> Vec<Flow> {
    let ix = app.state::<crate::Shared>().idx.read().unwrap().clone();
    classify_with(events, |names| ix.as_ref().map(|ix| ix.folders_of(names)).unwrap_or_default())
}
/// the same, with the index lookup (name -> folders with a file of that name) passed in
fn classify_with(events: Vec<(Ch, PathBuf)>, lookup: impl Fn(&HashSet<String>) -> HashMap<String, Vec<String>>) -> Vec<Flow> {
    let mut flows: HashMap<(&'static str, String, String), (usize, u64)> = HashMap::new();
    let size = |p: &Path| std::fs::metadata(p).map(|m| if m.is_file() { m.len() } else { 0 }).unwrap_or(0);
    let mut add = |op: &'static str, from: String, to: String, bytes: u64| {
        let e = flows.entry((op, from, to)).or_insert((0, 0));
        e.0 += 1;
        e.1 += bytes;
    };
    let (mut created, mut removed) = (Vec::new(), Vec::new());
    let mut from: Option<PathBuf> = None;
    for (k, p) in events {
        match k {
            Ch::RenamedFrom => {
                if let Some(f) = from.replace(p) {
                    removed.push(f); // renamed out of sight
                }
            }
            Ch::RenamedTo => match from.take() {
                Some(f) if parent(&f) != parent(&p) => add("move", parent(&f), parent(&p), size(&p)),
                Some(_) => {} // a new name in the same folder: the pulse says enough
                None => created.push(p), // renamed into sight
            },
            Ch::New => created.push(p),
            Ch::Gone => removed.push(p),
            Ch::Changed => {}
        }
    }
    removed.extend(from);
    // not deletes: a file saved the safe way (removed, then its new version renamed into its place, so it is
    // there again) and a program's scratch files
    removed.retain(|r| !scratch(&name(r)) && !r.exists());
    // removed here and created with the same name there: moved (a cut and paste, across drives too)
    let mut gone: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for r in removed {
        gone.entry(name(&r)).or_default().push(r);
    }
    let mut fresh = Vec::new();
    for c in created {
        match gone.get_mut(&name(&c)).and_then(|v| v.pop()) {
            Some(r) if parent(&r) == parent(&c) => {} // made and dropped in the same breath: a temporary file
            Some(r) => add("move", parent(&r), parent(&c), size(&c)),
            None => fresh.push(c),
        }
    }
    for r in gone.into_values().flatten() {
        add("delete", parent(&r), String::new(), 0);
    }
    // a new file with the name of one already somewhere else (still there): copied from there
    let files: Vec<PathBuf> = fresh.into_iter().filter(|c| c.is_file()).collect();
    let norm = |p: &Path| crate::index::normalize(&p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let names: HashSet<String> = files.iter().map(|c| norm(c)).filter(|n| !n.is_empty()).take(LOOKUPS).collect();
    let found = if names.is_empty() { HashMap::new() } else { lookup(&names) };
    // each folder receiving files takes the source most of them point to (a folder of the same name counts
    // extra): one file with a common name found somewhere else must not redirect a whole copy
    let tail = |p: &str| p.rsplit('\\').next().unwrap_or("").to_lowercase();
    let mut votes: HashMap<String, HashMap<String, usize>> = HashMap::new();
    for c in &files {
        let to = parent(c);
        for d in found.get(&norm(c)).into_iter().flatten().filter(|d| !d.eq_ignore_ascii_case(&to)) {
            *votes.entry(to.clone()).or_default().entry(d.clone()).or_insert(0) += 1;
        }
    }
    let best: HashMap<String, String> = votes
        .into_iter()
        .filter_map(|(to, m)| {
            let tt = tail(&to);
            m.into_iter().max_by_key(|(s, n)| n + if tail(s) == tt { 3 } else { 0 }).map(|(s, _)| (to, s))
        })
        .collect();
    for c in &files {
        let to = parent(c);
        // looked up and not found anywhere: new; found, or beyond the names looked up: the folder's source
        let src = if names.contains(&norm(c)) && !found.contains_key(&norm(c)) { None } else { best.get(&to).cloned() };
        match src {
            Some(s) => add("copy", s, to, size(c)),
            None => add("new", String::new(), to, size(c)),
        }
    }    let mut out: Vec<Flow> = flows.into_iter().map(|((op, from, to), (n, bytes))| Flow { op, from, to, n, bytes }).collect();
    out.sort_by(|a, b| b.n.cmp(&a.n));
    out.truncate(16);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ops(f: &[Flow]) -> Vec<(String, String, String, usize)> {
        let mut v: Vec<_> = f.iter().map(|x| (x.op.to_string(), x.from.clone(), x.to.clone(), x.n)).collect();
        v.sort();
        v
    }
    #[test]
    fn moves_deletes_copies_and_new_files() {
        let none = |_: &HashSet<String>| HashMap::new();
        // renamed into another folder: a move; renamed in place: nothing to draw
        let f = classify_with(vec![(Ch::RenamedFrom, "D:\\a\\x.txt".into()), (Ch::RenamedTo, "D:\\b\\x.txt".into()), (Ch::RenamedFrom, "D:\\a\\y.txt".into()), (Ch::RenamedTo, "D:\\a\\z.txt".into())], none);
        assert_eq!(ops(&f), vec![("move".into(), "D:\\a".into(), "D:\\b".into(), 1)]);
        // removed on one drive, created with the same name on another: a move; removed only: a delete
        let f = classify_with(vec![(Ch::Gone, "D:\\a\\x.iso".into()), (Ch::New, "F:\\b\\x.iso".into()), (Ch::Gone, "D:\\a\\old.log".into())], none);
        assert_eq!(ops(&f), vec![("delete".into(), "D:\\a".into(), String::new(), 1), ("move".into(), "D:\\a".into(), "F:\\b".into(), 1)]);
        // a new file whose name is already somewhere else: a copy from there; otherwise new
        let dir = std::env::temp_dir().join("orbis-watch-test");
        let _ = std::fs::create_dir_all(&dir);
        let (a, b) = (dir.join("report.pdf"), dir.join("fresh.txt"));
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        let to = dir.display().to_string();
        let f = classify_with(vec![(Ch::New, a.clone()), (Ch::New, b.clone())], |names| {
            names.iter().filter(|n| n.contains("report")).map(|n| (n.clone(), vec!["D:\\Docs".to_string()])).collect()
        });
        assert_eq!(ops(&f), vec![("copy".into(), "D:\\Docs".into(), to.clone(), 1), ("new".into(), String::new(), to, 1)]);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn one_common_name_does_not_redirect_a_copy() {
        let dir = std::env::temp_dir().join("orbis-watch-vote").join("Photos");
        let _ = std::fs::create_dir_all(&dir);
        let files: Vec<PathBuf> = ["a.jpg", "b.jpg", "readme.txt"].iter().map(|n| dir.join(n)).collect();
        for f in &files {
            std::fs::write(f, b"x").unwrap();
        }
        let to = dir.display().to_string();
        let f = classify_with(files.iter().map(|f| (Ch::New, f.clone())).collect(), |names| {
            names.iter().map(|n| (n.clone(), if n.contains("readme") { vec!["D:\\Other".to_string()] } else { vec!["D:\\Camera\\Photos".to_string()] })).collect()
        });
        assert_eq!(ops(&f), vec![("copy".into(), "D:\\Camera\\Photos".into(), to, 3)]);
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }
    #[test]
    fn saving_a_file_is_not_a_delete() {
        let none = |_: &HashSet<String>| HashMap::new();
        let dir = std::env::temp_dir().join("orbis-watch-save");
        let _ = std::fs::create_dir_all(&dir);
        let (file, tmp) = (dir.join("app.js"), dir.join("app.js.tmp.4120"));
        std::fs::write(&file, b"x").unwrap();
        // an editor's safe save: the old one removed, the new one written aside and renamed into its place
        let f = classify_with(vec![(Ch::Gone, file.clone()), (Ch::New, tmp.clone()), (Ch::RenamedFrom, tmp.clone()), (Ch::RenamedTo, file.clone())], none);
        assert!(f.is_empty(), "{:?}", ops(&f));
        // a scratch file made and dropped, and one only seen going
        let f = classify_with(vec![(Ch::New, dir.join("x.dat")), (Ch::Gone, dir.join("x.dat")), (Ch::Gone, dir.join("~$report.docx")), (Ch::Gone, dir.join(".watch.lock"))], none);
        assert!(f.is_empty(), "{:?}", ops(&f));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
