//! Faces in your photos: who is in them, so "photos of me", "Ahmed" or "me and Sara" finds them.
//! - Finding and telling faces apart is done by orbis_faces.py (next to the search engine) with OpenCV's
//!   YuNet and SFace models, in the background at idle priority, for new and changed photos only.
//! - Faces of the same person are grouped; you give a group its name in the People panel (or "That's
//!   me"), and that person's new photos join them by themselves.
//! - A person is who the faces are, not the name: two people can be called Sam. A name already in use
//!   asks whether it is the same person; searching a first name finds everyone with it, each on their own.
//!   A person can have other names too (Samuel, سام, Abu Sami): any of them finds them.
//! - Everything stays on this PC: %LOCALAPPDATA%\Orbis\faces (faces.db and a small picture per face).
//!   Off until you turn it on.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const SCRIPT: &str = include_str!("../../semantic/orbis_faces.py");
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
/// photo kinds looked at (HEIC needs a decoder Windows does not lend to Python)
const PHOTO_EXT: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp"];
/// smaller files are icons, stickers and thumbnails
const MIN_BYTES: u64 = 40 * 1024;
const REFRESH_SECS: i64 = 20 * 3600;

fn data() -> PathBuf {
    crate::data_dir().join("faces")
}
fn db_path() -> PathBuf {
    data().join("faces.db")
}
fn script() -> PathBuf {
    let p = crate::sem::engine_dir().join("orbis_faces.py");
    if std::fs::read_to_string(&p).map(|t| t != SCRIPT).unwrap_or(true) && crate::sem::engine_dir().exists() {
        let _ = std::fs::write(&p, SCRIPT);
    }
    p
}
/// the engine, OpenCV's two face models next to it (orbis_faces.py setup puts them there)
pub fn available() -> bool {
    let m = crate::sem::engine_dir().join("faces");
    crate::sem::Sem::available() && m.join("face_detection_yunet_2023mar.onnx").exists() && m.join("face_recognition_sface_2021dec.onnx").exists()
}
fn connect() -> rusqlite::Result<Connection> {
    let db = Connection::open(db_path())?;
    db.busy_timeout(Duration::from_secs(30))?; // the scan saves after every photo; a moment's wait at most
    // the first version kept names unique; two people can share one
    let sql: Option<String> = db.query_row("select sql from sqlite_master where name = 'people'", [], |r| r.get(0)).optional()?;
    if sql.as_deref().is_some_and(|s| s.to_lowercase().contains("unique")) {
        db.execute_batch(
            "begin; create table people2(id integer primary key, name text, me integer default 0);
             insert into people2 select id, name, me from people; drop table people; alter table people2 rename to people; commit;",
        )?;
    }
    // other names came later
    let has_aliases = db.prepare("select aliases from people limit 0").is_ok();
    if sql.is_some() && !has_aliases {
        db.execute_batch("alter table people add column aliases text default ''")?;
    }
    Ok(db)
}

#[derive(Default)]
pub struct Faces {
    running: AtomicBool,
    installing: AtomicBool,
}

