//! PDF 글자 위치 (6-6차): 쪽 그림 위에 찾은 낱말 자리를 표시하려고 쓴다.

use pdf_extract::{MediaBox, OutputDev, OutputError, Transform};

struct Glyph {
    x: f64,
    y: f64,
    w: f64,
    size: f64,
    s: String,
}

struct PosDev {
    page_w: f64,
    page_h: f64,
    llx: f64,
    lly: f64,
    glyphs: Vec<Glyph>,
}

impl OutputDev for PosDev {
    fn begin_page(
        &mut self,
        _n: u32,
        mb: &MediaBox,
        _art: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), OutputError> {
        self.page_w = (mb.urx - mb.llx).abs().max(1.0);
        self.page_h = (mb.ury - mb.lly).abs().max(1.0);
        self.llx = mb.llx.min(mb.urx);
        self.lly = mb.lly.min(mb.ury);
        Ok(())
    }
    fn end_page(&mut self) -> Result<(), OutputError> {
        Ok(())
    }
    fn output_character(
        &mut self,
        trm: &Transform,
        width: f64,
        _spacing: f64,
        font_size: f64,
        ch: &str,
    ) -> Result<(), OutputError> {
        let scale = (trm.m11 * trm.m22 - trm.m12 * trm.m21).abs().sqrt();
        let size = font_size * scale;
        if ch.trim().is_empty() || size <= 0.0 {
            return Ok(());
        }
        self.glyphs.push(Glyph {
            x: trm.m31 - self.llx,
            y: self.page_h - (trm.m32 - self.lly),
            w: (width * size).max(size * 0.3),
            size,
            s: ch.to_lowercase(),
        });
        Ok(())
    }
    fn begin_word(&mut self) -> Result<(), OutputError> {
        Ok(())
    }
    fn end_word(&mut self) -> Result<(), OutputError> {
        Ok(())
    }
    fn end_line(&mut self) -> Result<(), OutputError> {
        Ok(())
    }
}

/// 한 쪽에서 낱말들이 놓인 자리. [x, y, 폭, 높이]를 쪽 크기에 대한 비율(0~1)로.
/// page는 1부터. 글자를 못 뽑는 쪽이면 빈 목록.
pub fn hit_boxes(doc: &pdf_extract::Document, page: u32, terms: &[String]) -> Vec<[f32; 4]> {
    let terms: Vec<Vec<char>> = terms
        .iter()
        .map(|t| t.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect::<Vec<_>>())
        .filter(|t| !t.is_empty())
        .collect();
    if terms.is_empty() {
        return Vec::new();
    }
    let mut dev = PosDev {
        page_w: 595.0,
        page_h: 842.0,
        llx: 0.0,
        lly: 0.0,
        glyphs: Vec::new(),
    };
    if pdf_extract::output_doc_page(doc, &mut dev, page).is_err() && dev.glyphs.is_empty() {
        return Vec::new();
    }

    // 줄(y)로 모으고 줄 안에서 x 순
    let mut gs: Vec<&Glyph> = dev.glyphs.iter().collect();
    gs.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut lines: Vec<Vec<&Glyph>> = Vec::new();
    let mut line_y = f64::MIN;
    for g in gs {
        if let Some(l) = lines.last_mut() {
            if (g.y - line_y).abs() <= g.size * 0.45 {
                l.push(g);
                continue;
            }
        }
        line_y = g.y;
        lines.push(vec![g]);
    }

    let (pw, ph) = (dev.page_w, dev.page_h);
    let mut out = Vec::new();
    for mut line in lines {
        line.sort_by(|a, b| a.x.total_cmp(&b.x));
        // 글자 하나에 여러 글자(합자)가 올 수 있어 글자 단위로 펼침
        let mut chars: Vec<(char, usize)> = Vec::new();
        for (gi, g) in line.iter().enumerate() {
            for c in g.s.chars().filter(|c| !c.is_whitespace()) {
                chars.push((c, gi));
            }
        }
        for t in &terms {
            if t.len() > chars.len() {
                continue;
            }
            let mut i = 0;
            while i + t.len() <= chars.len() {
                if chars[i..i + t.len()].iter().zip(t).all(|(a, b)| a.0 == *b) {
                    let g0 = line[chars[i].1];
                    let g1 = line[chars[i + t.len() - 1].1];
                    // 한 줄에서 너무 멀리 떨어진 글자끼리 이어진 것은 버림 (다른 칸)
                    let span = g1.x + g1.w - g0.x;
                    if span > 0.0 && span < g0.size * (t.len() as f64 * 2.5 + 2.0) {
                        let size = line[chars[i].1..=chars[i + t.len() - 1].1]
                            .iter()
                            .map(|g| g.size)
                            .fold(0.0, f64::max);
                        let top = g0.y - size * 0.88;
                        out.push([
                            ((g0.x - size * 0.08) / pw) as f32,
                            (top / ph) as f32,
                            ((span + size * 0.16) / pw) as f32,
                            ((size * 1.12) / ph) as f32,
                        ]);
                    }
                    i += t.len();
                } else {
                    i += 1;
                }
            }
        }
    }
    out.sort_by(|a, b| a[1].total_cmp(&b[1]).then(a[0].total_cmp(&b[0])));
    out
}

pub fn load(path: &std::path::Path) -> Option<pdf_extract::Document> {
    let doc = pdf_extract::Document::load(path).ok()?;
    if doc.is_encrypted() {
        return None;
    }
    Some(doc)
}
