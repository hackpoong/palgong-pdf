use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[path = "browse.rs"]
mod browse;
pub use browse::{pinned_items, start_browse_cache, stop_browse_cache};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::paths::normalize_for_compare;
use crate::search::{bigram, hangul};
use crate::search::preview::{fetch_ocr_info, OcrInfo};
use crate::search::snippet::{
    build_sheet_snippet, build_text_snippet, highlight_parts, HighlightPart, SheetSnippet,
    TextSnippet,
};

const RECENCY_WEIGHT: f64 = 2.0;
const RECENCY_HALF_DAYS: f64 = 30.0;
const MS_PER_DAY: f64 = 86_400_000.0;
const DEFAULT_LIMIT: usize = 100;
const SQL_IN_BATCH: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortKey {
    /// 관련도(무리·자주 고름·점수·최근)
    Rel,
    Name,
    Path,
    Size,
    Ext,
    /// 고친 날짜
    Mtime,
    /// 마지막으로 연 날짜
    Opened,
    /// 수정·열람 중 늦은 쪽 (빈 검색의 추천순, 안에서만 씀)
    Recent,
}

/// 정렬 지정: `"mtime:desc"`, `"name:asc"`, `"rel"` 꼴. 옛 값 `recent`·`relrecent`도 받는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SortSpec {
    pub key: SortKey,
    pub desc: bool,
}

