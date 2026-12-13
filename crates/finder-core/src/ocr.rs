use std::path::Path;

pub const OCR_MAX_PAGES: usize = 30;
pub const OCR_MIN_DOC_CHARS: usize = 20;
pub const OCR_TARGET_LONG_PX: u32 = 2000;

/// 문서당 최대 30쪽 제한 계산 -> (처리할 쪽 수, 부분 읽음 여부)
pub fn ocr_page_limit(total_pages: usize) -> (usize, bool) {
    if total_pages > OCR_MAX_PAGES {
        (OCR_MAX_PAGES, true)
    } else {
        (total_pages, false)
    }
}

/// Windows SYSTEM_POWER_STATUS.ACLineStatus 값 기반 배터리 멈춤 판정 (0 = 배터리)
pub fn should_pause_for_battery(ac_line_status: u8) -> bool {
    ac_line_status == 0
}

#[cfg(windows)]
pub fn is_battery_power() -> bool {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut power = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut power) }.is_ok() {
        should_pause_for_battery(power.ACLineStatus)
    } else {
        false
    }
}

#[cfg(not(windows))]
pub fn is_battery_power() -> bool {
    false
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use windows::core::HSTRING;
    use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
        ExifOrientationMode, SoftwareBitmap,
    };
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::InMemoryRandomAccessStream;
    use windows::Storage::{FileAccessMode, StorageFile};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    pub(super) struct ComGuard(pub(super) bool);

    impl ComGuard {
        pub(super) fn init() -> Self {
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

    fn clean_winrt_path(path: &Path) -> String {
        let s = path.to_string_lossy().replace('/', "\\");
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
    }

    fn create_ko_engine() -> Option<OcrEngine> {
        let ko = Language::CreateLanguage(&HSTRING::from("ko")).ok()?;
        if !OcrEngine::IsLanguageSupported(&ko).unwrap_or(false) {
            return None;
        }
        OcrEngine::TryCreateFromLanguage(&ko).ok()
    }

    pub fn is_korean_ocr_available() -> bool {
        use std::sync::OnceLock;
        static CACHED: OnceLock<bool> = OnceLock::new();
        *CACHED.get_or_init(|| {
            // 호출 스레드(예: Tauri STA 메인 스레드)와 COM 아파트를 분리하고,
            // WinRT FactoryCache의 정적 팩토리 포인터가 무효화되지 않도록 프로세스당 1회만 확인한다.
            std::thread::spawn(|| {
                let _com = ComGuard::init();
                let available = create_ko_engine().is_some();
                available
            })
            .join()
            .unwrap_or(false)
        })
    }

    enum OpenedSource {
        Pdf(PdfDocument),
        Tif(BitmapDecoder),
    }

    struct OpenedDoc {
        path: String,
        ext: String,
        pages_total: usize,
        source: OpenedSource,
    }

    pub struct OcrSession {
        opened: Option<OpenedDoc>,
        engine: Option<OcrEngine>,
        // Drop 순서(선언 역순 아님, 필드 선언 순): opened -> engine -> _com
        _com: ComGuard,
    }

    pub enum OcrOpenOutcome {
        Opened { pages_total: usize },
        Encrypted,
        NoText,
        Error(String),
    }

    impl OcrSession {
        pub fn new() -> Self {
            let com = ComGuard::init();
            let engine = create_ko_engine();
            Self {
                opened: None,
                engine,
                _com: com,
            }
        }

        pub fn close_doc(&mut self) {
            self.opened = None;
        }

        pub fn open_doc(&mut self, path: &Path, ext: &str) -> OcrOpenOutcome {
            let ext_lower = ext.to_ascii_lowercase();
            let clean = clean_winrt_path(path);
            if let Some(cur) = &self.opened {
                if cur.path == clean && cur.ext == ext_lower {
                    return OcrOpenOutcome::Opened {
                        pages_total: cur.pages_total,
                    };
                }
            }
            self.opened = None;

            if self.engine.is_none() {
                self.engine = create_ko_engine();
                if self.engine.is_none() {
                    return OcrOpenOutcome::Error("한국어 OCR 엔진을 사용할 수 없음".to_string());
                }
            }

            let Ok(op_file) = StorageFile::GetFileFromPathAsync(&HSTRING::from(&clean)) else {
                return OcrOpenOutcome::Error("파일을 열 수 없음".to_string());
            };
            let Ok(file) = op_file.join() else {
                return OcrOpenOutcome::Error("파일을 열 수 없음".to_string());
            };

            if ext_lower == "pdf" {
                let doc = match PdfDocument::LoadFromFileAsync(&file).and_then(|op| op.join()) {
                    Ok(d) => d,
                    Err(e) => {
                        let code = e.code().0 as u32;
                        let msg = e.message().to_lowercase();
                        // ERROR_WRONG_PASSWORD (0x8007052B), 암호 PDF를 못 여는 경우(0x80048040) 또는 암호 메시지
                        if code == 0x8007052B
                            || code == 0x80048040
                            || msg.contains("password")
                            || msg.contains("encrypt")
                        {
                            return OcrOpenOutcome::Encrypted;
                        }
                        return OcrOpenOutcome::Error("PDF 열기 실패".to_string());
                    }
                };
                if doc.IsPasswordProtected().unwrap_or(false) {
                    return OcrOpenOutcome::Encrypted;
                }
                let pages_total = doc.PageCount().unwrap_or(0) as usize;
                if pages_total == 0 {
                    return OcrOpenOutcome::NoText;
                }
                self.opened = Some(OpenedDoc {
                    path: clean,
                    ext: ext_lower,
                    pages_total,
                    source: OpenedSource::Pdf(doc),
                });
                OcrOpenOutcome::Opened { pages_total }
            } else if ext_lower == "tif" || ext_lower == "tiff" {
                let stream = match file.OpenAsync(FileAccessMode::Read).and_then(|op| op.join()) {
                    Ok(s) => s,
                    Err(_) => return OcrOpenOutcome::Error("TIF 열기 실패".to_string()),
                };
                let decoder = match BitmapDecoder::CreateAsync(&stream).and_then(|op| op.join()) {
                    Ok(d) => d,
                    Err(_) => return OcrOpenOutcome::Error("TIF 디코딩 실패".to_string()),
                };
                let pages_total = decoder.FrameCount().unwrap_or(0) as usize;
                if pages_total == 0 {
                    return OcrOpenOutcome::NoText;
                }
                self.opened = Some(OpenedDoc {
                    path: clean,
                    ext: ext_lower,
                    pages_total,
                    source: OpenedSource::Tif(decoder),
                });
                OcrOpenOutcome::Opened { pages_total }
            } else {
                OcrOpenOutcome::Error("OCR 대상 형식이 아님".to_string())
            }
        }

        pub fn recognize_page(
            &mut self,
            path: &Path,
            ext: &str,
            page_index: usize,
        ) -> Result<String, String> {
            match self.open_doc(path, ext) {
                OcrOpenOutcome::Opened { pages_total } => {
                    if page_index >= pages_total {
                        return Ok(String::new());
                    }
                }
                OcrOpenOutcome::Encrypted => return Err("암호 걸린 파일".to_string()),
                OcrOpenOutcome::NoText => return Ok(String::new()),
                OcrOpenOutcome::Error(e) => return Err(e),
            }

            let engine = self
                .engine
                .as_ref()
                .ok_or_else(|| "한국어 OCR 엔진을 사용할 수 없음".to_string())?;
            let max_allowed = OcrEngine::MaxImageDimension().unwrap_or(2600).min(OCR_TARGET_LONG_PX);

            let bitmap = {
                let opened = self
                    .opened
                    .as_ref()
                    .ok_or_else(|| "열린 문서가 없음".to_string())?;
                match &opened.source {
                    OpenedSource::Pdf(doc) => {
                        let page = doc
                            .GetPage(page_index as u32)
                            .map_err(|_| "PDF 쪽 읽기 실패".to_string())?;
                        let size = page.Size().map_err(|_| "PDF 쪽 크기 조회 실패".to_string())?;
                        let w = size.Width as f64;
                        let h = size.Height as f64;
                        let max_dim = w.max(h);
                        let (dest_w, dest_h) = if max_dim > 0.0 {
                            let scale = (max_allowed as f64) / max_dim;
                            (
                                (w * scale).round().max(1.0) as u32,
                                (h * scale).round().max(1.0) as u32,
                            )
                        } else {
                            (max_allowed, max_allowed)
                        };

                        let stream = InMemoryRandomAccessStream::new()
                            .map_err(|_| "메모리 스트림 생성 실패".to_string())?;
                        let opts = PdfPageRenderOptions::new()
                            .map_err(|_| "렌더 옵션 생성 실패".to_string())?;
                        let _ = opts.SetDestinationWidth(dest_w);
                        let _ = opts.SetDestinationHeight(dest_h);
                        page.RenderWithOptionsToStreamAsync(&stream, &opts)
                            .and_then(|op| op.join())
                            .map_err(|_| "PDF 쪽 렌더링 실패".to_string())?;
                        let _ = stream.Seek(0);
                        let decoder = BitmapDecoder::CreateAsync(&stream)
                            .and_then(|op| op.join())
                            .map_err(|_| "렌더 이미지 디코딩 실패".to_string())?;
                        let raw = decoder
                            .GetSoftwareBitmapAsync()
                            .and_then(|op| op.join())
                            .map_err(|_| "비트맵 변환 실패".to_string())?;
                        if raw.BitmapPixelFormat().ok() == Some(BitmapPixelFormat::Bgra8) {
                            raw
                        } else {
                            SoftwareBitmap::Convert(&raw, BitmapPixelFormat::Bgra8)
                                .map_err(|_| "비트맵 픽셀 변환 실패".to_string())?
                        }
                    }
                    OpenedSource::Tif(decoder) => {
                        let frame = decoder
                            .GetFrameAsync(page_index as u32)
                            .and_then(|op| op.join())
                            .map_err(|_| "TIF 프레임 읽기 실패".to_string())?;
                        let pw = frame.PixelWidth().unwrap_or(0);
                        let ph = frame.PixelHeight().unwrap_or(0);
                        let max_dim = pw.max(ph);
                        let transform = BitmapTransform::new()
                            .map_err(|_| "이미지 변환 초기화 실패".to_string())?;
                        if max_dim > max_allowed && max_dim > 0 {
                            let scale = (max_allowed as f64) / (max_dim as f64);
                            let sw = ((pw as f64) * scale).round().max(1.0) as u32;
                            let sh = ((ph as f64) * scale).round().max(1.0) as u32;
                            let _ = transform.SetScaledWidth(sw);
                            let _ = transform.SetScaledHeight(sh);
                        }
                        frame
                            .GetSoftwareBitmapTransformedAsync(
                                BitmapPixelFormat::Bgra8,
                                BitmapAlphaMode::Premultiplied,
                                &transform,
                                ExifOrientationMode::RespectExifOrientation,
                                ColorManagementMode::DoNotColorManage,
                            )
                            .and_then(|op| op.join())
                            .map_err(|_| "TIF 비트맵 변환 실패".to_string())?
                    }
                }
            };

            let result = engine
                .RecognizeAsync(&bitmap)
                .and_then(|op| op.join())
                .map_err(|_| "OCR 인식 실패".to_string())?;
            let lines = result.Lines().map_err(|_| "OCR 줄 읽기 실패".to_string())?;
            let count = lines.Size().unwrap_or(0);
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count {
                if let Ok(line) = lines.GetAt(i) {
                    if let Ok(txt) = line.Text() {
                        let s = txt.to_string_lossy();
                        let t = s.trim();
                        if !t.is_empty() {
                            out.push(t.to_string());
                        }
                    }
                }
            }
            Ok(out.join("\n"))
        }
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;

    pub fn is_korean_ocr_available() -> bool {
        false
    }

    pub struct OcrSession;

    pub enum OcrOpenOutcome {
        Opened { pages_total: usize },
        Encrypted,
        NoText,
        Error(String),
    }

    impl OcrSession {
        pub fn new() -> Self {
            Self
        }
        pub fn close_doc(&mut self) {}
        pub fn open_doc(&mut self, _path: &Path, _ext: &str) -> OcrOpenOutcome {
            OcrOpenOutcome::Error("Windows 전용 기능".to_string())
        }
        pub fn recognize_page(
            &mut self,
            _path: &Path,
            _ext: &str,
            _page_index: usize,
        ) -> Result<String, String> {
            Err("Windows 전용 기능".to_string())
        }
    }
}

pub use win_impl::{is_korean_ocr_available, OcrOpenOutcome, OcrSession};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ocr_page_limit_30() {
        assert_eq!(ocr_page_limit(0), (0, false));
        assert_eq!(ocr_page_limit(1), (1, false));
        assert_eq!(ocr_page_limit(30), (30, false));
        assert_eq!(ocr_page_limit(31), (30, true));
        assert_eq!(ocr_page_limit(120), (30, true));
    }

    #[test]
    fn test_battery_pause_decision() {
        // 0 = 배터리, 1 = AC 전원, 255 = 알 수 없음
        assert!(should_pause_for_battery(0));
        assert!(!should_pause_for_battery(1));
        assert!(!should_pause_for_battery(255));
    }

    #[test]
    fn test_korean_ocr_check_on_worker_thread() {
        assert!(is_korean_ocr_available());
    }
}
