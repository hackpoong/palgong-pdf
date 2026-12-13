use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HighlightPart(pub String, pub bool);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSnippet {
    pub location: String,
    pub parts: Vec<HighlightPart>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSnippet {
    pub location: String,
    pub header: Vec<String>,
    pub row: Vec<Vec<HighlightPart>>,
}

/// 줄바꿈·탭을 공백 하나로 정리
pub fn normalize_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub(crate) fn to_lower_chars(s: &str) -> (Vec<char>, Vec<char>) {
    let orig: Vec<char> = s.chars().collect();
    let lower: Vec<char> = orig
        .iter()
        .map(|&c| c.to_lowercase().next().unwrap_or(c))
        .collect();
    (orig, lower)
}

fn is_case_invariant_char(c: char) -> bool {
    if c.is_ascii() {
        !c.is_ascii_alphabetic()
    } else {
        let mut lo = c.to_lowercase();
        let mut up = c.to_uppercase();
        lo.next() == Some(c) && lo.next().is_none() && up.next() == Some(c) && up.next().is_none()
    }
}

/// 미리 소문자화한 검색어 목록으로 강조 구간을 나눈다
pub(crate) fn highlight_parts_lowered(
    text: &str,
    lowered_terms: &[Vec<char>],
) -> Vec<HighlightPart> {
    if text.is_empty() {
        return Vec::new();
    }
    if lowered_terms.is_empty() {
        return vec![HighlightPart(text.to_string(), false)];
    }
    let has_any = if lowered_terms
        .iter()
        .all(|t| t.iter().all(|&c| is_case_invariant_char(c)))
    {
        lowered_terms.iter().any(|t| {
            if t.is_empty() {
                return false;
            }
            let s: String = t.iter().collect();
            text.contains(&s)
        })
    } else {
        let text_lower = text.to_lowercase();
        lowered_terms.iter().any(|t| {
            if t.is_empty() {
                return false;
            }
            let s: String = t.iter().collect();
            text_lower.contains(&s)
        })
    };
    if !has_any {
        return vec![HighlightPart(text.to_string(), false)];
    }
    let (orig, lower) = to_lower_chars(text);
    let mut marks = vec![false; orig.len()];
    for t_lower in lowered_terms {
        if t_lower.is_empty() || t_lower.len() > lower.len() {
            continue;
        }
        for i in 0..=lower.len() - t_lower.len() {
            if lower[i..i + t_lower.len()] == t_lower[..] {
                for m in &mut marks[i..i + t_lower.len()] {
                    *m = true;
                }
            }
        }
    }

    let mut parts = Vec::new();
    let mut start = 0usize;
    while start < orig.len() {
        let flag = marks[start];
        let mut end = start + 1;
        while end < orig.len() && marks[end] == flag {
            end += 1;
        }
        let seg: String = orig[start..end].iter().collect();
        parts.push(HighlightPart(seg, flag));
        start = end;
    }
    parts
}

/// 검색 낱말들을 대소문자 무시 부분 문자열로 찾아 강조 구간을 나눈다 (char 단위)
pub fn highlight_parts(text: &str, terms: &[String]) -> Vec<HighlightPart> {
    let lowered: Vec<Vec<char>> = terms
        .iter()
        .map(|t| {
            t.chars()
                .map(|c| c.to_lowercase().next().unwrap_or(c))
                .collect()
        })
        .collect();
    highlight_parts_lowered(text, &lowered)
}

fn find_first_match_char(lower: &[char], terms: &[String]) -> Option<usize> {
    for term in terms {
        let t_lower: Vec<char> = term
            .chars()
            .map(|c| c.to_lowercase().next().unwrap_or(c))
            .collect();
        if t_lower.is_empty() || t_lower.len() > lower.len() {
            continue;
        }
        if let Some(pos) = (0..=lower.len() - t_lower.len())
            .find(|&i| lower[i..i + t_lower.len()] == t_lower[..])
        {
            return Some(pos);
        }
    }
    None
}

/// 본문 조각에서 첫 일치 앞 60자~160자 안팎 발췌
pub fn build_text_snippet(location: &str, raw_text: &str, terms: &[String]) -> TextSnippet {
    let normalized = normalize_whitespace(raw_text);
    let (orig, lower) = to_lower_chars(&normalized);
    let total = orig.len();
    if total == 0 {
        return TextSnippet {
            location: location.to_string(),
            parts: Vec::new(),
        };
    }

    let first_pos = find_first_match_char(&lower, terms).unwrap_or(0);
    let start = first_pos.saturating_sub(60);
    let end = (start + 160).min(total);

    let mut excerpt = String::new();
    if start > 0 {
        excerpt.push('…');
    }
    for &ch in &orig[start..end] {
        excerpt.push(ch);
    }
    if end < total {
        excerpt.push('…');
    }

    let parts = highlight_parts(&excerpt, terms);
    TextSnippet {
        location: location.to_string(),
        parts,
    }
}

fn resolve_sheet_row_location(location: &str, line_idx: usize) -> Option<String> {
    let (sheet, range_part) = location.rsplit_once('·')?;
    let first_token = range_part.split('~').next()?;
    let first_row: usize = first_token.strip_suffix('행')?.parse().ok()?;
    Some(format!("{sheet}·{}행", first_row + line_idx))
}

pub(crate) fn contains_lower_term(haystack: &[char], needle: &[char]) -> bool {
    !needle.is_empty()
        && needle.len() <= haystack.len()
        && (0..=haystack.len() - needle.len()).any(|i| haystack[i..i + needle.len()] == needle[..])
}

/// 엑셀 행 묶음(`\n` 구분)에서 검색어가 가장 많이 들어 있는 행 하나와 그 행의 위치를 고른다
fn pick_sheet_row<'a>(location: &str, row_text: &'a str, terms: &[String]) -> (String, &'a str) {
    let lines: Vec<&str> = row_text.split('\n').collect();
    if lines.len() <= 1 {
        return (location.to_string(), row_text);
    }

    let lowered_terms: Vec<Vec<char>> = terms
        .iter()
        .map(|t| {
            t.chars()
                .map(|c| c.to_lowercase().next().unwrap_or(c))
                .collect::<Vec<char>>()
        })
        .filter(|t| !t.is_empty())
        .collect();

    let mut best_idx = 0usize;
    let mut best_hits = 0usize;
    if !lowered_terms.is_empty() {
        for (idx, line) in lines.iter().enumerate() {
            let (_, line_lower) = to_lower_chars(line);
            let hits = lowered_terms
                .iter()
                .filter(|t| contains_lower_term(&line_lower, t))
                .count();
            if hits > best_hits {
                best_hits = hits;
                best_idx = idx;
                if best_hits == lowered_terms.len() {
                    break;
                }
            }
        }
    }

    let picked_location =
        resolve_sheet_row_location(location, best_idx).unwrap_or_else(|| location.to_string());
    (picked_location, lines[best_idx])
}

