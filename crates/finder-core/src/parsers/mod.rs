pub mod docx;
pub mod hwp;
pub mod hwp_dist;
pub mod hwpx;
pub mod layout;
pub mod pdf_pos;
pub mod pdf;
pub mod pptx;
pub mod sheet;
pub mod txt;

use std::panic::AssertUnwindSafe;
use std::path::Path;

use serde::{Deserialize, Serialize};

pub const CHUNK_TARGET_CHARS: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerChunk {
    pub location: String,
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSheetHeader {
    pub sheet: String,
    pub header: String,
}

#[derive(Debug, Clone)]
pub struct ParseOutput {
    pub status: String, // "ok" | "encrypted" | "no_text" | "pending_ocr" | "error"
    pub chunks: Vec<WorkerChunk>,
    pub sheet_headers: Vec<WorkerSheetHeader>,
    pub pages: Option<usize>,
    pub error: Option<String>,
}

impl ParseOutput {
    pub fn ok(chunks: Vec<WorkerChunk>) -> Self {
        if chunks.is_empty() {
            return Self::no_text();
        }
        Self {
            status: "ok".to_string(),
            chunks,
            sheet_headers: Vec::new(),
            pages: None,
            error: None,
        }
    }

    pub fn encrypted() -> Self {
        Self {
            status: "encrypted".to_string(),
            chunks: Vec::new(),
            sheet_headers: Vec::new(),
            pages: None,
            error: None,
        }
    }

    pub fn no_text() -> Self {
        Self {
            status: "no_text".to_string(),
            chunks: Vec::new(),
            sheet_headers: Vec::new(),
            pages: None,
            error: None,
        }
    }

    pub fn pending_ocr(pages: usize) -> Self {
        Self {
            status: "pending_ocr".to_string(),
            chunks: Vec::new(),
            sheet_headers: Vec::new(),
            pages: Some(pages),
            error: None,
        }
    }

    pub fn error(msg: impl Into<String>) -> Self {
        Self {
            status: "error".to_string(),
            chunks: Vec::new(),
            sheet_headers: Vec::new(),
            pages: None,
            error: Some(msg.into()),
        }
    }
}

pub const OLE_SIG: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
const DRM_MARKERS: &[&[u8]] = &[
    b"SCDSA",
    b"Fasoo",
    b"FSD",
    b"MarkAny",
    b"DRMONE",
    b"SoftCamp",
];

pub fn has_drm_marker(head: &[u8]) -> bool {
    DRM_MARKERS
        .iter()
        .any(|marker| head.windows(marker.len()).any(|w| w == *marker))
}

/// 압축 형식(hwpx·docx·pptx·xlsx)인데 OLE로 싸인 파일: 암호·DRM·못 읽음.
/// 통합판: 파일 속을 읽는 일이라 본 프로세스(색인 사전 확인)에서 작업 프로세스로 옮겼다.
fn ole_wrapped_status(path: &Path) -> Option<ParseOutput> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut head = vec![0u8; 4096];
    let mut n = 0;
    while n < head.len() {
        match f.read(&mut head[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(_) => break,
        }
    }
    head.truncate(n);
    if !head.starts_with(OLE_SIG) {
        return None;
    }
    let encrypted = std::fs::File::open(path)
        .ok()
        .and_then(|f| cfb::CompoundFile::open(std::io::BufReader::new(f)).ok())
        .map(|c| c.exists("EncryptedPackage") || c.exists("/EncryptedPackage"))
        .unwrap_or(false);
    if encrypted {
        return Some(ParseOutput::encrypted());
    }
    let mut out = ParseOutput::no_text();
    out.status = if has_drm_marker(&head) { "drm" } else { "unreadable" }.to_string();
    Some(out)
}

/// 확장자별 파싱 (패닉 격리 포함)
pub fn parse_file_safe(path: &Path, ext: &str) -> ParseOutput {
    let ext_lower = ext.to_ascii_lowercase();
    if matches!(ext_lower.as_str(), "hwpx" | "docx" | "pptx" | "xlsx") {
        if let Some(out) = ole_wrapped_status(path) {
            return out;
        }
    }
    let res = std::panic::catch_unwind(AssertUnwindSafe(|| match ext_lower.as_str() {
        "hwp" => hwp::parse(path),
        "hwpx" => hwpx::parse(path),
        "docx" => docx::parse(path),
        "pptx" => pptx::parse(path),
        "xlsx" | "xls" => sheet::parse(path),
        "pdf" => pdf::parse(path),
        "txt" | "csv" => txt::parse(path),
        _ => ParseOutput::error("지원하지 않는 형식"),
    }));
    match res {
        Ok(out) => out,
        Err(_) => ParseOutput::error("파서 내부 오류"),
    }
}

/// 문단 목록을 약 2,000자 단위 조각으로 묶는다
pub fn chunk_paragraphs(paragraphs: &[String]) -> Vec<WorkerChunk> {
    let mut chunks = Vec::new();
    let mut buf = String::new();
    let mut buf_chars = 0usize;
    let mut seq = 1usize;

    let flush =
        |buf: &mut String, buf_chars: &mut usize, chunks: &mut Vec<WorkerChunk>, seq: &mut usize| {
            let trimmed = buf.trim();
            if !trimmed.is_empty() {
                chunks.push(WorkerChunk {
                    location: seq.to_string(),
                    kind: "text".to_string(),
                    text: trimmed.to_string(),
                });
                *seq += 1;
            }
            buf.clear();
            *buf_chars = 0;
        };

    for raw in paragraphs {
        let para = raw.trim();
        if para.is_empty() {
            continue;
        }
        let para_chars = para.chars().count();
        if !buf.is_empty() && buf_chars + 1 + para_chars > CHUNK_TARGET_CHARS {
            flush(&mut buf, &mut buf_chars, &mut chunks, &mut seq);
        }
        if para_chars > CHUNK_TARGET_CHARS && buf.is_empty() {
            let mut cur = String::new();
            let mut cur_len = 0usize;
            for ch in para.chars() {
                cur.push(ch);
                cur_len += 1;
                if cur_len >= CHUNK_TARGET_CHARS {
                    chunks.push(WorkerChunk {
                        location: seq.to_string(),
                        kind: "text".to_string(),
                        text: cur.trim().to_string(),
                    });
                    seq += 1;
                    cur.clear();
                    cur_len = 0;
                }
            }
            let rem = cur.trim();
            if !rem.is_empty() {
                buf.push_str(rem);
                buf_chars = rem.chars().count();
            }
        } else {
            if !buf.is_empty() {
                buf.push('\n');
                buf_chars += 1;
            }
            buf.push_str(para);
            buf_chars += para_chars;
        }
    }
    flush(&mut buf, &mut buf_chars, &mut chunks, &mut seq);
    chunks
}

pub(crate) fn append_general_ref(out: &mut String, e: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(ch)) = e.resolve_char_ref() {
        out.push(ch);
    } else if let Some(s) = quick_xml::escape::resolve_xml_entity(e) {
        out.push_str(s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_fx_content_samples() {
        let dir = Path::new(r"D:\Dev\PalgongFinder-work\fx\content");
        if !dir.exists() {
            return;
        }

        // txt (CP949)
        let txt_out = parse_file_safe(&dir.join("sample_cp949.txt"), "txt");
        assert_eq!(txt_out.status, "ok");
        assert!(txt_out.chunks[0].text.contains("경성문화사"));

        // hwpx
        let hwpx_out = parse_file_safe(&dir.join("sample.hwpx"), "hwpx");
        assert_eq!(hwpx_out.status, "ok");
        let hwpx_all: String = hwpx_out.chunks.iter().map(|c| c.text.as_str()).collect();
        assert!(hwpx_all.contains("업체명 | 경성문화사"));

        // docx
        let docx_out = parse_file_safe(&dir.join("sample.docx"), "docx");
        assert_eq!(docx_out.status, "ok");
        let docx_all: String = docx_out.chunks.iter().map(|c| c.text.as_str()).collect();
        assert!(docx_all.contains("예산 집행 안내문\t총무과\n세부 내역"));
        assert!(docx_all.contains("거래처 | 경성문화사"));

        // pptx
        let pptx_out = parse_file_safe(&dir.join("sample.pptx"), "pptx");
        assert_eq!(pptx_out.status, "ok");
        assert_eq!(pptx_out.chunks.len(), 2);
        assert_eq!(pptx_out.chunks[0].location, "슬라이드 1");
        assert_eq!(pptx_out.chunks[1].location, "슬라이드 2");
        assert!(pptx_out.chunks[1].text.contains("경성문화사"));

        // xlsx
        let xlsx_out = parse_file_safe(&dir.join("sample.xlsx"), "xlsx");
        assert_eq!(xlsx_out.status, "ok");
        assert_eq!(xlsx_out.sheet_headers.len(), 1);
        assert_eq!(xlsx_out.sheet_headers[0].sheet, "지출내역");
        assert_eq!(xlsx_out.sheet_headers[0].header, "품의일\t업체명\t금액\t적요");
        assert_eq!(xlsx_out.chunks[0].kind, "sheet_row");
        assert_eq!(xlsx_out.chunks[0].location, "지출내역·2행");
        assert_eq!(
            xlsx_out.chunks[0].text,
            "2026.01.06\t경성문화사\t150000\t예산 집행 사무용품"
        );
    }

    #[test]
    fn test_parse_txt_utf16_bom() {
        let tmp = std::env::temp_dir().join(format!("pf_utf16_test_{}.txt", std::process::id()));
        let text = "한글 UTF-16 테스트";
        let mut bytes = vec![0xFFu8, 0xFEu8];
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&tmp, bytes).unwrap();
        let out = parse_file_safe(&tmp, "txt");
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(out.status, "ok");
        assert_eq!(out.chunks[0].text, text);
    }
}
