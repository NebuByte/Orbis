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
