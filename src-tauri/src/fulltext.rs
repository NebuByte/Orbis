//! Exact text inside documents: a serial number, an invoice number, a part code. Search by meaning
//! can't find these (a number has no meaning to match), and names don't contain them. So Orbis also
//! keeps the text of your documents in an SQLite full-text index (FTS5): every PDF page, every Excel
//! cell (numbers too), Word, PowerPoint and plain text, wherever they are on the map.
//! - Reading is done by orbis_text.py (next to the search engine), at idle priority, once a day for
//!   new and changed documents (and on "Re-read documents"). The list comes from the file index, so
//!   the places left out of the map are left out here too.
//! - Searching is done here, straight from the index file, in milliseconds.

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const SCRIPT: &str = include_str!("../../semantic/orbis_text.py");
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
/// the kinds of documents read (not web pages: saved pages and offline help are most of the .html on a PC)
pub const DOC_EXT: &[&str] = &["pdf", "docx", "doc", "xlsx", "xlsm", "xls", "pptx", "ppt", "txt", "md", "csv", "rtf", "msg"];
const REFRESH_SECS: i64 = 20 * 3600;

fn data() -> PathBuf {
    crate::data_dir().join("semantic")
}
fn db_path() -> PathBuf {
    data().join("text.db")
}
fn script() -> PathBuf {
    let p = crate::sem::engine_dir().join("orbis_text.py");
    if std::fs::read_to_string(&p).map(|t| t != SCRIPT).unwrap_or(true) && crate::sem::engine_dir().exists() {
        let _ = std::fs::write(&p, SCRIPT);
    }
    p
}

#[derive(Default)]
pub struct FullText {
    running: AtomicBool,
}

#[derive(Serialize, serde::Deserialize, Default, Clone)]
pub struct TextStatus {
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub done: u64,
    #[serde(default)]
    pub of: u64,
    #[serde(default)]
    pub files: u64,
    #[serde(default)]
    pub built: i64,
    #[serde(default)]
    pub ts: i64,
    /// the engine is installed (the reader needs its Python)
    #[serde(default)]
    pub available: bool,
}
fn status_file() -> TextStatus {
    std::fs::read_to_string(data().join("text.status.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}
#[tauri::command]
pub fn text_status(app: AppHandle) -> TextStatus {
    let mut s = status_file();
    s.available = crate::sem::Sem::available();
    s.running = app.state::<FullText>().running.load(Ordering::SeqCst);
    s
}

/// Read new and changed documents (all of them the first time), in the background, at idle priority.
/// force: even if the last run was less than a day ago.
pub fn refresh(app: &AppHandle, force: bool) {
    let s = crate::settings_of(app);
    if !s.fulltext || !crate::sem::Sem::available() {
        return;
    }
    let st = status_file();
    if !force && st.built > 0 && crate::now() - st.built < REFRESH_SECS {
        return;
    }
    let ft = app.state::<FullText>();
    if ft.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            // the documents on the map, from the index (built or loaded by now)
            let list = {
                let shared = app.state::<crate::Shared>();
                let ix = shared.idx.read().unwrap().clone().ok_or("no index yet")?;
                let mut out = String::new();
                for i in 0..ix.len() {
                    if ix.kind[i] != crate::index::K_FILE || ix.is_noise(i) {
                        continue;
                    }
                    let name = ix.name(i);
                    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
                    if !DOC_EXT.contains(&ext.as_str()) || name.starts_with("~$") {
                        continue;
                    }
                    let path = ix.path(i as u32);
                    if path.contains('\t') || path.contains('\n') {
                        continue;
                    }
                    out.push_str(&format!("{}\t{}\t{}\n", ix.mtime[i], ix.size[i], path));
                }
                // and the documents inside archives (<archive>|<path inside>): the reader takes each one out
                for (p, m, s) in crate::archives::documents(DOC_EXT, 60 * 1024 * 1024) {
                    if !p.contains('\t') && !p.contains('\n') {
                        out.push_str(&format!("{m}\t{s}\t{p}\n"));
                    }
                }
                out
            };
            std::fs::create_dir_all(data()).map_err(|e| e.to_string())?;
            let lf = data().join("text.list");
            std::fs::write(&lf, list).map_err(|e| e.to_string())?;
            let mut child = Command::new(crate::sem::python())
                .arg("-u")
                .arg(script())
                .arg("index")
                .arg(&lf)
                .env("ORBIS_7Z", crate::archives::seven_zip().unwrap_or_default())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW | IDLE_PRIORITY_CLASS)
                .spawn()
                .map_err(|e| e.to_string())?;
            let _ = child.wait();
            Ok(())
        })();
        if let Err(e) = r {
            eprintln!("exact text: {e}");
        }
        app.state::<FullText>().running.store(false, Ordering::SeqCst);
    });
}

