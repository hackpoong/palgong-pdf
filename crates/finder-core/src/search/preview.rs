use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::db::decompress_chunk_text;
use crate::search::query::parse_query;
use crate::search::snippet::{highlight_parts_lowered, HighlightPart};

pub const MAX_PREVIEW_CHARS: usize = 200_000;
const MAX_EXCEL_MATCH_ROWS_PER_SHEET: usize = 200;
const MAX_EXCEL_DEFAULT_ROWS_PER_SHEET: usize = 50;
const MAX_CACHE_DOCS: usize = 8;
const MAX_CACHE_DOC_BYTES: usize = 8 * 1024 * 1024;
const MAX_CACHE_TOTAL_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PreviewBlock {
    Sep {
        label: String,
    },
    Text {
        parts: Vec<HighlightPart>,
        hit: Vec<usize>,
    },
    Table {
        sheet: String,
        header: Vec<String>,
        rows: Vec<PreviewTableRow>,
    },
    /// 한글·HWPX 표 (6-6차): 행마다 칸, 칸마다 합침 수
    Grid {
        rows: Vec<Vec<GridCell>>,
        hit: Vec<usize>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GridCell {
    pub parts: Vec<HighlightPart>,
    pub cs: u16,
    pub rs: u16,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTableRow {
    pub row: usize,
    pub cells: Vec<Vec<HighlightPart>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrInfo {
    pub pages: usize,
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResponse {
    pub file_id: i64,
    pub path: String,
    pub name: String,
    pub ext: String,
    pub status: String,
    pub chars: i64,
    pub truncated: bool,
    pub hit_count: usize,
    pub ocr: Option<OcrInfo>,
    pub blocks: Vec<PreviewBlock>,
}

pub fn fetch_ocr_info(conn: &Connection, doc_id: i64) -> Option<OcrInfo> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT COALESCE(pages_done, 0), COALESCE(partial, 0)
             FROM ocr_docs
             WHERE doc_id = ?1 AND finished_at IS NOT NULL",
        )
        .ok()?;
    stmt.query_row(params![doc_id], |r| {
        let pages: i64 = r.get(0)?;
        let partial: i64 = r.get(1)?;
        Ok(OcrInfo {
            pages: pages.max(0) as usize,
            partial: partial != 0,
        })
    })
    .optional()
    .ok()
    .flatten()
}

#[derive(Clone)]
struct CachedChunk {
    location: String,
    text: String,
}

struct CachedDoc {
    doc_id: i64,
    is_full: bool,
    char_count: i64,
    chunks: Vec<CachedChunk>,
    sheet_headers: HashMap<String, Vec<String>>,
    approx_bytes: usize,
}

#[derive(Default)]
pub struct PreviewCache {
    entries: Mutex<VecDeque<Arc<CachedDoc>>>,
}

impl PreviewCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.clear();
        }
    }

    fn get(&self, doc_id: i64) -> Option<Arc<CachedDoc>> {
        let mut guard = self.entries.lock().ok()?;
        let pos = guard.iter().position(|e| e.doc_id == doc_id)?;
        let item = guard.remove(pos)?;
        guard.push_back(item.clone());
        Some(item)
    }

    fn put(&self, doc: Arc<CachedDoc>) {
        if doc.approx_bytes > MAX_CACHE_DOC_BYTES {
            return;
        }
        let Ok(mut guard) = self.entries.lock() else {
            return;
        };
        if let Some(pos) = guard.iter().position(|e| e.doc_id == doc.doc_id) {
            guard.remove(pos);
        }
        guard.push_back(doc);
        let mut total_bytes: usize = guard.iter().map(|e| e.approx_bytes).sum();
        while guard.len() > MAX_CACHE_DOCS || total_bytes > MAX_CACHE_TOTAL_BYTES {
            if let Some(removed) = guard.pop_front() {
                total_bytes = total_bytes.saturating_sub(removed.approx_bytes);
            } else {
                break;
            }
        }
    }
}