#[derive(Serialize, serde::Deserialize, Default, Clone)]
pub struct FaceStatus {
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub done: u64,
    #[serde(default)]
    pub of: u64,
    #[serde(default)]
    pub photos: u64,
    #[serde(default)]
    pub faces: u64,
    #[serde(default)]
    pub people: u64,
    #[serde(default)]
    pub built: i64,
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub installing: bool,
}
fn status_file() -> FaceStatus {
    std::fs::read_to_string(data().join("status.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}
#[tauri::command]
pub fn face_status(app: AppHandle) -> FaceStatus {
    let f = app.state::<Faces>();
    let mut s = status_file();
    s.available = available();
    s.installing = f.installing.load(Ordering::SeqCst);
    s.running = f.running.load(Ordering::SeqCst);
    s
}

/// Install what faces need (OpenCV and its two models, ~40 MB), with progress ("faces-progress"),
/// then look at the photos.
#[tauri::command]
pub fn face_setup(app: AppHandle) -> Result<(), String> {
    if !crate::sem::Sem::available() {
        return Err("Install search by meaning first: faces use the same engine.".into());
    }
    let f = app.state::<Faces>();
    if f.installing.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            let mut child = Command::new(crate::sem::python())
                .arg("-u")
                .arg(script())
                .arg("setup")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| e.to_string())?;
            let out = BufReader::new(child.stdout.take().ok_or("no output")?);
            for line in out.lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("STEP ") {
                    let (pct, msg) = rest.split_once(' ').unwrap_or((rest, ""));
                    let _ = app.emit("faces-progress", serde_json::json!({ "pct": pct.parse::<u32>().unwrap_or(0), "msg": msg }));
                } else if let Some(e) = line.strip_prefix("ERROR ") {
                    return Err(e.to_string());
                }
            }
            let _ = child.wait();
            available().then_some(()).ok_or_else(|| "The face models did not arrive (no internet?).".to_string())
        })();
        app.state::<Faces>().installing.store(false, Ordering::SeqCst);
        match r {
            Ok(()) => {
                let _ = app.emit("faces-progress", serde_json::json!({ "pct": 100, "msg": "Ready" }));
                refresh(&app, true);
            }
            Err(e) => {
                let _ = app.emit("faces-progress", serde_json::json!({ "pct": 0, "msg": e, "error": true }));
            }
        }
    });
    Ok(())
}

/// The photos in your folders (the same ones search by meaning reads, and Pictures), new and changed
/// ones looked at in the background. force: even if the last look was less than a day ago.
pub fn refresh(app: &AppHandle, force: bool) {
    let s = crate::settings_of(app);
    if !s.faces || !available() {
        return;
    }
    let st = status_file();
    if !force && st.built > 0 && crate::now() - st.built < REFRESH_SECS {
        return;
    }
    let f = app.state::<Faces>();
    if f.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            let mut roots: Vec<String> = crate::doc_roots(&s).into_iter().map(|r| r.to_lowercase().trim_end_matches('\\').to_string() + "\\").collect();
            if let Some(p) = dirs::picture_dir() {
                roots.push(p.display().to_string().to_lowercase() + "\\");
            }
            let list = {
                let shared = app.state::<crate::Shared>();
                let ix = shared.idx.read().unwrap().clone().ok_or("no index yet")?;
                let mut out = String::new();
                for i in 0..ix.len() {
                    if ix.kind[i] != crate::index::K_FILE || ix.size[i] < MIN_BYTES || ix.is_noise(i) {
                        continue;
                    }
                    let name = ix.name(i);
                    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
                    if !PHOTO_EXT.contains(&ext.as_str()) {
                        continue;
                    }
                    let path = ix.path(i as u32);
                    let low = path.to_lowercase();
                    if !roots.iter().any(|r| low.starts_with(r)) || path.contains('\t') || path.contains('\n') {
                        continue;
                    }
                    out.push_str(&format!("{}\t{}\t{}\n", ix.mtime[i], ix.size[i], path));
                }
                out
            };
            std::fs::create_dir_all(data()).map_err(|e| e.to_string())?;
            let lf = data().join("photos.list");
            std::fs::write(&lf, list).map_err(|e| e.to_string())?;
            let mut child = Command::new(crate::sem::python())
                .arg("-u")
                .arg(script())
                .arg("scan")
                .arg(&lf)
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
            eprintln!("faces: {e}");
        }
        app.state::<Faces>().running.store(false, Ordering::SeqCst);
        let _ = app.emit("faces-changed", ());
    });
}

