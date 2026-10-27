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
}

/// keeps the watcher alive for as long as Orbis runs
#[derive(Default)]
pub struct Live(Mutex<Option<notify::RecommendedWatcher>>);

pub fn stop(app: &AppHandle) {
    *app.state::<Live>().0.lock().unwrap_or_else(|e| e.into_inner()) = None;   // dropping the watcher ends it
}

pub fn start(app: AppHandle, roots: Vec<PathBuf>) {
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
    std::thread::spawn(move || loop {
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
        let dirs: HashSet<String> = events.iter().map(|(_, p)| parent(p)).filter(|d| !d.is_empty()).collect();
        let _ = app.emit("fs-activity", dirs.into_iter().take(MAX_PER_BATCH).collect::<Vec<_>>());
        let flows = classify(&app, events);
        if !flows.is_empty() {
            let _ = app.emit("fs-flow", flows);
        }
    });
}

fn parent(p: &Path) -> String {
    p.parent().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default()
}
fn name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// One batch of changes -> the operations behind them, the biggest first.
fn classify(app: &AppHandle, events: Vec<(Ch, PathBuf)>) -> Vec<Flow> {
    let ix = app.state::<crate::Shared>().idx.read().unwrap().clone();
    classify_with(events, |names| ix.as_ref().map(|ix| ix.folders_of(names)).unwrap_or_default())
}
/// the same, with the index lookup (name -> folders with a file of that name) passed in
fn classify_with(events: Vec<(Ch, PathBuf)>, lookup: impl Fn(&HashSet<String>) -> HashMap<String, Vec<String>>) -> Vec<Flow> {
    let mut flows: HashMap<(&'static str, String, String), usize> = HashMap::new();
    let mut add = |op: &'static str, from: String, to: String| *flows.entry((op, from, to)).or_insert(0) += 1;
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
                Some(f) if parent(&f) != parent(&p) => add("move", parent(&f), parent(&p)),
                Some(_) => {} // a new name in the same folder: the pulse says enough
                None => created.push(p), // renamed into sight
            },
            Ch::New => created.push(p),
            Ch::Gone => removed.push(p),
            Ch::Changed => {}
        }
    }
    removed.extend(from);
    // removed here and created with the same name there: moved (a cut and paste, across drives too)
    let mut gone: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for r in removed {
        gone.entry(name(&r)).or_default().push(r);
    }
    let mut fresh = Vec::new();
    for c in created {
        match gone.get_mut(&name(&c)).and_then(|v| v.pop()) {
            Some(r) => add("move", parent(&r), parent(&c)),
            None => fresh.push(c),
        }
    }
    for r in gone.into_values().flatten() {
        add("delete", parent(&r), String::new());
    }
    // a new file with the name of one already somewhere else (still there): copied from there
    let files: Vec<PathBuf> = fresh.into_iter().filter(|c| c.is_file()).collect();
    let norm = |p: &Path| crate::index::normalize(&p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let names: HashSet<String> = files.iter().map(|c| norm(c)).filter(|n| !n.is_empty()).take(LOOKUPS).collect();
    let found = if names.is_empty() { HashMap::new() } else { lookup(&names) };
    // the folder pairs this batch decided, for the files beyond the ones looked up
    let mut pair_of: HashMap<String, String> = HashMap::new();
    for c in &files {
        let to = parent(c);
        let src = found.get(&norm(c)).and_then(|v| v.iter().find(|d| !d.eq_ignore_ascii_case(&to)).cloned()).or_else(|| if names.contains(&norm(c)) { None } else { pair_of.get(&to).cloned() });
        match src {
            Some(s) => {
                pair_of.insert(to.clone(), s.clone());
                add("copy", s, to);
            }
            None => add("new", String::new(), to),
        }
    }
    let mut out: Vec<Flow> = flows.into_iter().map(|((op, from, to), n)| Flow { op, from, to, n }).collect();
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
}