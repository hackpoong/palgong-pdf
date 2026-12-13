//! 표 미리보기 방안 비교용 시제품 (6-6차 조사). 앱에는 들어가지 않는다.
//! 사용: cargo run --release -p finder-core --example tableproto -- <입력 폴더> <출력 폴더>
//! 결과: 출력 폴더에 compare.html (방안별 모양) + 걸린 시간

use std::fmt::Write as _;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

use finder_core::parsers;

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

// ───────────── 지금 방식: 색인 글자 그대로 ─────────────
fn current_text(path: &Path) -> String {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let out = parsers::parse_file_safe(path, &ext);
    out.chunks.iter().map(|c| c.text.as_str()).collect::<Vec<_>>().join("\n")
}

// ───────────── HWP: 레코드에서 표 다시 짓기 ─────────────
const PARA_TEXT: u32 = 67;
const CTRL_HEADER: u32 = 71;
const LIST_HEADER: u32 = 72;
const TABLE: u32 = 77;

struct Cell {
    row: u16,
    col: u16,
    rs: u16,
    cs: u16,
    text: String,
}

struct Tbl {
    level: u32,
    rows: u16,
    cols: u16,
    cells: Vec<Cell>,
    cur: Option<usize>,
}

enum Block {
    Para(String),
    Table(Tbl),
}

fn hwp_sections(path: &Path) -> Option<Vec<Vec<u8>>> {
    let f = fs::File::open(path).ok()?;
    let mut comp = cfb::CompoundFile::open(std::io::BufReader::new(f)).ok()?;
    let mut hb = Vec::new();
    comp.open_stream("FileHeader").ok()?.read_to_end(&mut hb).ok()?;
    let flags = u32::from_le_bytes([hb[36], hb[37], hb[38], hb[39]]);
    if flags & 0x06 != 0 {
        return None; // 암호·배포용은 이번 비교에서 뺌
    }
    let compressed = flags & 1 != 0;
    let mut out = Vec::new();
    for sp in parsers::hwp::collect_section_paths(&comp, "BodyText") {
        let mut raw = Vec::new();
        if comp.open_stream(&sp).ok()?.read_to_end(&mut raw).is_err() {
            continue;
        }
        if compressed {
            let mut d = flate2::read::DeflateDecoder::new(&raw[..]);
            let mut o = Vec::new();
            let _ = d.read_to_end(&mut o);
            out.push(o);
        } else {
            out.push(raw);
        }
    }
    Some(out)
}

fn records(data: &[u8]) -> Vec<(u32, u32, &[u8])> {
    let mut v = Vec::new();
    let mut pos = 0;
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
            size = u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
            pos += 4;
        }
        if pos + size > data.len() {
            break;
        }
        v.push((tag, level, &data[pos..pos + size]));
        pos += size;
    }
    v
}

fn decode_text(payload: &[u8]) -> String {
    // parsers::hwp의 글자 풀기를 그대로 흉내 (제어 문자 건너뜀)
    let units: Vec<u16> = payload.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    let mut out = String::new();
    let mut i = 0;
    while i < units.len() {
        let ch = units[i];
        match ch {
            0 => i += 1,
            10 | 13 => {
                out.push('\n');
                i += 1
            }
            9 => {
                out.push(' ');
                i += 8
            }
            24 => {
                out.push('-');
                i += 1
            }
            30 | 31 => {
                out.push(' ');
                i += 1
            }
            25..=29 => i += 1,
            1..=8 | 11 | 12 | 14..=23 => i += 8,
            _ => {
                if let Some(c) = char::decode_utf16([ch]).next().and_then(|r| r.ok()) {
                    out.push(c);
                }
                i += 1
            }
        }
    }
    out.trim().to_string()
}

fn u16_at(p: &[u8], o: usize) -> Option<u16> {
    p.get(o..o + 2).map(|b| u16::from_le_bytes([b[0], b[1]]))
}

