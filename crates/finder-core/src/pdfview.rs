//! PDF 쪽 그림 미리보기 (6-6차).
//! - 쪽 그림: Windows.Data.Pdf가 그린 PNG (전용 스레드에서, 마지막 문서를 열어 둔 채로)
//! - 찾은 낱말 자리: pdf-extract 글자 위치 (따로 전용 스레드, 마지막 문서를 열어 둔 채로)
//! 디스크에는 아무것도 남기지 않는다.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::OnceLock;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

type Job<C> = Box<dyn FnOnce(&mut C) + Send>;

struct Worker<C> {
    tx: mpsc::Sender<Job<C>>,
}

impl<C: Default + 'static> Worker<C> {
    fn spawn(name: &str, init: fn()) -> Self {
        let (tx, rx) = mpsc::channel::<Job<C>>();
        std::thread::Builder::new()
            .name(name.to_string())
            .spawn(move || {
                init();
                let mut cache = C::default();
                while let Ok(job) = rx.recv() {
                    job(&mut cache);
                }
            })
            .expect("PDF 미리보기 스레드");
        Self { tx }
    }

    fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut C) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (rtx, rrx) = mpsc::channel();
        self.tx
            .send(Box::new(move |c: &mut C| {
                let _ = rtx.send(f(c));
            }))
            .map_err(|_| "PDF 미리보기를 쓸 수 없습니다.".to_string())?;
        rrx.recv()
            .map_err(|_| "PDF 미리보기를 만들지 못했습니다.".to_string())?
    }
}

/// 열어 둔 문서가 같은 파일(경로·수정 시각)인지 보는 열쇠
#[derive(Clone, PartialEq, Eq)]
struct DocKey(PathBuf, Option<SystemTime>);

fn doc_key(path: &Path) -> DocKey {
    let mtime = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    DocKey(path.to_path_buf(), mtime)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    /// 쪽마다 [폭, 높이] (DIP)
    pub pages: Vec<[f32; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageHits {
    pub page: u32,
    pub boxes: Vec<[f32; 4]>,
}

// ───────────── 글자 위치 (모든 운영체제) ─────────────

#[derive(Default)]
struct PosCache {
    doc: Option<(DocKey, pdf_extract::Document)>,
}

fn pos_worker() -> &'static Worker<PosCache> {
    static W: OnceLock<Worker<PosCache>> = OnceLock::new();
    W.get_or_init(|| Worker::spawn("pf-pdf-pos", || {}))
}

/// pages는 1부터. 한 번에 최대 40쪽까지만 본다.
pub fn hits(path: &Path, pages: Vec<u32>, terms: Vec<String>) -> Result<Vec<PageHits>, String> {
    let path = path.to_path_buf();
    pos_worker().run(move |c| {
        let key = doc_key(&path);
        if c.doc.as_ref().map(|(k, _)| k != &key).unwrap_or(true) {
            c.doc = None;
            let doc = crate::parsers::pdf_pos::load(&path)
                .ok_or_else(|| "PDF 글자 위치를 읽지 못했습니다.".to_string())?;
            c.doc = Some((key, doc));
        }
        let doc = &c.doc.as_ref().unwrap().1;
        let mut out = Vec::new();
        for page in pages.into_iter().take(40) {
            // pdf-extract가 이상한 PDF에서 멈추는 일이 있어 쪽마다 따로 감쌈
            let boxes = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                crate::parsers::pdf_pos::hit_boxes(doc, page, &terms)
            }))
            .unwrap_or_default();
            out.push(PageHits { page, boxes });
        }
        Ok(out)
    })
}

// ───────────── 쪽 그림 (Windows) ─────────────

#[cfg(windows)]
mod win {
    use super::*;
    use windows::core::HSTRING;
    use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
    use windows::Storage::Streams::{DataReader, InMemoryRandomAccessStream};
    use windows::Storage::StorageFile;

    #[derive(Default)]
    pub struct WinCache {
        doc: Option<(DocKey, PdfDocument)>,
    }

    fn init() {
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(
                None,
                windows::Win32::System::Com::COINIT_MULTITHREADED,
            );
        }
    }

    pub fn worker() -> &'static Worker<WinCache> {
        static W: OnceLock<Worker<WinCache>> = OnceLock::new();
        W.get_or_init(|| Worker::spawn("pf-pdf-render", init))
    }

    fn open(c: &mut WinCache, path: &Path) -> Result<PdfDocument, String> {
        let key = doc_key(path);
        if let Some((k, d)) = &c.doc {
            if k == &key {
                return Ok(d.clone());
            }
        }
        c.doc = None;
        let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path.as_os_str()))
            .and_then(|o| o.join())
            .map_err(|_| "파일을 열 수 없습니다.".to_string())?;
        let doc = PdfDocument::LoadFromFileAsync(&file)
            .and_then(|o| o.join())
            .map_err(|_| "PDF를 열 수 없습니다.".to_string())?;
        c.doc = Some((key, doc.clone()));
        Ok(doc)
    }

    pub fn info(path: &Path) -> Result<PdfInfo, String> {
        let path = path.to_path_buf();
        worker().run(move |c| {
            let doc = open(c, &path)?;
            let n = doc.PageCount().unwrap_or(0).min(5000);
            let mut pages = Vec::with_capacity(n as usize);
            for i in 0..n {
                let sz = doc.GetPage(i).and_then(|p| p.Size()).ok();
                pages.push(match sz {
                    Some(s) if s.Width > 0.0 && s.Height > 0.0 => [s.Width, s.Height],
                    _ => pages.last().copied().unwrap_or([595.0, 842.0]),
                });
            }
            Ok(PdfInfo { pages })
        })
    }

    /// page는 0부터. 폭(px)에 맞춘 PNG
    pub fn page_png(path: &Path, page: u32, width: u32) -> Result<Vec<u8>, String> {
        let path = path.to_path_buf();
        let width = width.clamp(200, 2400);
        worker().run(move |c| {
            let doc = open(c, &path)?;
            let pg = doc.GetPage(page).map_err(|_| "없는 쪽입니다.".to_string())?;
            let stream = InMemoryRandomAccessStream::new().map_err(|e| e.message().to_string())?;
            let opts = PdfPageRenderOptions::new().map_err(|e| e.message().to_string())?;
            let _ = opts.SetDestinationWidth(width);
            pg.RenderWithOptionsToStreamAsync(&stream, &opts)
                .and_then(|o| o.join())
                .map_err(|_| "쪽을 그리지 못했습니다.".to_string())?;
            let size = stream.Size().map_err(|e| e.message().to_string())? as u32;
            let input = stream.GetInputStreamAt(0).map_err(|e| e.message().to_string())?;
            let reader = DataReader::CreateDataReader(&input).map_err(|e| e.message().to_string())?;
            reader
                .LoadAsync(size)
                .and_then(|o| o.join())
                .map_err(|e| e.message().to_string())?;
            let mut buf = vec![0u8; size as usize];
            reader.ReadBytes(&mut buf).map_err(|e| e.message().to_string())?;
            Ok(buf)
        })
    }
}

pub fn info(path: &Path) -> Result<PdfInfo, String> {
    #[cfg(windows)]
    {
        win::info(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}

pub fn page_png(path: &Path, page: u32, width: u32) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        win::page_png(path, page, width)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, page, width);
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}