impl SortSpec {
    pub fn parse(s: Option<&str>) -> Self {
        let raw = s.unwrap_or("").trim().to_ascii_lowercase();
        let (k, d) = match raw.split_once(':') {
            Some((k, d)) => (k.to_string(), Some(d.to_string())),
            None => (raw.clone(), None),
        };
        let key = match k.as_str() {
            "name" => SortKey::Name,
            "path" => SortKey::Path,
            "size" => SortKey::Size,
            "ext" => SortKey::Ext,
            "mtime" | "recent" => SortKey::Mtime,
            "opened" => SortKey::Opened,
            _ => SortKey::Rel,
        };
        // 방향을 안 주면 글자 열은 오름차순, 숫자·날짜 열은 내림차순
        let desc = match d.as_deref() {
            Some("asc") => false,
            Some("desc") => true,
            _ => matches!(key, SortKey::Size | SortKey::Mtime | SortKey::Opened),
        };
        Self { key, desc }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryTerm {
    pub raw: String,
    pub fts_expr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuery {
    pub includes: Vec<QueryTerm>,
    pub excludes: Vec<QueryTerm>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyItem {
    pub id: i64,
    pub path: String,
    pub dir: String,
    pub name: String,
    pub mtime: i64,
    pub name_parts: Vec<HighlightPart>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    pub id: i64,
    pub kind: String, // "file" | "folder"
    pub path: String,
    pub dir: String,
    pub name: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
    /// 마지막으로 연 시각(Windows 최근 항목·팔공Finder). 없으면 0
    pub opened: i64,
    /// 검색 낱말이 모두 이름에 있음 (카드 보기 「이름으로 찾음」 묶음)
    pub name_hit: bool,
    pub status: String,
    pub name_parts: Vec<HighlightPart>,
    pub snippet: Option<TextSnippet>,
    pub sheet: Option<SheetSnippet>,
    pub ocr: Option<OcrInfo>,
    pub copies: Vec<CopyItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_entry_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_entry_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchFilters {
    pub kinds: Vec<String>,
    pub date_from: Option<i64>,
    pub date_to: Option<i64>,
    pub under: Vec<String>,
    /// 한 줄 목록 보기: 똑같은 파일을 묶지 않고 파일마다 한 줄
    pub flat: bool,
    /// 종류별 보기: 종류 묶음(KIND_ORDER) 순으로 먼저 줄 세우고 묶음별 건수를 돌려준다
    pub group: bool,
    /// 카드 보기 나누기(6-4차): 이름으로 찾음(검색 낱말이 모두 이름에) → 내용에서 찾음 순, 묶음별 건수
    pub split: bool,
    /// 6-9차: 빈 검색 날짜 머리줄 건수용 경계(ms, 최신→과거). 비면 세지 않음
    pub date_edges: Vec<i64>,
    /// 날짜 머리줄을 고친 날짜로만 셀지 (아니면 고친·연 날짜 중 늦은 쪽)
    pub date_by_mtime: bool,
}

#[derive(Clone)]
struct NormalizedFilters {
    date_edges: Vec<i64>,
    date_by_mtime: bool,
    kinds: HashSet<String>,
    date_from_ms: Option<i64>,
    date_to_ms: Option<i64>,
    under_prefixes: Vec<String>,
    flat: bool,
    group: bool,
    split: bool,
}

impl NormalizedFilters {
    fn from_raw(f: &SearchFilters) -> Self {
        let kinds = f
            .kinds
            .iter()
            .map(|k| k.trim().to_ascii_lowercase())
            .filter(|k| !k.is_empty())
            .collect();
        let under_prefixes = f
            .under
            .iter()
            .map(|u| normalize_for_compare(Path::new(u.trim())))
            .filter(|u| !u.is_empty())
            .collect();
        Self {
            date_edges: f.date_edges.clone(),
            date_by_mtime: f.date_by_mtime,
            kinds,
            date_from_ms: f.date_from.map(|s| s.saturating_mul(1000)),
            date_to_ms: f.date_to.map(|s| s.saturating_mul(1000).saturating_add(999)),
            under_prefixes,
            flat: f.flat,
            group: f.group,
            split: f.split && !f.group,
        }
    }

    fn includes_files(&self) -> bool {
        self.kinds.is_empty() || self.kinds.iter().any(|k| k != "dir")
    }

    fn includes_folders(&self) -> bool {
        self.kinds.is_empty() || self.kinds.contains("dir")
    }

    fn matches_ext(&self, ext: &str) -> bool {
        if self.kinds.is_empty() {
            return true;
        }
        match crate::paths::kind_family(ext) {
            "dir" => false,
            // 「자세히」로 고른 확장자는 'ext:hwpx'처럼 온다
            fam => {
                self.kinds.contains(fam)
                    || self.kinds.contains(&format!("ext:{}", ext.to_ascii_lowercase()))
            }
        }
    }

    fn matches_ts(&self, ts_ms: i64) -> bool {
        if let Some(from) = self.date_from_ms {
            if ts_ms < from {
                return false;
            }
        }
        if let Some(to) = self.date_to_ms {
            if ts_ms > to {
                return false;
            }
        }
        true
    }

    fn matches_under(&self, path: &str) -> bool {
        if self.under_prefixes.is_empty() {
            return true;
        }
        let p_norm = normalize_for_compare(Path::new(path));
        self.under_prefixes.iter().any(|prefix| {
            if prefix.ends_with('\\') {
                p_norm.starts_with(prefix)
            } else if p_norm == *prefix {
                true
            } else {
                p_norm.starts_with(prefix)
                    && p_norm.as_bytes().get(prefix.len()) == Some(&b'\\')
            }
        })
    }

    fn matches_file(&self, f: &FileRow) -> bool {
        self.matches_ext(&f.ext) && self.matches_ts(f.rep_ts) && self.matches_under(&f.path)
    }

    fn matches_folder(&self, path: &str, mtime: i64) -> bool {
        self.includes_folders() && self.matches_ts(mtime) && self.matches_under(path)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConvertedQuery {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub total: usize,
    pub elapsed_ms: u64,
    pub unread: usize,
    pub converted: Option<ConvertedQuery>,
    pub items: Vec<SearchResultItem>,
    /// 종류별 보기일 때만: [(종류, 건수)] (KIND_ORDER 순, 0건은 뺌)
    pub kind_counts: Vec<KindCount>,
    /// 6-9차: 빈 검색에서 date_edges 구간별 전체 건수 (경계 수 + 1개)
    pub date_counts: Vec<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KindCount {
    pub kind: String,
    pub count: usize,
}

/// 자주 고른 결과(picks) 조회용 키: 소문자 변환 + 공백 제거
pub fn normalize_query_key(q: &str) -> String {
    q.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 검색어 해석: 공백 기준 AND, "정확한 구문", -제외어
pub fn parse_query(q: &str) -> ParsedQuery {
    let mut includes = Vec::new();
    let mut excludes = Vec::new();
    let chars: Vec<char> = q.chars().collect();
    let mut i = 0usize;

    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }

        let mut is_exclude = false;
        if chars[i] == '-' && i + 1 < chars.len() && !chars[i + 1].is_whitespace() {
            is_exclude = true;
            i += 1;
        }

        let raw = if i < chars.len() && chars[i] == '"' {
            i += 1;
            let start = i;
            while i < chars.len() && chars[i] != '"' {
                i += 1;
            }
            let s: String = chars[start..i].iter().collect();
            if i < chars.len() && chars[i] == '"' {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < chars.len() && !chars[i].is_whitespace() {
                i += 1;
            }
            chars[start..i].iter().collect()
        };

        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(fts_expr) = bigram::build_term_match_expr(trimmed) {
            let term = QueryTerm {
                raw: trimmed.to_string(),
                fts_expr,
            };
            if is_exclude {
                excludes.push(term);
            } else {
                includes.push(term);
            }
        }
    }

    ParsedQuery { includes, excludes }
}

struct FileRow {
    id: i64,
    path: String,
    name: String,
    ext: String,
    size: i64,
    mtime: i64,
    rep_ts: i64,
    opened: i64,
    doc_id: Option<i64>,
    status: String,
}

enum RankedEntry {
    FileGroup {
        rep: FileRow,
        copies: Vec<FileRow>,
        best_chunk_id: Option<i64>,
    },
    Folder {
        id: i64,
        path: String,
        name: String,
        mtime: i64,
    },
    ArchiveEntry {
        ae_id: i64,
        archive_id: i64,
        archive_name: String,
        archive_path: String,
        entry_index: usize,
        entry_path: String,
        name: String,
        ext: String,
        size: i64,
        mtime: i64,
        opened: i64,
    },
}

struct RankedCard {
    tier: u8,
    pick_count: i64,
    #[allow(dead_code)] // 추천순(6-2차)은 날짜를 쓴다. 점수 계산은 나중 비교용으로 남김
    score: f64,
    rep_ts: i64,
    tie_id: i64,
    entry: RankedEntry,
}

impl RankedCard {
    fn name(&self) -> &str {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => &rep.name,
            RankedEntry::Folder { name, .. } => name,
            RankedEntry::ArchiveEntry { name, .. } => name,
        }
    }
    fn path(&self) -> &str {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => &rep.path,
            RankedEntry::Folder { path, .. } => path,
            RankedEntry::ArchiveEntry { archive_path, .. } => archive_path,
        }
    }
    fn ext(&self) -> &str {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => &rep.ext,
            RankedEntry::Folder { .. } => "",
            RankedEntry::ArchiveEntry { ext, .. } => ext,
        }
    }
    fn size(&self) -> i64 {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => rep.size,
            RankedEntry::Folder { .. } => -1,
            RankedEntry::ArchiveEntry { size, .. } => *size,
        }
    }
    fn mtime(&self) -> i64 {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => rep.mtime,
            RankedEntry::Folder { mtime, .. } => *mtime,
            RankedEntry::ArchiveEntry { mtime, .. } => *mtime,
        }
    }
    fn opened(&self) -> i64 {
        match &self.entry {
            RankedEntry::FileGroup { rep, .. } => rep.opened,
            RankedEntry::Folder { .. } => 0,
            RankedEntry::ArchiveEntry { opened, .. } => *opened,
        }
    }
}

/// Everything 식 정렬. 같은 값이면 최근 것 먼저.
fn sort_cards(cards: &mut Vec<RankedCard>, sort: SortSpec) {
    let tail = |a: &RankedCard, b: &RankedCard| b.rep_ts.cmp(&a.rep_ts).then_with(|| a.tie_id.cmp(&b.tie_id));
    let dir = |o: std::cmp::Ordering| if sort.desc { o.reverse() } else { o };
    match sort.key {
        // 추천순(6-2차): 제목 일치 낱말 수 → 이 검색어로 자주 고른 파일 → 고친 날짜 최신순
        SortKey::Rel => cards.sort_by(|a, b| {
            a.tier
                .cmp(&b.tier)
                .then_with(|| b.pick_count.cmp(&a.pick_count))
                .then_with(|| b.mtime().cmp(&a.mtime()))
                .then_with(|| tail(a, b))
        }),
        SortKey::Size => cards.sort_by(|a, b| dir(a.size().cmp(&b.size())).then_with(|| tail(a, b))),
        SortKey::Mtime => cards.sort_by(|a, b| dir(a.mtime().cmp(&b.mtime())).then_with(|| tail(a, b))),
        SortKey::Opened => cards.sort_by(|a, b| dir(a.opened().cmp(&b.opened())).then_with(|| tail(a, b))),
        SortKey::Recent => cards.sort_by(|a, b| tail(a, b)),
        SortKey::Name | SortKey::Path | SortKey::Ext => {
            // 글자 열은 소문자 값을 한 번만 만들어 비교
            let mut keyed: Vec<(String, String, RankedCard)> = cards
                .drain(..)
                .map(|c| {
                    let k = match sort.key {
                        SortKey::Name => c.name().to_lowercase(),
                        SortKey::Path => c.path().to_lowercase(),
                        _ => c.ext().to_lowercase(),
                    };
                    let k2 = if sort.key == SortKey::Ext { c.name().to_lowercase() } else { String::new() };
                    (k, k2, c)
                })
                .collect();
            keyed.sort_by(|(ka, a2, a), (kb, b2, b)| {
                dir(ka.cmp(kb)).then_with(|| a2.cmp(b2)).then_with(|| tail(a, b))
            });
            cards.extend(keyed.into_iter().map(|(_, _, c)| c));
        }
    }
}

/// 정렬 + (종류별 보기면) 종류 묶음 순으로 안정 정렬하고 묶음별 건수를 센다
fn sort_cards_grouped(cards: &mut Vec<RankedCard>, sort: SortSpec, group: bool, split: bool) -> Vec<KindCount> {
    sort_cards(cards, sort);
    if split && !group {
        // 이름으로 찾음(tier 0: 검색 낱말이 모두 이름에) 먼저, 그 안은 고른 정렬 그대로
        cards.sort_by_key(|c| c.tier != 0);
        let name = cards.iter().filter(|c| c.tier == 0).count();
        return vec![
            KindCount { kind: "name".to_string(), count: name },
            KindCount { kind: "content".to_string(), count: cards.len() - name },
        ];
    }
    if !group {
        return Vec::new();
    }
    let order = |c: &RankedCard| {
        let fam = crate::paths::kind_family(c.ext());
        crate::paths::KIND_ORDER.iter().position(|&k| k == fam).unwrap_or(usize::MAX)
    };
    cards.sort_by_key(|c| order(c));
    let mut counts = vec![0usize; crate::paths::KIND_ORDER.len()];
    for c in cards.iter() {
        if let Some(n) = counts.get_mut(order(c)) {
            *n += 1;
        }
    }
    crate::paths::KIND_ORDER
        .iter()
        .zip(counts)
        .filter(|(_, n)| *n > 0)
        .map(|(k, n)| KindCount { kind: (*k).to_string(), count: n })
        .collect()
}

fn parent_dir(path: &str) -> String {
    Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn current_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn search(
    conn: &Connection,
    q: &str,
    sort_str: Option<&str>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<SearchResponse, String> {
    search_with_options(
        conn,
        q,
        sort_str,
        offset,
        limit,
        &SearchFilters::default(),
        false,
    )
}

pub fn search_with_options(
    conn: &Connection,
    q: &str,
    sort_str: Option<&str>,
    offset: Option<usize>,
    limit: Option<usize>,
    filters: &SearchFilters,
    no_convert: bool,
) -> Result<SearchResponse, String> {
    search_with_picks_option(conn, q, sort_str, offset, limit, filters, no_convert, true)
}

pub fn search_with_picks_option(
    conn: &Connection,
    q: &str,
    sort_str: Option<&str>,
    offset: Option<usize>,
    limit: Option<usize>,
    filters: &SearchFilters,
    no_convert: bool,
    use_picks: bool,
) -> Result<SearchResponse, String> {
    let t0 = Instant::now();
    let norm_filters = NormalizedFilters::from_raw(filters);
    let mut res = search_inner(conn, q, sort_str, offset, limit, &norm_filters, use_picks)?;

    if res.total == 0 && !no_convert && !q.trim().is_empty() {
        if let Some(kor_q) = hangul::try_eng_to_kor(q) {
            let mut kor_res =
                search_inner(conn, &kor_q, sort_str, offset, limit, &norm_filters, use_picks)?;
            if kor_res.total > 0 {
                kor_res.converted = Some(ConvertedQuery {
                    from: q.trim().to_string(),
                    to: kor_q,
                });
                kor_res.elapsed_ms = t0.elapsed().as_millis() as u64;
                return Ok(kor_res);
            }
        }
    }

    res.elapsed_ms = t0.elapsed().as_millis() as u64;
    Ok(res)
}

fn search_condition_only(
    conn: &Connection,
    sort: SortSpec,
    unread: usize,
    offset: usize,
    limit: usize,
    filters: &NormalizedFilters,
    t0: Instant,
) -> Result<SearchResponse, String> {
    // 6-7차: 미리 줄 세워 둔 목록이 있으면 그 앞부분만 꺼낸다 (Everything 방식)
    if let Some(res) = browse::cached_page(conn, sort, unread, offset, limit, filters, t0) {
        return res;
    }
    let (cards, kind_counts) = build_browse_cards(conn, sort, filters)?;
    let date_counts = date_bucket_counts(
        &filters.date_edges,
        cards.iter().map(|c| card_date_ts(c, filters.date_by_mtime)),
    );
    let total = cards.len();
    let start = offset.min(total);
    let end = (start + limit).min(total);
    browse_response(
        conn,
        cards.into_iter().skip(start).take(end - start),
        total,
        kind_counts,
        date_counts,
        unread,
        t0,
    )
}

/// 날짜 머리줄 구간별 건수 (6-9차). edges는 최신→과거 경계, 결과는 경계 수 + 1개
fn date_bucket_counts(edges: &[i64], ts: impl Iterator<Item = i64>) -> Vec<usize> {
    if edges.is_empty() {
        return Vec::new();
    }
    let mut counts = vec![0usize; edges.len() + 1];
    for t in ts {
        let i = edges.iter().position(|e| t >= *e).unwrap_or(edges.len());
        counts[i] += 1;
    }
    counts
}

fn card_date_ts(c: &RankedCard, by_mtime: bool) -> i64 {
    match &c.entry {
        RankedEntry::FileGroup { rep, .. } => {
            if by_mtime {
                rep.mtime
            } else {
                rep.rep_ts
            }
        }
        RankedEntry::Folder { mtime, .. } => *mtime,
        RankedEntry::ArchiveEntry { mtime, opened, .. } => {
            if by_mtime {
                *mtime
            } else {
                (*mtime).max(*opened)
            }
        }
    }
}

/// 빈 검색(둘러보기) 카드 전체를 만들어 줄 세운다. 파일이 많으면 수백 ms.
fn build_browse_cards(
    conn: &Connection,
    sort: SortSpec,
    filters: &NormalizedFilters,
) -> Result<(Vec<RankedCard>, Vec<KindCount>), String> {
    let mut cards: Vec<RankedCard> = Vec::new();

    if filters.includes_files() {
        let ext_filter = crate::paths::exts_for_kinds(&filters.kinds);
        let skip_files = matches!(&ext_filter, Some(exts) if exts.is_empty());
        if !skip_files {
            let mut sql = String::from(
                "SELECT id, path, name, ext, size, mtime, opened_at, doc_id, status FROM files",
            );
            let mut clauses: Vec<String> = Vec::new();
            if filters.kinds.is_empty() {
                // 사람이 고친 문서: 문서·그림 형식, 또는 사람이 연 적 있는 파일
                let exts = crate::paths::human_doc_exts()
                    .iter()
                    .map(|e| format!("'{e}'"))
                    .collect::<Vec<_>>()
                    .join(", ");
                clauses.push(format!("(ext IN ({exts}) OR opened_at IS NOT NULL)"));
            } else if let Some(exts) = ext_filter {
                let quoted = exts
                    .iter()
                    .map(|e| format!("'{e}'"))
                    .collect::<Vec<_>>()
                    .join(", ");
                clauses.push(format!("ext IN ({quoted})"));
            }
            if let Some(from) = filters.date_from_ms {
                clauses.push(format!("MAX(mtime, COALESCE(opened_at, 0)) >= {from}"));
            }
            if let Some(to) = filters.date_to_ms {
                clauses.push(format!("MAX(mtime, COALESCE(opened_at, 0)) <= {to}"));
            }
            if !clauses.is_empty() {
                sql.push_str(" WHERE ");
                sql.push_str(&clauses.join(" AND "));
            }

            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    let mtime: i64 = r.get(5)?;
                    let opened_at: Option<i64> = r.get(6)?;
                    Ok(FileRow {
                        id: r.get(0)?,
                        path: r.get(1)?,
                        name: r.get(2)?,
                        ext: r.get(3)?,
                        size: r.get(4)?,
                        mtime,
                        rep_ts: mtime.max(opened_at.unwrap_or(0)),
                        opened: opened_at.unwrap_or(0),
                        doc_id: r.get(7)?,
                        status: r.get(8)?,
                    })
                })
                .map_err(|e| e.to_string())?;

            let mut doc_groups: HashMap<i64, Vec<FileRow>> = HashMap::new();
            let mut singles: Vec<FileRow> = Vec::new();
            for r in rows {
                let f = r.map_err(|e| e.to_string())?;
                if !filters.matches_file(&f) {
                    continue;
                }
                // 로그·임시·백업 폴더 안은 빼되, 사람이 연 파일은 남긴다
                if f.opened == 0 && crate::paths::in_machine_dir(&f.path) {
                    continue;
                }
                if let (false, Some(did)) = (filters.flat, f.doc_id) {
                    doc_groups.entry(did).or_default().push(f);
                } else {
                    singles.push(f);
                }
            }

            let push_group = |mut group: Vec<FileRow>, out: &mut Vec<RankedCard>| {
                group.sort_by(|a, b| {
                    b.rep_ts
                        .cmp(&a.rep_ts)
                        .then_with(|| b.mtime.cmp(&a.mtime))
                        .then_with(|| a.id.cmp(&b.id))
                });
                let rep = group.remove(0);
                let rep_ts = rep.rep_ts;
                let tie_id = rep.id;
                out.push(RankedCard {
                    tier: 1,
                    pick_count: 0,
                    score: 0.0,
                    rep_ts,
                    tie_id,
                    entry: RankedEntry::FileGroup {
                        rep,
                        copies: group,
                        best_chunk_id: None,
                    },
                });
            };

            for (_, group) in doc_groups {
                push_group(group, &mut cards);
            }
            for f in singles {
                push_group(vec![f], &mut cards);
            }
        }
    }

    if filters.kinds.contains("dir") {
        let mut stmt = conn
            .prepare("SELECT id, path, name, mtime FROM folders")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (id, path, name, mtime) = r.map_err(|e| e.to_string())?;
            if filters.matches_folder(&path, mtime) {
                cards.push(RankedCard {
                    tier: 0,
                    pick_count: 0,
                    score: 0.0,
                    rep_ts: mtime,
                    tie_id: id,
                    entry: RankedEntry::Folder {
                        id,
                        path,
                        name,
                        mtime,
                    },
                });
            }
        }
    }

    // 검색어가 없으면 추천순 = 수정·열람 중 늦은 쪽 최신순(예전 홈과 같음)
    let sort = if sort.key == SortKey::Rel {
        SortSpec { key: SortKey::Recent, desc: true }
    } else {
        sort
    };
    let kind_counts = sort_cards_grouped(&mut cards, sort, filters.group, false);
    Ok((cards, kind_counts))
}

/// 둘러보기 카드 한 쪽을 응답으로
fn browse_response(
    conn: &Connection,
    page: impl Iterator<Item = RankedCard>,
    total: usize,
    kind_counts: Vec<KindCount>,
    date_counts: Vec<usize>,
    unread: usize,
    t0: Instant,
) -> Result<SearchResponse, String> {
    let mut items = Vec::new();
    for card in page {
        let name_hit = false;
        match card.entry {
            RankedEntry::FileGroup { rep, copies, .. } => {
                let dir = parent_dir(&rep.path);
                let name_parts = vec![HighlightPart(rep.name.clone(), false)];
                let copy_items = copies
                    .into_iter()
                    .map(|c| CopyItem {
                        id: c.id,
                        dir: parent_dir(&c.path),
                        path: c.path,
                        name: c.name.clone(),
                        mtime: c.mtime,
                        name_parts: vec![HighlightPart(c.name, false)],
                    })
                    .collect();
                let ocr = if rep.status == "ok" {
                    rep.doc_id.and_then(|did| fetch_ocr_info(conn, did))
                } else {
                    None
                };
                items.push(SearchResultItem {
                    id: rep.id,
                    kind: "file".to_string(),
                    path: rep.path,
                    dir,
                    name: rep.name,
                    ext: rep.ext,
                    size: rep.size,
                    mtime: rep.mtime,
                    opened: rep.opened,
                    name_hit,
                    status: rep.status,
                    name_parts,
                    snippet: None,
                    sheet: None,
                    ocr,
                    copies: copy_items,
                    archive_id: None,
                    archive_name: None,
                    archive_entry_index: None,
                    archive_entry_path: None,
                });
            }
            RankedEntry::Folder {
                id,
                path,
                name,
                mtime,
            } => {
                let dir = parent_dir(&path);
                let name_parts = vec![HighlightPart(name.clone(), false)];
                items.push(SearchResultItem {
                    id,
                    kind: "folder".to_string(),
                    path,
                    dir,
                    name,
                    ext: String::new(),
                    size: 0,
                    mtime,
                    opened: 0,
                    name_hit,
                    status: "ok".to_string(),
                    name_parts,
                    snippet: None,
                    sheet: None,
                    ocr: None,
                    copies: Vec::new(),
                    archive_id: None,
                    archive_name: None,
                    archive_entry_index: None,
                    archive_entry_path: None,
                });
            }
            RankedEntry::ArchiveEntry { .. } => {}
        }
    }

    Ok(SearchResponse {
        total,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        unread,
        converted: None,
        items,
        kind_counts,
        date_counts,
    })
}

fn load_picks_for_query(conn: &Connection, query_key: &str) -> HashMap<i64, i64> {
    let mut map = HashMap::new();
    if query_key.is_empty() {
        return map;
    }
    let Ok(mut stmt) =
        conn.prepare_cached("SELECT file_id, count FROM picks WHERE query_key = ?1")
    else {
        return map;
    };
    let Ok(rows) = stmt.query_map(params![query_key], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
    }) else {
        return map;
    };
    for r in rows.flatten() {
        map.insert(r.0, r.1);
    }
    map
}

fn search_inner(
    conn: &Connection,
    q: &str,
    sort_str: Option<&str>,
    offset: Option<usize>,
    limit: Option<usize>,
    filters: &NormalizedFilters,
    use_picks: bool,
) -> Result<SearchResponse, String> {
    let t0 = Instant::now();
    let unread: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM files WHERE status IN ('pending', 'pending_large', 'pending_ocr')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let unread = unread.max(0) as usize;
    let offset = offset.unwrap_or(0);
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(500);

    let parsed = parse_query(q);
    if parsed.includes.is_empty() {
        // 6-3차: 검색어가 없으면(조건 유무와 상관없이) 「사람이 고친 문서」 둘러보기
        if parsed.excludes.is_empty() {
            return search_condition_only(conn, SortSpec::parse(sort_str), unread, offset, limit, filters, t0);
        }
        return Ok(SearchResponse {
            total: 0,
            elapsed_ms: t0.elapsed().as_millis() as u64,
            unread,
            converted: None,
            items: Vec::new(),
            kind_counts: Vec::new(),
            date_counts: Vec::new(),
        });
    }

    let sort = SortSpec::parse(sort_str);
    let now_ms = current_unix_ms();
    let query_key = normalize_query_key(q);
    let picks_map = if use_picks {
        load_picks_for_query(conn, &query_key)
    } else {
        HashMap::new()
    };

    // 1. 낱말마다 (names_fts) U (chunks_fts -> doc_id -> files)
    let mut name_sets: Vec<HashSet<i64>> = Vec::with_capacity(parsed.includes.len());
    // term_idx -> file_id -> (best_bm25, best_chunk_id)
    let mut content_maps: Vec<HashMap<i64, (f64, i64)>> = Vec::with_capacity(parsed.includes.len());
    let mut matched_file_ids: HashSet<i64> = HashSet::new();

    let mut file_conds: Vec<String> = Vec::new();
    let ext_filter = crate::paths::exts_for_kinds(&filters.kinds);
    let skip_files = matches!(&ext_filter, Some(exts) if exts.is_empty());
    if let Some(exts) = &ext_filter {
        if !exts.is_empty() {
            let quoted = exts
                .iter()
                .map(|e| format!("'{e}'"))
                .collect::<Vec<_>>()
                .join(", ");
            file_conds.push(format!("f.ext IN ({quoted})"));
        }
    }
    if let Some(from) = filters.date_from_ms {
        file_conds.push(format!("MAX(f.mtime, COALESCE(f.opened_at, 0)) >= {from}"));
    }
    if let Some(to) = filters.date_to_ms {
        file_conds.push(format!("MAX(f.mtime, COALESCE(f.opened_at, 0)) <= {to}"));
    }
    let file_cond_sql = if file_conds.is_empty() {
        String::new()
    } else {
        format!(" AND {}", file_conds.join(" AND "))
    };

    if filters.includes_files() && !skip_files {
        let mut candidate_ids: Option<HashSet<i64>> = None;
        let names_sql = if file_cond_sql.is_empty() {
            "SELECT rowid FROM names_fts WHERE names_fts MATCH ?1".to_string()
        } else {
            format!(
                "SELECT f.id FROM names_fts JOIN files f ON f.id = names_fts.rowid WHERE names_fts MATCH ?1{file_cond_sql}"
            )
        };
        let chunks_sql = if file_cond_sql.is_empty() {
            "SELECT f.id, bm25(chunks_fts), c.id
             FROM chunks_fts
             JOIN chunks c INDEXED BY idx_chunks_id_doc ON c.id = chunks_fts.rowid
             JOIN files f ON f.doc_id = c.doc_id
             WHERE chunks_fts MATCH ?1"
                .to_string()
        } else {
            format!(
                "SELECT f.id, bm25(chunks_fts), c.id
                 FROM chunks_fts
                 JOIN chunks c INDEXED BY idx_chunks_id_doc ON c.id = chunks_fts.rowid
                 JOIN files f INDEXED BY idx_files_doc_ext_act ON f.doc_id = c.doc_id
                 WHERE chunks_fts MATCH ?1{file_cond_sql}"
            )
        };
        let mut stmt_names = conn
            .prepare_cached(&names_sql)
            .map_err(|e| format!("파일명 검색 준비 실패: {e}"))?;
        let mut stmt_chunks = conn
            .prepare_cached(&chunks_sql)
            .map_err(|e| format!("본문 검색 준비 실패: {e}"))?;

        for term in &parsed.includes {
            let mut nset = HashSet::new();
            let nrows = stmt_names
                .query_map(params![&term.fts_expr], |row| row.get::<_, i64>(0))
                .map_err(|e| format!("파일명 검색 실패: {e}"))?;
            for r in nrows {
                nset.insert(r.map_err(|e| e.to_string())?);
            }

            let mut cmap: HashMap<i64, (f64, i64)> = HashMap::new();
            let crows = stmt_chunks
                .query_map(params![&term.fts_expr], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, f64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .map_err(|e| format!("본문 검색 실패: {e}"))?;
            for r in crows {
                let (fid, score, cid) = r.map_err(|e| e.to_string())?;
                cmap.entry(fid)
                    .and_modify(|cur| {
                        if score < cur.0 {
                            *cur = (score, cid);
                        }
                    })
                    .or_insert((score, cid));
            }

            match &mut candidate_ids {
                None => {
                    let mut union_set = nset.clone();
                    union_set.extend(cmap.keys().copied());
                    candidate_ids = Some(union_set);
                }
                Some(existing) => {
                    existing.retain(|fid| nset.contains(fid) || cmap.contains_key(fid));
                }
            }

            name_sets.push(nset);
            content_maps.push(cmap);
        }
        matched_file_ids = candidate_ids.unwrap_or_default();
    } else {
        for _ in &parsed.includes {
            name_sets.push(HashSet::new());
            content_maps.push(HashMap::new());
        }
    }

    // 제외어 적용 (파일명 또는 본문에 있으면 제거)
    if !matched_file_ids.is_empty() && !parsed.excludes.is_empty() {
        let ex_names_sql = if file_cond_sql.is_empty() {
            "SELECT rowid FROM names_fts WHERE names_fts MATCH ?1".to_string()
        } else {
            format!(
                "SELECT f.id FROM names_fts JOIN files f ON f.id = names_fts.rowid WHERE names_fts MATCH ?1{file_cond_sql}"
            )
        };
        let ex_chunks_sql = if file_cond_sql.is_empty() {
            "SELECT DISTINCT f.id
             FROM chunks_fts
             JOIN chunks c INDEXED BY idx_chunks_id_doc ON c.id = chunks_fts.rowid
             JOIN files f ON f.doc_id = c.doc_id
             WHERE chunks_fts MATCH ?1"
                .to_string()
        } else {
            format!(
                "SELECT DISTINCT f.id
                 FROM chunks_fts
                 JOIN chunks c INDEXED BY idx_chunks_id_doc ON c.id = chunks_fts.rowid
                 JOIN files f INDEXED BY idx_files_doc_ext_act ON f.doc_id = c.doc_id
                 WHERE chunks_fts MATCH ?1{file_cond_sql}"
            )
        };
        let mut stmt_names = conn
            .prepare_cached(&ex_names_sql)
            .map_err(|e| e.to_string())?;
        let mut stmt_chunks = conn
            .prepare_cached(&ex_chunks_sql)
            .map_err(|e| e.to_string())?;

        for ex in &parsed.excludes {
            let nrows = stmt_names
                .query_map(params![&ex.fts_expr], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            for r in nrows {
                if let Ok(id) = r {
                    matched_file_ids.remove(&id);
                }
            }
            if matched_file_ids.is_empty() {
                break;
            }
            let crows = stmt_chunks
                .query_map(params![&ex.fts_expr], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            for r in crows {
                if let Ok(id) = r {
                    matched_file_ids.remove(&id);
                }
            }
            if matched_file_ids.is_empty() {
                break;
            }
        }
    }

    // 2. 폴더 검색 (모든 낱말이 폴더 이름에 있을 때만)
    let mut matched_folder_ids: HashSet<i64> = if filters.includes_folders() {
        let folder_match_expr = parsed
            .includes
            .iter()
            .map(|t| t.fts_expr.as_str())
            .collect::<Vec<_>>()
            .join(" AND ");
        let mut stmt = conn
            .prepare_cached("SELECT rowid FROM folders_fts WHERE folders_fts MATCH ?1")
            .map_err(|e| format!("폴더 검색 실패: {e}"))?;
        let rows = stmt
            .query_map(params![&folder_match_expr], |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        let mut set = HashSet::new();
        for r in rows {
            set.insert(r.map_err(|e| e.to_string())?);
        }
        set
    } else {
        HashSet::new()
    };
    if !matched_folder_ids.is_empty() && !parsed.excludes.is_empty() {
        let mut stmt = conn
            .prepare_cached("SELECT rowid FROM folders_fts WHERE folders_fts MATCH ?1")
            .map_err(|e| e.to_string())?;
        for ex in &parsed.excludes {
            let rows = stmt
                .query_map(params![&ex.fts_expr], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            for r in rows {
                if let Ok(id) = r {
                    matched_folder_ids.remove(&id);
                }
            }
        }
    }

    // 3. 매칭된 파일 메타 조회·조건 필터·doc_id 카드 묶기
    let file_rows = fetch_file_rows(conn, &matched_file_ids)?;
    let mut doc_groups: HashMap<i64, Vec<FileRow>> = HashMap::new();
    let mut singles: Vec<FileRow> = Vec::new();
    for f in file_rows {
        if !filters.matches_file(&f) {
            continue;
        }
        if let (false, Some(did)) = (filters.flat, f.doc_id) {
            doc_groups.entry(did).or_default().push(f);
        } else {
            singles.push(f);
        }
    }

    let mut cards: Vec<RankedCard> = Vec::with_capacity(
        doc_groups.len() + singles.len() + matched_folder_ids.len(),
    );

    let build_file_card = |mut group: Vec<FileRow>| -> RankedCard {
        group.sort_by(|a, b| {
            b.rep_ts
                .cmp(&a.rep_ts)
                .then_with(|| b.mtime.cmp(&a.mtime))
                .then_with(|| a.id.cmp(&b.id))
        });
        let rep = group.remove(0);

        // 추천순 무리(6-2차): 제목(파일 이름)에 든 검색 낱말이 많을수록 앞. 0 = 모두 제목에 있음
        let in_name = (0..parsed.includes.len())
            .filter(|&idx| {
                name_sets[idx].contains(&rep.id)
                    || group.iter().any(|c| name_sets[idx].contains(&c.id))
            })
            .count();
        let tier = (parsed.includes.len() - in_name).min(250) as u8;

        let mut pick_count = picks_map.get(&rep.id).copied().unwrap_or(0);
        for c in &group {
            if let Some(&cnt) = picks_map.get(&c.id) {
                if cnt > pick_count {
                    pick_count = cnt;
                }
            }
        }

        let mut bm25_sum = 0.0f64;
        let mut best_chunk_id = None;
        for cmap in &content_maps {
            if let Some(&(score, cid)) = cmap.get(&rep.id) {
                bm25_sum += score;
                if best_chunk_id.is_none() {
                    best_chunk_id = Some(cid);
                }
            }
        }

        let days_since = ((now_ms - rep.rep_ts).max(0) as f64) / MS_PER_DAY;
        let recency = 1.0 / (1.0 + days_since / RECENCY_HALF_DAYS);
        let score = bm25_sum - RECENCY_WEIGHT * recency;
        let rep_ts = rep.rep_ts;
        let tie_id = rep.id;

        RankedCard {
            tier,
            pick_count,
            score,
            rep_ts,
            tie_id,
            entry: RankedEntry::FileGroup {
                rep,
                copies: group,
                best_chunk_id,
            },
        }
    };

    for (_, group) in doc_groups {
        cards.push(build_file_card(group));
    }
    for f in singles {
        cards.push(build_file_card(vec![f]));
    }

    // 폴더 카드 추가 (조건 필터 반영)
    for (id, path, name, mtime) in fetch_folder_rows(conn, &matched_folder_ids)? {
        if !filters.matches_folder(&path, mtime) {
            continue;
        }
        let days_since = ((now_ms - mtime).max(0) as f64) / MS_PER_DAY;
        let recency = 1.0 / (1.0 + days_since / RECENCY_HALF_DAYS);
        let score = -RECENCY_WEIGHT * recency;
        cards.push(RankedCard {
            tier: 0,
            pick_count: 0,
            score,
            rep_ts: mtime,
            tie_id: id,
            entry: RankedEntry::Folder {
                id,
                path,
                name,
                mtime,
            },
        });
    }

    // 2-1. 압축 파일 속 파일 이름 검색 (빈 검색에는 안 나오고 키워드 검색에서만)
    if crate::paths::index_archive_names_enabled() && filters.includes_files() {
        let mut ae_ids: Option<HashSet<i64>> = None;
        if let Ok(mut stmt_ae) = conn.prepare_cached(
            "SELECT rowid FROM archive_entries_fts WHERE archive_entries_fts MATCH ?1",
        ) {
            for term in &parsed.includes {
                let mut tset = HashSet::new();
                if let Ok(rows) = stmt_ae.query_map(params![&term.fts_expr], |r| r.get::<_, i64>(0)) {
                    for r in rows.flatten() {
                        tset.insert(r);
                    }
                }
                match &mut ae_ids {
                    None => ae_ids = Some(tset),
                    Some(existing) => existing.retain(|id| tset.contains(id)),
                }
                if ae_ids.as_ref().is_some_and(|s| s.is_empty()) {
                    break;
                }
            }
            if let Some(ref mut ids) = ae_ids {
                if !ids.is_empty() && !parsed.excludes.is_empty() {
                    for ex in &parsed.excludes {
                        if let Ok(rows) = stmt_ae.query_map(params![&ex.fts_expr], |r| r.get::<_, i64>(0)) {
                            for r in rows.flatten() {
                                ids.remove(&r);
                            }
                        }
                        if ids.is_empty() {
                            break;
                        }
                    }
                }
            }
        }
        if let Some(ids) = ae_ids.filter(|s| !s.is_empty()) {
            let all: Vec<i64> = ids.into_iter().collect();
            for chunk in all.chunks(SQL_IN_BATCH) {
                let placeholders = (1..=chunk.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "SELECT ae.id, ae.archive_file_id, af.name, af.path, af.ext,
                            ae.entry_index, ae.entry_path, ae.name, ae.ext, ae.size,
                            af.mtime, COALESCE(af.opened_at, 0)
                     FROM archive_entries ae
                     JOIN files af ON af.id = ae.archive_file_id
                     WHERE ae.id IN ({placeholders})"
                );
                if let Ok(mut stmt) = conn.prepare(&sql) {
                    let params_iter = rusqlite::params_from_iter(chunk.iter());
                    if let Ok(rows) = stmt.query_map(params_iter, |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, i64>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, i64>(9)?,
                            r.get::<_, i64>(10)?,
                            r.get::<_, i64>(11)?,
                        ))
                    }) {
                        for row in rows.flatten() {
                            let (
                                ae_id,
                                archive_id,
                                archive_name,
                                archive_path,
                                archive_ext,
                                entry_index,
                                entry_path,
                                name,
                                ext,
                                size,
                                mtime,
                                opened,
                            ) = row;
                            let rep_ts = mtime.max(opened);
                            let kind_ok = filters.matches_ext(&ext) || filters.matches_ext(&archive_ext);
                            if !kind_ok || !filters.matches_ts(rep_ts) || !filters.matches_under(&archive_path) {
                                continue;
                            }
                            let days_since = ((now_ms - rep_ts).max(0) as f64) / MS_PER_DAY;
                            let recency = 1.0 / (1.0 + days_since / RECENCY_HALF_DAYS);
                            cards.push(RankedCard {
                                tier: 0,
                                pick_count: 0,
                                score: -RECENCY_WEIGHT * recency,
                                rep_ts,
                                tie_id: -ae_id,
                                entry: RankedEntry::ArchiveEntry {
                                    ae_id,
                                    archive_id,
                                    archive_name,
                                    archive_path,
                                    entry_index: entry_index.max(0) as usize,
                                    entry_path,
                                    name,
                                    ext,
                                    size,
                                    mtime,
                                    opened,
                                },
                            });
                        }
                    }
                }
            }
        }
    }

    // 4. 정렬
    let kind_counts = sort_cards_grouped(&mut cards, sort, filters.group, filters.split);

    let total = cards.len();
    let start = offset.min(total);
    let end = (start + limit).min(total);
    let highlight_terms: Vec<String> = parsed.includes.iter().map(|t| t.raw.clone()).collect();

    // 5. 페이지 구간만 발췌 및 강조 계산
    let mut stmt_chunk = conn
        .prepare_cached("SELECT doc_id, location, kind, text FROM chunks WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    let mut stmt_sheet_header = conn
        .prepare_cached("SELECT header_row FROM sheet_headers WHERE doc_id = ?1 AND sheet = ?2")
        .map_err(|e| e.to_string())?;

    let mut items = Vec::with_capacity(end.saturating_sub(start));
    for card in cards.into_iter().skip(start).take(end - start) {
        let name_hit = card.tier == 0;
        match card.entry {
            RankedEntry::FileGroup {
                rep,
                copies,
                best_chunk_id,
            } => {
                let mut snippet = None;
                let mut sheet = None;

                if let Some(chunk_id) = best_chunk_id {
                    if let Ok(Some((doc_id, location, kind, blob))) = stmt_chunk
                        .query_row(params![chunk_id], |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, Vec<u8>>(3)?,
                            ))
                        })
                        .optional()
                    {
                        if let Ok(text) = crate::db::decompress_chunk_text(&blob) {
                            if kind == "sheet_row" {
                                let sheet_name = location
                                    .rsplit_once('·')
                                    .map(|(s, _)| s)
                                    .unwrap_or(&location);
                                let header_row: String = stmt_sheet_header
                                    .query_row(params![doc_id, sheet_name], |r| r.get(0))
                                    .optional()
                                    .unwrap_or(None)
                                    .unwrap_or_default();
                                sheet = Some(build_sheet_snippet(
                                    &location,
                                    &header_row,
                                    &text,
                                    &highlight_terms,
                                ));
                            } else {
                                snippet = Some(build_text_snippet(&location, &text, &highlight_terms));
                            }
                        }
                    }
                }

                let name_parts = highlight_parts(&rep.name, &highlight_terms);
                let dir = parent_dir(&rep.path);
                let copy_items = copies
                    .into_iter()
                    .map(|c| {
                        let c_dir = parent_dir(&c.path);
                        let c_name_parts = highlight_parts(&c.name, &highlight_terms);
                        CopyItem {
                            id: c.id,
                            path: c.path,
                            dir: c_dir,
                            name: c.name,
                            mtime: c.mtime,
                            name_parts: c_name_parts,
                        }
                    })
                    .collect();

                let ocr = if rep.status == "ok" {
                    rep.doc_id.and_then(|did| fetch_ocr_info(conn, did))
                } else {
                    None
                };
                items.push(SearchResultItem {
                    id: rep.id,
                    kind: "file".to_string(),
                    path: rep.path,
                    dir,
                    name: rep.name,
                    ext: rep.ext,
                    size: rep.size,
                    mtime: rep.mtime,
                    opened: rep.opened,
                    name_hit,
                    status: rep.status,
                    name_parts,
                    snippet,
                    sheet,
                    ocr,
                    copies: copy_items,
                    archive_id: None,
                    archive_name: None,
                    archive_entry_index: None,
                    archive_entry_path: None,
                });
            }
            RankedEntry::Folder {
                id,
                path,
                name,
                mtime,
            } => {
                let name_parts = highlight_parts(&name, &highlight_terms);
                let dir = parent_dir(&path);
                items.push(SearchResultItem {
                    id,
                    kind: "folder".to_string(),
                    path,
                    dir,
                    name,
                    ext: String::new(),
                    size: 0,
                    mtime,
                    opened: 0,
                    name_hit,
                    status: "ok".to_string(),
                    name_parts,
                    snippet: None,
                    sheet: None,
                    ocr: None,
                    copies: Vec::new(),
                    archive_id: None,
                    archive_name: None,
                    archive_entry_index: None,
                    archive_entry_path: None,
                });
            }
            RankedEntry::ArchiveEntry {
                ae_id,
                archive_id,
                archive_name,
                archive_path,
                entry_index,
                entry_path,
                name,
                ext,
                size,
                mtime,
                opened,
            } => {
                let name_parts = highlight_parts(&name, &highlight_terms);
                let dir = parent_dir(&archive_path);
                items.push(SearchResultItem {
                    id: -ae_id,
                    kind: "file".to_string(),
                    path: archive_path,
                    dir,
                    name,
                    ext,
                    size,
                    mtime,
                    opened,
                    name_hit: true,
                    status: "ok".to_string(),
                    name_parts,
                    snippet: None,
                    sheet: None,
                    ocr: None,
                    copies: Vec::new(),
                    archive_id: Some(archive_id),
                    archive_name: Some(archive_name),
                    archive_entry_index: Some(entry_index),
                    archive_entry_path: Some(entry_path),
                });
            }
        }
    }

    Ok(SearchResponse {
        total,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        unread,
        converted: None,
        items,
        kind_counts,
        date_counts: Vec::new(),
    })
}

fn fetch_file_rows(conn: &Connection, ids: &HashSet<i64>) -> Result<Vec<FileRow>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let all: Vec<i64> = ids.iter().copied().collect();
    let mut out = Vec::with_capacity(all.len());

