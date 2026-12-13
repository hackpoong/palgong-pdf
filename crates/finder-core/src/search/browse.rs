//! 빈 검색(둘러보기) 목록을 미리 줄 세워 메모리에 둔다 (6-7차, Everything 방식).
//!
//! - 조건(정렬·종류·기간·폴더·카드/목록·종류별)마다 카드 순서를 번호로만 기억한다 (10만 개에 약 3MB).
//! - 요청이 오면 앞부분 번호의 파일만 DB에서 꺼내 응답한다 → 몇 ms.
//! - 색인이 바뀌면(DB data_version) 뒤에서 다시 만들어 바꿔 끼우고, 화면에 알린다.
//!   다시 만드는 동안에는 직전 목록을 그대로 보여 준다.
//! - `start_browse_cache`를 부르지 않으면(시험 등) 예전처럼 매번 새로 만든다.

use super::*;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::db::DbReader;

/// 조건 하나에 기억하는 목록 수
const MAX_KEYS: usize = 3;

enum CardRef {
    File { rep: i64, copies: Box<[i64]>, ts: i64, mtime: i64 },
    Folder(i64, i64),
}

impl CardRef {
    fn date_ts(&self, by_mtime: bool) -> i64 {
        match self {
            CardRef::File { ts, mtime, .. } => {
                if by_mtime {
                    *mtime
                } else {
                    *ts
                }
            }
            CardRef::Folder(_, mtime) => *mtime,
        }
    }
}

struct Entry {
    key: String,
    sort: SortSpec,
    filters: NormalizedFilters,
    refs: Arc<Vec<CardRef>>,
    kind_counts: Vec<KindCount>,
    gen: u64,
    used: Instant,
}

struct Shared {
    entries: Mutex<Vec<Entry>>,
    /// 색인이 바뀐 횟수 (뒤 스레드가 data_version으로 셈)
    gen: AtomicU64,
    /// 뒤 스레드의 읽기 연결 (끝낼 때·데이터 지울 때 닫음)
    reader: Arc<DbReader>,
    stopped: std::sync::atomic::AtomicBool,
}

