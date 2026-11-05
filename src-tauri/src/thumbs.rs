//! Small pictures of image files for the results, from Windows' own thumbnail cache (the one Explorer
//! uses). Served to the page as http://thumb.localhost/<path> and made on a thread of their own, so the
//! window never decodes an original itself: a 60-megapixel photo in the results stalled it for half a
//! second on every keystroke.

use windows::core::HSTRING;
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HGDIOBJ};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::UI::Shell::{IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_RESIZETOFIT};

/// the longest side asked of Windows (the results show them at about 120 px; sharp on a 2x screen)
pub const SIDE: i32 = 256;

/// The file's thumbnail as a PNG, or None (not a picture Windows can show, or gone).
pub fn png(path: &str, side: i32) -> Option<Vec<u8>> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let f: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path), None).ok()?;
        let hb = f.GetImage(SIZE { cx: side, cy: side }, SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK).ok()?;
        let out = encode(hb);
        let _ = DeleteObject(HGDIOBJ(hb.0));
        out
    }
}

/// HBITMAP (32-bit, premultiplied BGRA) -> PNG
unsafe fn encode(hb: HBITMAP) -> Option<Vec<u8>> {
    encode_as(hb, true)
}
/// A menu item's picture (straight alpha, unlike the shell's premultiplied ones) -> PNG
pub(crate) unsafe fn encode_menu(hb: HBITMAP) -> Option<Vec<u8>> {
    encode_as(hb, false)
}
pub(crate) unsafe fn encode_as(hb: HBITMAP, premultiplied: bool) -> Option<Vec<u8>> {
    let mut bm = BITMAP::default();
    if GetObjectW(HGDIOBJ(hb.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut BITMAP as *mut _)) == 0 {
        return None;
    }
    let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
    if w <= 0 || h <= 0 {
        return None;
    }
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
        ..Default::default()
    };
    let mut px = vec![0u8; (w * h * 4) as usize];
    let dc = CreateCompatibleDC(None);
    let got = GetDIBits(dc, hb, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
    let _ = DeleteDC(dc);
    if got == 0 {
        return None;
    }
    // pictures without transparency come back with alpha 0 everywhere
    let opaque = px.chunks_exact(4).all(|p| p[3] == 0);
    for p in px.chunks_exact_mut(4) {
        p.swap(0, 2); // BGRA -> RGBA
        if opaque {
            p[3] = 255;
        } else if premultiplied && p[3] > 0 && p[3] < 255 {
            let a = p[3] as u32;
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255) / a).min(255) as u8; // premultiplied -> straight
            }
        }
    }
    let mut out = Vec::with_capacity(px.len() / 3);
    {
        let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.write_header().ok()?.write_image_data(&px).ok()?;
    }
    Some(out)
}

/// "/D%3A%5CPhotos%5Ca.jpg" -> "D:\Photos\a.jpg"
pub fn path_of(uri_path: &str) -> String {
    let b = uri_path.trim_start_matches('/').as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths() {
        assert_eq!(path_of("/D%3A%5CPhotos%5Ca%20b.jpg"), "D:\\Photos\\a b.jpg");
        assert_eq!(path_of("/E%3A%5C%D8%B5%D9%88%D8%B1.png"), "E:\\صور.png");
        assert_eq!(path_of("/x%2"), "x%2");
    }
}