fn close_table(stack: &mut Vec<Tbl>, blocks: &mut Vec<Block>) {
    let Some(t) = stack.pop() else { return };
    if let Some(parent) = stack.last_mut() {
        // 표 안의 표는 「a | b」 줄로 바깥 칸에 넣음
        if let Some(ci) = parent.cur {
            let txt = table_to_lines(&t).join("\n");
            let c = &mut parent.cells[ci];
            if !c.text.is_empty() {
                c.text.push('\n');
            }
            c.text.push_str(&txt);
        }
    } else {
        blocks.push(Block::Table(t));
    }
}

fn table_to_lines(t: &Tbl) -> Vec<String> {
    let mut lines = Vec::new();
    for r in 0..t.rows {
        let mut cs: Vec<&Cell> = t.cells.iter().filter(|c| c.row == r).collect();
        cs.sort_by_key(|c| c.col);
        let line = cs.iter().map(|c| c.text.replace('\n', " ")).collect::<Vec<_>>().join(" | ");
        if !line.trim().is_empty() {
            lines.push(line);
        }
    }
    lines
}

fn hwp_blocks(path: &Path) -> Vec<Block> {
    let mut blocks = Vec::new();
    let Some(secs) = hwp_sections(path) else { return blocks };
    for data in &secs {
        let mut stack: Vec<Tbl> = Vec::new();
        for (tag, level, p) in records(data) {
            while stack.last().map(|t| level <= t.level).unwrap_or(false) {
                close_table(&mut stack, &mut blocks);
            }
            match tag {
                CTRL_HEADER if p.len() >= 4 && &p[0..4] == b" lbt" => {
                    stack.push(Tbl { level, rows: 0, cols: 0, cells: Vec::new(), cur: None });
                }
                TABLE => {
                    if let Some(t) = stack.last_mut() {
                        if level == t.level + 1 {
                            t.rows = u16_at(p, 4).unwrap_or(0);
                            t.cols = u16_at(p, 6).unwrap_or(0);
                        }
                    }
                }
                LIST_HEADER => {
                    if let Some(t) = stack.last_mut() {
                        if level == t.level + 1 {
                            // 문단 수(2)+?(2)+속성(4) 뒤에 칸 주소. 안 맞으면 6바이트 뒤로 다시
                            let mut cell = None;
                            for off in [8usize, 6] {
                                if let (Some(col), Some(row), Some(cs), Some(rs)) =
                                    (u16_at(p, off), u16_at(p, off + 2), u16_at(p, off + 4), u16_at(p, off + 6))
                                {
                                    if (t.cols == 0 || col < t.cols) && (t.rows == 0 || row < t.rows) && cs >= 1 && rs >= 1 {
                                        cell = Some(Cell { row, col, rs, cs, text: String::new() });
                                        break;
                                    }
                                }
                            }
                            if let Some(c) = cell {
                                t.cells.push(c);
                                t.cur = Some(t.cells.len() - 1);
                            }
                        }
                    }
                }
                PARA_TEXT => {
                    let txt = decode_text(p);
                    if txt.is_empty() {
                        continue;
                    }
                    if let Some(t) = stack.last_mut() {
                        if level == t.level + 2 {
                            if let Some(ci) = t.cur {
                                let c = &mut t.cells[ci];
                                if !c.text.is_empty() {
                                    c.text.push('\n');
                                }
                                c.text.push_str(&txt);
                                continue;
                            }
                        }
                    }
                    if stack.is_empty() {
                        blocks.push(Block::Para(txt));
                    }
                }
                _ => {}
            }
        }
        while !stack.is_empty() {
            close_table(&mut stack, &mut blocks);
        }
    }
    blocks
}

