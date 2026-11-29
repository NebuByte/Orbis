//! What is playing now, by name: Windows' own media controls (the same "now playing" the lock screen and
//! the volume flyout show) - Spotify, a YouTube tab in Brave or Chrome, Media Player... Read on request,
//! for the music visualizer on the other screens.

use serde::Serialize;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSessionManager as Sessions, GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};

#[derive(Serialize, Default)]
pub struct NowPlaying {
    title: String,
    artist: String,
    /// the app playing it, readable ("Spotify", "Brave")
    app: String,
    playing: bool,
}

/// The track Windows says is playing now (empty when nothing has said so).
#[tauri::command]
pub async fn now_playing() -> NowPlaying {
    // Windows answers asynchronously and this waits for it: off the main thread
    tauri::async_runtime::spawn_blocking(|| read().unwrap_or_default()).await.unwrap_or_default()
}

fn read() -> windows::core::Result<NowPlaying> {
    let session = Sessions::RequestAsync()?.join()?.GetCurrentSession()?;
    let props = session.TryGetMediaPropertiesAsync()?.join()?;
    let playing = session.GetPlaybackInfo()?.PlaybackStatus()? == Status::Playing;
    Ok(NowPlaying {
        title: props.Title()?.to_string(),
        artist: props.Artist()?.to_string(),
        app: app_name(&session.SourceAppUserModelId()?.to_string()),
        playing,
    })
}

/// The setting "Music pictures from YouTube" (off until turned on: the song's title goes to youtube.com).
static WEB_ART: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn set_web_art(on: bool) {
    WEB_ART.store(on, std::sync::atomic::Ordering::SeqCst);
}

