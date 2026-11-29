//! Inside archives: the files in your zip, 7z, rar and tar archives, found by name like any other file,
//! and (through the text and meaning readers) by what the documents in them say.
//! - Listing: 7-Zip when it is installed (it reads every format, and names in any language), else
//!   Windows' own tar.exe (libarchive). Only archives that are new or changed are listed again; the list
//!   is kept in %LOCALAPPDATA%\Orbis\archives.db; the names, made searchable, are held in memory.
//! - Software packages (driver packs, installers' payloads, code) are remembered as archives only: their
//!   insides are thousands of program parts nobody looks for, and would cost memory for nothing.
//! - A file inside an archive is addressed as `<archive path>|<path inside>`: `|` can never be part of
//!   a Windows file name, so it never clashes with a real path. Opening or previewing one takes just
//!   that file out, into a temporary folder.

use rayon::prelude::*;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
/// archive kinds read (not .iso/.cab: those are installers and disc images, not your files)
const EXT: &[&str] = &["zip", "7z", "rar", "tar", "tgz", "tbz2", "txz"];
const MAX_ARCHIVE: u64 = 50 * 1024 * 1024 * 1024;
const REFRESH_SECS: i64 = 20 * 3600;

pub fn is_archive(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.rsplit_once('.').is_some_and(|(_, e)| EXT.contains(&e)) || [".tar.gz", ".tar.bz2", ".tar.xz"].iter().any(|s| n.ends_with(s))
}

/// 7-Zip's command line, if it is installed (looked up once)
pub fn seven_zip() -> Option<PathBuf> {
    static Z: OnceLock<Option<PathBuf>> = OnceLock::new();
    Z.get_or_init(|| {
        use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
        let reg = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\7-Zip").ok().and_then(|k| k.get_value::<String, _>("Path64").or_else(|_| k.get_value::<String, _>("Path")).ok());
        let mut c: Vec<PathBuf> = reg.into_iter().map(PathBuf::from).collect();
        for v in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Ok(p) = std::env::var(v) {
                c.push(PathBuf::from(p).join("7-Zip"));
            }
        }
        c.into_iter().map(|d| d.join("7z.exe")).find(|p| p.exists())
    })
    .clone()
}

fn db_path() -> PathBuf {
    crate::data_dir().join("archives.db")
}
const SCHEMA: i64 = 3;
fn connect() -> rusqlite::Result<Connection> {
    let db = Connection::open(db_path())?;
    db.busy_timeout(Duration::from_secs(5))?;
    if db.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))? != SCHEMA {
        db.execute_batch(&format!("drop table if exists member; drop table if exists arch; pragma user_version = {SCHEMA};"))?;
    }
    db.execute_batch(
        "pragma journal_mode=wal;
         create table if not exists arch(id integer primary key, path text unique, mtime integer, size integer, n integer, ok integer, sw integer default 0);
         create table if not exists member(arch integer, inner text, size integer, mtime integer);
         create index if not exists member_arch on member(arch);",
    )?;
    Ok(db)
}

