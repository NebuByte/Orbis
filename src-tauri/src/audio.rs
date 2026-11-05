//! What the PC is playing, for the music visualizer: on the other screens during the screen saver, and on the
//! other screen's Now playing card while something plays. It hears the sound card's own output (WASAPI
//! loopback): no microphone, and nothing is recorded or kept - the sound becomes 48 loudness bands about 30
//! times a second, and only while the screen saver shows or the card asks (it asks again every few seconds;
//! a card that stops asking - its window closed - lets the listening end by itself).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};

const BANDS: usize = 48;
const N: usize = 2048; // samples per look (about 45 ms at 44.1-48 kHz)
/// the listening that should run; anything else stops (a start or a stop moves it on)
static GEN: AtomicU64 = AtomicU64::new(0);
/// the screen saver is showing
static SAVER: AtomicBool = AtomicBool::new(false);
/// the Now playing card wants it until then (ms since 1970)
static CARD_UNTIL: AtomicU64 = AtomicU64::new(0);
/// the generation of the listening thread that is running (0: none). A thread that was told to stop may still
/// be on its way out: it no longer counts, so a new start never waits on it.
static LIVE: AtomicU64 = AtomicU64::new(0);
fn listening() -> bool {
    let live = LIVE.load(Ordering::SeqCst);
    live != 0 && live == GEN.load(Ordering::SeqCst)
}
fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
fn card_on() -> bool {
    CARD_UNTIL.load(Ordering::SeqCst) > now_ms()
}

#[derive(serde::Serialize, Clone)]
struct Frame {
    bands: Vec<u8>,
    level: f32,
}

/// Start listening (the screen saver began).
pub fn start(app: &AppHandle) {
    SAVER.store(true, Ordering::SeqCst);
    spawn(app);
}
fn spawn(app: &AppHandle) {
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    LIVE.store(gen, Ordering::SeqCst);
    std::thread::spawn(move || {
        if let Err(e) = listen(&app, gen) {
            eprintln!("music visualizer: {e}");
        }
        // only this thread's own mark is cleared (a newer one may already be listening)
        let _ = LIVE.compare_exchange(gen, 0, Ordering::SeqCst, Ordering::SeqCst);
        if GEN.load(Ordering::SeqCst) == gen {
            let _ = app.emit("audio", Frame { bands: vec![0; BANDS], level: 0.0 });
        }
    });
}

/// Stop listening (the screen saver ended) - unless the Now playing card still wants it.
pub fn stop() {
    SAVER.store(false, Ordering::SeqCst);
    if !card_on() {
        GEN.fetch_add(1, Ordering::SeqCst);
    }
}

/// The Now playing card: listen (something plays and the card is on screen; asked again every few seconds),
/// or stop.
#[tauri::command]
pub fn audio_card(on: bool, app: AppHandle) {
    if on {
        CARD_UNTIL.store(now_ms() + 9000, Ordering::SeqCst);
        // asked again every few seconds: a listener that ended (stopped, or the sound device changed) restarts
        if !listening() {
            spawn(&app);
        }
    } else {
        CARD_UNTIL.store(0, Ordering::SeqCst);
        if !SAVER.load(Ordering::SeqCst) {
            GEN.fetch_add(1, Ordering::SeqCst);
        }
    }
}

