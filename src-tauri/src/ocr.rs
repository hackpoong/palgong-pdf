use crate::state::AppState;
use serde::Serialize;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::State;

#[derive(Serialize)]
pub struct OcrAvailableResult {
    pub available: bool,
    pub korean: bool,
    pub reason: Option<String>,
}

#[derive(Serialize)]
pub struct OcrWord {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Serialize)]
pub struct OcrLine {
    pub text: String,
    pub words: Vec<OcrWord>,
}

#[derive(Serialize)]
pub struct OcrRecognizeResult {
    pub ok: bool,
    pub available: bool,
    pub korean: bool,
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<OcrLine>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub angle: Option<f64>,
}

#[cfg(windows)]
mod win_ocr {
    use super::*;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    struct ComGuard(bool);
    impl ComGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Self(hr.is_ok())
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn create_engine() -> Result<(OcrEngine, bool), String> {
        let ko = Language::CreateLanguage(&HSTRING::from("ko"))
            .map_err(|_| "Windows OCR 엔진을 초기화하지 못했습니다.".to_string())?;
        if OcrEngine::IsLanguageSupported(&ko).unwrap_or(false) {
            if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&ko) {
                return Ok((eng, true));
            }
        }
        if let Ok(eng) = OcrEngine::TryCreateFromUserProfileLanguages() {
            return Ok((eng, false));
        }
        Err("사용할 수 있는 Windows OCR 언어가 없습니다.".to_string())
    }

    pub fn check_available() -> OcrAvailableResult {
        let _com = ComGuard::init();
        match create_engine() {
            Ok((_eng, korean)) => OcrAvailableResult {
                available: true,
                korean,
                reason: None,
            },
            Err(reason) => OcrAvailableResult {
                available: false,
                korean: false,
                reason: Some(reason),
            },
        }
    }

    fn decode_png_bgra(png_bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
        let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder.read_info().ok()?;
        let buf_len = reader.output_buffer_size()?;
        let mut buf = vec![0u8; buf_len];
        let info = reader.next_frame(&mut buf).ok()?;
        buf.truncate(info.buffer_size());
        let w = info.width;
        let h = info.height;
        let pixel_count = (w as usize) * (h as usize);
        let mut bgra = Vec::with_capacity(pixel_count * 4);
        match info.color_type {
            png::ColorType::Rgba => {
                for px in buf.chunks_exact(4) {
                    bgra.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
                }
            }
            png::ColorType::Rgb => {
                for px in buf.chunks_exact(3) {
                    bgra.extend_from_slice(&[px[2], px[1], px[0], 255]);
                }
            }
            png::ColorType::GrayscaleAlpha => {
                for px in buf.chunks_exact(2) {
                    bgra.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
            }
            png::ColorType::Grayscale => {
                for &g in &buf {
                    bgra.extend_from_slice(&[g, g, g, 255]);
                }
            }
            png::ColorType::Indexed => return None,
        }
        Some((w, h, bgra))
    }

    pub fn recognize_png(png_bytes: &[u8]) -> OcrRecognizeResult {
        let _com = ComGuard::init();
        let (engine, korean) = match create_engine() {
            Ok(v) => v,
            Err(reason) => {
                return OcrRecognizeResult {
                    ok: false,
                    available: false,
                    korean: false,
                    reason: Some(reason),
                    lines: None,
                    angle: None,
                };
            }
        };

        let Some((w, h, bgra)) = decode_png_bgra(png_bytes) else {
            return OcrRecognizeResult {
                ok: false,
                available: true,
                korean,
                reason: Some("PNG 데이터를 읽을 수 없습니다.".to_string()),
                lines: None,
                angle: None,
            };
        };

        let run = || -> windows::core::Result<(Vec<OcrLine>, Option<f64>)> {
            let writer = DataWriter::new()?;
            writer.WriteBytes(&bgra)?;
            let buf = writer.DetachBuffer()?;
            let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
                &buf,
                BitmapPixelFormat::Bgra8,
                w as i32,
                h as i32,
                BitmapAlphaMode::Ignore,
            )?;
            let op = engine.RecognizeAsync(&bitmap)?;
            let result = op.join()?;
            let angle = result.TextAngle().ok().and_then(|v| v.Value().ok());
            let mut lines = Vec::new();
            let raw_lines = result.Lines()?;
            let line_count = raw_lines.Size()?;
            for i in 0..line_count {
                let line = raw_lines.GetAt(i)?;
                let text = line.Text()?.to_string_lossy();
                let raw_words = line.Words()?;
                let word_count = raw_words.Size()?;
                let mut words = Vec::with_capacity(word_count as usize);
                for j in 0..word_count {
                    let word = raw_words.GetAt(j)?;
                    let rect = word.BoundingRect()?;
                    words.push(OcrWord {
                        text: word.Text()?.to_string_lossy(),
                        x: rect.X as f64,
                        y: rect.Y as f64,
                        w: rect.Width as f64,
                        h: rect.Height as f64,
                    });
                }
                lines.push(OcrLine { text, words });
            }
            Ok((lines, angle))
        };

        match run() {
            Ok((lines, angle)) => OcrRecognizeResult {
                ok: true,
                available: true,
                korean,
                reason: None,
                lines: Some(lines),
                angle,
            },
            Err(_) => OcrRecognizeResult {
                ok: false,
                available: true,
                korean,
                reason: Some("Windows OCR이 이 쪽을 인식하지 못했습니다.".to_string()),
                lines: None,
                angle: None,
            },
        }
    }
}