/// what a person keeps (documents, pictures, video, sound, drawings) - the rest of an archive's kinds of
/// files are program parts
const KEPT: &[&str] = &[
    "pdf", "doc", "docx", "xls", "xlsx", "xlsm", "csv", "ppt", "pptx", "txt", "rtf", "odt", "ods", "odp", "msg", "eml", "jpg", "jpeg", "png", "heic",
    "gif", "bmp", "webp", "tif", "tiff", "raw", "cr2", "nef", "arw", "dng", "psd", "ai", "mp4", "mov", "avi", "mkv", "wmv", "m4v", "mp3", "wav",
    "m4a", "flac", "aac", "ogg", "dwg", "dxf", "skp", "zip", "rar", "7z",
];
/// program parts: a package made mostly of these is software, not something you saved
const PARTS: &[&str] = &[
    "dll", "exe", "sys", "inf", "cat", "cab", "msi", "msp", "mui", "pak", "bin", "dat", "so", "dylib", "jar", "class", "pyc", "pyd", "lib", "a", "o",
    "obj", "pdb", "manifest", "xml", "json", "js", "mjs", "map", "css", "htm", "html", "h", "hpp", "c", "cpp", "cs", "java", "go", "rs", "ts", "tsx",
    "py", "rb", "php", "otf", "ttf", "woff", "woff2", "svg", "ico", "cur", "ani", "reg", "ini", "cfg", "config", "resources", "xaml", "nls", "tlb",
    "ocx", "drv", "ax", "efi", "rom", "lua", "yml", "yaml", "toml", "gradle", "properties", "kt", "swift", "dex", "arsc", "nupkg", "whl", "gz",
];
/// files that mark a code project (a zipped repository: its icons and sources are not what you look for)
const PROJECT: &[&str] = &[
    "package.json", "pom.xml", "build.gradle", "cmakelists.txt", "cargo.toml", "setup.py", "pyproject.toml", "requirements.txt", "go.mod",
    "makefile", ".gitignore", "gradlew", "composer.json", "gemfile", "mix.exs", "pubspec.yaml",
];
const MAX_KEPT: usize = 20_000;
fn ext_of(inner: &str) -> String {
    inner.rsplit('/').next().and_then(|n| n.rsplit_once('.')).map(|(_, x)| x.to_ascii_lowercase()).unwrap_or_default()
}
/// A software package (driver pack, an installer's payload, a code project), from what is in it.
fn is_software(entries: &[Entry]) -> bool {
    let n = entries.len().max(1) as f32;
    let parts = entries.iter().filter(|e| PARTS.contains(&ext_of(&e.inner).as_str())).count() as f32;
    let kept = entries.iter().filter(|e| KEPT.contains(&ext_of(&e.inner).as_str())).count() as f32;
    // a code project: its marker file near the top, and code making up a good part of it
    let project = entries.iter().any(|e| e.inner.split('/').count() <= 3 && PROJECT.contains(&e.inner.rsplit('/').next().unwrap_or("").to_ascii_lowercase().as_str()));
    parts / n > 0.6 || (project && parts / n > 0.2) || (entries.len() > 10_000 && kept / n < 0.5) || (entries.len() > 300 && kept / n < 0.05)
}

// ---------------------------------------------------------------- listing one archive

struct Entry {
    inner: String,
    size: u64,
    mtime: u32,
}

fn run(cmd: &mut Command) -> Option<Vec<u8>> {
    let out = cmd.stdin(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW | IDLE_PRIORITY_CLASS).output().ok()?;
    (out.status.success() || !out.stdout.is_empty()).then_some(out.stdout)
}

/// "2025-12-30 10:18:13.0000000" -> seconds (good enough for "newest first")
fn ymdhms(s: &str) -> u32 {
    let n: Vec<i64> = s.split(|c: char| !c.is_ascii_digit()).filter(|x| !x.is_empty()).take(6).filter_map(|x| x.parse().ok()).collect();
    if n.len() < 6 || n[0] < 1980 {
        return 0;
    }
    let (y, m, d) = (n[0], n[1], n[2]);
    // days from 1970-01-01 (civil calendar)
    let (yy, mm) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mm + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    (days * 86400 + n[3] * 3600 + n[4] * 60 + n[5]).clamp(0, u32::MAX as i64) as u32
}

fn list(path: &str) -> Option<Vec<Entry>> {
    if let Some(z) = seven_zip() {
        // -p-: an archive with a password says so instead of waiting for one
        let out = run(Command::new(z).args(["l", "-slt", "-sccUTF-8", "-ba", "-p-"]).arg(path))?;
        let text = String::from_utf8_lossy(&out);
        let mut v = Vec::new();
        let (mut p, mut size, mut mt, mut dir) = (String::new(), 0u64, 0u32, false);
        let flush = |p: &mut String, size: u64, mt: u32, dir: bool, v: &mut Vec<Entry>| {
            if !p.is_empty() && !dir {
                v.push(Entry { inner: p.replace('\\', "/"), size, mtime: mt });
            }
            p.clear();
        };
        for line in text.lines() {
            if let Some(x) = line.strip_prefix("Path = ") {
                flush(&mut p, size, mt, dir, &mut v);
                (size, mt, dir) = (0, 0, false);
                p = x.to_string();
            } else if let Some(x) = line.strip_prefix("Size = ") {
                size = x.trim().parse().unwrap_or(0);
            } else if let Some(x) = line.strip_prefix("Modified = ") {
                mt = ymdhms(x);
            } else if line.starts_with("Folder = +") || line.starts_with("Attributes = D") {
                dir = true;
            }
        }
        flush(&mut p, size, mt, dir, &mut v);
        return Some(v);
    }
    // Windows' own tar.exe: "-rw-r--r--  0 0      0     2870148 Dec 30  2025 folder/file.pdf"
    let out = run(Command::new("tar.exe").arg("-tvf").arg(path))?;
    let text = String::from_utf8_lossy(&out);
    Some(
        text.lines()
            .filter(|l| !l.starts_with('d'))
            .filter_map(|l| {
                let size = l.split_whitespace().nth(4)?.parse().ok()?;
                // the name is everything after the 8th field (it may contain spaces)
                let mut rest = l;
                for _ in 0..8 {
                    rest = rest.trim_start();
                    rest = &rest[rest.find(char::is_whitespace)?..];
                }
                let inner = rest.trim_start().to_string();
                (!inner.is_empty() && !inner.ends_with('/')).then_some(Entry { inner, size, mtime: 0 })
            })
            .collect(),
    )
}