/// After start: the small copies of photos looked at before they were kept (once; quick when none are
/// missing), then, once the file index is there, look at what is new; then look again every few hours.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        if crate::settings_of(&app).faces && available() && db_path().exists() {
            let _ = Command::new(crate::sem::python()).arg("-u").arg(script()).arg("thumbs").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW | IDLE_PRIORITY_CLASS).status();
        }
        loop {
            std::thread::sleep(Duration::from_secs(90));
            if app.state::<crate::Shared>().idx.read().unwrap().is_some() {
                refresh(&app, false);
                std::thread::sleep(Duration::from_secs(4 * 3600));
            }
        }
    });
}

// ---------------------------------------------------------------- the People panel

#[derive(Serialize)]
pub struct Person {
    id: i64,
    name: String,
    me: bool,
    photos: i64,
    /// small pictures of this person's faces (paths)
    faces: Vec<String>,
    /// their other names (Samuel, سام, Abu Sami)
    aliases: Vec<String>,
}
fn alias_list(s: &str) -> Vec<String> {
    s.split([',', '،', ';', '\n']).map(|a| a.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|a| !a.is_empty()).collect()
}
#[derive(Serialize)]
pub struct Group {
    id: i64,
    photos: i64,
    /// photos this face shares with you (the person marked as you): the people you are most likely to name
    with_me: i64,
    /// [face id, picture path]
    faces: Vec<(i64, String)>,
}
#[derive(Serialize)]
pub struct People {
    people: Vec<Person>,
    groups: Vec<Group>,
}
fn thumb(face: i64) -> String {
    data().join("thumbs").join(format!("{face}.jpg")).display().to_string()
}

/// The people you named, and the groups of faces still waiting for a name: the ones in photos with
/// you first, then the most photographed.
#[tauri::command]
pub async fn face_people() -> Result<People, String> {
    tauri::async_runtime::spawn_blocking(|| {
        if !db_path().exists() {
            return Ok(People { people: Vec::new(), groups: Vec::new() });
        }
        let db = connect().map_err(|e| e.to_string())?;
        let faces_of = |sql: &str, id: i64, n: usize| -> Vec<i64> {
            db.prepare_cached(sql).and_then(|mut s| s.query_map([id], |r| r.get::<_, i64>(0)).map(|r| r.flatten().take(n).collect())).unwrap_or_default()
        };
        let mut people = Vec::new();
        let mut st = db
            .prepare("select p.id, p.name, p.me, (select count(distinct f.photo) from faces f join grps g on g.id = f.grp where g.person = p.id), coalesce(p.aliases, '') from people p order by p.me desc, 4 desc")
            .map_err(|e| e.to_string())?;
        let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?))).map_err(|e| e.to_string())?;
        for (id, name, me, photos, aliases) in rows.flatten() {
            let faces = faces_of("select f.id from faces f join grps g on g.id = f.grp where g.person = ?1 order by f.score desc limit 6", id, 6).into_iter().map(thumb).collect();
            people.push(Person { id, name, me: me != 0, photos, faces, aliases: alias_list(&aliases) });
        }
        let mut groups = Vec::new();
        let mut st = db
            .prepare(
                "select g.id, count(distinct f.photo) n,
                        (select count(distinct f2.photo) from faces f2 where f2.grp = g.id and f2.photo in
                            (select m.photo from faces m join grps mg on mg.id = m.grp join people p on p.id = mg.person where p.me = 1)) w
                 from grps g join faces f on f.grp = g.id where g.person is null and g.hidden = 0
                 group by g.id having n >= 2 or w >= 1 order by w desc, n desc limit 80",
            )
            .map_err(|e| e.to_string())?;
        for (id, photos, with_me) in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))).map_err(|e| e.to_string())?.flatten() {
            let faces = faces_of("select id from faces where grp = ?1 order by score desc limit 6", id, 6).into_iter().map(|f| (f, thumb(f))).collect();
            groups.push(Group { id, photos, with_me, faces });
        }
        Ok(People { people, groups })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Look again at which unnamed groups are plainly someone already named (after a name was given).
