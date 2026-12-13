use std::path::Path;

use encoding_rs::{EUC_KR, UTF_16BE, UTF_16LE};

use crate::parsers::{chunk_paragraphs, ParseOutput};

pub fn parse(path: &Path) -> ParseOutput {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return ParseOutput::error("파일을 열 수 없음"),
    };
    if bytes.is_empty() {
        return ParseOutput::no_text();
    }

    let decoded = decode_bytes(&bytes);
    let paragraphs: Vec<String> = decoded
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();

    ParseOutput::ok(chunk_paragraphs(&paragraphs))
}

pub fn decode_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }

    // 앞부분(최대 64KB)으로 UTF-8 유효성 판별, 아니면 CP949(EUC_KR)
    let sample_len = bytes.len().min(65536);
    let is_utf8 = match std::str::from_utf8(&bytes[..sample_len]) {
        Ok(_) => std::str::from_utf8(bytes).is_ok(),
        Err(e) => e.error_len().is_none() && std::str::from_utf8(bytes).is_ok(),
    };

    if is_utf8 {
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        let (cow, _, _) = EUC_KR.decode(bytes);
        cow.into_owned()
    }
}