// ---------------------------------------------------------------- what is kept in memory for searching

#[derive(Default)]
pub struct ArcIndex {
    arcs: Vec<String>,
    arc_mtime: Vec<u32>,
    /// each archive's own name, made searchable
    arc_norm: Vec<String>,
    m_arc: Vec<u32>,
    /// the row in archives.db (the original name is read from there for the results shown)
    m_row: Vec<i64>,
    /// every path inside, made searchable (lower case, Arabic letters folded), back to back
    norm: String,
    norm_end: Vec<u32>,
    m_size: Vec<u64>,
    m_mtime: Vec<u32>,
}
impl ArcIndex {
    fn push(&mut self, arc: u32, row: i64, inner: &str, size: u64, mtime: u32) {
        self.norm.push_str(&crate::index::normalize(inner));
        self.norm_end.push(self.norm.len() as u32);
        self.m_arc.push(arc);
        self.m_row.push(row);
        self.m_size.push(size);
        self.m_mtime.push(mtime);
    }
    fn add_archive(&mut self, path: String, mtime: u32) -> u32 {
        self.arc_norm.push(crate::index::normalize(path.rsplit('\\').next().unwrap_or(&path)));
        self.arcs.push(path);
        self.arc_mtime.push(mtime);
        (self.arcs.len() - 1) as u32
    }
    fn norm_of(&self, i: usize) -> &str {
        let a = if i == 0 { 0 } else { self.norm_end[i - 1] as usize };
        &self.norm[a..self.norm_end[i] as usize]
    }
    fn load() -> Option<ArcIndex> {
        let db = connect().ok()?;
        let mut ix = ArcIndex::default();
        let mut slot = std::collections::HashMap::new();
        let mut st = db.prepare("select id, path, mtime from arch where ok=1 and sw=0 and id>=0").ok()?;
        for r in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))).ok()?.flatten() {
            slot.insert(r.0, ix.add_archive(r.1, r.2 as u32));
        }
        let mut st = db.prepare("select rowid, arch, inner, size, mtime from member").ok()?;
        let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?))).ok()?;
        for (row, a, inner, size, mtime) in rows.flatten() {
            let Some(&k) = slot.get(&a) else { continue };
            let mt = if mtime > 0 { mtime as u32 } else { ix.arc_mtime[k as usize] };
            ix.push(k, row, &inner, size as u64, mt);
        }
        ix.norm.shrink_to_fit();
        Some(ix)
    }
    pub fn counts(&self) -> (usize, usize) {
        (self.arcs.len(), self.norm_end.len())
    }
}