fn regroup(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let _ = Command::new(crate::sem::python()).arg("-u").arg(script()).arg("group").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW).status();
        let _ = app.emit("faces-changed", ());
    });
}

#[derive(Serialize)]
pub struct Someone {
    id: i64,
    name: String,
    photos: i64,
    faces: Vec<String>,
}
/// What naming did: done, or (the name is already someone's) the people it could be, to choose from.
#[derive(Serialize)]
pub struct Naming {
    done: bool,
    choose: Vec<Someone>,
}
fn someone(db: &Connection, id: i64, name: String) -> Someone {
    let photos = db.query_row("select count(distinct f.photo) from faces f join grps g on g.id = f.grp where g.person = ?1", [id], |r| r.get(0)).unwrap_or(0);
    let faces = db
        .prepare("select f.id from faces f join grps g on g.id = f.grp where g.person = ?1 order by f.score desc limit 3")
        .and_then(|mut s| s.query_map([id], |r| r.get::<_, i64>(0)).map(|r| r.flatten().map(thumb).collect()))
        .unwrap_or_default();
    Someone { id, name, photos, faces }
}

/// Give a group of faces a person:
/// - person: this one (the answer to "the same person?");
/// - me: you ("That's me"), joining you if you are named already;
/// - name: a new person by that name - unless someone has it already and `fresh` is not set: then the
///   answer lists them, to ask whether it is one of them;
/// - neither: the group waits for a name again.
#[tauri::command]
pub fn name_group(group: i64, name: String, me: bool, person: Option<i64>, fresh: bool, app: AppHandle) -> Result<Naming, String> {
    let db = connect().map_err(|e| e.to_string())?;
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let pid = if let Some(p) = person {
        Some(p)
    } else if me {
        match db.query_row("select id from people where me = 1", [], |r| r.get::<_, i64>(0)).optional().map_err(|e| e.to_string())? {
            Some(p) => Some(p),
            None => {
                db.execute("insert into people(name, me) values(?1, 1)", [if name.is_empty() { "Me" } else { &name }]).map_err(|e| e.to_string())?;
                Some(db.last_insert_rowid())
            }
        }
    } else if name.is_empty() {
        None
    } else {
        // someone called this already - by their name or one of their other names
        let low = name.to_lowercase();
        let same: Vec<(i64, String)> = db
            .prepare("select id, name, coalesce(aliases, '') from people")
            .and_then(|mut s| s.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))).map(|r| r.flatten().collect::<Vec<_>>()))
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter(|(_, n, a)| n.to_lowercase() == low || alias_list(a).iter().any(|x| x.to_lowercase() == low))
            .map(|(id, n, _)| (id, n))
            .collect();
        if !same.is_empty() && !fresh {
            return Ok(Naming { done: false, choose: same.into_iter().map(|(id, n)| someone(&db, id, n)).collect() });
        }
        db.execute("insert into people(name, me) values(?1, 0)", [&name]).map_err(|e| e.to_string())?;
        Some(db.last_insert_rowid())
    };
    db.execute("update grps set person = ?1 where id = ?2", params![pid, group]).map_err(|e| e.to_string())?;
    regroup(&app);
    Ok(Naming { done: true, choose: Vec::new() })
}

/// A person's other names ("Samuel, سام, Abu Sami"): any of them finds them.
#[tauri::command]
pub fn set_aliases(person: i64, aliases: String) -> Result<Vec<String>, String> {
    let db = connect().map_err(|e| e.to_string())?;
    let name: String = db.query_row("select name from people where id = ?1", [person], |r| r.get(0)).map_err(|e| e.to_string())?;
    let mut list: Vec<String> = Vec::new();
    for a in alias_list(&aliases) {
        if a.to_lowercase() != name.to_lowercase() && !list.iter().any(|x| x.to_lowercase() == a.to_lowercase()) {
            list.push(a);
        }
    }
    db.execute("update people set aliases = ?1 where id = ?2", params![list.join(", "), person]).map_err(|e| e.to_string())?;
    Ok(list)
}