/// 앱을 끝내거나 데이터를 옮기·지우기 전에: 뒤 스레드의 DB 연결을 닫고 캐시를 끔
pub fn stop_browse_cache() {
    if let Some(sh) = STATE.get() {
        sh.stopped.store(true, Ordering::SeqCst);
        sh.reader.close_conn();
        sh.entries.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

fn shared() -> Option<&'static Shared> {
    STATE.get()
}

static STATE: OnceLock<Shared> = OnceLock::new();

fn key_of(sort: SortSpec, f: &NormalizedFilters) -> String {
    let mut kinds: Vec<&String> = f.kinds.iter().collect();
    kinds.sort();
    format!(
        "{sort:?}|{kinds:?}|{:?}|{:?}|{:?}|{}|{}",
        f.date_from_ms, f.date_to_ms, f.under_prefixes, f.flat, f.group
    )
}

fn to_refs(cards: &[RankedCard]) -> Vec<CardRef> {
    cards
        .iter()
        .map(|c| match &c.entry {
            RankedEntry::FileGroup { rep, copies, .. } => CardRef::File {
                rep: rep.id,
                copies: copies.iter().map(|f| f.id).collect(),
                ts: rep.rep_ts,
                mtime: rep.mtime,
            },
            RankedEntry::Folder { id, mtime, .. } => CardRef::Folder(*id, *mtime),
            RankedEntry::ArchiveEntry { ae_id, mtime, .. } => CardRef::Folder(-*ae_id, *mtime),
        })
        .collect()
}

fn store(
    sh: &Shared,
    key: String,
    sort: SortSpec,
    filters: &NormalizedFilters,
    refs: Vec<CardRef>,
    kind_counts: Vec<KindCount>,
    gen: u64,
) {
    let mut entries = sh.entries.lock().unwrap_or_else(|e| e.into_inner());
    let refs = Arc::new(refs);
    if let Some(e) = entries.iter_mut().find(|e| e.key == key) {
        e.refs = refs;
        e.kind_counts = kind_counts;
        e.gen = gen;
        return;
    }
    if entries.len() >= MAX_KEYS {
        if let Some((i, _)) = entries.iter().enumerate().min_by_key(|(_, e)| e.used) {
            entries.remove(i);
        }
    }
    entries.push(Entry {
        key,
        sort,
        filters: filters.clone(),
        refs,
        kind_counts,
        gen,
        used: Instant::now(),
    });
}

/// 기억해 둔 목록에서 한 쪽을 꺼낸다. 처음 보는 조건이면 지금 만들어 기억한다.
/// 캐시를 쓰지 않는 상태면 None (예전 방식으로).
pub(super) fn cached_page(
    conn: &Connection,
    sort: SortSpec,
    unread: usize,
    offset: usize,
    limit: usize,
    filters: &NormalizedFilters,
    t0: Instant,
) -> Option<Result<SearchResponse, String>> {
    let sh = shared()?;
    if sh.stopped.load(Ordering::SeqCst) {
        return None;
    }
    let key = key_of(sort, filters);
    let hit = {
        let mut entries = sh.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.iter_mut().find(|e| e.key == key).map(|e| {
            e.used = Instant::now();
            (e.refs.clone(), e.kind_counts.clone())
        })
    };

    let Some((refs, kind_counts)) = hit else {
        // 처음 보는 조건: 지금 만들고 기억 (이번 한 번만 느림)
        let gen = sh.gen.load(Ordering::SeqCst);
        let (cards, kind_counts) = match build_browse_cards(conn, sort, filters) {
            Ok(v) => v,
            Err(e) => return Some(Err(e)),
        };
        store(sh, key, sort, filters, to_refs(&cards), kind_counts.clone(), gen);
        let date_counts = date_bucket_counts(
            &filters.date_edges,
            cards.iter().map(|c| card_date_ts(c, filters.date_by_mtime)),
        );
        let total = cards.len();
        let start = offset.min(total);
        let end = (start + limit).min(total);
        return Some(browse_response(
            conn,
            cards.into_iter().skip(start).take(end - start),
            total,
            kind_counts,
            date_counts,
            unread,
            t0,
        ));
    };

    let total = refs.len();
    let start = offset.min(total);
    let end = (start + limit).min(total);
    let page = &refs[start..end];
    let date_counts = date_bucket_counts(
        &filters.date_edges,
        refs.iter().map(|r| r.date_ts(filters.date_by_mtime)),
    );
    Some(load_page(conn, page).and_then(|cards| {
        browse_response(conn, cards.into_iter(), total, kind_counts, date_counts, unread, t0)
    }))
}

/// 번호로 기억한 카드 한 쪽을 DB에서 꺼내 카드로. 그새 지워진 파일은 뺀다.
fn load_page(conn: &Connection, page: &[CardRef]) -> Result<Vec<RankedCard>, String> {
    let mut file_ids: Vec<i64> = Vec::new();
    let mut folder_ids: Vec<i64> = Vec::new();
    for r in page {
        match r {
            CardRef::File { rep, copies, .. } => {
                file_ids.push(*rep);
                file_ids.extend(copies.iter().copied());
            }
            CardRef::Folder(id, _) => folder_ids.push(*id),
        }
    }

    let mut files: HashMap<i64, FileRow> = HashMap::with_capacity(file_ids.len());
    for chunk in file_ids.chunks(400) {
        let list = chunk.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT id, path, name, ext, size, mtime, opened_at, doc_id, status FROM files WHERE id IN ({list})"
        );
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
        for r in rows {
            let f = r.map_err(|e| e.to_string())?;
            files.insert(f.id, f);
        }
    }

    let mut folders: HashMap<i64, (String, String, i64)> = HashMap::new();
    if !folder_ids.is_empty() {
        let list = folder_ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let sql = format!("SELECT id, path, name, mtime FROM folders WHERE id IN ({list})");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (id, path, name, mtime) = r.map_err(|e| e.to_string())?;
            folders.insert(id, (path, name, mtime));
        }
    }

    let mut cards = Vec::with_capacity(page.len());
    for r in page {
        match r {
            CardRef::File { rep, copies, .. } => {
                let Some(rep) = files.remove(rep) else { continue };
                let copies: Vec<FileRow> = copies.iter().filter_map(|c| files.remove(c)).collect();
                cards.push(RankedCard {
                    tier: 1,
                    pick_count: 0,
                    score: 0.0,
                    rep_ts: rep.rep_ts,
                    tie_id: rep.id,
                    entry: RankedEntry::FileGroup { rep, copies, best_chunk_id: None },
                });
            }
            CardRef::Folder(id, _) => {
                let Some((path, name, mtime)) = folders.remove(id) else { continue };
                cards.push(RankedCard {
                    tier: 0,
                    pick_count: 0,
                    score: 0.0,
                    rep_ts: mtime,
                    tie_id: *id,
                    entry: RankedEntry::Folder { id: *id, path, name, mtime },
                });
            }
        }
    }
    Ok(cards)
}

fn data_version(r: &DbReader) -> i64 {
    r.with_conn(|c| {
        c.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
            .map_err(|e| e.to_string())
    })
    .unwrap_or(0)
}