/// documents inside archives, for the text and meaning readers: (path, mtime, size)
pub fn documents(ext: &[&str], max: u64) -> Vec<(String, u32, u64)> {
    let Ok(db) = connect() else { return Vec::new() };
    let Ok(mut st) = db.prepare("select a.path, a.mtime, m.inner, m.size from member m join arch a on a.id = m.arch where a.ok = 1 and a.sw = 0 and m.size <= ?1") else { return Vec::new() };
    let Ok(rows) = st.query_map([max as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))) else { return Vec::new() };
    rows.flatten()
        .filter(|(_, _, inner, _)| inner.rsplit_once('.').is_some_and(|(_, e)| ext.contains(&e.to_ascii_lowercase().as_str())))
        .map(|(a, m, inner, s)| (format!("{a}|{inner}"), m as u32, s as u64))
        .collect()
}
/// (size, date) of a file inside an archive
pub fn info(path: &str) -> Option<(u64, u32)> {
    let (arc, inner) = split(path)?;
    let db = connect().ok()?;
    db.query_row(
        "select m.size, case when m.mtime > 0 then m.mtime else a.mtime end from member m join arch a on a.id = m.arch where a.path = ?1 and m.inner = ?2",
        [arc, inner],
        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u32)),
    )
    .ok()
}

#[derive(Default)]
pub struct Archives {
    idx: RwLock<Option<Arc<ArcIndex>>>,
    running: AtomicBool,
}
impl Archives {
    pub fn get(&self) -> Option<Arc<ArcIndex>> {
        self.idx.read().unwrap().clone()
    }
}

// ---------------------------------------------------------------- keeping the list current

/// List the archives on the map that are new or changed (all of them the first time), in the background.
pub fn refresh(app: &AppHandle, force: bool) {
    let st = app.state::<Archives>();
    if st.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            let mut db = connect().map_err(|e| e.to_string())?;
            // when the list was last brought up to date: kept in a row of its own (id -1)
            let last: i64 = db.query_row("select coalesce((select mtime from arch where id = -1), 0)", [], |r| r.get(0)).unwrap_or(0);
            if !force && last > 0 && crate::now() - last < REFRESH_SECS && app.state::<Archives>().get().is_some() {
                return Ok(());
            }
            // the archives on the map, from the file index
            let want: Vec<(String, u32, u64)> = {
                let shared = app.state::<crate::Shared>();
                let ix = shared.idx.read().unwrap().clone().ok_or("no index yet")?;
                (0..ix.len())
                    .filter(|&i| ix.kind[i] == crate::index::K_FILE && !ix.is_noise(i) && ix.size[i] <= MAX_ARCHIVE && is_archive(ix.name(i)))
                    .map(|i| (ix.path(i as u32), ix.mtime[i], ix.size[i]))
                    .collect()
            };
            let have: std::collections::HashMap<String, (i64, i64, i64)> = {
                let mut s = db.prepare("select path, id, mtime, size from arch where id >= 0").map_err(|e| e.to_string())?;
                let rows = s.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))).map_err(|e| e.to_string())?;
                rows.flatten().collect()
            };
            let keep: std::collections::HashSet<&str> = want.iter().map(|w| w.0.as_str()).collect();
            {
                let tx = db.transaction().map_err(|e| e.to_string())?;
                for (p, (id, ..)) in &have {
                    if !keep.contains(p.as_str()) {
                        tx.execute("delete from member where arch=?1", [id]).map_err(|e| e.to_string())?;
                        tx.execute("delete from arch where id=?1", [id]).map_err(|e| e.to_string())?;
                    }
                }
                tx.commit().map_err(|e| e.to_string())?;
            }
            let todo: Vec<&(String, u32, u64)> = want.iter().filter(|(p, m, s)| have.get(p).is_none_or(|h| h.1 != *m as i64 || h.2 != *s as i64)).collect();
            let t0 = Instant::now();
            for chunk in todo.chunks(64) {
                // a few at a time, side by side; 7-Zip and tar.exe run at idle priority
                let listed: Vec<(&(String, u32, u64), Option<Vec<Entry>>)> = crate::index::background().install(|| chunk.par_iter().with_max_len(1).map(|w| (*w, list(&w.0))).collect());
                let tx = db.transaction().map_err(|e| e.to_string())?;
                for ((p, m, s), entries) in listed {
                    if let Some((id, ..)) = have.get(p) {
                        tx.execute("delete from member where arch=?1", [id]).map_err(|e| e.to_string())?;
                        tx.execute("delete from arch where id=?1", [id]).map_err(|e| e.to_string())?;
                    }
                    let n = entries.as_ref().map_or(0, |e| e.len());
                    let sw = entries.as_ref().is_some_and(|e| is_software(e));
                    tx.execute("insert into arch(path, mtime, size, n, ok, sw) values(?1, ?2, ?3, ?4, ?5, ?6)", params![p, *m as i64, *s as i64, n as i64, entries.is_some() as i64, sw as i64])
                        .map_err(|e| e.to_string())?;
                    let id = tx.last_insert_rowid();
                    if let Some(entries) = entries.filter(|_| !sw) {
                        let mut ins = tx.prepare_cached("insert into member(arch, inner, size, mtime) values(?1, ?2, ?3, ?4)").map_err(|e| e.to_string())?;
                        for e in entries.iter().take(MAX_KEPT) {
                            ins.execute(params![id, e.inner, e.size as i64, e.mtime as i64]).map_err(|e| e.to_string())?;
                        }
                    }
                }
                tx.commit().map_err(|e| e.to_string())?;
            }
            db.execute("insert or replace into arch(id, path, mtime, size, n, ok) values(-1, '', ?1, 0, 0, 0)", [crate::now()]).map_err(|e| e.to_string())?;
            let free: i64 = db.query_row("pragma freelist_count", [], |r| r.get(0)).unwrap_or(0);
            if free > 5_000 {
                let _ = db.execute_batch("pragma wal_checkpoint(truncate); vacuum;"); // give the freed space back
            }
            eprintln!("archives: {} listed in {:.1}s ({} on the map)", todo.len(), t0.elapsed().as_secs_f32(), want.len());
            Ok(())
        })();
        if let Err(e) = r {
            eprintln!("archives: {e}");
        }
        let st = app.state::<Archives>();
        *st.idx.write().unwrap() = ArcIndex::load().map(Arc::new);
        st.running.store(false, Ordering::SeqCst);
        let _ = app.emit("archives-ready", ());
        crate::fulltext::refresh(&app, false); // the documents inside archives, for exact text
    });
}