fn listen(app: &AppHandle, gen: u64) -> windows::core::Result<()> {
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let speakers = devices.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let client: IAudioClient = speakers.Activate(CLSCTX_ALL, None)?;
        let fmt = client.GetMixFormat()?;
        let (channels, bits, rate) = ((*fmt).nChannels.max(1) as usize, (*fmt).wBitsPerSample, (*fmt).nSamplesPerSec as f32);
        let r = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 2_000_000, 0, fmt, None);
        CoTaskMemFree(Some(fmt as *const _));
        r?;
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;

        let (mut ring, mut at) = (vec![0f32; N], 0usize);
        let (mut sent, mut heard) = (Instant::now(), Instant::now());
        while GEN.load(Ordering::SeqCst) == gen && (SAVER.load(Ordering::SeqCst) || card_on()) {
            std::thread::sleep(Duration::from_millis(10));
            loop {
                if capture.GetNextPacketSize()? == 0 {
                    break;
                }
                let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0u32, 0u32);
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null();
                for f in 0..frames as usize {
                    let mut s = 0f32;
                    if !silent {
                        for c in 0..channels {
                            let i = f * channels + c;
                            s += match bits {
                                32 => *(data as *const f32).add(i), // the shared mix is 32-bit float
                                16 => *(data as *const i16).add(i) as f32 / 32768.0,
                                _ => 0.0,
                            };
                        }
                        s /= channels as f32;
                    }
                    ring[at] = s;
                    at = (at + 1) % N;
                }
                capture.ReleaseBuffer(frames)?;
                heard = Instant::now();
            }
            // Windows sends nothing at all while nothing plays: that is silence, not the last sound held
            if heard.elapsed() > Duration::from_millis(120) {
                ring.iter_mut().for_each(|v| *v = 0.0);
            }
            if sent.elapsed() >= Duration::from_millis(33) {
                sent = Instant::now();
                let _ = app.emit("audio", analyse(&ring, at, rate));
            }
        }
        let _ = client.Stop();
    }
    Ok(())
}

/// The last N samples as 48 bands from 40 Hz to 16 kHz (spaced as the ear hears them), 0-255 each.
fn analyse(ring: &[f32], at: usize, rate: f32) -> Frame {
    let (mut re, mut im) = (vec![0f32; N], vec![0f32; N]);
    let mut sq = 0f32;
    for i in 0..N {
        let s = ring[(at + i) % N];
        sq += s * s;
        let hann = 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (N - 1) as f32).cos();
        re[i] = s * hann;
    }
    fft(&mut re, &mut im);
    let hz_per_bin = rate / N as f32;
    let (lo, hi) = (40f32, 16_000f32.min(rate / 2.0));
    let bands = (0..BANDS)
        .map(|b| {
            let f0 = lo * (hi / lo).powf(b as f32 / BANDS as f32);
            let f1 = lo * (hi / lo).powf((b + 1) as f32 / BANDS as f32);
            // the FFT bins whose own frequency falls in [f0, f1); a low band narrower than one bin takes the nearest
            let (k0, k1) = ((f0 / hz_per_bin).ceil() as usize, (f1 / hz_per_bin).ceil() as usize);
            let (k0, k1) = if k1 > k0 { (k0, k1) } else { let k = (f0 / hz_per_bin).round() as usize; (k, k + 1) };
            let mut m = 0f32;
            for k in k0.max(1)..k1.min(N / 2) {
                m = m.max((re[k] * re[k] + im[k] * im[k]).sqrt());
            }
            let db = 20.0 * (m * 4.0 / N as f32 + 1e-9).log10();
            // -70 dB .. -6 dB: music measured near -20 dB here, so the top keeps room for its peaks
            (((db + 70.0) / 64.0).clamp(0.0, 1.0) * 255.0) as u8
        })
        .collect();
    Frame { bands, level: (sq / N as f32).sqrt() }
}

/// In-place radix-2 FFT (N is a power of two).
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for i in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1f32, 0f32);
            for k in 0..len / 2 {
                let (a, b) = (i + k, i + k + len / 2);
                let (xr, xi) = (re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr);
                re[b] = re[a] - xr;
                im[b] = im[a] - xi;
                re[a] += xr;
                im[a] += xi;
                let t = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = t;
            }
        }
        len <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_tone_lands_in_its_band() {
        // 1 kHz at 48 kHz: the loudest band must be the one holding 1 kHz, and silence must be all zeros
        let ring: Vec<f32> = (0..N).map(|i| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48_000.0).sin() * 0.5).collect();
        let f = analyse(&ring, 0, 48_000.0);
        let top = (0..BANDS).max_by_key(|&b| f.bands[b]).unwrap();
        let (lo, hi) = (40f32, 16_000f32);
        let (f0, f1) = (lo * (hi / lo).powf(top as f32 / BANDS as f32), lo * (hi / lo).powf((top + 1) as f32 / BANDS as f32));
        assert!(f0 <= 1000.0 && 1000.0 <= f1 * 1.05, "band {top}: {f0}-{f1} Hz");
        assert!(f.bands[top] > 200, "loud: {}", f.bands[top]);
        assert!(analyse(&vec![0.0; N], 0, 48_000.0).bands.iter().all(|&b| b == 0));
    }
}