/// 둘러보기 캐시를 켜고, 색인이 바뀌면 뒤에서 다시 만드는 스레드를 띄운다.
/// `on_update`: 다시 만든 뒤 부름 (화면에 「다시 불러와도 됨」 알림).
pub fn start_browse_cache(reader: &DbReader, on_update: impl Fn() + Send + 'static) {
    if STATE.get().is_some() {
        return;
    }
    let Ok(sibling) = reader.open_sibling() else {
        return;
    };
    let sibling = Arc::new(sibling);
    let _ = STATE.set(Shared {
        entries: Mutex::new(Vec::new()),
        gen: AtomicU64::new(0),
        reader: sibling.clone(),
        stopped: std::sync::atomic::AtomicBool::new(false),
    });
    let _ = std::thread::Builder::new()
        .name("browse-cache".to_string())
        .spawn(move || {
            let sh = shared().expect("browse state");
            let mut last_dv = data_version(&sibling);
            let mut dirty = false;
            let mut last_build = Instant::now() - Duration::from_secs(60);
            let mut min_gap = Duration::from_secs(2);
            loop {
                std::thread::sleep(Duration::from_millis(700));
                if sh.stopped.load(Ordering::SeqCst) {
                    return;
                }
                let dv = data_version(&sibling);
                if dv != last_dv {
                    last_dv = dv;
                    sh.gen.fetch_add(1, Ordering::SeqCst);
                    dirty = true;
                }
                if !dirty {
                    // 짝이 없는 목록이 생겼으면 그것도 만들 일
                    let entries = sh.entries.lock().unwrap_or_else(|e| e.into_inner());
                    dirty = entries.len() < MAX_KEYS
                        && entries.iter().any(|e| {
                            let mut f = e.filters.clone();
                            f.flat = !f.flat;
                            let k = key_of(e.sort, &f);
                            !entries.iter().any(|x| x.key == k)
                        });
                }
                if !dirty || last_build.elapsed() < min_gap {
                    continue;
                }
                let gen = sh.gen.load(Ordering::SeqCst);
                let stale_jobs: usize;
                let jobs: Vec<(String, SortSpec, NormalizedFilters)> = {
                    let entries = sh.entries.lock().unwrap_or_else(|e| e.into_inner());
                    let mut jobs: Vec<_> = entries
                        .iter()
                        .filter(|e| e.gen != gen)
                        .map(|e| (e.key.clone(), e.sort, e.filters.clone()))
                        .collect();
                    stale_jobs = jobs.len();
                    // 카드↔목록 짝도 미리 (보기를 바꿀 때 처음 한 번도 느리지 않게)
                    if entries.len() < MAX_KEYS {
                        for e in entries.iter() {
                            let mut f = e.filters.clone();
                            f.flat = !f.flat;
                            let k = key_of(e.sort, &f);
                            if !entries.iter().any(|x| x.key == k) && !jobs.iter().any(|j| j.0 == k) {
                                jobs.push((k, e.sort, f));
                                break;
                            }
                        }
                    }
                    jobs
                };
                dirty = false;
                if jobs.is_empty() {
                    continue;
                }
                let t = Instant::now();
                let mut rebuilt = false;
                for (i, (key, sort, filters)) in jobs.into_iter().enumerate() {
                    let built = sibling.with_conn(|c| build_browse_cards(c, sort, &filters));
                    if let Ok((cards, kind_counts)) = built {
                        store(sh, key, sort, &filters, to_refs(&cards), kind_counts, gen);
                        // 보이던 목록이 새로 바뀐 때만 화면에 알림
                        rebuilt |= i < stale_jobs;
                    }
                }
                last_build = Instant::now();
                // 색인을 한창 만드는 중이면 자주 다시 만들지 않음 (만드는 시간의 5배 쉼, 최소 2초)
                min_gap = (t.elapsed() * 5).max(Duration::from_secs(2));
                if rebuilt {
                    on_update();
                }
            }
        });
}

/// 6-9차: 맨 위에 고정한 경로들을 카드로 (색인에 없는 경로는 건너뜀, 순서 유지)
pub fn pinned_items(conn: &Connection, paths: &[String]) -> Result<SearchResponse, String> {
    let t0 = Instant::now();
    let mut refs: Vec<CardRef> = Vec::new();
    {
        let mut fstmt = conn
            .prepare_cached("SELECT id, mtime, opened_at FROM files WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut dstmt = conn
            .prepare_cached("SELECT id, mtime FROM folders WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        for p in paths {
            let f = fstmt
                .query_row([p], |r| {
                    let mtime: i64 = r.get(1)?;
                    let opened: Option<i64> = r.get(2)?;
                    Ok((r.get::<_, i64>(0)?, mtime, mtime.max(opened.unwrap_or(0))))
                })
                .ok();
            if let Some((id, mtime, ts)) = f {
                refs.push(CardRef::File { rep: id, copies: Box::new([]), ts, mtime });
                continue;
            }
            if let Ok((id, mtime)) = dstmt.query_row([p], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))) {
                refs.push(CardRef::Folder(id, mtime));
            }
        }
    }
    let cards = load_page(conn, &refs)?;
    let total = cards.len();
    browse_response(conn, cards.into_iter(), total, Vec::new(), Vec::new(), 0, t0)
}