/// After start: the list from last time at once; once the file index is there, what changed since.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        *app.state::<Archives>().idx.write().unwrap() = ArcIndex::load().map(Arc::new);
        clean_temp();
        loop {
            std::thread::sleep(Duration::from_secs(60));
            if app.state::<crate::Shared>().idx.read().unwrap().is_some() {
                refresh(&app, false);
                std::thread::sleep(Duration::from_secs(4 * 3600));
            }
        }
    });
}

// ---------------------------------------------------------------- searching by name

#[derive(Serialize)]
pub struct ArcHit {
    /// <archive>|<path inside>
    pub path: String,
    pub name: String,
    pub archive: String,
    /// the folders inside the archive, if any ("Reports/2024")
    pub inside: String,
    pub size: u64,
    pub mtime: u32,
    pub score: f32,
}

/// Files inside archives whose name (or folders inside the archive, or the archive's own name) has
/// every word: the name counts most, as in the file search.
#[tauri::command]
pub async fn archive_search(q: String, limit: usize, app: AppHandle) -> Vec<ArcHit> {
    let Some(ix) = app.state::<Archives>().get() else { return Vec::new() };
    tauri::async_runtime::spawn_blocking(move || search(&ix, &q, limit)).await.unwrap_or_default()
}

fn search(ix: &ArcIndex, q: &str, limit: usize) -> Vec<ArcHit> {
    search_with(ix, q, limit, |rows| {
        let Ok(db) = connect() else { return std::collections::HashMap::new() };
        let mut out = std::collections::HashMap::new();
        if let Ok(mut st) = db.prepare_cached("select inner from member where rowid = ?1") {
            for r in rows {
                if let Ok(s) = st.query_row([r], |x| x.get::<_, String>(0)) {
                    out.insert(*r, s);
                }
            }
        }
        out
    })
}