/// After start: once the index is there, read what's new; then look again every few hours.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(90));
        if app.state::<crate::Shared>().idx.read().unwrap().is_some() {
            refresh(&app, false);
            std::thread::sleep(Duration::from_secs(4 * 3600));
        }
    });
}

#[derive(Serialize)]
pub struct TextHit {
    pub path: String,
    pub name: String,
    pub mtime: u32,
    pub size: u64,
    /// the words around the match; the match itself between \u{1} and \u{2}
    pub snip: String,
}
#[derive(Serialize)]
pub struct TextOut {
    pub total: usize,
    pub ms: f32,
    pub hits: Vec<TextHit>,
}

/// What the person typed, as an FTS5 query: every word must be there; a code with dashes, dots or
/// slashes (MAX-715D, 4.2.1) as one phrase; "quoted words" as a phrase.
fn fts_query(q: &str) -> Option<String> {
    let mut parts = Vec::new();
    let mut rest = q.to_string();
    while let Some(a) = rest.find('"') {
        let Some(b) = rest[a + 1..].find('"').map(|b| a + 1 + b) else { break };
        let phrase: Vec<String> = rest[a + 1..b].split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect();
        if !phrase.is_empty() {
            parts.push(format!("\"{}\"", phrase.join(" ")));
        }
        rest.replace_range(a..=b, " ");
    }
    for w in rest.split_whitespace() {
        let bits: Vec<&str> = w.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
        if !bits.is_empty() {
            parts.push(format!("\"{}\"", bits.join(" ")));
        }
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// Documents that contain these exact words or numbers, best first.
#[tauri::command]
pub async fn exact_search(q: String, limit: usize) -> Result<TextOut, String> {
    tauri::async_runtime::spawn_blocking(move || exact(&q, limit)).await.map_err(|e| e.to_string())?
}

/// The same, for Orbis itself (from a thread that may wait).
pub(crate) fn exact(q: &str, limit: usize) -> Result<TextOut, String> {
    let t = Instant::now();
    let Some(fq) = fts_query(q) else { return Ok(TextOut { total: 0, ms: 0.0, hits: Vec::new() }) };
    if !db_path().exists() {
        return Ok(TextOut { total: 0, ms: 0.0, hits: Vec::new() });
    }
    let db = Connection::open_with_flags(db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    let _ = db.busy_timeout(Duration::from_millis(800));
    let total: usize = db
        .query_row("select count(*) from (select 1 from docs where docs match ?1 limit 5000)", [&fq], |r| r.get::<_, i64>(0))
        .map(|n| n as usize)
        .unwrap_or(0);
    let mut st = db
        .prepare("select f.path, f.mtime, f.size, snippet(docs, 0, char(1), char(2), '…', 16) from docs join files f on f.id = docs.rowid where docs match ?1 order by rank limit ?2")
        .map_err(|e| e.to_string())?;
    let hits = st
        .query_map(rusqlite::params![fq, limit.clamp(1, 200) as i64], |r| {
            let path: String = r.get(0)?;
            Ok(TextHit {
                name: crate::archives::display_name(&path).to_string(),
                mtime: r.get::<_, i64>(1)? as u32,
                size: r.get::<_, i64>(2)? as u64,
                snip: r.get::<_, String>(3)?.split_whitespace().collect::<Vec<_>>().join(" "),
                path,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter(|h| crate::archives::exists(&h.path))
        .collect();
    Ok(TextOut { total, ms: t.elapsed().as_secs_f32() * 1000.0, hits })
}

#[cfg(test)]
mod tests {
    #[test]
    fn queries() {
        assert_eq!(super::fts_query("1071835").as_deref(), Some("\"1071835\""));
        assert_eq!(super::fts_query("MAX-715D exfo").as_deref(), Some("\"MAX 715D\" \"exfo\""));
        assert_eq!(super::fts_query("\"service agreement\" 2025").as_deref(), Some("\"service agreement\" \"2025\""));
        assert_eq!(super::fts_query("  -- ").as_deref(), None);
    }
}
