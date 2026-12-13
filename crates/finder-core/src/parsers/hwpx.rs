use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

use crate::parsers::{append_general_ref, chunk_paragraphs, ParseOutput};

pub fn parse(path: &Path) -> ParseOutput {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return ParseOutput::error("파일을 열 수 없음"),
    };
    let mut archive = match ZipArchive::new(BufReader::new(file)) {
        Ok(a) => a,
        Err(_) => return ParseOutput::error("HWPX 압축 해제 실패"),
    };

    let mut sections: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index(i) else {
            continue;
        };
        let Ok(name_cow) = entry.name() else {
            continue;
        };
        let name = name_cow.into_owned();
        let lower = name.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("contents/section") {
            if let Some(num_str) = rest.strip_suffix(".xml") {
                if let Ok(n) = num_str.parse::<usize>() {
                    sections.push((n, name));
                }
            }
        }
    }
    sections.sort_by_key(|(n, _)| *n);

    if sections.is_empty() {
        return ParseOutput::no_text();
    }

    let mut paragraphs = Vec::new();
    for (_, name) in sections {
        let Ok(entry) = archive.by_name(&name) else {
            continue;
        };
        let mut reader = Reader::from_reader(BufReader::new(entry));
        reader.config_mut().trim_text(false);

        let mut buf = Vec::new();
        let mut in_t = false;
        let mut para_buf = String::new();
        let mut row_stack: Vec<Vec<String>> = Vec::new();
        let mut cell_stack: Vec<String> = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => match e.local_name().as_ref() {
                    "tr" => row_stack.push(Vec::new()),
                    "tc" => cell_stack.push(String::new()),
                    "p" => para_buf.clear(),
                    "t" => in_t = true,
                    "tab" => para_buf.push('\t'),
                    "lineBreak" => para_buf.push('\n'),
                    "fwSpace" => para_buf.push(' '),
                    _ => {}
                },
                Ok(Event::Empty(e)) => match e.local_name().as_ref() {
                    "tab" => para_buf.push('\t'),
                    "lineBreak" => para_buf.push('\n'),
                    "fwSpace" => para_buf.push(' '),
                    _ => {}
                },
                Ok(Event::Text(e)) if in_t => {
                    para_buf.push_str(&e.xml10_content());
                }
                Ok(Event::CData(e)) if in_t => {
                    para_buf.push_str(&e);
                }
                Ok(Event::GeneralRef(e)) if in_t => {
                    append_general_ref(&mut para_buf, &e);
                }
                Ok(Event::End(e)) => match e.local_name().as_ref() {
                    "t" => in_t = false,
                    "p" => {
                        let p = para_buf.trim();
                        if !p.is_empty() {
                            if let Some(cell) = cell_stack.last_mut() {
                                if !cell.is_empty() {
                                    cell.push(' ');
                                }
                                cell.push_str(p);
                            } else {
                                paragraphs.push(p.to_string());
                            }
                        }
                        para_buf.clear();
                    }
                    "tc" => {
                        let cell = cell_stack.pop().unwrap_or_default();
                        if let Some(row) = row_stack.last_mut() {
                            row.push(cell);
                        }
                    }
                    "tr" => {
                        let row = row_stack.pop().unwrap_or_default();
                        if row.iter().any(|c| !c.trim().is_empty()) {
                            let line = row
                                .into_iter()
                                .map(|c| c.trim().to_string())
                                .collect::<Vec<_>>()
                                .join(" | ");
                            paragraphs.push(line);
                        }
                    }
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    ParseOutput::ok(chunk_paragraphs(&paragraphs))
}