/// the search itself; `names` gives the original path inside for database rows
fn search_with(ix: &ArcIndex, q: &str, limit: usize, names: impl Fn(&[i64]) -> std::collections::HashMap<i64, String>) -> Vec<ArcHit> {
    let qn = crate::index::normalize(q);
    let words: Vec<&str> = qn.split_whitespace().collect();
    if words.is_empty() || ix.norm_end.is_empty() {
        return Vec::new();
    }
    let spaced: Vec<String> = words.iter().map(|w| format!(" {w}")).collect();
    let mut found: Vec<(usize, f32)> = (0..ix.norm_end.len())
        .into_par_iter()
        .filter_map(|i| {
            let full = ix.norm_of(i);
            let name = full.rsplit('/').next().unwrap_or(full);
            let mut s = 0f32;
            for (w, sw) in words.iter().zip(&spaced) {
                if name.starts_with(w) || name.contains(sw.as_str()) {
                    s += 5.0;
                } else if name.contains(w) {
                    s += 4.0;
                } else if full.contains(w) || ix.arc_norm[ix.m_arc[i] as usize].contains(w) {
                    s += 1.0;
                } else {
                    return None;
                }
            }
            if name == qn || name.rsplit_once('.').is_some_and(|(n, _)| n == qn) {
                s += 4.0;
            }
            if s >= 4.0 && KEPT.contains(&ext_of(name).as_str()) {
                s += 1.0; // a document, a photo, a video: what people keep archives of
            }
            (s >= 4.0).then_some((i, s)) // the name itself has to match something
        })
        .collect();
    found.sort_by(|a, b| b.1.total_cmp(&a.1).then(ix.m_mtime[b.0].cmp(&ix.m_mtime[a.0])));
    found.truncate(limit.clamp(1, 200));
    let names = names(&found.iter().map(|(i, _)| ix.m_row[*i]).collect::<Vec<_>>());
    found
        .into_iter()
        .filter_map(|(i, score)| {
            let inner = names.get(&ix.m_row[i])?;
            let archive = &ix.arcs[ix.m_arc[i] as usize];
            let (inside, name) = inner.rsplit_once('/').map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or((String::new(), inner.clone()));
            Some(ArcHit { path: format!("{archive}|{inner}"), name, archive: archive.clone(), inside, size: ix.m_size[i], mtime: ix.m_mtime[i], score })
        })
        .collect()
}

// ---------------------------------------------------------------- taking one file out

/// `<archive>|<inside>` -> (archive, inside); None for an ordinary path
pub fn split(path: &str) -> Option<(&str, &str)> {
    path.split_once('|')
}
/// the archive (or the file itself) exists
pub fn exists(path: &str) -> bool {
    Path::new(split(path).map_or(path, |(a, _)| a)).exists()
}
/// the name to show: the file's own name, inside an archive too
pub fn display_name(path: &str) -> &str {
    let inner = split(path).map_or(path, |(_, i)| i);
    inner.rsplit(['/', '\\']).next().unwrap_or(inner)
}

fn temp_root() -> PathBuf {
    std::env::temp_dir().join("Orbis").join("inside")
}
/// leftovers from earlier days
fn clean_temp() {
    let Ok(rd) = std::fs::read_dir(temp_root()) else { return };
    for e in rd.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > Duration::from_secs(86400));
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// A real file for any path: an ordinary path as it is; a file inside an archive taken out into a
/// temporary folder (once - the copy is reused).
pub fn resolve(path: &str) -> Result<PathBuf, String> {
    let Some((archive, inner)) = split(path) else { return Ok(PathBuf::from(path)) };
    if !Path::new(archive).exists() {
        return Err("The archive is not there any more.".into());
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325; // FNV-1a: one folder per archive file
    for b in path.bytes() {
        h = (h ^ b as u64).wrapping_mul(0x100_0000_01b3);
    }
    let dir = temp_root().join(format!("{h:016x}"));
    // the archive chooses the name: "C:x", "..", odd characters can't take the copy out of its folder
    let leaf: String = display_name(path).chars().map(|c| if c == ':' || c == '\\' || c == '/' || c.is_control() || "<>\"|?*".contains(c) { '_' } else { c }).collect();
    let leaf = leaf.trim_end_matches(['.', ' ']).to_string();
    let leaf = if leaf.trim_start_matches(['.', ' ']).is_empty() { "file".to_string() } else { leaf };
    // nor a name Windows takes for a device (CON, NUL, COM1, LPT1, "nul.pdf" on Windows 10)
    let stem = leaf.split('.').next().unwrap_or("").trim_end_matches(' ').to_uppercase();
    let device = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.chars().count() == 4 && stem.chars().nth(3).is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c)));
    let leaf = if device { format!("_{leaf}") } else { leaf };
    let file = dir.join(&leaf);
    if file.parent() != Some(dir.as_path()) {
        return Err("This file's name inside the archive can't be used.".into());
    }
    if file.metadata().is_ok_and(|m| m.len() > 0) {
        return Ok(file);
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let bytes = match seven_zip() {
        // -spd: the name is a name, not a pattern; -so: to stdout
        Some(z) => run(Command::new(z).args(["e", "-so", "-spd", "-p-"]).arg(archive).arg(inner.replace('/', "\\"))),
        None => run(Command::new("tar.exe").arg("-xOf").arg(archive).arg(inner)),
    }
    .filter(|b| !b.is_empty())
    .ok_or("Could not take this file out of the archive (it may need a password).")?;
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(file)
}

