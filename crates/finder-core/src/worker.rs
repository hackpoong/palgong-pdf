use std::io::{BufRead, Write};
use std::panic::AssertUnwindSafe;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::db::set_background_thread_mode;
use crate::ocr::{OcrOpenOutcome, OcrSession};
use crate::parsers::{self, WorkerChunk, WorkerSheetHeader};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum WorkerRequest {
    Parse {
        id: i64,
        path: String,
        ext: String,
    },
    OcrInit {
        id: i64,
        path: String,
        ext: String,
    },
    OcrPage {
        id: i64,
        path: String,
        ext: String,
        page_index: usize,
    },
    /// 압축 파일 속 파일 이름 목록 읽기 (작업 프로세스)
    ArchiveList {
        id: i64,
        path: String,
        max_entries: usize,
    },
    OcrClose,
    /// 미리보기에 쓰는 파일 읽기 (통합판: 본 프로세스는 문서를 열지 않는다)
    Preview {
        id: i64,
        call: PreviewCall,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PreviewCall {
    /// 한글·HWPX 표 모양 → Option<Vec<LayoutBlock>>
    Layout { path: String, ext: String },
    /// PDF 쪽마다 찾은 낱말 자리 → Vec<PageHits>
    PdfHits { path: String, pages: Vec<u32>, terms: Vec<String> },
    /// 작성자·PDF 쪽 수 → (Option<String>, Option<usize>)
    DocProps { path: String, ext: String, size: i64 },
    /// zip 안 파일 목록 → ZipListing
    ZipList { path: String },
    /// zip 안 파일 하나를 dest_dir에 풀기 → 풀린 파일 경로
    ZipExtract { path: String, index: usize, dest_dir: String },
}

fn run_preview_call(call: PreviewCall) -> Result<serde_json::Value, String> {
    let v = match call {
        PreviewCall::Layout { path, ext } => {
            serde_json::to_value(crate::parsers::layout::read_layout(Path::new(&path), &ext))
        }
        PreviewCall::PdfHits { path, pages, terms } => {
            serde_json::to_value(crate::pdfview::hits(Path::new(&path), pages, terms)?)
        }
        PreviewCall::DocProps { path, ext, size } => {
            serde_json::to_value(crate::fileinfo::read_doc_props(Path::new(&path), &ext, size))
        }
        PreviewCall::ZipList { path } => serde_json::to_value(crate::fileinfo::zip_listing(&path)?),
        PreviewCall::ZipExtract { path, index, dest_dir } => {
            serde_json::to_value(crate::fileinfo::zip_extract(&path, index, &dest_dir)?)
        }
    };
    v.map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResponse {
    pub id: i64,
    pub status: String,
    pub chunks: Vec<WorkerChunk>,
    pub sheet_headers: Vec<WorkerSheetHeader>,
    pub pages: Option<usize>,
    pub text: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub value: Option<serde_json::Value>,
}

impl WorkerResponse {
    fn empty(id: i64, status: impl Into<String>) -> Self {
        Self {
            id,
            status: status.into(),
            chunks: Vec::new(),
            sheet_headers: Vec::new(),
            pages: None,
            text: None,
            error: None,
            value: None,
        }
    }
}

/// `--finder-worker` 작업 프로세스 진입점 (표준 입출력 JSON 한 줄씩 처리)
pub fn run_worker_stdio(background: bool) {
    if background {
        set_background_thread_mode(true);
    }

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    let mut ocr_session = OcrSession::new();

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: WorkerRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let mut err_resp = WorkerResponse::empty(-1, "error");
                err_resp.error = Some(format!("요청 해석 실패: {e}"));
                if serde_json::to_writer(&mut out, &err_resp).is_err()
                    || writeln!(out).is_err()
                    || out.flush().is_err()
                {
                    break;
                }
                continue;
            }
        };

        let resp = match req {
            WorkerRequest::Parse { id, path, ext } => {
                let parsed = parsers::parse_file_safe(Path::new(&path), &ext);
                WorkerResponse {
                    id,
                    status: parsed.status,
                    chunks: parsed.chunks,
                    sheet_headers: parsed.sheet_headers,
                    pages: parsed.pages,
                    text: None,
                    error: parsed.error,
                    value: None,
                }
            }
            WorkerRequest::OcrInit { id, path, ext } => {
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    ocr_session.open_doc(Path::new(&path), &ext)
                }));
                match res {
                    Ok(OcrOpenOutcome::Opened { pages_total }) => {
                        let mut r = WorkerResponse::empty(id, "ok");
                        r.pages = Some(pages_total);
                        r
                    }
                    Ok(OcrOpenOutcome::Encrypted) => WorkerResponse::empty(id, "encrypted"),
                    Ok(OcrOpenOutcome::NoText) => WorkerResponse::empty(id, "no_text"),
                    Ok(OcrOpenOutcome::Error(msg)) => {
                        let mut r = WorkerResponse::empty(id, "error");
                        r.error = Some(msg);
                        r
                    }
                    Err(_) => {
                        let mut r = WorkerResponse::empty(id, "error");
                        r.error = Some("OCR 초기화 내부 오류".to_string());
                        r
                    }
                }
            }
            WorkerRequest::OcrPage {
                id,
                path,
                ext,
                page_index,
            } => {
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    ocr_session.recognize_page(Path::new(&path), &ext, page_index)
                }));
                match res {
                    Ok(Ok(text)) => {
                        let mut r = WorkerResponse::empty(id, "ok");
                        r.text = Some(text);
                        r
                    }
                    Ok(Err(msg)) => {
                        let mut r = WorkerResponse::empty(id, "error");
                        r.error = Some(msg);
                        r
                    }
                    Err(_) => {
                        let mut r = WorkerResponse::empty(id, "error");
                        r.error = Some("OCR 인식 내부 오류".to_string());
                        r
                    }
                }
            }
            WorkerRequest::Preview { id, call } => match run_preview_call(call) {
                Ok(v) => {
                    let mut r = WorkerResponse::empty(id, "ok");
                    r.value = Some(v);
                    r
                }
                Err(e) => {
                    let mut r = WorkerResponse::empty(id, "error");
                    r.error = Some(e);
                    r
                }
            },
            WorkerRequest::ArchiveList {
                id,
                path,
                max_entries,
            } => {
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    crate::fileinfo::archive_index_listing(&path, max_entries)
                }));
                match res {
                    Ok(Ok(crate::fileinfo::ArchiveIndexResult::Entries(entries))) => {
                        let mut r = WorkerResponse::empty(id, "ok");
                        r.value = serde_json::to_value(entries).ok();
                        r
                    }
                    Ok(Ok(crate::fileinfo::ArchiveIndexResult::TooMany)) => {
                        WorkerResponse::empty(id, "too_many")
                    }
                    Ok(Err(msg)) => {
                        let mut r = WorkerResponse::empty(id, "name_only");
                        r.error = Some(msg);
                        r
                    }
                    Err(_) => {
                        let mut r = WorkerResponse::empty(id, "name_only");
                        r.error = Some("압축 목록 읽기 내부 오류".to_string());
                        r
                    }
                }
            }
            WorkerRequest::OcrClose => {
                ocr_session.close_doc();
                WorkerResponse::empty(0, "ok")
            }
        };

        if serde_json::to_writer(&mut out, &resp).is_err()
            || writeln!(out).is_err()
            || out.flush().is_err()
        {
            break;
        }
    }
}
