use sha2::{Digest, Sha256};
use tauri::ipc::{InvokeBody, Request, Response};

#[cfg(windows)]
mod win_clip {
    use std::io::Cursor;
    use windows::core::w;
    use windows::Win32::Foundation::{HANDLE, HGLOBAL};
    use windows::Win32::Graphics::Gdi::{BITMAPINFOHEADER, BITMAPV5HEADER};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_UNICODETEXT: u32 = 13;
    const CF_DIB: u32 = 8;
    const CF_DIBV5: u32 = 17;
    const BI_RGB: u32 = 0;
    const BI_BITFIELDS: u32 = 3;

    struct ClipGuard;
    impl Drop for ClipGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn open_clipboard() -> Result<ClipGuard, ()> {
        for _ in 0..8 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(ClipGuard);
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        Err(())
    }

    unsafe fn alloc_global(data: &[u8]) -> Result<HANDLE, ()> {
        let hglobal = GlobalAlloc(GMEM_MOVEABLE, data.len()).map_err(|_| ())?;
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            return Err(());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
        let _ = GlobalUnlock(hglobal);
        Ok(HANDLE(hglobal.0))
    }

    unsafe fn read_handle_bytes(handle: HANDLE) -> Option<Vec<u8>> {
        if handle.is_invalid() || handle.0.is_null() {
            return None;
        }
        let hglobal = HGLOBAL(handle.0);
        let size = GlobalSize(hglobal);
        if size == 0 {
            return None;
        }
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            return None;
        }
        let mut out = vec![0u8; size];
        std::ptr::copy_nonoverlapping(ptr as *const u8, out.as_mut_ptr(), size);
        let _ = GlobalUnlock(hglobal);
        Some(out)
    }

    pub fn write_text(text: &str) -> bool {
        let Ok(_guard) = open_clipboard() else {
            return false;
        };
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        let bytes =
            unsafe { std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2) };
        unsafe {
            if EmptyClipboard().is_err() {
                return false;
            }
            let Ok(h) = alloc_global(bytes) else {
                return false;
            };
            SetClipboardData(CF_UNICODETEXT, Some(h)).is_ok()
        }
    }

    pub fn read_text() -> String {
        let Ok(_guard) = open_clipboard() else {
            return String::new();
        };
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT).is_err() {
                return String::new();
            }
            let Ok(h) = GetClipboardData(CF_UNICODETEXT) else {
                return String::new();
            };
            let Some(bytes) = read_handle_bytes(h) else {
                return String::new();
            };
            let words: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .take_while(|&w| w != 0)
                .collect();
            String::from_utf16_lossy(&words)
        }
    }

    fn png_to_rgba(png_bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
        let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder.read_info().ok()?;
        let buf_len = reader.output_buffer_size()?;
        let mut buf = vec![0u8; buf_len];
        let info = reader.next_frame(&mut buf).ok()?;
        buf.truncate(info.buffer_size());
        let w = info.width;
        let h = info.height;
        let rgba = match info.color_type {
            png::ColorType::Rgba => buf,
            png::ColorType::Rgb => {
                let mut out = Vec::with_capacity((w * h * 4) as usize);
                for px in buf.chunks_exact(3) {
                    out.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
                out
            }
            png::ColorType::GrayscaleAlpha => {
                let mut out = Vec::with_capacity((w * h * 4) as usize);
                for px in buf.chunks_exact(2) {
                    out.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
                out
            }
            png::ColorType::Grayscale => {
                let mut out = Vec::with_capacity((w * h * 4) as usize);
                for &g in &buf {
                    out.extend_from_slice(&[g, g, g, 255]);
                }
                out
            }
            png::ColorType::Indexed => return None,
        };
        Some((w, h, rgba))
    }

    fn rgba_to_dib(w: u32, h: u32, rgba: &[u8]) -> Vec<u8> {
        let hdr_size = std::mem::size_of::<BITMAPINFOHEADER>();
        let pixel_bytes = (w as usize) * (h as usize) * 4;
        let mut dib = Vec::with_capacity(hdr_size + pixel_bytes);
        let hdr = BITMAPINFOHEADER {
            biSize: hdr_size as u32,
            biWidth: w as i32,
            biHeight: h as i32, // bottom-up
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: pixel_bytes as u32,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let hdr_slice =
            unsafe { std::slice::from_raw_parts(&hdr as *const _ as *const u8, hdr_size) };
        dib.extend_from_slice(hdr_slice);
        for y in (0..h as usize).rev() {
            let row = &rgba[y * (w as usize) * 4..(y + 1) * (w as usize) * 4];
            for px in row.chunks_exact(4) {
                dib.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
            }
        }
        dib
    }

    pub fn write_image_png(png_bytes: &[u8]) -> bool {
        let Some((w, h, rgba)) = png_to_rgba(png_bytes) else {
            return false;
        };
        if w == 0 || h == 0 {
            return false;
        }
        let dib = rgba_to_dib(w, h, &rgba);
        let Ok(_guard) = open_clipboard() else {
            return false;
        };
        unsafe {
            if EmptyClipboard().is_err() {
                return false;
            }
            let png_fmt = RegisterClipboardFormatW(w!("PNG"));
            let mut ok = false;
            if png_fmt != 0 {
                if let Ok(h_png) = alloc_global(png_bytes) {
                    if SetClipboardData(png_fmt, Some(h_png)).is_ok() {
                        ok = true;
                    }
                }
            }
            if let Ok(h_dib) = alloc_global(&dib) {
                if SetClipboardData(CF_DIB, Some(h_dib)).is_ok() {
                    ok = true;
                }
            }
            ok
        }
    }

    fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
        if dib.len() < std::mem::size_of::<BITMAPINFOHEADER>() {
            return None;
        }
        let hdr = unsafe { std::ptr::read_unaligned(dib.as_ptr() as *const BITMAPINFOHEADER) };
        let header_size = hdr.biSize as usize;
        if header_size < std::mem::size_of::<BITMAPINFOHEADER>() || dib.len() < header_size {
            return None;
        }
        let width = hdr.biWidth;
        let height_raw = hdr.biHeight;
        if width <= 0 || height_raw == 0 {
            return None;
        }
        let w = width as usize;
        let h = height_raw.unsigned_abs() as usize;
        let top_down = height_raw < 0;
        let bpp = hdr.biBitCount;
        let comp = hdr.biCompression;

        let mut offset = header_size;
        let mut r_mask = 0x00FF_0000u32;
        let mut g_mask = 0x0000_FF00u32;
        let mut b_mask = 0x0000_00FFu32;
        let mut a_mask = 0u32;
        if header_size >= std::mem::size_of::<BITMAPV5HEADER>() {
            let v5 = unsafe { std::ptr::read_unaligned(dib.as_ptr() as *const BITMAPV5HEADER) };
            if comp == BI_BITFIELDS {
                r_mask = v5.bV5RedMask;
                g_mask = v5.bV5GreenMask;
                b_mask = v5.bV5BlueMask;
                a_mask = v5.bV5AlphaMask;
            } else {
                a_mask = v5.bV5AlphaMask;
            }
        } else if comp == BI_BITFIELDS && header_size == std::mem::size_of::<BITMAPINFOHEADER>() {
            if dib.len() < offset + 12 {
                return None;
            }
            r_mask = u32::from_le_bytes(dib[offset..offset + 4].try_into().ok()?);
            g_mask = u32::from_le_bytes(dib[offset + 4..offset + 8].try_into().ok()?);
            b_mask = u32::from_le_bytes(dib[offset + 8..offset + 12].try_into().ok()?);
            offset += 12;
        }

        let palette_entries = if bpp <= 8 {
            if hdr.biClrUsed != 0 {
                hdr.biClrUsed as usize
            } else {
                1usize << bpp
            }
        } else {
            0
        };
        let palette_offset = offset;
        offset += palette_entries * 4;
        if dib.len() < offset {
            return None;
        }

        let stride = ((w * (bpp as usize) + 31) / 32) * 4;
        let pixels = &dib[offset..];
        if pixels.len() < stride * h {
            return None;
        }

        let mut rgba = vec![0u8; w * h * 4];
        let mut any_nonzero_alpha = false;

        let extract_mask = |val: u32, mask: u32| -> u8 {
            if mask == 0 {
                return 0;
            }
            let shift = mask.trailing_zeros();
            let bits = (mask >> shift).count_ones();
            let v = (val & mask) >> shift;
            if bits >= 8 {
                (v >> (bits - 8)) as u8
            } else if bits == 0 {
                0
            } else {
                ((v * 255) / ((1u32 << bits) - 1)) as u8
            }
        };

        for dst_y in 0..h {
            let src_y = if top_down { dst_y } else { h - 1 - dst_y };
            let row = &pixels[src_y * stride..(src_y + 1) * stride];
            for x in 0..w {
                let di = (dst_y * w + x) * 4;
                match bpp {
                    32 => {
                        let p = x * 4;
                        let px = u32::from_le_bytes([row[p], row[p + 1], row[p + 2], row[p + 3]]);
                        if comp == BI_BITFIELDS {
                            let a = if a_mask != 0 {
                                extract_mask(px, a_mask)
                            } else {
                                row[p + 3]
                            };
                            if a != 0 {
                                any_nonzero_alpha = true;
                            }
                            rgba[di] = extract_mask(px, r_mask);
                            rgba[di + 1] = extract_mask(px, g_mask);
                            rgba[di + 2] = extract_mask(px, b_mask);
                            rgba[di + 3] = a;
                        } else {
                            let a = row[p + 3];
                            if a != 0 {
                                any_nonzero_alpha = true;
                            }
                            rgba[di] = row[p + 2];
                            rgba[di + 1] = row[p + 1];
                            rgba[di + 2] = row[p];
                            rgba[di + 3] = a;
                        }
                    }
                    24 => {
                        let p = x * 3;
                        rgba[di] = row[p + 2];
                        rgba[di + 1] = row[p + 1];
                        rgba[di + 2] = row[p];
                        rgba[di + 3] = 255;
                        any_nonzero_alpha = true;
                    }
                    8 => {
                        let idx = row[x] as usize;
                        if idx < palette_entries {
                            let po = palette_offset + idx * 4;
                            rgba[di] = dib[po + 2];
                            rgba[di + 1] = dib[po + 1];
                            rgba[di + 2] = dib[po];
                        }
                        rgba[di + 3] = 255;
                        any_nonzero_alpha = true;
                    }
                    _ => return None,
                }
            }
        }
        if bpp == 32 && !any_nonzero_alpha {
            for px in rgba.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }

        let mut png_out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png_out, w as u32, h as u32);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().ok()?;
            writer.write_image_data(&rgba).ok()?;
        }
        Some(png_out)
    }

    pub fn read_image_png() -> Option<Vec<u8>> {
        let Ok(_guard) = open_clipboard() else {
            return None;
        };
        unsafe {
            let png_fmt = RegisterClipboardFormatW(w!("PNG"));
            if png_fmt != 0 && IsClipboardFormatAvailable(png_fmt).is_ok() {
                if let Ok(h) = GetClipboardData(png_fmt) {
                    if let Some(bytes) = read_handle_bytes(h) {
                        if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
                            return Some(bytes);
                        }
                    }
                }
            }
            for fmt in [CF_DIBV5, CF_DIB] {
                if IsClipboardFormatAvailable(fmt).is_ok() {
                    if let Ok(h) = GetClipboardData(fmt) {
                        if let Some(dib) = read_handle_bytes(h) {
                            if let Some(png) = dib_to_png(&dib) {
                                return Some(png);
                            }
                        }
                    }
                }
            }
            None
        }
    }
}

