use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use cfb::CompoundFile;
use flate2::read::DeflateDecoder;

use crate::parsers::{chunk_paragraphs, hwp_dist, ParseOutput};

const HWPTAG_PARA_TEXT: u32 = 67;

pub fn parse(path: &Path) -> ParseOutput {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return ParseOutput::error("파일을 열 수 없음"),
    };
    let mut comp = match CompoundFile::open(BufReader::new(file)) {
        Ok(c) => c,
        Err(_) => return ParseOutput::error("HWP 파일 구조 오류"),
    };

    let mut header_buf = Vec::new();
    match comp.open_stream("FileHeader") {
        Ok(mut s) => {
            if s.read_to_end(&mut header_buf).is_err() {
                return ParseOutput::error("HWP 헤더 읽기 실패");
            }
        }
        Err(_) => return ParseOutput::error("HWP 헤더 없음"),
    }

    if header_buf.len() < 40 || !header_buf.starts_with(b"HWP Document File") {
        return ParseOutput::error("올바른 HWP 파일이 아님");
    }

    let flags = u32::from_le_bytes([
        header_buf[36],
        header_buf[37],
        header_buf[38],
        header_buf[39],
    ]);
    let is_compressed = (flags & 0x01) != 0;
    let is_encrypted = (flags & 0x02) != 0;
    let is_distribute = (flags & 0x04) != 0;

    if is_encrypted {
        return ParseOutput::encrypted();
    }

    if is_distribute {
        return hwp_dist::parse_distribute(&mut comp, is_compressed);
    }

    let section_paths = collect_section_paths(&comp, "BodyText");
    if section_paths.is_empty() {
        return ParseOutput::no_text();
    }

    let mut paragraphs = Vec::new();
    for sp in section_paths {
        let mut raw = Vec::new();
        let Ok(mut stream) = comp.open_stream(&sp) else {
            continue;
        };
        if stream.read_to_end(&mut raw).is_err() {
            continue;
        }
        let data = if is_compressed {
            let mut dec = DeflateDecoder::new(&raw[..]);
            let mut out = Vec::new();
            if dec.read_to_end(&mut out).is_err() && out.is_empty() {
                continue;
            }
            out
        } else {
            raw
        };
        parse_section_records(&data, &mut paragraphs);
    }

    ParseOutput::ok(chunk_paragraphs(&paragraphs))
}

pub fn collect_section_paths<R: std::io::Read + std::io::Seek>(
    comp: &CompoundFile<R>,
    prefix_dir: &str,
) -> Vec<String> {
    let mut items: Vec<(usize, String)> = Vec::new();
    let target_prefix = format!("/{prefix_dir}/");
    for entry in comp.walk() {
        if !entry.is_stream() {
            continue;
        }
        let p = entry.path().to_string_lossy().replace('\\', "/");
        let Some(rest) = p.strip_prefix(&target_prefix) else {
            continue;
        };
        if let Some(num_str) = rest.strip_prefix("Section") {
            if let Ok(idx) = num_str.parse::<usize>() {
                items.push((idx, format!("{prefix_dir}/{rest}")));
            }
        }
    }
    items.sort_by_key(|(idx, _)| *idx);
    items.into_iter().map(|(_, p)| p).collect()
}

pub fn parse_section_records(data: &[u8], out_paragraphs: &mut Vec<String>) {
    let mut pos = 0usize;
    while pos + 4 <= data.len() {
        let header = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
        pos += 4;
        let tag_id = header & 0x3FF;
        let mut size = ((header >> 20) & 0xFFF) as usize;
        if size == 0xFFF {
            if pos + 4 > data.len() {
                break;
            }
            size = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]])
                as usize;
            pos += 4;
        }
        if pos + size > data.len() {
            break;
        }
        let payload = &data[pos..pos + size];
        pos += size;

        if tag_id == HWPTAG_PARA_TEXT {
            if let Some(text) = decode_para_text(payload) {
                out_paragraphs.push(text);
            }
        }
    }
}

pub(crate) fn decode_para_text(payload: &[u8]) -> Option<String> {
    let unit_count = payload.len() / 2;
    if unit_count == 0 {
        return None;
    }
    let mut units = Vec::with_capacity(unit_count);
    for chunk in payload.chunks_exact(2) {
        units.push(u16::from_le_bytes([chunk[0], chunk[1]]));
    }

    let mut out = String::new();
    let mut i = 0usize;
    while i < units.len() {
        let ch = units[i];
        match ch {
            0 => i += 1,
            10 | 13 => {
                out.push('\n');
                i += 1;
            }
            9 => {
                out.push('\t');
                i = i.saturating_add(8);
            }
            24 => {
                out.push('-');
                i += 1;
            }
            30 | 31 => {
                out.push(' ');
                i += 1;
            }
            25..=29 => {
                i += 1;
            }
            1..=8 | 11 | 12 | 14..=23 => {
                // 인라인·확장 제어 문자 (8글자 단위)
                i = i.saturating_add(8);
            }
            _ => {
                if (0xD800..=0xDBFF).contains(&ch) && i + 1 < units.len() {
                    let lo = units[i + 1];
                    if (0xDC00..=0xDFFF).contains(&lo) {
                        for r in char::decode_utf16([ch, lo]) {
                            if let Ok(c) = r {
                                out.push(c);
                            }
                        }
                        i += 2;
                        continue;
                    }
                }
                if let Some(c) = char::from_u32(ch as u32) {
                    out.push(c);
                }
                i += 1;
            }
        }
    }

    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}