#[tauri::command]
pub async fn ocr_available(state: State<'_, Arc<AppState>>) -> Result<OcrAvailableResult, String> {
    let _guard = state.ocr_lock.lock().await;
    #[cfg(windows)]
    {
        Ok(tokio::task::spawn_blocking(win_ocr::check_available)
            .await
            .unwrap_or_else(|_| OcrAvailableResult {
                available: false,
                korean: false,
                reason: Some("Windows OCR 엔진을 초기화하지 못했습니다.".to_string()),
            }))
    }
    #[cfg(not(windows))]
    {
        Ok(OcrAvailableResult {
            available: false,
            korean: false,
            reason: Some("Windows OCR 엔진을 실행할 수 없습니다.".to_string()),
        })
    }
}

#[tauri::command]
pub async fn ocr_recognize(
    request: Request<'_>,
    state: State<'_, Arc<AppState>>,
) -> Result<OcrRecognizeResult, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => {
            return Ok(OcrRecognizeResult {
                ok: false,
                available: true,
                korean: false,
                reason: Some("PNG 데이터를 읽을 수 없습니다.".to_string()),
                lines: None,
                angle: None,
            });
        }
    };
    let _guard = state.ocr_lock.lock().await;
    #[cfg(windows)]
    {
        Ok(
            tokio::task::spawn_blocking(move || win_ocr::recognize_png(&bytes))
                .await
                .unwrap_or_else(|_| OcrRecognizeResult {
                    ok: false,
                    available: false,
                    korean: false,
                    reason: Some("Windows OCR 엔진을 실행할 수 없습니다.".to_string()),
                    lines: None,
                    angle: None,
                }),
        )
    }
    #[cfg(not(windows))]
    {
        let _ = bytes;
        Ok(OcrRecognizeResult {
            ok: false,
            available: false,
            korean: false,
            reason: Some("Windows OCR 엔진을 실행할 수 없습니다.".to_string()),
            lines: None,
            angle: None,
        })
    }
}

#[tauri::command]
pub async fn ocr_font(bold: Option<bool>) -> Result<Response, String> {
    let sys_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let fonts_dir = sys_root.join("Fonts");
    let candidates: &[&str] = if bold.unwrap_or(false) {
        &["malgunbd.ttf"]
    } else {
        &["malgun.ttf", "malgunbd.ttf", "gulim.ttc", "batang.ttc"]
    };
    for name in candidates {
        let p = fonts_dir.join(name);
        match tokio::fs::read(&p).await {
            Ok(bytes) => return Ok(Response::new(bytes)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("글자 인식 결과를 저장할 한글 글꼴이 없습니다.".to_string())
}
