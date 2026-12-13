//! 미리보기용 문서 모양 (6-6차): 한글·HWPX의 표를 행·칸·병합 그대로 다시 짓는다.
//! 색인에는 쓰지 않고, 미리보기를 열 때 파일에서 바로 읽는다.

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutCell {
    pub row: u16,
    pub col: u16,
    pub row_span: u16,
    pub col_span: u16,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LayoutBlock {
    Para(String),
    Table(Vec<LayoutCell>),
}

impl LayoutBlock {
    pub fn is_table(&self) -> bool {
        matches!(self, LayoutBlock::Table(_))
    }
}

struct TableBuild {
    cells: Vec<LayoutCell>,
    cur: Option<usize>,
}

impl TableBuild {
    fn new() -> Self {
        Self { cells: Vec::new(), cur: None }
    }

    fn push_text(&mut self, text: &str) {
        if let Some(ci) = self.cur {
            let c = &mut self.cells[ci];
            if !c.text.is_empty() {
                c.text.push('\n');
            }
            c.text.push_str(text);
        }
    }
}

/// 표 안의 표는 「칸 | 칸」 줄로 바꿔 바깥 칸의 글자로 넣는다
fn table_as_lines(cells: &[LayoutCell]) -> String {
    let mut sorted: Vec<&LayoutCell> = cells.iter().collect();
    sorted.sort_by_key(|c| (c.row, c.col));
    let mut lines: Vec<String> = Vec::new();
    let mut cur_row = None;
    let mut line: Vec<String> = Vec::new();
    for c in sorted {
        if cur_row != Some(c.row) {
            if !line.is_empty() && line.iter().any(|s| !s.is_empty()) {
                lines.push(line.join(" | "));
            }
            line.clear();
            cur_row = Some(c.row);
        }
        line.push(c.text.replace('\n', " ").trim().to_string());
    }
    if !line.is_empty() && line.iter().any(|s| !s.is_empty()) {
        lines.push(line.join(" | "));
    }
    lines.join("\n")
}

fn finish_table(stack: &mut Vec<TableBuild>, blocks: &mut Vec<LayoutBlock>) {
    let Some(t) = stack.pop() else { return };
    if t.cells.is_empty() {
        return;
    }
    if let Some(parent) = stack.last_mut() {
        let txt = table_as_lines(&t.cells);
        if !txt.is_empty() {
            parent.push_text(&txt);
        }
    } else if t.cells.iter().any(|c| !c.text.trim().is_empty()) {
        blocks.push(LayoutBlock::Table(t.cells));
    }
}

// ───────────────────────── HWP ─────────────────────────

const HWPTAG_PARA_TEXT: u32 = 67;
const HWPTAG_CTRL_HEADER: u32 = 71;
const HWPTAG_LIST_HEADER: u32 = 72;
const HWPTAG_TABLE: u32 = 77;

fn u16_at(p: &[u8], o: usize) -> Option<u16> {
    p.get(o..o + 2).map(|b| u16::from_le_bytes([b[0], b[1]]))
}

/// 한글(HWP) 본문을 문단·표로. 암호·배포용·읽기 실패면 None
pub fn hwp_layout(path: &Path) -> Option<Vec<LayoutBlock>> {
    let file = File::open(path).ok()?;
    let mut comp = cfb::CompoundFile::open(BufReader::new(file)).ok()?;
    let mut hb = Vec::new();
    comp.open_stream("FileHeader").ok()?.read_to_end(&mut hb).ok()?;
    if hb.len() < 40 || !hb.starts_with(b"HWP Document File") {
        return None;
    }
    let flags = u32::from_le_bytes([hb[36], hb[37], hb[38], hb[39]]);
    if flags & 0x06 != 0 {
        return None;
    }
    let compressed = flags & 0x01 != 0;

    let mut blocks = Vec::new();
    for sp in super::hwp::collect_section_paths(&comp, "BodyText") {
        let mut raw = Vec::new();
        let Ok(mut s) = comp.open_stream(&sp) else { continue };
        if s.read_to_end(&mut raw).is_err() {
            continue;
        }
        let data = if compressed {
            let mut dec = flate2::read::DeflateDecoder::new(&raw[..]);
            let mut out = Vec::new();
            if dec.read_to_end(&mut out).is_err() && out.is_empty() {
                continue;
            }
            out
        } else {
            raw
        };
        hwp_section_layout(&data, &mut blocks);
    }
    Some(blocks)
}

fn hwp_section_layout(data: &[u8], blocks: &mut Vec<LayoutBlock>) {
    // (표 레벨, 짓는 중인 표)
    let mut stack: Vec<TableBuild> = Vec::new();
    let mut levels: Vec<u32> = Vec::new();
    let mut pos = 0usize;
    while pos + 4 <= data.len() {
        let h = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
        pos += 4;
        let tag = h & 0x3FF;
        let level = (h >> 10) & 0x3FF;
        let mut size = ((h >> 20) & 0xFFF) as usize;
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
        let p = &data[pos..pos + size];
        pos += size;

        // 표 컨트롤보다 얕거나 같은 레벨이 나오면 그 표는 끝
        while levels.last().is_some_and(|&l| level <= l) {
            levels.pop();
            finish_table(&mut stack, blocks);
        }
        let top_level = levels.last().copied();

        match tag {
            HWPTAG_CTRL_HEADER if p.len() >= 4 && &p[0..4] == b" lbt" => {
                stack.push(TableBuild::new());
                levels.push(level);
            }
            HWPTAG_TABLE => {}
            HWPTAG_LIST_HEADER => {
                let (Some(t), Some(tl)) = (stack.last_mut(), top_level) else { continue };
                if level != tl + 1 {
                    continue;
                }
                // 문단 수·속성 뒤에 칸 주소(열, 행, 열 합침, 행 합침)
                for off in [8usize, 6] {
                    if let (Some(col), Some(row), Some(cs), Some(rs)) =
                        (u16_at(p, off), u16_at(p, off + 2), u16_at(p, off + 4), u16_at(p, off + 6))
                    {
                        if cs >= 1 && rs >= 1 && col < 512 && row < 4096 {
                            t.cells.push(LayoutCell {
                                row,
                                col,
                                row_span: rs,
                                col_span: cs,
                                text: String::new(),
                            });
                            t.cur = Some(t.cells.len() - 1);
                            break;
                        }
                    }
                }
            }
            HWPTAG_PARA_TEXT => {
                let Some(txt) = super::hwp::decode_para_text(p) else { continue };
                match (stack.last_mut(), top_level) {
                    (Some(t), Some(tl)) if level == tl + 2 => t.push_text(&txt),
                    (None, _) => blocks.push(LayoutBlock::Para(txt)),
                    // 표 안 글상자 등 깊은 곳의 글자는 지금 칸에 붙임
                    (Some(t), _) => t.push_text(&txt),
                }
            }
            _ => {}
        }
    }
    while !levels.is_empty() {
        levels.pop();
        finish_table(&mut stack, blocks);
    }
}

// ───────────────────────── HWPX ─────────────────────────

fn attr_u16(e: &quick_xml::events::BytesStart, name: &str) -> Option<u16> {
    e.attributes()
        .flatten()
        .find(|a| a.key.local_name().as_ref() == name)
        .and_then(|a| a.value.trim().parse().ok())
}

/// HWPX 본문을 문단·표로
pub fn hwpx_layout(path: &Path) -> Option<Vec<LayoutBlock>> {
    let file = File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(BufReader::new(file)).ok()?;
    let mut sections: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index(i) else { continue };
        let Ok(name) = entry.name() else { continue };
        let name = name.into_owned();
        let lower = name.to_ascii_lowercase();
        if let Some(n) = lower
            .strip_prefix("contents/section")
            .and_then(|r| r.strip_suffix(".xml"))
            .and_then(|r| r.parse::<usize>().ok())
        {
            sections.push((n, name));
        }
    }
    sections.sort();
    if sections.is_empty() {
        return None;
    }

    let mut blocks = Vec::new();
    for (_, name) in sections {
        let Ok(entry) = archive.by_name(&name) else { continue };
        let mut reader = Reader::from_reader(BufReader::new(entry));
        reader.config_mut().trim_text(false);
        let mut buf = Vec::new();
        let mut in_t = false;
        let mut paras: Vec<String> = Vec::new();
        let mut stack: Vec<TableBuild> = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => match e.local_name().as_ref() {
                    "tbl" => stack.push(TableBuild::new()),
                    "tc" => {
                        if let Some(t) = stack.last_mut() {
                            t.cells.push(LayoutCell {
                                row: 0,
                                col: 0,
                                row_span: 1,
                                col_span: 1,
                                text: String::new(),
                            });
                            t.cur = Some(t.cells.len() - 1);
                        }
                    }
                    "p" => paras.push(String::new()),
                    "t" => in_t = true,
                    "tab" | "fwSpace" => {
                        if let Some(p) = paras.last_mut() {
                            p.push(' ');
                        }
                    }
                    "lineBreak" => {
                        if let Some(p) = paras.last_mut() {
                            p.push('\n');
                        }
                    }
                    _ => {}
                },
                Ok(Event::Empty(e)) => match e.local_name().as_ref() {
                    "cellAddr" | "cellSpan" => {
                        if let Some(c) = stack.last_mut().and_then(|t| {
                            let ci = t.cur?;
                            t.cells.get_mut(ci)
                        }) {
                            if e.local_name().as_ref() == "cellAddr" {
                                c.col = attr_u16(&e, "colAddr").unwrap_or(c.col);
                                c.row = attr_u16(&e, "rowAddr").unwrap_or(c.row);
                            } else {
                                c.col_span = attr_u16(&e, "colSpan").unwrap_or(1).max(1);
                                c.row_span = attr_u16(&e, "rowSpan").unwrap_or(1).max(1);
                            }
                        }
                    }
                    "tab" | "fwSpace" => {
                        if let Some(p) = paras.last_mut() {
                            p.push(' ');
                        }
                    }
                    "lineBreak" => {
                        if let Some(p) = paras.last_mut() {
                            p.push('\n');
                        }
                    }
                    _ => {}
                },
                Ok(Event::Text(e)) if in_t => {
                    if let Some(p) = paras.last_mut() {
                        p.push_str(&e.xml10_content());
                    }
                }
                Ok(Event::CData(e)) if in_t => {
                    if let Some(p) = paras.last_mut() {
                        p.push_str(&e);
                    }
                }
                Ok(Event::GeneralRef(e)) if in_t => {
                    if let Some(p) = paras.last_mut() {
                        super::append_general_ref(p, &e);
                    }
                }
                Ok(Event::End(e)) => match e.local_name().as_ref() {
                    "t" => in_t = false,
                    "p" => {
                        let p = paras.pop().unwrap_or_default();
                        let p = p.trim();
                        if !p.is_empty() {
                            if let Some(t) = stack.last_mut() {
                                t.push_text(p);
                            } else if let Some(outer) = paras.last_mut() {
                                // 문단 안 글상자의 문단 → 바깥 문단에 이어 붙임
                                if !outer.is_empty() {
                                    outer.push('\n');
                                }
                                outer.push_str(p);
                            } else {
                                blocks.push(LayoutBlock::Para(p.to_string()));
                            }
                        }
                    }
                    "tbl" => finish_table(&mut stack, &mut blocks),
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
        while !stack.is_empty() {
            finish_table(&mut stack, &mut blocks);
        }
    }
    Some(blocks)
}

/// 확장자에 맞는 모양 읽기. 표가 하나도 없으면 None (지금 방식 그대로 보여 줌)
pub fn read_layout(path: &Path, ext: &str) -> Option<Vec<LayoutBlock>> {
    let blocks = match ext {
        "hwp" => hwp_layout(path)?,
        "hwpx" => hwpx_layout(path)?,
        _ => return None,
    };
    if blocks.iter().any(LayoutBlock::is_table) {
        Some(blocks)
    } else {
        None
    }
}