/// 엑셀 행 조각에서 제목행 + 강조된 행 생성
pub fn build_sheet_snippet(
    location: &str,
    header_row: &str,
    row_text: &str,
    terms: &[String],
) -> SheetSnippet {
    let header = header_row.split('\t').map(|s| s.to_string()).collect();
    let (picked_location, picked_row) = pick_sheet_row(location, row_text, terms);
    let row = picked_row
        .split('\t')
        .map(|cell| highlight_parts(cell, terms))
        .collect();
    SheetSnippet {
        location: picked_location,
        header,
        row,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_highlight_char_boundaries_korean_and_ascii() {
        let parts = highlight_parts("견적서(경성).PDF", &["경성".into(), "pdf".into()]);
        assert_eq!(
            parts,
            vec![
                HighlightPart("견적서(".into(), false),
                HighlightPart("경성".into(), true),
                HighlightPart(").".into(), false),
                HighlightPart("PDF".into(), true),
            ]
        );
    }

    #[test]
    fn test_snippet_ellipsis_and_whitespace() {
        let prefix = "가나다라 ".repeat(20); // 100 chars
        let suffix = "마바사아 ".repeat(40); // 200 chars
        let raw = format!("{prefix}\t\n경성문화사\n{suffix}");
        let snip = build_text_snippet("1쪽", &raw, &["경성".into()]);
        assert_eq!(snip.location, "1쪽");
        assert!(snip.parts.iter().any(|p| p.1 && p.0 == "경성"));
        let joined: String = snip.parts.iter().map(|p| p.0.as_str()).collect();
        assert!(joined.starts_with('…'));
        assert!(joined.ends_with('…'));
        assert!(!joined.contains('\n'));
        assert!(!joined.contains('\t'));
    }

    #[test]
    fn test_sheet_snippet_picks_matching_row_from_20_row_group() {
        let mut rows = Vec::with_capacity(20);
        for row_num in 2..=21 {
            if row_num == 15 {
                rows.push(format!("2026.01.{row_num:02}\t경성문화사\t150000"));
            } else {
                rows.push(format!("2026.01.{row_num:02}\t일반문구\t10000"));
            }
        }
        let grouped = rows.join("\n");
        let snip = build_sheet_snippet(
            "지출내역·2행~21행",
            "품의일\t업체명\t금액",
            &grouped,
            &["경성".into()],
        );
        assert_eq!(snip.location, "지출내역·15행");
        assert_eq!(snip.header, vec!["품의일", "업체명", "금액"]);
        assert_eq!(snip.row.len(), 3);
        assert_eq!(
            snip.row[1],
            vec![
                HighlightPart("경성".into(), true),
                HighlightPart("문화사".into(), false),
            ]
        );
    }
}