fn table_html(t: &Tbl) -> String {
    let mut h = String::from("<table class=\"t\">");
    for r in 0..t.rows.max(1) {
        let mut cs: Vec<&Cell> = t.cells.iter().filter(|c| c.row == r).collect();
        if cs.is_empty() {
            continue;
        }
        cs.sort_by_key(|c| c.col);
        h.push_str("<tr>");
        for c in cs {
            let _ = write!(
                h,
                "<td{}{}>{}</td>",
                if c.cs > 1 { format!(" colspan={}", c.cs) } else { String::new() },
                if c.rs > 1 { format!(" rowspan={}", c.rs) } else { String::new() },
                esc(&c.text).replace('\n', "<br>")
            );
        }
        h.push_str("</tr>");
    }
    h.push_str("</table>");
    h
}

fn blocks_html(blocks: &[Block], max_chars: usize) -> String {
    let mut h = String::new();
    let mut n = 0;
    for b in blocks {
        match b {
            Block::Para(p) => {
                let _ = write!(h, "<p>{}</p>", esc(p));
                n += p.chars().count();
            }
            Block::Table(t) => {
                h.push_str(&table_html(t));
                n += t.cells.iter().map(|c| c.text.chars().count()).sum::<usize>();
            }
        }
        if n > max_chars {
            break;
        }
    }
    h
}

// ───────────── 「a | b」 줄을 표로 그리기 (HWPX는 지금도 이렇게 색인) ─────────────
fn pipe_lines_html(text: &str, max_chars: usize) -> String {
    let mut h = String::new();
    let mut in_table = false;
    let mut n = 0;
    for line in text.lines() {
        if line.contains(" | ") {
            if !in_table {
                h.push_str("<table class=\"t\">");
                in_table = true;
            }
            h.push_str("<tr>");
            for c in line.split(" | ") {
                let _ = write!(h, "<td>{}</td>", esc(c));
            }
            h.push_str("</tr>");
        } else {
            if in_table {
                h.push_str("</table>");
                in_table = false;
            }
            let _ = write!(h, "<p>{}</p>", esc(line));
        }
        n += line.chars().count();
        if n > max_chars {
            break;
        }
    }
    if in_table {
        h.push_str("</table>");
    }
    h
}

// ───────────── 미리보기 그림 (HWP PrvImage, HWPX Preview/PrvImage.png) ─────────────
fn hwp_prv_image(path: &Path) -> Option<Vec<u8>> {
    let f = fs::File::open(path).ok()?;
    let mut comp = cfb::CompoundFile::open(std::io::BufReader::new(f)).ok()?;
    let mut b = Vec::new();
    comp.open_stream("PrvImage").ok()?.read_to_end(&mut b).ok()?;
    Some(b)
}

fn hwpx_prv_image(path: &Path) -> Option<Vec<u8>> {
    let f = fs::File::open(path).ok()?;
    let mut z = zip::ZipArchive::new(f).ok()?;
    let mut e = z.by_name("Preview/PrvImage.png").ok()?;
    let mut b = Vec::new();
    e.read_to_end(&mut b).ok()?;
    Some(b)
}

fn img_size(b: &[u8]) -> String {
    if b.len() > 24 && &b[1..4] == b"PNG" {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        return format!("PNG {w}×{h}");
    }
    if b.len() > 10 && &b[0..3] == b"GIF" {
        return format!("GIF {}×{}", u16::from_le_bytes([b[6], b[7]]), u16::from_le_bytes([b[8], b[9]]));
    }
    if b.len() > 26 && &b[0..2] == b"BM" {
        let w = i32::from_le_bytes([b[18], b[19], b[20], b[21]]);
        let h = i32::from_le_bytes([b[22], b[23], b[24], b[25]]);
        return format!("BMP {w}×{}", h.abs());
    }
    "알 수 없는 형식".to_string()
}

fn img_ext(b: &[u8]) -> &'static str {
    if b.len() > 4 && &b[1..4] == b"PNG" {
        "png"
    } else if b.starts_with(b"GIF") {
        "gif"
    } else if b.starts_with(b"BM") {
        "bmp"
    } else {
        "bin"
    }
}

// ───────────── PDF: 글자 위치 ─────────────
struct Ch {
    x: f64,
    y: f64,
    size: f64,
    w: f64,
    s: String,
}

