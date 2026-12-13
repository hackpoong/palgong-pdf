use std::path::Path;

use calamine::{open_workbook_auto, Data, Reader};

use crate::parsers::{ParseOutput, WorkerChunk, WorkerSheetHeader};

const MAX_ROWS_PER_SHEET: usize = 50_000;
const EXCEL_CHUNK_ROWS: usize = 20;

fn flush_sheet_rows(
    sheet_name: &str,
    rows: &mut Vec<(usize, String)>,
    chunks: &mut Vec<WorkerChunk>,
) {
    if rows.is_empty() {
        return;
    }
    let location = if rows.len() == 1 {
        format!("{sheet_name}·{}행", rows[0].0)
    } else {
        format!("{sheet_name}·{}행~{}행", rows[0].0, rows[rows.len() - 1].0)
    };
    // 빈 행은 빈 줄로 채워 "첫 행 번호 + 줄 순서"가 실제 행 번호와 맞게 한다.
    let first_row = rows[0].0;
    let mut lines: Vec<&str> = Vec::with_capacity(EXCEL_CHUNK_ROWS);
    for (row_num, line) in rows.iter() {
        while first_row + lines.len() < *row_num {
            lines.push("");
        }
        lines.push(line.as_str());
    }
    let text = lines.join("\n");
    chunks.push(WorkerChunk {
        location,
        kind: "sheet_row".to_string(),
        text,
    });
    rows.clear();
}

pub fn parse(path: &Path) -> ParseOutput {
    let mut workbook = match open_workbook_auto(path) {
        Ok(wb) => wb,
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("password") || msg.contains("encrypt") {
                return ParseOutput::encrypted();
            }
            return ParseOutput::error("엑셀 파일 열기 실패");
        }
    };

    let sheet_names = workbook.sheet_names();
    if sheet_names.is_empty() {
        return ParseOutput::no_text();
    }

    let mut chunks = Vec::new();
    let mut sheet_headers = Vec::new();

    for sheet_name in sheet_names {
        let Ok(range) = workbook.worksheet_range(&sheet_name) else {
            continue;
        };
        let row_offset = range.start().map(|s| s.0 as usize).unwrap_or(0);
        let mut header_found = false;
        let mut rows_processed = 0usize;
        let mut buf_rows: Vec<(usize, String)> = Vec::with_capacity(EXCEL_CHUNK_ROWS);

        for (idx, row) in range.rows().enumerate() {
            if rows_processed >= MAX_ROWS_PER_SHEET {
                break;
            }
            let cells: Vec<String> = row.iter().map(format_cell).collect();
            let Some(last_non_empty) = cells.iter().rposition(|c| !c.is_empty()) else {
                continue;
            };
            let trimmed_cells = &cells[..=last_non_empty];
            let joined = trimmed_cells.join("\t");
            rows_processed += 1;

            if !header_found {
                header_found = true;
                sheet_headers.push(WorkerSheetHeader {
                    sheet: sheet_name.clone(),
                    header: joined,
                });
            } else {
                let row_num = row_offset + idx + 1;
                // 한 조각은 행 번호 20칸 범위까지(빈 행 포함).
                if let Some(&(first, _)) = buf_rows.first() {
                    if row_num - first >= EXCEL_CHUNK_ROWS {
                        flush_sheet_rows(&sheet_name, &mut buf_rows, &mut chunks);
                    }
                }
                buf_rows.push((row_num, joined));
            }
        }
        flush_sheet_rows(&sheet_name, &mut buf_rows, &mut chunks);
    }

    if chunks.is_empty() && sheet_headers.is_empty() {
        return ParseOutput::no_text();
    }

    // 제목행만 있고 데이터 행이 없는 경우에도 검색 가능하도록 제목행을 조각으로 넣는다
    if chunks.is_empty() && !sheet_headers.is_empty() {
        for sh in &sheet_headers {
            chunks.push(WorkerChunk {
                location: format!("{}·1행", sh.sheet),
                kind: "sheet_row".to_string(),
                text: sh.header.clone(),
            });
        }
    }

    ParseOutput {
        status: "ok".to_string(),
        chunks,
        sheet_headers,
        pages: None,
        error: None,
    }
}

fn format_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => sanitize_cell_text(s),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => format_float(*f),
        Data::Bool(b) => {
            if *b {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        Data::DateTime(dt) => format_excel_serial(dt.as_f64()),
        Data::DateTimeIso(s) => format_iso_date(s),
        Data::DurationIso(s) => sanitize_cell_text(s),
        Data::Error(_) => String::new(),
    }
}

fn sanitize_cell_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\t' | '\r' | '\n' => out.push(' '),
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

fn format_float(f: f64) -> String {
    if !f.is_finite() {
        return String::new();
    }
    if (f - f.trunc()).abs() < 1e-9 && f.abs() < 9_007_199_254_740_992.0 {
        return (f.round() as i64).to_string();
    }
    // 0.8479166666666667 같은 긴 소수는 소수 넷째 자리까지만(끝 0은 뺌).
    let t = format!("{f:.4}");
    let t = t.trim_end_matches('0').trim_end_matches('.');
    t.to_string()
}

fn format_iso_date(s: &str) -> String {
    let t = s.trim();
    let b = t.as_bytes();
    if b.len() >= 10
        && b[..10].is_ascii()
        && b[4] == b'-'
        && b[7] == b'-'
    {
        return format!("{}.{}.{}", &t[0..4], &t[5..7], &t[8..10]);
    }
    sanitize_cell_text(t)
}

fn format_excel_serial(serial: f64) -> String {
    if !serial.is_finite() || serial < 0.0 {
        return String::new();
    }
    let whole = serial.floor() as i64;
    if whole == 0 {
        // 시간만 있는 셀
        let total_secs = (serial * 86_400.0).round() as u64;
        let h = (total_secs / 3600) % 24;
        let m = (total_secs % 3600) / 60;
        return format!("{h:02}:{m:02}");
    }
    if whole == 60 {
        return "1900.02.29".to_string();
    }
    let unix_days = if whole > 60 {
        whole - 25569
    } else {
        whole - 25568
    };
    let (y, m, d) = civil_from_days(unix_days);
    format!("{y:04}.{m:02}.{d:02}")
}

fn civil_from_days(days_since_unix: i64) -> (i64, u64, u64) {
    let z = days_since_unix + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y, m, d)
}
