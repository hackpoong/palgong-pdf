use std::path::Path;

use crate::parsers::{ParseOutput, WorkerChunk};

const MIN_AVG_CHARS_PER_PAGE: usize = 20;

pub fn parse(path: &Path) -> ParseOutput {
    let pages = match pdf_extract::extract_text_by_pages(path) {
        Ok(p) => p,
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("encrypt") || msg.contains("password") || msg.contains("decrypt") {
                return ParseOutput::encrypted();
            }
            return ParseOutput::error("PDF 텍스트 추출 실패");
        }
    };

    let page_count = pages.len();
    if page_count == 0 {
        return ParseOutput::no_text();
    }

    let total_chars: usize = pages
        .iter()
        .map(|p| p.chars().filter(|c| !c.is_whitespace()).count())
        .sum();

    if total_chars < page_count * MIN_AVG_CHARS_PER_PAGE {
        return ParseOutput::pending_ocr(page_count);
    }

    let mut chunks = Vec::with_capacity(page_count);
    for (idx, page_text) in pages.into_iter().enumerate() {
        let trimmed = page_text.trim();
        if trimmed.is_empty() {
            continue;
        }
        chunks.push(WorkerChunk {
            location: format!("{}쪽", idx + 1),
            kind: "text".to_string(),
            text: trimmed.to_string(),
        });
    }

    if chunks.is_empty() {
        return ParseOutput::pending_ocr(page_count);
    }

    ParseOutput {
        status: "ok".to_string(),
        chunks,
        sheet_headers: Vec::new(),
        pages: Some(page_count),
        error: None,
    }
}