/// A group that is not a person to name (a poster, a statue, strangers): out of the panel.
#[tauri::command]
pub fn hide_group(group: i64) -> Result<(), String> {
    connect().and_then(|db| db.execute("update grps set hidden = 1 where id = ?1", [group])).map(|_| ()).map_err(|e| e.to_string())
}

/// One face that is not this person: it goes back to being on its own.
#[tauri::command]
pub fn not_this_face(face: i64) -> Result<(), String> {
    let db = connect().map_err(|e| e.to_string())?;
    db.execute("insert into grps(person, hidden) values(null, 0)", []).map_err(|e| e.to_string())?;
    let g = db.last_insert_rowid();
    db.execute("update faces set grp = ?1 where id = ?2", params![g, face]).map_err(|e| e.to_string())?;
    Ok(())
}

/// Rename a person ("" forgets them: their groups wait for a name again).
#[tauri::command]
pub fn rename_person(person: i64, name: String) -> Result<(), String> {
    let db = connect().map_err(|e| e.to_string())?;
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        db.execute("update grps set person = null where person = ?1", [person]).map_err(|e| e.to_string())?;
        db.execute("delete from people where id = ?1", [person]).map_err(|e| e.to_string())?;
    } else {
        db.execute("update people set name = ?1 where id = ?2", params![name, person]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------- searching

#[derive(Serialize)]
pub struct Photo {
    path: String,
    mtime: u32,
    size: u64,
    w: u32,
    h: u32,
    /// its small copy for the results ("" until the scan has made one: the original is shown then)
    thumb: String,
}

/// The people Orbis knows (to tell "Ahmed" the person from a word in a file name): id, name, is you, a small
/// picture of their face (two can share a name; the face tells them apart), and their other names.
#[tauri::command]
pub fn face_names() -> Vec<(i64, String, bool, String, Vec<String>)> {
    let Ok(db) = connect() else { return Vec::new() };
    let Ok(mut st) = db.prepare(
        "select p.id, p.name, p.me, (select f.id from faces f join grps g on g.id = f.grp where g.person = p.id order by f.score desc limit 1), coalesce(p.aliases, '') from people p",
    ) else {
        return Vec::new();
    };
    st.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? != 0, r.get::<_, Option<i64>>(3)?.map(thumb).unwrap_or_default(), alias_list(&r.get::<_, String>(4)?)))
    })
    .map(|r| r.flatten().collect())
    .unwrap_or_default()
}

/// Photos with all of these people in them, newest first.
#[tauri::command]
pub async fn photos_of(people: Vec<i64>, limit: usize) -> Result<Vec<Photo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = connect().map_err(|e| e.to_string())?;
        let mut ids = people;
        ids.sort_unstable();
        ids.dedup();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let list = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let sql = format!(
            "select p.path, p.mtime, p.size, p.w, p.h, p.id from photos p join faces f on f.photo = p.id join grps g on g.id = f.grp
             where g.person in ({list}) group by p.id having count(distinct g.person) = {} order by p.mtime desc limit ?1",
            ids.len()
        );
        let mut st = db.prepare(&sql).map_err(|e| e.to_string())?;
        let out = st
            .query_map([limit.clamp(1, 500) as i64], |r| {
                let small = data().join("thumbs").join(format!("p{}.jpg", r.get::<_, i64>(5)?));
                let thumb = if small.exists() { small.display().to_string() } else { String::new() };
                Ok(Photo { path: r.get(0)?, mtime: r.get::<_, i64>(1)? as u32, size: r.get::<_, i64>(2)? as u64, w: r.get::<_, i64>(3)? as u32, h: r.get::<_, i64>(4)? as u32, thumb })
            })
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|p| std::path::Path::new(&p.path).exists())
            .collect();
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}