#[tauri::command]
pub async fn clipboard_write(text: String) -> bool {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || win_clip::write_text(&text))
            .await
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        false
    }
}

#[tauri::command]
pub async fn clipboard_read_text() -> String {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(win_clip::read_text)
            .await
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        String::new()
    }
}

#[tauri::command]
pub async fn clipboard_image(request: Request<'_>) -> Result<bool, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => return Err("원시 바이트가 필요합니다.".to_string()),
    };
    #[cfg(windows)]
    {
        Ok(
            tokio::task::spawn_blocking(move || win_clip::write_image_png(&bytes))
                .await
                .unwrap_or(false),
        )
    }
    #[cfg(not(windows))]
    {
        let _ = bytes;
        Ok(false)
    }
}

#[tauri::command]
pub async fn stamps_clipboard(hash_only: bool) -> Result<Response, String> {
    #[cfg(windows)]
    {
        let maybe_png = tokio::task::spawn_blocking(win_clip::read_image_png)
            .await
            .unwrap_or(None);
        let Some(bytes) = maybe_png else {
            return Ok(Response::new(Vec::new()));
        };
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let meta = if hash_only {
            serde_json::json!({ "hash": hash })
        } else {
            serde_json::json!({ "type": "image/png", "hash": hash })
        };
        let meta_str = meta.to_string();
        let meta_bytes = meta_str.as_bytes();
        let mut out =
            Vec::with_capacity(4 + meta_bytes.len() + if hash_only { 0 } else { bytes.len() });
        out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(meta_bytes);
        if !hash_only {
            out.extend_from_slice(&bytes);
        }
        Ok(Response::new(out))
    }
    #[cfg(not(windows))]
    {
        let _ = hash_only;
        Ok(Response::new(Vec::new()))
    }
}
