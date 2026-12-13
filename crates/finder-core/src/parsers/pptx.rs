use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

use crate::parsers::{append_general_ref, ParseOutput, WorkerChunk};

pub fn parse(path: &Path) -> ParseOutput {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return ParseOutput::error("파일을 열 수 없음"),
    };
    let mut archive = match ZipArchive::new(BufReader::new(file)) {
        Ok(a) => a,
        Err(_) => return ParseOutput::error("PPTX 압축 해제 실패"),
    };

    let mut slides: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index(i) else {
            continue;
        };
        let Ok(name_cow) = entry.name() else {
            continue;
        };
        let name = name_cow.into_owned();
        let lower = name.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("ppt/slides/slide") {
            if let Some(num_str) = rest.strip_suffix(".xml") {
                if let Ok(n) = num_str.parse::<usize>() {
                    slides.push((n, name));
                }
            }
        }
    }
    slides.sort_by_key(|(n, _)| *n);

    if slides.is_empty() {
        return ParseOutput::no_text();
    }

    let mut chunks = Vec::new();
    for (slide_num, name) in slides {
        let Ok(entry) = archive.by_name(&name) else {
            continue;
        };
        let mut reader = Reader::from_reader(BufReader::new(entry));
        reader.config_mut().trim_text(false);

        let mut buf = Vec::new();
        let mut in_t = false;
        let mut para_buf = String::new();
        let mut slide_paras = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => match e.local_name().as_ref() {
                    "p" => para_buf.clear(),
                    "t" => in_t = true,
                    "tab" => para_buf.push('\t'),
                    "br" => para_buf.push('\n'),
                    _ => {}
                },
                Ok(Event::Empty(e)) => match e.local_name().as_ref() {
                    "tab" => para_buf.push('\t'),
                    "br" => para_buf.push('\n'),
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
                            slide_paras.push(p.to_string());
                        }
                        para_buf.clear();
                    }
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }

        if !slide_paras.is_empty() {
            chunks.push(WorkerChunk {
                location: format!("슬라이드 {slide_num}"),
                kind: "text".to_string(),
                text: slide_paras.join("\n"),
            });
        }
    }

    ParseOutput::ok(chunks)
}