/// The real file behind a path, for the page to show (an image, a PDF, a video inside an archive).
#[tauri::command]
pub async fn inside_path(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || resolve(&path).map(|p| p.display().to_string())).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct ArcStatus {
    archives: usize,
    files: usize,
    running: bool,
    seven_zip: bool,
}
#[tauri::command]
pub fn archive_status(app: AppHandle) -> ArcStatus {
    let st = app.state::<Archives>();
    let (archives, files) = st.get().map(|i| i.counts()).unwrap_or((0, 0));
    ArcStatus { archives, files, running: st.running.load(Ordering::SeqCst), seven_zip: seven_zip().is_some() }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names_and_dates() {
        assert!(is_archive("Backup.ZIP") && is_archive("x.tar.gz") && is_archive("a.7z") && !is_archive("report.docx") && !is_archive("disc.iso"));
        assert_eq!(ymdhms("2000-01-01 00:00:00.0000000"), 946_684_800);
        assert_eq!(ymdhms("1975-05-05 00:00:00"), 0, "before archives existed: no date");
        assert_eq!(ymdhms("2025-12-30 10:18:13.0000000"), 1_767_089_893);
        assert_eq!(split(r"D:\a\b.zip|Reports/Q3.pdf"), Some((r"D:\a\b.zip", "Reports/Q3.pdf")));
        assert_eq!(display_name(r"D:\a\b.zip|Reports/Q3.pdf"), "Q3.pdf");
        assert_eq!(display_name(r"D:\a\b.pdf"), "b.pdf");
        let mut ix = ArcIndex::default();
        let k = ix.add_archive(r"D:\Backups\2024 office.zip".into(), 10);
        let inner = ["Reports/Q3 budget.pdf", "photos/beach.jpg"];
        for (r, n) in inner.iter().enumerate() {
            ix.push(k, r as i64, n, 100, 10);
        }
        let search = |ix: &ArcIndex, q: &str, l: usize| search_with(ix, q, l, |rows| rows.iter().map(|r| (*r, inner[*r as usize].to_string())).collect());
        let h = search(&ix, "budget", 10);
        assert_eq!(h.len(), 1);
        assert_eq!((h[0].name.as_str(), h[0].inside.as_str()), ("Q3 budget.pdf", "Reports"));
        assert_eq!(search(&ix, "office budget", 10).len(), 1, "the archive's name counts as a place");
        assert!(search(&ix, "office", 10).is_empty(), "only the archive's name matching is not enough");
        let entry = |n: &str| Entry { inner: n.into(), size: 1, mtime: 0 };
        assert!(is_software(&(0..50).map(|i| entry(&format!("x/{i}.dll"))).collect::<Vec<_>>()), "program parts");
        assert!(!is_software(&(0..50).map(|i| entry(&format!("Photos/{i}.jpg"))).collect::<Vec<_>>()), "your photos");
        assert!(is_software(&(0..12_000).map(|i| entry(&format!("drv/{i}.gpd"))).collect::<Vec<_>>()), "a huge pack of odd parts");
        let mut repo: Vec<Entry> = (0..40).map(|i| entry(&format!("app-main/src/icons/{i}.png"))).collect();
        repo.extend((0..20).map(|i| entry(&format!("app-main/src/{i}.java"))));
        repo.push(entry("app-main/pom.xml"));
        assert!(is_software(&repo), "a zipped code project");
        let mut docs: Vec<Entry> = (0..40).map(|i| entry(&format!("Scans/{i}.pdf"))).collect();
        docs.push(entry("Scans/notes.txt"));
        assert!(!is_software(&docs), "a folder of scans with a note");
    }
}