    for chunk in all.chunks(SQL_IN_BATCH) {
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT id, path, name, ext, size, mtime, opened_at, doc_id, status
             FROM files
             WHERE id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params_iter = rusqlite::params_from_iter(chunk.iter());
        let rows = stmt
            .query_map(params_iter, |r| {
                let mtime: i64 = r.get(5)?;
                let opened_at: Option<i64> = r.get(6)?;
                Ok(FileRow {
                    id: r.get(0)?,
                    path: r.get(1)?,
                    name: r.get(2)?,
                    ext: r.get(3)?,
                    size: r.get(4)?,
                    mtime,
                    rep_ts: mtime.max(opened_at.unwrap_or(0)),
                    opened: opened_at.unwrap_or(0),
                    doc_id: r.get(7)?,
                    status: r.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
    }

    Ok(out)
}

fn fetch_folder_rows(
    conn: &Connection,
    ids: &HashSet<i64>,
) -> Result<Vec<(i64, String, String, i64)>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let all: Vec<i64> = ids.iter().copied().collect();
    let mut out = Vec::with_capacity(all.len());

    for chunk in all.chunks(SQL_IN_BATCH) {
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT id, path, name, mtime FROM folders WHERE id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params_iter = rusqlite::params_from_iter(chunk.iter());
        let rows = stmt
            .query_map(params_iter, |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_query_and_phrase_exclude() {
        let pq = parse_query(r#"경성 "예산 집행" -임시 -"초안 문서""#);
        assert_eq!(pq.includes.len(), 2);
        assert_eq!(pq.includes[0].raw, "경성");
        assert_eq!(pq.includes[0].fts_expr, "\"경성\"");
        assert_eq!(pq.includes[1].raw, "예산 집행");
        assert_eq!(pq.includes[1].fts_expr, "\"예산 집행\"");
        assert_eq!(pq.excludes.len(), 2);
        assert_eq!(pq.excludes[0].raw, "임시");
        assert_eq!(pq.excludes[1].raw, "초안 문서");
    }

    #[test]
    fn test_parse_query_single_char_and_empty() {
        let pq = parse_query("경 -   ...");
        assert_eq!(pq.includes.len(), 1);
        assert_eq!(pq.includes[0].fts_expr, "\"경\"*");
        assert!(pq.excludes.is_empty());
    }

    #[test]
    fn test_search_filters_hangul_picks_and_suggest() {
        use crate::db::{open_db, ContentSaveItem, ContentSaveOutcome, ScannedFile, ScannedFolder};
        use crate::parsers::WorkerChunk;

        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_query3a_test_{}",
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
                        path: r"C:\Users\USER\Downloads\경성계약.pdf".into(),
                        name: "경성계약.pdf".into(),
                        ext: "pdf".into(),
                        size: 100,
                        mtime: 1_700_000_000_000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"C:\Users\USER\Documents\예산보고.hwp".into(),
                        name: "예산보고.hwp".into(),
                        ext: "hwp".into(),
                        size: 200,
                        mtime: 1_700_050_000_000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"C:\Users\USER\Downloads\이전경성.hwp".into(),
                        name: "이전경성.hwp".into(),
                        ext: "hwp".into(),
                        size: 150,
                        mtime: 1_600_000_000_000,
                        root_priority: 0,
                    },
                ],
                vec![ScannedFolder {
                    path: r"C:\Users\USER\Downloads\경성폴더".into(),
                    name: "경성폴더".into(),
                    mtime: 1_700_010_000_000,
                    root_priority: 0,
                }],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![
                ContentSaveItem {
                    file_id: 1,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "h1".into(),
                        chunks: vec![WorkerChunk {
                            location: "1쪽".into(),
                            kind: "text".into(),
                            text: "경성문화사 계약".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                ContentSaveItem {
                    file_id: 2,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "h2".into(),
                        chunks: vec![WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "경성문화사 예산 보고".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                ContentSaveItem {
                    file_id: 3,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "h3".into(),
                        chunks: vec![WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "과거 경성 문서".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
            ])
            .unwrap();

        // 조건 필터: pdf + under Downloads + dateFrom
        let filters = SearchFilters {
            kinds: vec!["pdf".into()],
            date_from: Some(1_699_000_000),
            date_to: None,
            under: vec![r"C:\Users\USER\Downloads".into()],
            flat: false,
            group: false,
            split: false,
            ..Default::default()
        };
        let filtered = reader
            .with_conn(|c| search_with_options(c, "경성", None, None, None, &filters, false))
            .unwrap();
        assert_eq!(filtered.total, 1);
        assert_eq!(filtered.items[0].name, "경성계약.pdf");

        // 한영 자동 변환: rudtjd -> 경성
        let conv = reader
            .with_conn(|c| {
                search_with_options(c, "rudtjd", None, None, None, &SearchFilters::default(), false)
            })
            .unwrap();
        assert!(conv.total >= 3);
        let c_info = conv.converted.unwrap();
        assert_eq!(c_info.from, "rudtjd");
        assert_eq!(c_info.to, "경성");

        // noConvert: true 면 변환 안 함
        let no_conv = reader
            .with_conn(|c| {
                search_with_options(c, "rudtjd", None, None, None, &SearchFilters::default(), true)
            })
            .unwrap();
        assert_eq!(no_conv.total, 0);
        assert!(no_conv.converted.is_none());

        // 조건만 있고 검색어 비면 최근순
        let cond_only = reader
            .with_conn(|c| {
                search_with_options(
                    c,
                    "",
                    None,
                    None,
                    None,
                    &SearchFilters {
                        kinds: vec!["hwp".into()],
                        ..Default::default()
                    },
                    false,
                )
            })
            .unwrap();
        assert_eq!(cond_only.total, 2);
        assert_eq!(cond_only.items[0].name, "예산보고.hwp");

        // picks 가중: file_id=3(오래된 파일)을 1회 고르면 file_id=1보다 위로 올라감 (같은 tier 1 안에서)
        writer
            .increment_picks(normalize_query_key("경성"), vec![3], 1_700_100_000_000)
            .unwrap();
        let after_pick = reader
            .with_conn(|c| {
                search_with_options(
                    c,
                    "경성",
                    None,
                    None,
                    None,
                    &SearchFilters {
                        kinds: vec!["pdf".into(), "hwp".into()],
                        ..Default::default()
                    },
                    false,
                )
            })
            .unwrap();
        assert_eq!(after_pick.items[0].name, "이전경성.hwp");

        // suggest: 파일 이름은 추천하지 않고, 검색해서 열어 본 검색어만(많이 연 순)
        assert!(reader.suggest("예산").unwrap().is_none());
        writer
            .record_history("예산 보고".into(), 1_700_100_000_000, false)
            .unwrap();
        assert!(reader.suggest("예산").unwrap().is_none());
        writer
            .record_history("예산 집행".into(), 1_700_100_000_000, true)
            .unwrap();
        writer
            .record_history("예산 보고".into(), 1_700_100_100_000, true)
            .unwrap();
        writer
            .record_history("예산 보고".into(), 1_700_100_200_000, true)
            .unwrap();
        let sug_hist = reader.suggest("예산").unwrap().unwrap();
        assert_eq!(sug_hist.text, "예산 보고");
        assert_eq!(sug_hist.from, "history");

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_archive_entry_search_excluded_from_browse_and_toggle() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_archive_search_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let (writer, reader) = crate::db::open_db(&temp_dir.join("index.db")).unwrap();

        let gen = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![crate::db::ScannedFile {
                    path: r"D:\공문\자료.zip".into(),
                    name: "자료.zip".into(),
                    ext: "zip".into(),
                    size: 1024,
                    mtime: 5000,
                    root_priority: 0,
                }],
                vec![],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![crate::db::ContentSaveItem {
                file_id: 1,
                outcome: crate::db::ContentSaveOutcome::ArchiveEntries(vec![
                    crate::fileinfo::ArchiveIndexEntry {
                        index: 1,
                        entry_path: "2026/예산.hwp".into(),
                        name: "예산.hwp".into(),
                        ext: "hwp".into(),
                        size: 320,
                    },
                ]),
            }])
            .unwrap();

        // 빈 검색(첫 화면)에는 나오지 않아야 한다
        let browse = reader.with_conn(|c| search(c, "", None, None, None)).unwrap();
        assert_eq!(browse.total, 0);

        // 키워드 검색에는 나오고 archive_name / archive_entry_index 를 돌려준다
        crate::paths::set_index_archive_names(true);
        let res = reader.with_conn(|c| search(c, "예산", None, None, None)).unwrap();
        assert_eq!(res.total, 1);
        let hit = &res.items[0];
        assert_eq!(hit.name, "예산.hwp");
        assert_eq!(hit.archive_id, Some(1));
        assert_eq!(hit.archive_name.as_deref(), Some("자료.zip"));
        assert_eq!(hit.archive_entry_index, Some(1));
        assert_eq!(hit.archive_entry_path.as_deref(), Some("2026/예산.hwp"));

        // 끄면 검색에서 빠진다
        crate::paths::set_index_archive_names(false);
        let res_off = reader.with_conn(|c| search(c, "예산", None, None, None)).unwrap();
        assert_eq!(res_off.total, 0);
        crate::paths::set_index_archive_names(true);

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_copy_item_name_parts_highlighted() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_copy_hl_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let (writer, reader) = crate::db::open_db(&temp_dir.join("index.db")).unwrap();

        let gen = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![
                    crate::db::ScannedFile {
                        path: r"D:\공문\일반문서.txt".into(),
                        name: "일반문서.txt".into(),
                        ext: "txt".into(),
                        size: 200,
                        mtime: 9000,
                        root_priority: 0,
                    },
                    crate::db::ScannedFile {
                        path: r"D:\공문\예산계획_사본.txt".into(),
                        name: "예산계획_사본.txt".into(),
                        ext: "txt".into(),
                        size: 200,
                        mtime: 5000,
                        root_priority: 0,
                    },
                ],
                vec![],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![
                crate::db::ContentSaveItem {
                    file_id: 1,
                    outcome: crate::db::ContentSaveOutcome::Parsed {
                        hash: "same_hash_1".into(),
                        chunks: vec![crate::parsers::WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "2026년 예산 집행 본문".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                crate::db::ContentSaveItem {
                    file_id: 2,
                    outcome: crate::db::ContentSaveOutcome::Parsed {
                        hash: "same_hash_1".into(),
                        chunks: vec![crate::parsers::WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "2026년 예산 집행 본문".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
            ])
            .unwrap();

        let res = reader.with_conn(|c| search(c, "예산", None, None, None)).unwrap();
        assert_eq!(res.total, 1);
        assert_eq!(res.items[0].name, "일반문서.txt");
        assert_eq!(res.items[0].copies.len(), 1);
        let copy = &res.items[0].copies[0];
        assert_eq!(copy.name, "예산계획_사본.txt");
        assert!(copy.name_parts.iter().any(|p| p.1 && p.0 == "예산"));

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_filtered_sql_pushdown_matches_kinds_and_dates() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_filter_sql_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let (writer, reader) = crate::db::open_db(&temp_dir.join("index.db")).unwrap();

        let gen = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![
                    crate::db::ScannedFile {
                        path: r"D:\업무\계획서.hwp".into(),
                        name: "계획서.hwp".into(),
                        ext: "hwp".into(),
                        size: 100,
                        mtime: 10_000_000,
                        root_priority: 0,
                    },
                    crate::db::ScannedFile {
                        path: r"D:\업무\계획서.pdf".into(),
                        name: "계획서.pdf".into(),
                        ext: "pdf".into(),
                        size: 100,
                        mtime: 20_000_000,
                        root_priority: 0,
                    },
                    crate::db::ScannedFile {
                        path: r"D:\업무\메모.md".into(),
                        name: "메모.md".into(),
                        ext: "md".into(),
                        size: 100,
                        mtime: 20_000_000,
                        root_priority: 0,
                    },
                ],
                vec![crate::db::ScannedFolder {
                    path: r"D:\업무\계획폴더".into(),
                    name: "계획폴더".into(),
                    mtime: 20_000_000,
                    root_priority: 0,
                }],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![
                crate::db::ContentSaveItem {
                    file_id: 1,
                    outcome: crate::db::ContentSaveOutcome::Parsed {
                        hash: "h_f1".into(),
                        chunks: vec![crate::parsers::WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "공통단어 예산계획".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                crate::db::ContentSaveItem {
                    file_id: 2,
                    outcome: crate::db::ContentSaveOutcome::Parsed {
                        hash: "h_f2".into(),
                        chunks: vec![crate::parsers::WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "공통단어 예산계획".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
            ])
            .unwrap();

        let pdf_only = reader
            .with_conn(|c| {
                search_with_options(
                    c,
                    "공통단어",
                    None,
                    None,
                    None,
                    &SearchFilters {
                        kinds: vec!["pdf".into()],
                        date_from: Some(15_000),
                        ..Default::default()
                    },
                    false,
                )
            })
            .unwrap();
        assert_eq!(pdf_only.total, 1);
        assert_eq!(pdf_only.items[0].name, "계획서.pdf");

        let dir_only = reader
            .with_conn(|c| {
                search_with_options(
                    c,
                    "계획",
                    None,
                    None,
                    None,
                    &SearchFilters {
                        kinds: vec!["dir".into()],
                        ..Default::default()
                    },
                    false,
                )
            })
            .unwrap();
        assert_eq!(dir_only.total, 1);
        assert_eq!(dir_only.items[0].name, "계획폴더");

        let browse_hwp = reader
            .with_conn(|c| {
                search_with_options(
                    c,
                    "",
                    None,
                    None,
                    None,
                    &SearchFilters {
                        kinds: vec!["hwp".into()],
                        ..Default::default()
                    },
                    false,
                )
            })
            .unwrap();
        assert_eq!(browse_hwp.total, 1);
        assert_eq!(browse_hwp.items[0].name, "계획서.hwp");

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