fn load_doc_data(
    conn: &Connection,
    doc_id: i64,
    is_excel: bool,
    cache: Option<&PreviewCache>,
) -> Result<Arc<CachedDoc>, String> {
    if let Some(c) = cache {
        if let Some(cached) = c.get(doc_id) {
            if cached.is_full || !is_excel {
                return Ok(cached);
            }
        }
    }

    let char_count: i64 = conn
        .query_row(
            "SELECT char_count FROM docs WHERE id = ?1",
            params![doc_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(0);

    let mut sheet_headers = HashMap::new();
    if is_excel {
        let mut stmt_h = conn
            .prepare_cached("SELECT sheet, header_row FROM sheet_headers WHERE doc_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt_h
            .query_map(params![doc_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (sheet, header_row) = r.map_err(|e| e.to_string())?;
            let cols = if header_row.is_empty() {
                Vec::new()
            } else {
                header_row.split('\t').map(|s| s.to_string()).collect()
            };
            sheet_headers.insert(sheet, cols);
        }
    }

    let mut stmt_c = conn
        .prepare_cached("SELECT location, text FROM chunks WHERE doc_id = ?1 ORDER BY seq ASC")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt_c.query(params![doc_id]).map_err(|e| e.to_string())?;

    let mut chunks = Vec::new();
    let mut acc_chars = 0usize;
    let mut approx_bytes = 0usize;
    let mut is_full = true;

    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let location: String = row.get(0).map_err(|e| e.to_string())?;
        let blob: Vec<u8> = row.get(1).map_err(|e| e.to_string())?;
        let text = decompress_chunk_text(&blob)?;
        let text_chars = text.chars().count();
        approx_bytes += location.len() + text.len() + 64;
        chunks.push(CachedChunk { location, text });
        acc_chars += text_chars;
        if !is_excel && acc_chars >= MAX_PREVIEW_CHARS {
            // 20만 자를 넘겼으므로 나머지 조각은 읽지 않고 중단
            if rows.next().map_err(|e| e.to_string())?.is_some() {
                is_full = false;
            }
            break;
        }
    }

    let doc = Arc::new(CachedDoc {
        doc_id,
        is_full,
        char_count,
        chunks,
        sheet_headers,
        approx_bytes,
    });
    if let Some(c) = cache {
        c.put(doc.clone());
    }
    Ok(doc)
}

fn truncate_to_chars(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &s[..byte_idx],
        None => s,
    }
}

fn parse_sheet_location(location: &str) -> (&str, usize) {
    if let Some((sheet, range_part)) = location.rsplit_once('·') {
        let first_token = range_part.split('~').next().unwrap_or("");
        if let Some(num_str) = first_token.strip_suffix('행') {
            if let Ok(first_row) = num_str.parse::<usize>() {
                return (sheet, first_row);
            }
        }
        return (sheet, 1);
    }
    (location, 1)
}

fn build_text_preview(
    doc: &CachedDoc,
    ext: &str,
    lowered_terms: &[Vec<char>],
) -> (Vec<PreviewBlock>, usize, bool) {
    let show_sep = matches!(ext, "pdf" | "pptx" | "ppt");
    let mut blocks = Vec::new();
    let mut hit_counter = 0usize;
    let mut used_chars = 0usize;
    let mut truncated = !doc.is_full;

    for chunk in &doc.chunks {
        if used_chars >= MAX_PREVIEW_CHARS {
            truncated = true;
            break;
        }
        let remaining = MAX_PREVIEW_CHARS - used_chars;
        let chunk_chars = chunk.text.chars().count();
        let text_slice = if chunk_chars > remaining {
            truncated = true;
            truncate_to_chars(&chunk.text, remaining)
        } else {
            chunk.text.as_str()
        };
        let slice_chars = text_slice.chars().count();
        if slice_chars == 0 {
            continue;
        }
        used_chars += slice_chars;

        if show_sep && !chunk.location.is_empty() {
            blocks.push(PreviewBlock::Sep {
                label: chunk.location.clone(),
            });
        }

        let parts = highlight_parts_lowered(text_slice, lowered_terms);
        let mut hit = Vec::new();
        for p in &parts {
            if p.1 {
                hit.push(hit_counter);
                hit_counter += 1;
            }
        }
        blocks.push(PreviewBlock::Text { parts, hit });

        if truncated {
            break;
        }
    }

    (blocks, hit_counter, truncated)
}

fn contains_any_term(haystack: &str, term_strs: &[String], all_case_invariant: bool) -> bool {
    if all_case_invariant {
        term_strs.iter().any(|t| haystack.contains(t))
    } else {
        let lower = haystack.to_lowercase();
        term_strs.iter().any(|t| lower.contains(t))
    }
}

fn build_excel_preview(
    doc: &CachedDoc,
    lowered_terms: &[Vec<char>],
    term_strs: &[String],
) -> (Vec<PreviewBlock>, usize, bool) {
    let has_query = !term_strs.is_empty();
    let all_case_invariant = term_strs.iter().all(|t| {
        t.chars().all(|c| {
            !c.is_ascii_alphabetic()
                && c.to_lowercase().next() == Some(c)
                && c.to_uppercase().next() == Some(c)
        })
    });
    let row_cap = if has_query {
        MAX_EXCEL_MATCH_ROWS_PER_SHEET
    } else {
        MAX_EXCEL_DEFAULT_ROWS_PER_SHEET
    };

    let mut sheet_order: Vec<String> = Vec::new();
    let mut sheet_rows: HashMap<String, Vec<PreviewTableRow>> = HashMap::new();
    let mut hit_count = 0usize;
    let mut used_chars = 0usize;
    let mut truncated = false;

    for chunk in &doc.chunks {
        if truncated {
            break;
        }
        let (sheet_name, first_row) = parse_sheet_location(&chunk.location);
        let rows_vec = sheet_rows.entry(sheet_name.to_string()).or_insert_with(|| {
            sheet_order.push(sheet_name.to_string());
            Vec::new()
        });
        if rows_vec.len() >= row_cap {
            continue;
        }

        if has_query && !contains_any_term(&chunk.text, term_strs, all_case_invariant) {
            continue;
        }

        for (line_idx, line) in chunk.text.split('\n').enumerate() {
            if rows_vec.len() >= row_cap {
                break;
            }
            if line.is_empty() {
                continue;
            }
            if has_query && !contains_any_term(line, term_strs, all_case_invariant) {
                continue;
            }

            let line_chars = line.chars().count();
            if used_chars + line_chars > MAX_PREVIEW_CHARS && used_chars > 0 {
                truncated = true;
                break;
            }
            used_chars += line_chars;

            let cells: Vec<Vec<HighlightPart>> = line
                .split('\t')
                .map(|cell| {
                    let parts = highlight_parts_lowered(cell, lowered_terms);
                    for p in &parts {
                        if p.1 {
                            hit_count += 1;
                        }
                    }
                    parts
                })
                .collect();

            rows_vec.push(PreviewTableRow {
                row: first_row + line_idx,
                cells,
            });
        }
    }

    let mut blocks = Vec::new();
    for sheet in sheet_order {
        let rows = sheet_rows.remove(&sheet).unwrap_or_default();
        if rows.is_empty() {
            continue;
        }
        let header = doc.sheet_headers.get(&sheet).cloned().unwrap_or_default();
        blocks.push(PreviewBlock::Sep {
            label: sheet.clone(),
        });
        blocks.push(PreviewBlock::Table {
            sheet,
            header,
            rows,
        });
    }

    (blocks, hit_count, truncated)
}

pub fn get_preview(
    conn: &Connection,
    cache: Option<&PreviewCache>,
    file_id: i64,
    q: &str,
) -> Result<PreviewResponse, String> {
    let row: Option<(String, String, String, Option<i64>, String)> = conn
        .query_row(
            "SELECT path, name, ext, doc_id, status FROM files WHERE id = ?1",
            params![file_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((path, name, ext, doc_id_opt, status)) = row else {
        return Err("파일을 찾을 수 없습니다.".to_string());
    };

    let Some(doc_id) = doc_id_opt else {
        return Ok(PreviewResponse {
            file_id,
            path,
            name,
            ext,
            status,
            chars: 0,
            truncated: false,
            hit_count: 0,
            ocr: None,
            blocks: Vec::new(),
        });
    };

    if status != "ok" {
        return Ok(PreviewResponse {
            file_id,
            path,
            name,
            ext,
            status,
            chars: 0,
            truncated: false,
            hit_count: 0,
            ocr: None,
            blocks: Vec::new(),
        });
    }

    let ocr = fetch_ocr_info(conn, doc_id);
    let ext_lower = ext.to_ascii_lowercase();
    let is_excel = ext_lower == "xlsx" || ext_lower == "xls";
    let doc = load_doc_data(conn, doc_id, is_excel, cache)?;

    let parsed = parse_query(q);
    let term_strs: Vec<String> = parsed
        .includes
        .iter()
        .map(|t| t.raw.to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let lowered_terms: Vec<Vec<char>> = term_strs
        .iter()
        .map(|s| s.chars().collect())
        .collect();

    let (blocks, hit_count, truncated) = if is_excel {
        build_excel_preview(&doc, &lowered_terms, &term_strs)
    } else {
        build_text_preview(&doc, &ext_lower, &lowered_terms)
    };

    Ok(PreviewResponse {
        file_id,
        path,
        name,
        ext,
        status,
        chars: doc.char_count,
        truncated,
        hit_count,
        ocr,
        blocks,
    })
}

/// 표 모양을 다시 지을 문서면 (경로, 확장자). 한글·HWPX만 (6-6차)
pub fn layout_target(res: &PreviewResponse) -> Option<(String, String)> {
    if res.status != "ok" {
        return None;
    }
    let ext = res.ext.to_ascii_lowercase();
    if ext != "hwp" && ext != "hwpx" {
        return None;
    }
    Some((res.path.clone(), ext))
}

/// 파일에서 읽은 표 모양(`parsers::layout::read_layout`, 작업 프로세스에서 읽음)으로 미리보기 글을 바꾼다.
/// 표가 없으면 그대로 둔다.
pub fn apply_layout(res: &mut PreviewResponse, q: &str, layout: &[crate::parsers::layout::LayoutBlock]) {
    let parsed = parse_query(q);
    let lowered_terms: Vec<Vec<char>> = parsed
        .includes
        .iter()
        .map(|t| t.raw.to_lowercase())
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().collect())
        .collect();
    let (blocks, hits, truncated) = build_layout_preview(layout, &lowered_terms);
    if blocks.is_empty() {
        return;
    }
    res.blocks = blocks;
    res.hit_count = hits;
    res.truncated = truncated;
}

fn build_layout_preview(
    layout: &[crate::parsers::layout::LayoutBlock],
    lowered_terms: &[Vec<char>],
) -> (Vec<PreviewBlock>, usize, bool) {
    use crate::parsers::layout::LayoutBlock;
    let mut blocks = Vec::new();
    let mut hit_counter = 0usize;
    let mut used = 0usize;
    let mut para_buf = String::new();
    let mut truncated = false;

    let mut take_hits = |parts: &[HighlightPart], hit: &mut Vec<usize>| {
        for p in parts {
            if p.1 {
                hit.push(hit_counter);
                hit_counter += 1;
            }
        }
    };
    let flush = |buf: &mut String, blocks: &mut Vec<PreviewBlock>, take: &mut dyn FnMut(&[HighlightPart], &mut Vec<usize>)| {
        if buf.is_empty() {
            return;
        }
        let parts = highlight_parts_lowered(buf, lowered_terms);
        let mut hit = Vec::new();
        take(&parts, &mut hit);
        blocks.push(PreviewBlock::Text { parts, hit });
        buf.clear();
    };

    for b in layout {
        if used >= MAX_PREVIEW_CHARS {
            truncated = true;
            break;
        }
        match b {
            LayoutBlock::Para(p) => {
                if !para_buf.is_empty() {
                    para_buf.push(char::from(10u8));
                }
                para_buf.push_str(p);
                used += p.chars().count();
            }
            LayoutBlock::Table(cells) => {
                flush(&mut para_buf, &mut blocks, &mut take_hits);
                let mut sorted: Vec<_> = cells.iter().collect();
                sorted.sort_by_key(|c| (c.row, c.col));
                let mut rows: Vec<Vec<GridCell>> = Vec::new();
                let mut cur_row = None;
                let mut hit = Vec::new();
                for c in sorted {
                    if cur_row != Some(c.row) {
                        rows.push(Vec::new());
                        cur_row = Some(c.row);
                    }
                    used += c.text.chars().count();
                    let parts = highlight_parts_lowered(&c.text, lowered_terms);
                    take_hits(&parts, &mut hit);
                    if let Some(r) = rows.last_mut() {
                        r.push(GridCell { parts, cs: c.col_span, rs: c.row_span });
                    }
                }
                blocks.push(PreviewBlock::Grid { rows, hit });
            }
        }
    }
    flush(&mut para_buf, &mut blocks, &mut take_hits);
    (blocks, hit_counter, truncated)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PdfOpenHint {
    pub page: Option<usize>,
    pub find: Option<String>,
}

/// PDF 파일 청크에서 검색어가 처음 나온 쪽 번호와 해당 쪽 본문의 첫 일치 낱말을 찾는다
pub fn find_pdf_open_hint(
    conn: &Connection,
    file_id: i64,
    q: &str,
) -> Result<PdfOpenHint, String> {
    let trimmed_q = q.trim();
    if trimmed_q.is_empty() {
        return Ok(PdfOpenHint::default());
    }
    let parsed = parse_query(trimmed_q);
    let term_strs: Vec<String> = parsed
        .includes
        .iter()
        .map(|t| t.raw.to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if term_strs.is_empty() {
        return Ok(PdfOpenHint::default());
    }

    let doc_id_opt: Option<i64> = conn
        .query_row(
            "SELECT doc_id FROM files WHERE id = ?1 AND status = 'ok'",
            params![file_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let Some(doc_id) = doc_id_opt else {
        return Ok(PdfOpenHint::default());
    };

    let all_case_invariant = term_strs.iter().all(|t| {
        t.chars().all(|c| {
            !c.is_ascii_alphabetic()
                && c.to_lowercase().next() == Some(c)
                && c.to_uppercase().next() == Some(c)
        })
    });

    let words: Vec<String> = trimmed_q
        .split_whitespace()
        .filter(|w| !w.starts_with('-'))
        .map(|w| w.trim_matches('"').to_string())
        .filter(|w| !w.is_empty())
        .collect();

    let mut stmt = conn
        .prepare_cached("SELECT location, text FROM chunks WHERE doc_id = ?1 ORDER BY seq ASC")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![doc_id]).map_err(|e| e.to_string())?;

    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let location: String = row.get(0).map_err(|e| e.to_string())?;
        let blob: Vec<u8> = row.get(1).map_err(|e| e.to_string())?;
        let text = decompress_chunk_text(&blob)?;
        if !contains_any_term(&text, &term_strs, all_case_invariant) {
            continue;
        }
        let page = location
            .trim()
            .strip_suffix('쪽')
            .and_then(|s| s.trim().parse::<usize>().ok())
            .filter(|&n| n >= 1);
        let lower_text = text.to_lowercase();
        let find = words
            .iter()
            .find(|w| lower_text.contains(&w.to_lowercase()))
            .cloned();
        return Ok(PdfOpenHint { page, find });
    }

    Ok(PdfOpenHint::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_db, ContentSaveItem, ContentSaveOutcome, ScannedFile};
    use crate::parsers::{WorkerChunk, WorkerSheetHeader};

    #[test]
    fn test_preview_hits_sep_excel_and_encrypted() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_preview_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let db_path = temp_dir.join("index.db");

        let (writer, reader) = open_db(&db_path).unwrap();
        let gen = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![
                    ScannedFile {
                        path: r"D:\fx\문서.pdf".into(),
                        name: "문서.pdf".into(),
                        ext: "pdf".into(),
                        size: 100,
                        mtime: 1000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\집계.xlsx".into(),
                        name: "집계.xlsx".into(),
                        ext: "xlsx".into(),
                        size: 200,
                        mtime: 2000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\비밀.hwp".into(),
                        name: "비밀.hwp".into(),
                        ext: "hwp".into(),
                        size: 300,
                        mtime: 3000,
                        root_priority: 0,
                    },
                ],
                vec![],
                gen,
            )
            .unwrap();

        writer
            .save_content_batch(vec![
                ContentSaveItem {
                    file_id: 1,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "h1".into(),
                        chunks: vec![
                            WorkerChunk {
                                location: "1쪽".into(),
                                kind: "text".into(),
                                text: "첫째 경성 안내 경성".into(),
                            },
                            WorkerChunk {
                                location: "2쪽".into(),
                                kind: "text".into(),
                                text: "둘째 경성문화사".into(),
                            },
                        ],
                        sheet_headers: vec![],
                    },
                },
                ContentSaveItem {
                    file_id: 2,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "h2".into(),
                        chunks: vec![WorkerChunk {
                            location: "시트1·2행~3행".into(),
                            kind: "sheet_row".into(),
                            text: "2026.01.01\t일반\n2026.01.06\t경성문화사".into(),
                        }],
                        sheet_headers: vec![WorkerSheetHeader {
                            sheet: "시트1".into(),
                            header: "일자\t업체".into(),
                        }],
                    },
                },
                ContentSaveItem {
                    file_id: 3,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "encrypted".into(),
                        error: None,
                    },
                },
            ])
            .unwrap();

        let cache = PreviewCache::new();
        let pdf_prev = reader
            .with_conn(|c| get_preview(c, Some(&cache), 1, "경성"))
            .unwrap();
        assert_eq!(pdf_prev.hit_count, 3);
        assert!(!pdf_prev.truncated);
        assert_eq!(
            pdf_prev.blocks[0],
            PreviewBlock::Sep {
                label: "1쪽".into()
            }
        );
        match &pdf_prev.blocks[1] {
            PreviewBlock::Text { hit, .. } => assert_eq!(hit, &vec![0, 1]),
            _ => panic!("expected text block"),
        }
        match &pdf_prev.blocks[3] {
            PreviewBlock::Text { hit, .. } => assert_eq!(hit, &vec![2]),
            _ => panic!("expected text block"),
        }

        let xls_prev = reader
            .with_conn(|c| get_preview(c, Some(&cache), 2, "경성"))
            .unwrap();
        assert_eq!(xls_prev.hit_count, 1);
        match &xls_prev.blocks[1] {
            PreviewBlock::Table { sheet, header, rows } => {
                assert_eq!(sheet, "시트1");
                assert_eq!(header, &vec!["일자", "업체"]);
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].row, 3);
            }
            _ => panic!("expected table block"),
        }

        let enc_prev = reader
            .with_conn(|c| get_preview(c, Some(&cache), 3, "경성"))
            .unwrap();
        assert_eq!(enc_prev.status, "encrypted");
        assert!(enc_prev.blocks.is_empty());

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
