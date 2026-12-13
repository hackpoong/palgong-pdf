//! 끌기 그림 (6-4차): 탐색기처럼 Windows 파일 아이콘 + 여러 개면 파란 동그라미에 개수.
//! 그림 파일도 미리보기 대신 아이콘을 쓴다.

#![cfg(windows)]

use std::os::windows::ffi::OsStrExt;
use windows::core::{w, Interface, PCWSTR};
use windows::Win32::Foundation::{COLORREF, POINT, RECT, SIZE};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW, GdiFlush,
    GetObjectW, SelectObject, SetBkMode, SetTextColor, ANTIALIASED_QUALITY, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DIBSECTION, DIB_RGB_COLORS,
    DT_CALCRECT, DT_CENTER, DT_SINGLELINE, DT_VCENTER, HBITMAP, HGDIOBJ, OUT_DEFAULT_PRECIS,
    TRANSPARENT,
};
use windows::Win32::System::Com::{CoCreateInstance, IDataObject, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Shell::{
    IDragSourceHelper, IDragSourceHelper2, IShellItemImageFactory, SHCreateItemFromParsingName,
    CLSID_DragDropHelper, DSH_ALLOWDROPDESCRIPTIONTEXT, SHDRAGIMAGE, SIIGBF_BIGGERSIZEOK,
    SIIGBF_ICONONLY,
};

const W: i32 = 96;
const H: i32 = 96;
const ICON: i32 = 64;
const ICON_X: i32 = 8;
const ICON_Y: i32 = 24;

/// 미리 곱한 BGRA 그림판 (위에서 아래로)
struct Canvas {
    px: Vec<[f32; 4]>, // b, g, r, a (0..1, 미리 곱함)
}

impl Canvas {
    fn new() -> Self {
        Self { px: vec![[0.0; 4]; (W * H) as usize] }
    }
    /// src(미리 곱함)를 위에 겹침
    fn over(&mut self, x: i32, y: i32, src: [f32; 4]) {
        if x < 0 || y < 0 || x >= W || y >= H || src[3] <= 0.0 {
            return;
        }
        let d = &mut self.px[(y * W + x) as usize];
        let k = 1.0 - src[3];
        for i in 0..4 {
            d[i] = src[i] + d[i] * k;
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

/// 파일의 Windows 아이콘(그림 파일도 미리보기 아닌 형식 아이콘)을 미리 곱한 BGRA로. 반환: (너비, 높이, 위에서 아래로 픽셀)
pub fn icon_bgra(path: &str, size: i32) -> Result<(i32, i32, Vec<u8>), String> {
    let wp = wide(&path.replace('/', "\\"));
    let factory: IShellItemImageFactory = unsafe { SHCreateItemFromParsingName(PCWSTR(wp.as_ptr()), None) }
        .map_err(|e| format!("아이콘 개체 실패: {e}"))?;
    let hbmp = unsafe { factory.GetImage(SIZE { cx: size, cy: size }, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK) }
        .map_err(|e| format!("아이콘 그림 실패: {e}"))?;
    let res = (|| {
        let mut ds = DIBSECTION::default();
        let n = unsafe {
            GetObjectW(HGDIOBJ(hbmp.0), std::mem::size_of::<DIBSECTION>() as i32, Some(&mut ds as *mut _ as *mut _))
        };
        if n == 0 || ds.dsBm.bmBits.is_null() || ds.dsBm.bmBitsPixel != 32 {
            return Err("아이콘 그림 형식이 다릅니다".to_string());
        }
        let bw = ds.dsBm.bmWidth;
        let bh = ds.dsBm.bmHeight.abs();
        let stride = ds.dsBm.bmWidthBytes as usize;
        let bottom_up = ds.dsBmih.biHeight > 0;
        let bits = ds.dsBm.bmBits as *const u8;
        let mut out = Vec::with_capacity((bw * bh * 4) as usize);
        for y in 0..bh {
            let sy = if bottom_up { bh - 1 - y } else { y };
            let row = unsafe { std::slice::from_raw_parts(bits.add(sy as usize * stride), bw as usize * 4) };
            out.extend_from_slice(row);
        }
        Ok((bw, bh, out))
    })();
    unsafe {
        let _ = DeleteObject(HGDIOBJ(hbmp.0));
    }
    res
}

/// 첫 파일의 Windows 아이콘을 그림판에 그림
fn draw_icon(canvas: &mut Canvas, path: &str) -> Result<(), String> {
    let (bw, bh, px) = icon_bgra(path, ICON)?;
    // 큰 그림이 오면 가까운 점으로 줄임
    for y in 0..ICON {
        for x in 0..ICON {
            let sx = (x * bw / ICON).min(bw - 1);
            let sy = (y * bh / ICON).min(bh - 1);
            let i = ((sy * bw + sx) * 4) as usize;
            let c = [px[i] as f32 / 255.0, px[i + 1] as f32 / 255.0, px[i + 2] as f32 / 255.0, px[i + 3] as f32 / 255.0];
            canvas.over(ICON_X + x, ICON_Y + y, c);
        }
    }
    Ok(())
}

/// 비어 있는 32비트 DIB를 만든다 (아래에서 위로). 반환: (비트맵, 픽셀 포인터)
fn new_dib(w: i32, h: i32) -> Result<(HBITMAP, *mut u8), String> {
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let hbmp = unsafe { CreateDIBSection(None, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) }
        .map_err(|e| format!("그림 만들기 실패: {e}"))?;
    if bits.is_null() {
        return Err("그림 만들기 실패".to_string());
    }
    Ok((hbmp, bits as *mut u8))
}

/// 개수 동그라미(알약 모양)를 오른쪽 위에 그림
fn draw_badge(canvas: &mut Canvas, count: usize) {
    let text = count.to_string();
    let mut tw: Vec<u16> = text.encode_utf16().collect();

    // 글자는 GDI로 따로 그린 흑백 판에서 밝기를 덮임 정도로 씀
    let Ok((mask, mbits)) = new_dib(W, H) else { return };
    unsafe {
        let dc = CreateCompatibleDC(None);
        let old_bmp = SelectObject(dc, HGDIOBJ(mask.0));
        let font = CreateFontW(
            -13, 0, 0, 0, 700, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
            ANTIALIASED_QUALITY, 0, w!("Segoe UI"),
        );
        let old_font = SelectObject(dc, HGDIOBJ(font.0));
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, COLORREF(0x00FF_FFFF));

        let mut calc = RECT { left: 0, top: 0, right: 200, bottom: 40 };
        DrawTextW(dc, &mut tw.clone(), &mut calc, DT_CALCRECT | DT_SINGLELINE);
        let text_w = calc.right - calc.left;

        let bh = 22.0f32;
        let bw = (text_w as f32 + 12.0).max(bh);
        let right = (ICON_X + ICON + 10).min(W - 2) as f32;
        let left = right - bw;
        let top = 10.0f32;
        let cy = top + bh / 2.0;
        let r = bh / 2.0;
        let (x0, x1) = (left + r, right - r); // 알약 가운데 선분

        // 흰 테두리 → 파란 바탕
        for y in 0..H {
            for x in 0..W {
                let (px, py) = (x as f32 + 0.5, y as f32 + 0.5);
                let qx = px.clamp(x0, x1);
                let d = ((px - qx).powi(2) + (py - cy).powi(2)).sqrt();
                let ring = (r + 1.5 + 0.5 - d).clamp(0.0, 1.0);
                if ring > 0.0 {
                    canvas.over(x, y, [ring, ring, ring, ring]);
                }
                let fill = (r + 0.5 - d).clamp(0.0, 1.0);
                if fill > 0.0 {
                    // #2563EB
                    let (b, g, rr) = (0xEB as f32 / 255.0, 0x63 as f32 / 255.0, 0x25 as f32 / 255.0);
                    canvas.over(x, y, [b * fill, g * fill, rr * fill, fill]);
                }
            }
        }

        let mut rc = RECT { left: left as i32, top: top as i32, right: right as i32, bottom: (top + bh) as i32 };
        DrawTextW(dc, &mut tw, &mut rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        let _ = GdiFlush();

        // 흑백 판(아래에서 위로)의 밝기 = 흰 글자 덮임 정도
        for y in 0..H {
            let row = (H - 1 - y) as usize;
            for x in 0..W {
                let p = mbits.add((row * W as usize + x as usize) * 4);
                let cov = (*p.add(1)) as f32 / 255.0;
                if cov > 0.0 {
                    canvas.over(x, y, [cov, cov, cov, cov]);
                }
            }
        }

        SelectObject(dc, old_font);
        SelectObject(dc, old_bmp);
        let _ = DeleteObject(HGDIOBJ(font.0));
        let _ = DeleteDC(dc);
        let _ = DeleteObject(HGDIOBJ(mask.0));
    }
}

/// 데이터 개체에 끌기 그림을 붙인다. 실패하면 Windows 기본 그림을 쓴다
pub fn set_icon_drag_image(data_obj: &IDataObject, paths: &[String]) -> Result<(), String> {
    let first = paths.first().ok_or("파일이 없습니다")?;
    let mut canvas = Canvas::new();
    draw_icon(&mut canvas, first)?;
    if paths.len() > 1 {
        draw_badge(&mut canvas, paths.len());
    }

    let (hbmp, bits) = new_dib(W, H)?;
    for y in 0..H {
        let row = (H - 1 - y) as usize;
        for x in 0..W {
            let s = canvas.px[(y * W + x) as usize];
            unsafe {
                let p = bits.add((row * W as usize + x as usize) * 4);
                for i in 0..4 {
                    *p.add(i) = (s[i].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
                }
            }
        }
    }

    let helper: IDragSourceHelper = match unsafe { CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER) } {
        Ok(h) => h,
        Err(e) => {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(hbmp.0));
            }
            return Err(format!("끌기 도우미 실패: {e}"));
        }
    };
    // 놓을 곳 위에서 「이동」「복사」 안내 글이 보이게
    if let Ok(h2) = helper.cast::<IDragSourceHelper2>() {
        let _ = unsafe { h2.SetFlags(DSH_ALLOWDROPDESCRIPTIONTEXT.0 as u32) };
    }
    let img = SHDRAGIMAGE {
        sizeDragImage: SIZE { cx: W, cy: H },
        ptOffset: POINT { x: ICON_X + ICON / 2, y: ICON_Y + ICON - 4 },
        hbmpDragImage: hbmp,
        crColorKey: COLORREF(0xFFFF_FFFF), // CLR_NONE: 알파 사용
    };
    if let Err(e) = unsafe { helper.InitializeFromBitmap(&img, data_obj) } {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
        }
        return Err(format!("끌기 그림 실패: {e}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 끌기 그림을 흰 바탕에 얹어 RGBA 날것으로 저장 (눈으로 확인용, PF_DRAG_DUMP가 있을 때만)
    #[test]
    fn dump_drag_image() {
        let Ok(out) = std::env::var("PF_DRAG_DUMP") else { return };
        let _com = unsafe { windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED) };
        for (name, file, count) in [("one", "content/견적서 사진.png", 1usize), ("many", "2026 예산집행 지침.hwp", 12)] {
            let path = format!("D:/Dev/PalgongFinder-work/fx/{file}");
            let mut c = Canvas::new();
            draw_icon(&mut c, &path).expect("icon");
            if count > 1 {
                draw_badge(&mut c, count);
            }
            let mut raw = Vec::with_capacity((W * H * 4) as usize);
            for p in &c.px {
                let k = 1.0 - p[3];
                raw.push(((p[2] + k) * 255.0) as u8);
                raw.push(((p[1] + k) * 255.0) as u8);
                raw.push(((p[0] + k) * 255.0) as u8);
                raw.push(255);
            }
            std::fs::write(format!("{out}/drag-{name}.rgba"), raw).unwrap();
        }
    }
}