/// The playing track's picture (album art, a video's thumbnail) as a data URL, "" when it has none.
#[tauri::command]
pub async fn now_playing_art() -> String {
    tauri::async_runtime::spawn_blocking(|| art().unwrap_or_default()).await.unwrap_or_default()
}
fn art() -> windows::core::Result<String> {
    use base64::Engine;
    use windows::Storage::Streams::{DataReader, InputStreamOptions};
    let session = Sessions::RequestAsync()?.join()?.GetCurrentSession()?;
    let props = session.TryGetMediaPropertiesAsync()?.join()?;
    // a browser hands Windows a small copy of the picture (150 px wide): for a YouTube video or song, its own
    // full-size thumbnail instead, found by its title
    let source = session.SourceAppUserModelId()?.to_string().to_lowercase();
    if WEB_ART.load(std::sync::atomic::Ordering::SeqCst) && ["brave", "chrome", "msedge", "firefox", "opera", "vivaldi"].iter().any(|b| source.contains(b)) {
        let (title, artist) = (props.Title()?.to_string(), props.Artist()?.to_string());
        if let Some(big) = youtube_art(&title, &artist) {
            return Ok(big);
        }
    }
    let stream = props.Thumbnail()?.OpenReadAsync()?.join()?;
    let size = stream.Size()?.min(4 << 20) as u32;
    if size == 0 {
        return Ok(String::new());
    }
    let reader = DataReader::CreateDataReader(&stream)?;
    reader.SetInputStreamOptions(InputStreamOptions::None)?;
    reader.LoadAsync(size)?.join()?;
    let mut bytes = vec![0u8; size as usize];
    reader.ReadBytes(&mut bytes)?;
    let kind = stream.ContentType().map(|s| s.to_string()).unwrap_or_default();
    let kind = if kind.starts_with("image/") { kind } else { "image/png".into() };
    Ok(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}
/// The YouTube video with exactly this title (searched with its artist): its largest thumbnail, as a data URL.
/// Remembered per title, found or not, so each track is looked up once.
fn youtube_art(title: &str, artist: &str) -> Option<String> {
    use base64::Engine;
    use std::sync::Mutex;
    static SEEN: Mutex<Vec<(String, Option<String>)>> = Mutex::new(Vec::new());
    let key = format!("{title}\u{1}{artist}");
    if let Some((_, v)) = SEEN.lock().ok()?.iter().find(|(k, _)| *k == key) {
        return v.clone();
    }
    let found = (|| -> Option<String> {
        if title.trim().is_empty() {
            return None;
        }
        let mut b = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(8)).user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)").try_proxy_from_env(true);
        if let Ok(tls) = native_tls::TlsConnector::new() {
            b = b.tls_connector(std::sync::Arc::new(tls));
        }
        let agent = b.build();
        let q: String = format!("{title} {artist}").bytes().map(|c| if c.is_ascii_alphanumeric() { (c as char).to_string() } else { format!("%{c:02X}") }).collect();
        let page = agent.get(&format!("https://www.youtube.com/results?search_query={q}&hl=en")).call().ok()?.into_string().ok()?;
        let id = match_video(&page, title)?;
        for size in ["maxresdefault", "hq720", "sddefault", "hqdefault"] {   // the largest it has
            if let Ok(r) = agent.get(&format!("https://i.ytimg.com/vi/{id}/{size}.jpg")).call() {
                let mut bytes = Vec::new();
                if std::io::Read::read_to_end(&mut std::io::Read::take(r.into_reader(), 4 << 20), &mut bytes).is_ok() && bytes.len() > 2000 {
                    return Some(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)));
                }
            }
        }
        None
    })();
    if let Ok(mut s) = SEEN.lock() {
        if s.len() > 50 {
            s.remove(0);
        }
        s.push((key, found.clone()));
    }
    found
}
/// The first search result whose title is the track's (ignoring case and spacing): its video id.
fn match_video(page: &str, title: &str) -> Option<String> {
    let norm = |s: &str| s.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    let want = norm(title);
    let mut rest = page;
    while let Some(i) = rest.find("\"videoRenderer\":{\"videoId\":\"") {
        rest = &rest[i + 28..];
        let id: String = rest.chars().take_while(|c| *c != '"').collect();
        let near = &rest[..rest.len().min(4000)];
        if let Some(t) = near.find("\"title\":{\"runs\":[{\"text\":\"") {
            let raw = &near[t + 26..];
            let mut text = String::new();
            let mut esc = false;
            for c in raw.chars() {
                if esc {
                    text.push(c);
                    esc = false;
                } else if c == '\\' {
                    esc = true;
                } else if c == '"' {
                    break;
                } else {
                    text.push(c);
                }
            }
            if id.len() == 11 && norm(&text) == want {
                return Some(id);
            }
        }
    }
    None
}

/// Play/pause, next or previous for what is playing (the media keys, from a click).
#[tauri::command]
pub async fn media_key(key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> windows::core::Result<bool> {
        let s = Sessions::RequestAsync()?.join()?.GetCurrentSession()?;
        match key.as_str() {
            "next" => s.TrySkipNextAsync()?.join(),
            "prev" => s.TrySkipPreviousAsync()?.join(),
            _ => s.TryTogglePlayPauseAsync()?.join(),
        }
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.message().to_string())
    .and_then(|ok| if ok { Ok(()) } else { Err("The player didn't take it".into()) })
}

/// "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify" -> "Spotify", "brave.exe" -> "Brave"
fn app_name(id: &str) -> String {
    let s = id.rsplit('!').next().unwrap_or(id);
    let s = s.rsplit('\\').next().unwrap_or(s);
    let s = s.strip_suffix(".exe").or_else(|| s.strip_suffix(".EXE")).unwrap_or(s);
    let s = s.split('.').next_back().unwrap_or(s);
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::app_name;
    #[test]
    fn app_names() {
        assert_eq!(app_name("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"), "Spotify");
        assert_eq!(app_name("brave.exe"), "Brave");
        assert_eq!(app_name("Chrome"), "Chrome");
        assert_eq!(app_name("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic"), "ZuneMusic");
    }
}
