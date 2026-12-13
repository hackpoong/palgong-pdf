#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunKind {
    Cjk,
    Alnum,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub text: String,
    pub prefix: bool,
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c,
        '\u{AC00}'..='\u{D7A3}'
            | '\u{1100}'..='\u{11FF}'
            | '\u{3130}'..='\u{318F}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{3400}'..='\u{4DBF}'
    )
}

fn classify(c: char) -> Option<RunKind> {
    if is_cjk_char(c) {
        Some(RunKind::Cjk)
    } else if c.is_alphanumeric() {
        Some(RunKind::Alnum)
    } else {
        None
    }
}

pub fn tokenize_with_meta(input: &str) -> Vec<Token> {
    let lower = input.to_lowercase();
    let mut out = Vec::new();
    let mut current_kind: Option<RunKind> = None;
    let mut buf: Vec<char> = Vec::new();

    let flush = |kind: Option<RunKind>, buf: &mut Vec<char>, out: &mut Vec<Token>| {
        if buf.is_empty() {
            return;
        }
        match kind {
            Some(RunKind::Cjk) => {
                if buf.len() == 1 {
                    out.push(Token {
                        text: buf.iter().collect(),
                        prefix: true,
                    });
                } else {
                    for w in buf.windows(2) {
                        let mut s = String::with_capacity(8);
                        s.push(w[0]);
                        s.push(w[1]);
                        out.push(Token {
                            text: s,
                            prefix: false,
                        });
                    }
                }
            }
            Some(RunKind::Alnum) => {
                out.push(Token {
                    text: buf.iter().collect(),
                    prefix: true,
                });
            }
            None => {}
        }
        buf.clear();
    };

    for ch in lower.chars() {
        let kind = classify(ch);
        if kind != current_kind {
            flush(current_kind, &mut buf, &mut out);
            current_kind = kind;
        }
        if kind.is_some() {
            buf.push(ch);
        }
    }
    flush(current_kind, &mut buf, &mut out);
    out
}

/// 색인용 공백 구분 바이그램 문자열 생성
pub fn tokenize(input: &str) -> String {
    tokenize_with_meta(input)
        .into_iter()
        .map(|t| t.text)
        .collect::<Vec<_>>()
        .join(" ")
}

fn escape_fts_token(token: &str) -> String {
    token.replace('"', "\"\"")
}

/// 단일 검색 낱말/구문을 FTS5 MATCH 구문으로 변환
pub fn build_term_match_expr(term: &str) -> Option<String> {
    let tokens = tokenize_with_meta(term);
    if tokens.is_empty() {
        return None;
    }
    let last_prefix = tokens.last().map(|t| t.prefix).unwrap_or(false);
    let inner = tokens
        .iter()
        .map(|t| escape_fts_token(&t.text))
        .collect::<Vec<_>>()
        .join(" ");
    if last_prefix {
        Some(format!("\"{inner}\"*"))
    } else {
        Some(format!("\"{inner}\""))
    }
}

/// 공백 구분 검색어를 FTS5 MATCH 식 문자열로 변환 (토큰이 없으면 None)
pub fn build_match_query(query: &str) -> Option<String> {
    let mut clauses = Vec::new();
    for word in query.split_whitespace() {
        if let Some(clause) = build_term_match_expr(word) {
            clauses.push(clause);
        }
    }
    if clauses.is_empty() {
        None
    } else {
        Some(clauses.join(" AND "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_tokenize_examples() {
        assert_eq!(tokenize("예산집행"), "예산 산집 집행");
        assert_eq!(tokenize("견적서(경성).pdf"), "견적 적서 경성 pdf");
        assert_eq!(tokenize("2025년"), "2025 년");
        assert_eq!(tokenize("경"), "경");
        assert_eq!(tokenize("Report_Final.DOCX"), "report final docx");
    }

    #[test]
    fn test_match_query_examples() {
        assert_eq!(
            build_match_query("예산집행").as_deref(),
            Some("\"예산 산집 집행\"")
        );
        assert_eq!(
            build_match_query("견적서(경성).pdf").as_deref(),
            Some("\"견적 적서 경성 pdf\"*")
        );
        assert_eq!(build_match_query("2025년").as_deref(), Some("\"2025 년\"*"));
        assert_eq!(build_match_query("경").as_deref(), Some("\"경\"*"));
        assert_eq!(build_match_query("Rep").as_deref(), Some("\"rep\"*"));
        assert_eq!(
            build_match_query("예산 \"지침\"").as_deref(),
            Some("\"예산\" AND \"지침\"")
        );
        assert_eq!(
            build_match_query("\"a\" \"b\"").as_deref(),
            Some("\"a\"* AND \"b\"*")
        );
        assert_eq!(build_match_query("   ...  "), None);
    }

    #[test]
    fn test_escape_fts_token_quotes() {
        assert_eq!(escape_fts_token(r#"a"b"#), r#"a""b"#);
    }
}