struct PosDev {
    page_h: f64,
    page_w: f64,
    chars: Vec<Ch>,
}

impl pdf_extract::OutputDev for PosDev {
    fn begin_page(&mut self, _n: u32, mb: &pdf_extract::MediaBox, _a: Option<(f64, f64, f64, f64)>) -> Result<(), pdf_extract::OutputError> {
        self.page_h = mb.ury - mb.lly;
        self.page_w = mb.urx - mb.llx;
        Ok(())
    }
    fn end_page(&mut self) -> Result<(), pdf_extract::OutputError> {
        Ok(())
    }
    fn output_character(&mut self, trm: &pdf_extract::Transform, width: f64, _sp: f64, font_size: f64, ch: &str) -> Result<(), pdf_extract::OutputError> {
        let scale = (trm.m11 * trm.m22 - trm.m12 * trm.m21).abs().sqrt();
        let size = font_size * scale;
        self.chars.push(Ch { x: trm.m31, y: self.page_h - trm.m32, size, w: width * size, s: ch.to_string() });
        Ok(())
    }
    fn begin_word(&mut self) -> Result<(), pdf_extract::OutputError> {
        Ok(())
    }
    fn end_word(&mut self) -> Result<(), pdf_extract::OutputError> {
        Ok(())
    }
    fn end_line(&mut self) -> Result<(), pdf_extract::OutputError> {
        Ok(())
    }
}

/// 글자를 줄(y)로 모으고, 줄 안에서는 x 순. 반환: 줄마다 (y, [(x, 끝 x, 크기, 글자)])
fn pdf_lines(chars: &[Ch]) -> Vec<(f64, Vec<(f64, f64, f64, String)>)> {
    let mut cs: Vec<&Ch> = chars.iter().filter(|c| !c.s.trim().is_empty()).collect();
    cs.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap().then(a.x.partial_cmp(&b.x).unwrap()));
    let mut lines: Vec<(f64, Vec<&Ch>)> = Vec::new();
    for c in cs {
        if let Some(l) = lines.last_mut() {
            if (c.y - l.0).abs() <= c.size * 0.45 {
                l.1.push(c);
                continue;
            }
        }
        lines.push((c.y, vec![c]));
    }
    lines
        .into_iter()
        .map(|(y, mut v)| {
            v.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap());
            // 붙어 있는 글자를 낱말 덩어리로
            let mut runs: Vec<(f64, f64, f64, String)> = Vec::new();
            for c in v {
                if let Some(r) = runs.last_mut() {
                    let gap = c.x - r.1;
                    if gap < c.size * 0.35 {
                        r.3.push_str(&c.s);
                        r.1 = c.x + c.w.max(c.size * 0.5);
                        continue;
                    }
                    if gap < c.size * 1.2 {
                        r.3.push(' ');
                        r.3.push_str(&c.s);
                        r.1 = c.x + c.w.max(c.size * 0.5);
                        continue;
                    }
                }
                runs.push((c.x, c.x + c.w.max(c.size * 0.5), c.size, c.s.clone()));
            }
            (y, runs)
        })
        .collect()
}

/// 방안 B: 글자를 원래 자리에 (절대 위치)
fn pdf_positioned_html(dev: &PosDev, width_px: f64) -> String {
    let k = width_px / dev.page_w.max(1.0);
    let mut h = format!(
        "<div class=\"pg\" style=\"width:{:.0}px;height:{:.0}px\">",
        width_px,
        dev.page_h * k
    );
    for (y, runs) in pdf_lines(&dev.chars) {
        for (x, _x2, size, s) in runs {
            let _ = write!(
                h,
                "<span style=\"left:{:.1}px;top:{:.1}px;font-size:{:.1}px\">{}</span>",
                x * k,
                (y - size * 0.85) * k,
                (size * k).max(6.0),
                esc(&s)
            );
        }
    }
    h.push_str("</div>");
    h
}

/// 방안 C: 줄마다 덩어리를 칸으로 → 칸이 둘 이상인 줄이 이어지면 표
fn pdf_rows_html(dev: &PosDev) -> String {
    let mut h = String::new();
    let mut in_t = false;
    for (_y, runs) in pdf_lines(&dev.chars) {
        if runs.len() >= 2 {
            if !in_t {
                h.push_str("<table class=\"t\">");
                in_t = true;
            }
            h.push_str("<tr>");
            for r in runs {
                let _ = write!(h, "<td>{}</td>", esc(&r.3));
            }
            h.push_str("</tr>");
        } else {
            if in_t {
                h.push_str("</table>");
                in_t = false;
            }
            let _ = write!(h, "<p>{}</p>", esc(&runs.iter().map(|r| r.3.as_str()).collect::<Vec<_>>().join(" ")));
        }
    }
    if in_t {
        h.push_str("</table>");
    }
    h
}

// ───────────── PDF: Windows가 쪽을 그림으로 ─────────────
#[cfg(windows)]
fn pdf_render_png(path: &Path, page: u32, width: u32) -> Result<Vec<u8>, String> {
    use windows::core::HSTRING;
    use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
    use windows::Storage::Streams::{DataReader, InMemoryRandomAccessStream};
    use windows::Storage::StorageFile;
    let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path.to_string_lossy().as_ref()))
        .and_then(|o| o.join())
        .map_err(|e| e.to_string())?;
    let doc = PdfDocument::LoadFromFileAsync(&file).and_then(|o| o.join()).map_err(|e| e.to_string())?;
    let pg = doc.GetPage(page).map_err(|e| e.to_string())?;
    let stream = InMemoryRandomAccessStream::new().map_err(|e| e.to_string())?;
    let opts = PdfPageRenderOptions::new().map_err(|e| e.to_string())?;
    let _ = opts.SetDestinationWidth(width);
    pg.RenderWithOptionsToStreamAsync(&stream, &opts).and_then(|o| o.join()).map_err(|e| e.to_string())?;
    let size = stream.Size().map_err(|e| e.to_string())? as u32;
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    reader.LoadAsync(size).and_then(|o| o.join()).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let inp = PathBuf::from(&args[1]);
    let out = PathBuf::from(&args[2]);
    fs::create_dir_all(&out).unwrap();
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
    }

    let mut files: Vec<PathBuf> = fs::read_dir(&inp).unwrap().filter_map(|e| e.ok().map(|e| e.path())).collect();
    files.sort();
    let mut html = String::from(include_str!("tableproto_head.html"));
    let mut report = String::new();

    for f in &files {
        let name = f.file_name().unwrap().to_string_lossy().to_string();
        let ext = f.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        let _ = write!(html, "<h2>{name}</h2><div class=\"row\">");

        // A. 지금
        let t = Instant::now();
        let cur = current_text(f);
        let t_cur = ms(t);
        let cur_cut: String = cur.chars().take(2500).collect();
        let _ = write!(html, "<div class=\"col\"><h3>A. 지금 방식 <small>{t_cur:.0}ms (색인 때)</small></h3><div class=\"pv\"><pre>{}</pre></div></div>", esc(&cur_cut));
        let _ = writeln!(report, "{name}\tA 지금\t{t_cur:.0}ms\t글자 {}", cur.chars().count());

        match ext.as_str() {
            "hwp" => {
                let t = Instant::now();
                let blocks = hwp_blocks(f);
                let t_b = ms(t);
                let ntab = blocks.iter().filter(|b| matches!(b, Block::Table(_))).count();
                let _ = write!(html, "<div class=\"col\"><h3>B. 표 다시 짓기 <small>{t_b:.0}ms · 표 {ntab}개</small></h3><div class=\"pv\">{}</div></div>", blocks_html(&blocks, 2500));
                let _ = writeln!(report, "{name}\tB 표 다시 짓기\t{t_b:.0}ms\t표 {ntab}개");
                let t = Instant::now();
                if let Some(img) = hwp_prv_image(f) {
                    let t_i = ms(t);
                    let fname = format!("{name}.prv.{}", img_ext(&img));
                    fs::write(out.join(&fname), &img).unwrap();
                    let _ = write!(html, "<div class=\"col\"><h3>D. 한글이 넣어 둔 첫 쪽 그림 <small>{t_i:.0}ms · {} · {}KB</small></h3><div class=\"pv\"><img src=\"{fname}\"></div></div>", img_size(&img), img.len() / 1024);
                    let _ = writeln!(report, "{name}\tD 첫 쪽 그림\t{t_i:.0}ms\t{}", img_size(&img));
                }
            }
            "hwpx" => {
                let t = Instant::now();
                let h = pipe_lines_html(&cur, 2500);
                let t_b = ms(t);
                let _ = write!(html, "<div class=\"col\"><h3>B. 「|」 줄을 표로 그리기 <small>{t_b:.1}ms</small></h3><div class=\"pv\">{h}</div></div>");
                let t = Instant::now();
                if let Some(img) = hwpx_prv_image(f) {
                    let t_i = ms(t);
                    let fname = format!("{name}.prv.{}", img_ext(&img));
                    fs::write(out.join(&fname), &img).unwrap();
                    let _ = write!(html, "<div class=\"col\"><h3>D. 한글이 넣어 둔 첫 쪽 그림 <small>{t_i:.0}ms · {} · {}KB</small></h3><div class=\"pv\"><img src=\"{fname}\"></div></div>", img_size(&img), img.len() / 1024);
                    let _ = writeln!(report, "{name}\tD 첫 쪽 그림\t{t_i:.0}ms\t{}", img_size(&img));
                }
            }
            "pdf" => {
                let t = Instant::now();
                let doc = pdf_extract::Document::load(f).unwrap();
                let mut dev = PosDev { page_h: 842.0, page_w: 595.0, chars: Vec::new() };
                let _ = pdf_extract::output_doc_page(&doc, &mut dev, 1);
                let t_pos = ms(t);
                let t = Instant::now();
                let pos_html = pdf_positioned_html(&dev, 460.0);
                let rows_html = pdf_rows_html(&dev);
                let t_html = ms(t);
                let _ = write!(html, "<div class=\"col\"><h3>B. 글자를 원래 자리에 <small>1쪽 {t_pos:.0}ms + {t_html:.1}ms</small></h3><div class=\"pv\">{pos_html}</div></div>");
                let _ = write!(html, "<div class=\"col\"><h3>C. 줄·칸 추정 표 <small>1쪽 {t_pos:.0}ms</small></h3><div class=\"pv\">{rows_html}</div></div>");
                let _ = writeln!(report, "{name}\tB/C 글자 위치(1쪽)\t{t_pos:.0}ms");
                #[cfg(windows)]
                {
                    let t = Instant::now();
                    match pdf_render_png(f, 0, 920) {
                        Ok(png) => {
                            let t_r = ms(t);
                            let fname = format!("{name}.p1.png");
                            fs::write(out.join(&fname), &png).unwrap();
                            let _ = write!(html, "<div class=\"col\"><h3>D. 쪽 그림(Windows) <small>1쪽 {t_r:.0}ms · {}KB</small></h3><div class=\"pv\"><img src=\"{fname}\"></div></div>", png.len() / 1024);
                            let _ = writeln!(report, "{name}\tD 쪽 그림(1쪽, 폭 920)\t{t_r:.0}ms\t{}KB", png.len() / 1024);
                        }
                        Err(e) => {
                            let _ = writeln!(report, "{name}\tD 쪽 그림 실패\t{e}");
                        }
                    }
                }
            }
            _ => {}
        }
        html.push_str("</div>");
    }
    html.push_str("</body></html>");
    fs::write(out.join("compare.html"), html).unwrap();
    fs::write(out.join("report.tsv"), &report).unwrap();
    print!("{report}");
}
