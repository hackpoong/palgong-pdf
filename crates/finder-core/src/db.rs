use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crossbeam_channel::{bounded, unbounded, Sender};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;

use crate::parsers::{WorkerChunk, WorkerSheetHeader};
use crate::paths::{self, normalize_for_compare};
use crate::search::bigram;

const SCHEMA_VERSION: i32 = 3;
const DB_PAGE_SIZE: i64 = 16384;
const READER_MMAP_SIZE: i64 = 536_870_912; // 512MB

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileItem {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
    pub dir: String,
    pub how: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestResult {
    pub text: String,
    pub from: String,
}

#[derive(Debug, Clone)]
pub struct ScannedFile {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
    pub root_priority: i64,
}

#[derive(Debug, Clone)]
pub struct ScannedFolder {
    pub path: String,
    pub name: String,
    pub mtime: i64,
    pub root_priority: i64,
}

#[derive(Debug, Clone)]
pub struct PendingFile {
    pub id: i64,
    pub path: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
}

#[derive(Debug, Clone)]
pub struct OcrPendingFile {
    pub id: i64,
    pub path: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
    pub doc_id: Option<i64>,
}

#[derive(Debug, Clone)]
pub enum OcrDocLookup {
    ReadyOk(i64),
    ReadyNoText(i64),
    InProgress {
        doc_id: i64,
        pages_total: usize,
        pages_done: usize,
        partial: bool,
    },
}

#[derive(Debug, Clone)]
pub enum OcrStartResult {
    ReadyOk(i64),
    ReadyNoText(i64),
    Active {
        doc_id: i64,
        pages_done: usize,
        partial: bool,
    },
}

#[derive(Debug, Clone, Default)]
pub struct QueueCounts {
    pub total: usize,
    pub pending: usize,
    pub large_pending: usize,
    pub ocr_pending: usize,
    pub unread: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatsSummary {
    pub total: usize,
    pub ok_count: usize,
    pub large_pending: usize,
    pub ocr_pending: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableGroup {
    pub reason: String,
    pub label: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinderTelemetrySnapshot {
    pub total_files: usize,
    pub ok_docs: usize,
    pub drm_files: usize,
    pub ext_counts: Vec<(String, usize)>,
    pub large_50_100: usize,
    pub large_100_200: usize,
    pub large_over_200: usize,
    pub scan_files: usize,
    pub ocr_pages_sum: usize,
    pub errors: Vec<(String, usize)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableFileItem {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewritePathPreview {
    pub old_prefix: String,
    pub new_prefix: String,
    pub matched_files: usize,
    pub sampled: usize,
    pub found_in_new: usize,
}

#[derive(Debug, Clone)]
pub enum ContentSaveOutcome {
    LinkDoc(i64),
    Parsed {
        hash: String,
        chunks: Vec<WorkerChunk>,
        sheet_headers: Vec<WorkerSheetHeader>,
    },
    StatusOnly {
        status: String,
        error: Option<String>,
    },
    ArchiveEntries(Vec<crate::fileinfo::ArchiveIndexEntry>),
}

#[derive(Debug, Clone)]
pub struct ContentSaveItem {
    pub file_id: i64,
    pub outcome: ContentSaveOutcome,
}

enum WriteCmd {
    BeginScan(Sender<Result<u64, String>>),
    UpsertBatch {
        files: Vec<ScannedFile>,
        folders: Vec<ScannedFolder>,
        scan_gen: u64,
        reply: Sender<Result<(), String>>,
    },
    PruneStale {
        scan_gen: u64,
        reply: Sender<Result<usize, String>>,
    },
    SaveContentBatch {
        items: Vec<ContentSaveItem>,
        reply: Sender<Result<(), String>>,
    },
    PruneOrphanDocs(Sender<Result<(), String>>),
    Checkpoint(Sender<Result<(), String>>),
    UpsertOpenedBatch {
        entries: Vec<(String, i64)>,
        reply: Sender<Result<(), String>>,
    },
    TouchOpened {
        path: String,
        at: i64,
        reply: Sender<Result<(), String>>,
    },
    RecordHistory {
        query: String,
        at: i64,
        opened: bool,
        reply: Sender<Result<(), String>>,
    },
    DeleteQuery {
        query: String,
        reply: Sender<Result<(), String>>,
    },
    IncrementPicks {
        query_key: String,
        file_ids: Vec<i64>,
        at: i64,
        reply: Sender<Result<(), String>>,
    },
    StartOcrDoc {
        file_id: i64,
        hash: String,
        pages_total: usize,
        partial: bool,
        reply: Sender<Result<OcrStartResult, String>>,
    },
    LinkOcrDoc {
        file_id: i64,
        doc_id: i64,
        status: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    SaveOcrPage {
        doc_id: i64,
        page_num: usize,
        text: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    FinishOcrDoc {
        file_id: i64,
        doc_id: i64,
        min_chars: usize,
        finished_at: i64,
        reply: Sender<Result<String, String>>,
    },
    PruneStaleUnder {
        root: String,
        scan_gen: u64,
        reply: Sender<Result<usize, String>>,
    },
    DeleteUnderPath {
        target: String,
        reply: Sender<Result<(), String>>,
    },
    /// 「찾을 파일 형식」에서 끈 확장자의 파일을 목록에서 뺀다
    DeleteByExts {
        exts: Vec<String>,
        reply: Sender<Result<usize, String>>,
    },
    DeleteOutsideRoots {
        roots: Vec<String>,
        reply: Sender<Result<(), String>>,
    },
    ClearIndexKeepHistory(Sender<Result<(), String>>),
    SetUsnState {
        volume: String,
        journal_id: u64,
        last_usn: i64,
        updated_at: i64,
        reply: Sender<Result<(), String>>,
    },
    DeleteUsnState {
        volume: String,
        reply: Sender<Result<(), String>>,
    },
    ClearUsnState(Sender<Result<(), String>>),
    RewritePathPrefix {
        old_prefix: String,
        new_prefix: String,
        reply: Sender<Result<usize, String>>,
    },
    ClearArchiveEntries(Sender<Result<(), String>>),
    RequeueListableArchives(Sender<Result<usize, String>>),
    EnsureArchiveNamesMigrated(Sender<Result<usize, String>>),
    ShutdownSync(Sender<()>),
    Shutdown,
}

#[derive(Clone)]
pub struct DbWriter {
    tx: Sender<WriteCmd>,
}

pub struct DbReader {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

pub fn file_item_from_row(
    id: i64,
    path: String,
    name: String,
    ext: String,
    size: i64,
    mtime: i64,
    opened_at: Option<i64>,
) -> FileItem {
    let dir = Path::new(&path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let opened = opened_at.unwrap_or(0);
    let (how, at) = if opened > mtime {
        ("열람".to_string(), opened)
    } else {
        ("수정".to_string(), mtime)
    };
    FileItem {
        id,
        path,
        name,
        ext,
        size,
        mtime,
        dir,
        how,
        at,
    }
}

#[cfg(windows)]
pub(crate) fn set_background_thread_mode(enable: bool) {
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN,
        THREAD_MODE_BACKGROUND_END,
    };
    let mode = if enable {
        THREAD_MODE_BACKGROUND_BEGIN
    } else {
        THREAD_MODE_BACKGROUND_END
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), mode);
    }
}

#[cfg(not(windows))]
pub(crate) fn set_background_thread_mode(_enable: bool) {}

/// 본문 조각 압축 (flate2 deflate 기본 압축 수준)
pub fn compress_chunk_text(text: &str) -> Result<Vec<u8>, String> {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
    enc.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

/// 압축 저장된 본문 조각 풀기
pub fn decompress_chunk_text(blob: &[u8]) -> Result<String, String> {
    let mut dec = DeflateDecoder::new(blob);
    let mut text = String::new();
    dec.read_to_string(&mut text).map_err(|e| e.to_string())?;
    Ok(text)
}

fn configure_pragmas(conn: &Connection, is_writer: bool) -> rusqlite::Result<()> {
    if is_writer {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.pragma_update(None, "cache_size", -32000)?;
    if !is_writer {
        conn.pragma_update(None, "mmap_size", READER_MMAP_SIZE)?;
    }
    Ok(())
}

fn remove_db_files(db_path: &Path) {
    let _ = std::fs::remove_file(db_path);
    let wal = Path::new(&format!("{}-wal", db_path.to_string_lossy())).to_path_buf();
    let shm = Path::new(&format!("{}-shm", db_path.to_string_lossy())).to_path_buf();
    let _ = std::fs::remove_file(wal);
    let _ = std::fs::remove_file(shm);
}

fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    let ver: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if ver >= SCHEMA_VERSION {
        return Ok(());
    }
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );
        CREATE TABLE IF NOT EXISTS docs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash TEXT NOT NULL UNIQUE,
            char_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            ext TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            opened_at INTEGER,
            root_priority INTEGER NOT NULL DEFAULT 1,
            doc_id INTEGER REFERENCES docs(id),
            status TEXT NOT NULL DEFAULT 'pending',
            error TEXT,
            seen_gen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_files_mtime ON files(mtime DESC);
        CREATE INDEX IF NOT EXISTS idx_files_ext ON files(ext);
        CREATE INDEX IF NOT EXISTS idx_files_doc_id ON files(doc_id);
        CREATE INDEX IF NOT EXISTS idx_files_status ON files(status);
        CREATE TABLE IF NOT EXISTS folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            mtime INTEGER NOT NULL,
            root_priority INTEGER NOT NULL DEFAULT 1,
            seen_gen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_folders_mtime ON folders(mtime DESC);
        CREATE TABLE IF NOT EXISTS chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            location TEXT NOT NULL,
            kind TEXT NOT NULL,
            text BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_id_doc ON chunks(id, doc_id);
        CREATE TABLE IF NOT EXISTS sheet_headers (
            doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
            sheet TEXT NOT NULL,
            header_row TEXT NOT NULL,
            PRIMARY KEY (doc_id, sheet)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
            body,
            content='',
            contentless_delete=1
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS names_fts USING fts5(
            body,
            content='',
            contentless_delete=1
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS folders_fts USING fts5(
            body,
            content='',
            contentless_delete=1
        );
        CREATE TABLE IF NOT EXISTS roots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            priority INTEGER NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS search_history (
            query TEXT PRIMARY KEY,
            used_at INTEGER NOT NULL
        );
        ",
    )?;
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
}

/// 스키마 버전을 올리지 않고 추가 표·인덱스를 보장한다 (재색인 방지)
fn ensure_extra_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS opened (
            path TEXT PRIMARY KEY,
            opened_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS picks (
            query_key TEXT NOT NULL,
            file_id INTEGER NOT NULL,
            count INTEGER NOT NULL,
            last_at INTEGER NOT NULL,
            PRIMARY KEY (query_key, file_id)
        );
        CREATE TABLE IF NOT EXISTS ocr_docs (
            doc_id INTEGER PRIMARY KEY,
            pages_total INTEGER,
            pages_done INTEGER,
            partial INTEGER,
            finished_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_files_activity
            ON files(MAX(mtime, COALESCE(opened_at, 0)) DESC);
        CREATE INDEX IF NOT EXISTS idx_files_ext_activity
            ON files(ext, MAX(mtime, COALESCE(opened_at, 0)) DESC);
        CREATE INDEX IF NOT EXISTS idx_files_doc_ext_act
            ON files(doc_id, ext, mtime, opened_at);
        CREATE INDEX IF NOT EXISTS idx_files_name_lower
            ON files(LOWER(name));
        CREATE TABLE IF NOT EXISTS open_log (
            path TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_open_log_path ON open_log(path);
        CREATE INDEX IF NOT EXISTS idx_open_log_at ON open_log(at);
        CREATE TABLE IF NOT EXISTS usn_state (
            volume TEXT PRIMARY KEY,
            journal_id INTEGER NOT NULL,
            last_usn INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS archive_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            archive_file_id INTEGER NOT NULL,
            entry_index INTEGER NOT NULL,
            entry_path TEXT NOT NULL,
            name TEXT NOT NULL,
            ext TEXT NOT NULL,
            size INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_archive_entries_file ON archive_entries(archive_file_id);
        CREATE INDEX IF NOT EXISTS idx_archive_entries_ext ON archive_entries(ext);
        CREATE VIRTUAL TABLE IF NOT EXISTS archive_entries_fts USING fts5(
            body,
            content='',
            contentless_delete=1
        );
        ",
    )?;
    // 완성 추천: 그 검색어로 문서·폴더를 연 횟수(opens). 예전 DB면 칸을 붙이고 picks(검색어별 고른 횟수)로 채운다
    let has_opens = conn
        .prepare("SELECT 1 FROM pragma_table_info('search_history') WHERE name = 'opens'")?
        .exists([])?;
    if !has_opens {
        conn.execute_batch(
            "ALTER TABLE search_history ADD COLUMN opens INTEGER NOT NULL DEFAULT 0;
             UPDATE search_history SET opens = COALESCE((
                 SELECT SUM(count) FROM picks
                 WHERE picks.query_key = LOWER(REPLACE(search_history.query, ' ', ''))
             ), 0);",
        )?;
    }
    Ok(())
}

/// 즐겨찾기 자동 항목용 열기 기록은 90일만 둔다
const OPEN_LOG_KEEP_MS: i64 = 90 * 86_400_000;
/// 같은 문서를 Finder로 연 직후 Windows 최근 항목에 다시 잡혀도 한 번으로 센다
const OPEN_LOG_SAME_MS: i64 = 10 * 60_000;

/// DB 초기화 후 쓰기 전용 스레드와 읽기 연결을 생성
pub fn open_db(db_path: &Path) -> Result<(DbWriter, DbReader), String> {
    if db_path.exists() {
        let check_conn = Connection::open(db_path)
            .map_err(|e| format!("데이터베이스를 열지 못했습니다: {e}"))?;
        let ver: i32 = check_conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);
        drop(check_conn);
        // 이전 스키마 버전 DB는 지우고 새로 생성
        if ver != 0 && ver != SCHEMA_VERSION {
            remove_db_files(db_path);
        }
    }

    let write_conn = Connection::open(db_path)
        .map_err(|e| format!("데이터베이스를 열지 못했습니다: {e}"))?;
    let page_count: i64 = write_conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap_or(0);
    if page_count == 0 {
        // 새 DB는 테이블과 WAL 생성 전에 page_size=16384 설정
        write_conn
            .pragma_update(None, "page_size", DB_PAGE_SIZE)
            .map_err(|e| format!("DB 페이지 크기 설정에 실패했습니다: {e}"))?;
    }
    configure_pragmas(&write_conn, true)
        .map_err(|e| format!("DB 설정에 실패했습니다: {e}"))?;
    init_schema(&write_conn)
        .map_err(|e| format!("DB 스키마 초기화에 실패했습니다: {e}"))?;
    ensure_extra_tables(&write_conn)
        .map_err(|e| format!("추가 표 초기화에 실패했습니다: {e}"))?;

    let read_conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("읽기 DB 연결을 열지 못했습니다: {e}"))?;
    configure_pragmas(&read_conn, false)
        .map_err(|e| format!("읽기 DB 설정에 실패했습니다: {e}"))?;

    let (tx, rx) = unbounded::<WriteCmd>();
    std::thread::Builder::new()
        .name("db-writer".to_string())
        .spawn(move || {
            let mut conn = write_conn;
            if let Err(e) = slim_index_once(&mut conn) {
                eprintln!("색인 줄이기(6-9차) 실패: {e}");
            }
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WriteCmd::BeginScan(reply) => {
                        let _ = reply.send(handle_begin_scan(&mut conn));
                    }
                    WriteCmd::UpsertBatch {
                        files,
                        folders,
                        scan_gen,
                        reply,
                    } => {
                        let _ = reply.send(handle_upsert_batch(&mut conn, &files, &folders, scan_gen));
                    }
                    WriteCmd::PruneStale { scan_gen, reply } => {
                        let _ = reply.send(handle_prune_stale(&mut conn, scan_gen));
                    }
                    WriteCmd::SaveContentBatch { items, reply } => {
                        let _ = reply.send(handle_save_content_batch(&mut conn, &items));
                    }
                    WriteCmd::PruneOrphanDocs(reply) => {
                        let _ = reply.send(handle_prune_orphan_docs(&mut conn));
                    }
                    WriteCmd::Checkpoint(reply) => {
                        let _ = reply.send(
                            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                                .map_err(|e| e.to_string()),
                        );
                    }
                    WriteCmd::UpsertOpenedBatch { entries, reply } => {
                        let _ = reply.send(handle_upsert_opened_batch(&mut conn, &entries));
                    }
                    WriteCmd::TouchOpened { path, at, reply } => {
                        let _ = reply.send(handle_touch_opened(&mut conn, &path, at));
                    }
                    WriteCmd::RecordHistory { query, at, opened, reply } => {
                        let _ = reply.send(handle_record_history(&mut conn, &query, at, opened));
                    }
                    WriteCmd::DeleteQuery { query, reply } => {
                        let _ = reply.send(handle_delete_query(&mut conn, &query));
                    }
                    WriteCmd::IncrementPicks {
                        query_key,
                        file_ids,
                        at,
                        reply,
                    } => {
                        let _ = reply.send(handle_increment_picks(
                            &mut conn,
                            &query_key,
                            &file_ids,
                            at,
                        ));
                    }
                    WriteCmd::StartOcrDoc {
                        file_id,
                        hash,
                        pages_total,
                        partial,
                        reply,
                    } => {
                        let _ = reply.send(handle_start_ocr_doc(
                            &mut conn,
                            file_id,
                            &hash,
                            pages_total,
                            partial,
                        ));
                    }
                    WriteCmd::LinkOcrDoc {
                        file_id,
                        doc_id,
                        status,
                        reply,
                    } => {
                        let _ = reply.send(handle_link_ocr_doc(
                            &mut conn,
                            file_id,
                            doc_id,
                            status.as_deref(),
                        ));
                    }
                    WriteCmd::SaveOcrPage {
                        doc_id,
                        page_num,
                        text,
                        reply,
                    } => {
                        let _ = reply.send(handle_save_ocr_page(
                            &mut conn,
                            doc_id,
                            page_num,
                            text.as_deref(),
                        ));
                    }
                    WriteCmd::FinishOcrDoc {
                        file_id,
                        doc_id,
                        min_chars,
                        finished_at,
                        reply,
                    } => {
                        let _ = reply.send(handle_finish_ocr_doc(
                            &mut conn,
                            file_id,
                            doc_id,
                            min_chars,
                            finished_at,
                        ));
                    }
                    WriteCmd::PruneStaleUnder {
                        root,
                        scan_gen,
                        reply,
                    } => {
                        let _ = reply.send(handle_prune_stale_under(&mut conn, &root, scan_gen));
                    }
                    WriteCmd::DeleteUnderPath { target, reply } => {
                        let _ = reply.send(handle_delete_under_path(&mut conn, &target));
                    }
                    WriteCmd::DeleteByExts { exts, reply } => {
                        let _ = reply.send(handle_delete_by_exts(&mut conn, &exts));
                    }
                    WriteCmd::DeleteOutsideRoots { roots, reply } => {
                        let _ = reply.send(handle_delete_outside_roots(&mut conn, &roots));
                    }
                    WriteCmd::ClearIndexKeepHistory(reply) => {
                        let _ = reply.send(handle_clear_index_keep_history(&mut conn));
                    }
                    WriteCmd::SetUsnState {
                        volume,
                        journal_id,
                        last_usn,
                        updated_at,
                        reply,
                    } => {
                        let res = conn
                            .execute(
                                "INSERT INTO usn_state (volume, journal_id, last_usn, updated_at)
                                 VALUES (?1, ?2, ?3, ?4)
                                 ON CONFLICT(volume) DO UPDATE SET
                                     journal_id = excluded.journal_id,
                                     last_usn = excluded.last_usn,
                                     updated_at = excluded.updated_at",
                                params![volume, journal_id as i64, last_usn, updated_at],
                            )
                            .map(|_| ())
                            .map_err(|e| e.to_string());
                        let _ = reply.send(res);
                    }
                    WriteCmd::DeleteUsnState { volume, reply } => {
                        let res = conn
                            .execute("DELETE FROM usn_state WHERE volume = ?1", params![volume])
                            .map(|_| ())
                            .map_err(|e| e.to_string());
                        let _ = reply.send(res);
                    }
                    WriteCmd::ClearUsnState(reply) => {
                        let res = conn
                            .execute("DELETE FROM usn_state", [])
                            .map(|_| ())
                            .map_err(|e| e.to_string());
                        let _ = reply.send(res);
                    }
                    WriteCmd::RewritePathPrefix {
                        old_prefix,
                        new_prefix,
                        reply,
                    } => {
                        let _ = reply.send(handle_rewrite_path_prefix(
                            &mut conn,
                            &old_prefix,
                            &new_prefix,
                        ));
                    }
                    WriteCmd::ClearArchiveEntries(reply) => {
                        let _ = reply.send(handle_clear_archive_entries(&mut conn));
                    }
                    WriteCmd::RequeueListableArchives(reply) => {
                        let _ = reply.send(handle_requeue_listable_archives(&mut conn));
                    }
                    WriteCmd::EnsureArchiveNamesMigrated(reply) => {
                        let _ = reply.send(handle_ensure_archive_names_migrated(&mut conn));
                    }
                    WriteCmd::ShutdownSync(reply) => {
                        drop(conn);
                        let _ = reply.send(());
                        return;
                    }
                    WriteCmd::Shutdown => break,
                }
            }
        })
        .map_err(|e| format!("DB 쓰기 스레드를 시작하지 못했습니다: {e}"))?;

    Ok((
        DbWriter { tx },
        DbReader {
            db_path: db_path.to_path_buf(),
            conn: Mutex::new(read_conn),
        },
    ))
}

fn handle_begin_scan(conn: &mut Connection) -> Result<u64, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let current: Option<String> = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'scan_gen'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let next = current
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        + 1;
    tx.execute(
        "INSERT INTO meta (key, value) VALUES ('scan_gen', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![next.to_string()],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(next)
}

fn handle_upsert_batch(
    conn: &mut Connection,
    files: &[ScannedFile],
    folders: &[ScannedFolder],
    scan_gen: u64,
) -> Result<(), String> {
    if files.is_empty() && folders.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;

    if !files.is_empty() {
        let mut stmt_find = tx
            .prepare_cached("SELECT id, name, size, mtime FROM files WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_find_opened = tx
            .prepare_cached("SELECT opened_at FROM opened WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_insert = tx
            .prepare_cached(
                "INSERT INTO files (path, name, ext, size, mtime, opened_at, root_priority, status, seen_gen)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8)",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_update_changed = tx
            .prepare_cached(
                "UPDATE files
                 SET name = ?1, ext = ?2, size = ?3, mtime = ?4, root_priority = ?5,
                     status = 'pending', doc_id = NULL, error = NULL, seen_gen = ?6
                 WHERE id = ?7",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_update_seen = tx
            .prepare_cached("UPDATE files SET seen_gen = ?1, root_priority = ?2 WHERE id = ?3")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_del = tx
            .prepare_cached("DELETE FROM names_fts WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_ins = tx
            .prepare_cached("INSERT INTO names_fts (rowid, body) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;

        for f in files {
            let existing: Option<(i64, String, i64, i64)> = stmt_find
                .query_row(params![&f.path], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()
                .map_err(|e| e.to_string())?;

            match existing {
                None => {
                    let norm_key = normalize_for_compare(Path::new(&f.path));
                    let opened_at: Option<i64> = stmt_find_opened
                        .query_row(params![&norm_key], |r| r.get(0))
                        .optional()
                        .map_err(|e| e.to_string())?;
                    stmt_insert
                        .execute(params![
                            &f.path,
                            &f.name,
                            &f.ext,
                            f.size,
                            f.mtime,
                            opened_at,
                            f.root_priority,
                            scan_gen as i64,
                        ])
                        .map_err(|e| e.to_string())?;
                    let id = tx.last_insert_rowid();
                    let tokens = bigram::tokenize(&f.name);
                    if !tokens.is_empty() {
                        stmt_fts_ins
                            .execute(params![id, tokens])
                            .map_err(|e| e.to_string())?;
                    }
                }
                Some((id, old_name, old_size, old_mtime)) => {
                    if old_size != f.size || old_mtime != f.mtime || old_name != f.name {
                        stmt_update_changed
                            .execute(params![
                                &f.name,
                                &f.ext,
                                f.size,
                                f.mtime,
                                f.root_priority,
                                scan_gen as i64,
                                id,
                            ])
                            .map_err(|e| e.to_string())?;
                        if old_name != f.name {
                            stmt_fts_del.execute(params![id]).map_err(|e| e.to_string())?;
                            let tokens = bigram::tokenize(&f.name);
                            if !tokens.is_empty() {
                                stmt_fts_ins
                                    .execute(params![id, tokens])
                                    .map_err(|e| e.to_string())?;
                            }
                        }
                    } else {
                        stmt_update_seen
                            .execute(params![scan_gen as i64, f.root_priority, id])
                            .map_err(|e| e.to_string())?;
                    }
                }
            }
        }
    }

    if !folders.is_empty() {
        let mut stmt_find = tx
            .prepare_cached("SELECT id, name, mtime FROM folders WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_insert = tx
            .prepare_cached(
                "INSERT INTO folders (path, name, mtime, root_priority, seen_gen)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_update_changed = tx
            .prepare_cached(
                "UPDATE folders
                 SET name = ?1, mtime = ?2, root_priority = ?3, seen_gen = ?4
                 WHERE id = ?5",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_update_seen = tx
            .prepare_cached("UPDATE folders SET seen_gen = ?1, root_priority = ?2 WHERE id = ?3")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_del = tx
            .prepare_cached("DELETE FROM folders_fts WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_ins = tx
            .prepare_cached("INSERT INTO folders_fts (rowid, body) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;

        for d in folders {
            let existing: Option<(i64, String, i64)> = stmt_find
                .query_row(params![&d.path], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional()
                .map_err(|e| e.to_string())?;

            match existing {
                None => {
                    stmt_insert
                        .execute(params![
                            &d.path,
                            &d.name,
                            d.mtime,
                            d.root_priority,
                            scan_gen as i64,
                        ])
                        .map_err(|e| e.to_string())?;
                    let id = tx.last_insert_rowid();
                    let tokens = bigram::tokenize(&d.name);
                    if !tokens.is_empty() {
                        stmt_fts_ins
                            .execute(params![id, tokens])
                            .map_err(|e| e.to_string())?;
                    }
                }
                Some((id, old_name, old_mtime)) => {
                    if old_name != d.name || old_mtime != d.mtime {
                        stmt_update_changed
                            .execute(params![
                                &d.name,
                                d.mtime,
                                d.root_priority,
                                scan_gen as i64,
                                id,
                            ])
                            .map_err(|e| e.to_string())?;
                        if old_name != d.name {
                            stmt_fts_del.execute(params![id]).map_err(|e| e.to_string())?;
                            let tokens = bigram::tokenize(&d.name);
                            if !tokens.is_empty() {
                                stmt_fts_ins
                                    .execute(params![id, tokens])
                                    .map_err(|e| e.to_string())?;
                            }
                        }
                    } else {
                        stmt_update_seen
                            .execute(params![scan_gen as i64, d.root_priority, id])
                            .map_err(|e| e.to_string())?;
                    }
                }
            }
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_prune_stale(conn: &mut Connection, scan_gen: u64) -> Result<usize, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_ids = tx
            .prepare("SELECT id FROM files WHERE seen_gen < ?1")
            .map_err(|e| e.to_string())?;
        let ids: Vec<i64> = stmt_ids
            .query_map(params![scan_gen as i64], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        if !ids.is_empty() {
            let mut stmt_fts_del = tx
                .prepare_cached("DELETE FROM names_fts WHERE rowid = ?1")
                .map_err(|e| e.to_string())?;
            for id in ids {
                stmt_fts_del.execute(params![id]).map_err(|e| e.to_string())?;
            }
            tx.execute(
                "DELETE FROM files WHERE seen_gen < ?1",
                params![scan_gen as i64],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    {
        let mut stmt_ids = tx
            .prepare("SELECT id FROM folders WHERE seen_gen < ?1")
            .map_err(|e| e.to_string())?;
        let ids: Vec<i64> = stmt_ids
            .query_map(params![scan_gen as i64], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        if !ids.is_empty() {
            let mut stmt_fts_del = tx
                .prepare_cached("DELETE FROM folders_fts WHERE rowid = ?1")
                .map_err(|e| e.to_string())?;
            for id in ids {
                stmt_fts_del.execute(params![id]).map_err(|e| e.to_string())?;
            }
            tx.execute(
                "DELETE FROM folders WHERE seen_gen < ?1",
                params![scan_gen as i64],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let total: i64 = tx
        .query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(total as usize)
}

fn delete_archive_entries_for_file(tx: &rusqlite::Transaction<'_>, file_id: i64) -> Result<(), String> {
    let ids: Vec<i64> = {
        let mut stmt = tx
            .prepare_cached("SELECT id FROM archive_entries WHERE archive_file_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![file_id], |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    if !ids.is_empty() {
        let mut stmt_fts = tx
            .prepare_cached("DELETE FROM archive_entries_fts WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        for aid in ids {
            stmt_fts.execute(params![aid]).map_err(|e| e.to_string())?;
        }
        tx.execute(
            "DELETE FROM archive_entries WHERE archive_file_id = ?1",
            params![file_id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn delete_matched_file_ids(tx: &rusqlite::Transaction<'_>, ids: &[i64]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut stmt_fts = tx
        .prepare_cached("DELETE FROM names_fts WHERE rowid = ?1")
        .map_err(|e| e.to_string())?;
    let mut stmt_del = tx
        .prepare_cached("DELETE FROM files WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    for &id in ids {
        delete_archive_entries_for_file(tx, id)?;
        stmt_fts.execute(params![id]).map_err(|e| e.to_string())?;
        stmt_del.execute(params![id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn delete_matched_folder_ids(tx: &rusqlite::Transaction<'_>, ids: &[i64]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut stmt_fts = tx
        .prepare_cached("DELETE FROM folders_fts WHERE rowid = ?1")
        .map_err(|e| e.to_string())?;
    let mut stmt_del = tx
        .prepare_cached("DELETE FROM folders WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    for &id in ids {
        stmt_fts.execute(params![id]).map_err(|e| e.to_string())?;
        stmt_del.execute(params![id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn handle_prune_stale_under(
    conn: &mut Connection,
    root: &str,
    scan_gen: u64,
) -> Result<usize, String> {
    let root_path = Path::new(root);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_f = tx
            .prepare("SELECT id, path FROM files WHERE seen_gen < ?1")
            .map_err(|e| e.to_string())?;
        let f_ids: Vec<i64> = stmt_f
            .query_map(params![scan_gen as i64], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| crate::paths::is_path_under(Path::new(p), root_path))
            .map(|(id, _)| id)
            .collect();
        delete_matched_file_ids(&tx, &f_ids)?;

        let mut stmt_d = tx
            .prepare("SELECT id, path FROM folders WHERE seen_gen < ?1")
            .map_err(|e| e.to_string())?;
        let d_ids: Vec<i64> = stmt_d
            .query_map(params![scan_gen as i64], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| crate::paths::is_path_under(Path::new(p), root_path))
            .map(|(id, _)| id)
            .collect();
        delete_matched_folder_ids(&tx, &d_ids)?;
    }
    let total: i64 = tx
        .query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(total as usize)
}

fn handle_delete_under_path(conn: &mut Connection, target: &str) -> Result<(), String> {
    let target_path = Path::new(target);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_f = tx
            .prepare("SELECT id, path FROM files")
            .map_err(|e| e.to_string())?;
        let f_ids: Vec<i64> = stmt_f
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| crate::paths::is_path_under(Path::new(p), target_path))
            .map(|(id, _)| id)
            .collect();
        delete_matched_file_ids(&tx, &f_ids)?;

        let mut stmt_d = tx
            .prepare("SELECT id, path FROM folders")
            .map_err(|e| e.to_string())?;
        let d_ids: Vec<i64> = stmt_d
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| crate::paths::is_path_under(Path::new(p), target_path))
            .map(|(id, _)| id)
            .collect();
        delete_matched_folder_ids(&tx, &d_ids)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_delete_by_exts(conn: &mut Connection, exts: &[String]) -> Result<usize, String> {
    if exts.is_empty() {
        return Ok(0);
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let ids: Vec<i64> = {
        let marks = vec!["?"; exts.len()].join(", ");
        let mut stmt = tx
            .prepare(&format!("SELECT id FROM files WHERE ext IN ({marks})"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(exts.iter()), |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok()).collect()
    };
    delete_matched_file_ids(&tx, &ids)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ids.len())
}

fn handle_delete_outside_roots(conn: &mut Connection, roots: &[String]) -> Result<(), String> {
    let root_paths: Vec<&Path> = roots.iter().map(|r| Path::new(r.as_str())).collect();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_f = tx
            .prepare("SELECT id, path FROM files")
            .map_err(|e| e.to_string())?;
        let f_ids: Vec<i64> = stmt_f
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| {
                let pp = Path::new(p);
                !root_paths.iter().any(|rp| crate::paths::is_path_under(pp, rp))
            })
            .map(|(id, _)| id)
            .collect();
        delete_matched_file_ids(&tx, &f_ids)?;

        let mut stmt_d = tx
            .prepare("SELECT id, path FROM folders")
            .map_err(|e| e.to_string())?;
        let d_ids: Vec<i64> = stmt_d
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|res| res.ok())
            .filter(|(_, p)| {
                let pp = Path::new(p);
                !root_paths.iter().any(|rp| crate::paths::is_path_under(pp, rp))
            })
            .map(|(id, _)| id)
            .collect();
        delete_matched_folder_ids(&tx, &d_ids)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    handle_prune_orphan_docs(conn)
}

fn handle_clear_index_keep_history(conn: &mut Connection) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        "
        INSERT INTO chunks_fts(chunks_fts) VALUES('delete-all');
        INSERT INTO names_fts(names_fts) VALUES('delete-all');
        INSERT INTO folders_fts(folders_fts) VALUES('delete-all');
        INSERT INTO archive_entries_fts(archive_entries_fts) VALUES('delete-all');
        DELETE FROM archive_entries;
        DELETE FROM files;
        DELETE FROM folders;
        DELETE FROM ocr_docs;
        DELETE FROM sheet_headers;
        DELETE FROM chunks;
        DELETE FROM docs;
        DELETE FROM usn_state;
        DELETE FROM meta WHERE key = 'scan_gen';
        ",
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    Ok(())
}

fn handle_rewrite_path_prefix(
    conn: &mut Connection,
    old_prefix: &str,
    new_prefix: &str,
) -> Result<usize, String> {
    let old_norm = paths::normalize_path_str(Path::new(old_prefix));
    let new_norm = paths::normalize_path_str(Path::new(new_prefix));
    if old_norm.is_empty() || new_norm.is_empty() {
        return Err("이전 경로와 새 경로를 모두 고르세요.".to_string());
    }
    if old_norm.to_lowercase() == new_norm.to_lowercase() {
        return Err("이전 경로와 새 경로가 같습니다.".to_string());
    }

    let tx = conn.transaction().map_err(|e| e.to_string())?;

    // 1. files
    let file_updates: Vec<(i64, String)> = {
        let mut stmt = tx
            .prepare("SELECT id, path FROM files ORDER BY id ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (id, p) = r.map_err(|e| e.to_string())?;
            if let Some(new_p) = paths::replace_path_prefix(&p, &old_norm, &new_norm) {
                out.push((id, new_p));
            }
        }
        out
    };
    {
        let mut stmt_conflict = tx
            .prepare_cached("SELECT id FROM files WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_upd = tx
            .prepare_cached("UPDATE files SET path = ?1 WHERE id = ?2")
            .map_err(|e| e.to_string())?;
        for (id, new_p) in &file_updates {
            if let Some(conflict_id) = stmt_conflict
                .query_row(params![new_p], |r| r.get::<_, i64>(0))
                .optional()
                .map_err(|e| e.to_string())?
            {
                if conflict_id != *id {
                    delete_matched_file_ids(&tx, &[conflict_id])?;
                }
            }
            stmt_upd.execute(params![new_p, id]).map_err(|e| e.to_string())?;
        }
    }

    // 2. folders (폴더 이름 자체가 바뀌는 경우 folders_fts 도 함께 갱신)
    let folder_updates: Vec<(i64, String, String)> = {
        let mut stmt = tx
            .prepare("SELECT id, path, name FROM folders ORDER BY id ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (id, p, old_name) = r.map_err(|e| e.to_string())?;
            if let Some(new_p) = paths::replace_path_prefix(&p, &old_norm, &new_norm) {
                out.push((id, new_p, old_name));
            }
        }
        out
    };
    {
        let mut stmt_conflict = tx
            .prepare_cached("SELECT id FROM folders WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_upd = tx
            .prepare_cached("UPDATE folders SET path = ?1, name = ?2 WHERE id = ?3")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_del = tx
            .prepare_cached("DELETE FROM folders_fts WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts_ins = tx
            .prepare_cached("INSERT INTO folders_fts (rowid, body) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;
        for (id, new_p, old_name) in &folder_updates {
            if let Some(conflict_id) = stmt_conflict
                .query_row(params![new_p], |r| r.get::<_, i64>(0))
                .optional()
                .map_err(|e| e.to_string())?
            {
                if conflict_id != *id {
                    delete_matched_folder_ids(&tx, &[conflict_id])?;
                }
            }
            let new_name = Path::new(new_p)
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(old_name.as_str());
            stmt_upd
                .execute(params![new_p, new_name, id])
                .map_err(|e| e.to_string())?;
            if new_name != old_name {
                stmt_fts_del.execute(params![id]).map_err(|e| e.to_string())?;
                let tokens = bigram::tokenize(new_name);
                if !tokens.is_empty() {
                    stmt_fts_ins
                        .execute(params![id, tokens])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
    }

    // 3. opened (소문자 PK, 충돌 시 늦은 opened_at 유지)
    let opened_updates: Vec<(String, String, i64)> = {
        let mut stmt = tx
            .prepare("SELECT path, opened_at FROM opened")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (old_k, ts) = r.map_err(|e| e.to_string())?;
            if let Some(new_p) = paths::replace_path_prefix(&old_k, &old_norm, &new_norm) {
                let new_k = paths::normalize_for_compare(Path::new(&new_p));
                out.push((old_k, new_k, ts));
            }
        }
        out
    };
    {
        let mut stmt_del = tx
            .prepare_cached("DELETE FROM opened WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_ins = tx
            .prepare_cached(
                "INSERT INTO opened (path, opened_at) VALUES (?1, ?2)
                 ON CONFLICT(path) DO UPDATE SET opened_at = MAX(opened.opened_at, excluded.opened_at)",
            )
            .map_err(|e| e.to_string())?;
        for (old_k, new_k, ts) in opened_updates {
            stmt_del.execute(params![old_k]).map_err(|e| e.to_string())?;
            stmt_ins.execute(params![new_k, ts]).map_err(|e| e.to_string())?;
        }
    }

    // 4. open_log
    let open_log_updates: Vec<(i64, String)> = {
        let mut stmt = tx
            .prepare("SELECT rowid, path FROM open_log")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (rid, p) = r.map_err(|e| e.to_string())?;
            if let Some(new_p) = paths::replace_path_prefix(&p, &old_norm, &new_norm) {
                out.push((rid, new_p));
            }
        }
        out
    };
    {
        let mut stmt_upd = tx
            .prepare_cached("UPDATE open_log SET path = ?1 WHERE rowid = ?2")
            .map_err(|e| e.to_string())?;
        for (rid, new_p) in open_log_updates {
            stmt_upd.execute(params![new_p, rid]).map_err(|e| e.to_string())?;
        }
    }

    // 5. roots
    let root_updates: Vec<(i64, String)> = {
        let mut stmt = tx
            .prepare("SELECT id, path FROM roots")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (id, p) = r.map_err(|e| e.to_string())?;
            if let Some(new_p) = paths::replace_path_prefix(&p, &old_norm, &new_norm) {
                out.push((id, new_p));
            }
        }
        out
    };
    {
        let mut stmt_conflict = tx
            .prepare_cached("SELECT id FROM roots WHERE path = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_del = tx
            .prepare_cached("DELETE FROM roots WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut stmt_upd = tx
            .prepare_cached("UPDATE roots SET path = ?1 WHERE id = ?2")
            .map_err(|e| e.to_string())?;
        for (id, new_p) in root_updates {
            if let Some(conflict_id) = stmt_conflict
                .query_row(params![&new_p], |r| r.get::<_, i64>(0))
                .optional()
                .map_err(|e| e.to_string())?
            {
                if conflict_id != id {
                    stmt_del.execute(params![conflict_id]).map_err(|e| e.to_string())?;
                }
            }
            stmt_upd.execute(params![new_p, id]).map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(file_updates.len())
}

fn handle_save_content_batch(
    conn: &mut Connection,
    items: &[ContentSaveItem],
) -> Result<(), String> {
    if items.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_find_doc = tx
            .prepare_cached(
                "SELECT d.id, d.char_count, o.doc_id, o.finished_at
                 FROM docs d
                 LEFT JOIN ocr_docs o ON o.doc_id = d.id
                 WHERE d.hash = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_ins_doc = tx
            .prepare_cached("INSERT INTO docs (hash, char_count) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;
        let mut stmt_ins_chunk = tx
            .prepare_cached(
                "INSERT INTO chunks (doc_id, seq, location, kind, text) VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_ins_fts = tx
            .prepare_cached("INSERT INTO chunks_fts (rowid, body) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;
        let mut stmt_ins_header = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO sheet_headers (doc_id, sheet, header_row) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_link_file = tx
            .prepare_cached(
                "UPDATE files SET doc_id = ?1, status = 'ok', error = NULL WHERE id = ?2",
            )
            .map_err(|e| e.to_string())?;
        let mut stmt_set_status = tx
            .prepare_cached(
                "UPDATE files SET doc_id = NULL, status = ?1, error = ?2 WHERE id = ?3",
            )
            .map_err(|e| e.to_string())?;

        for item in items {
            match &item.outcome {
                ContentSaveOutcome::LinkDoc(doc_id) => {
                    stmt_link_file
                        .execute(params![*doc_id, item.file_id])
                        .map_err(|e| e.to_string())?;
                }
                ContentSaveOutcome::Parsed {
                    hash,
                    chunks,
                    sheet_headers,
                } => {
                    let existing_doc: Option<(i64, i64, Option<i64>, Option<i64>)> = stmt_find_doc
                        .query_row(params![hash], |row| {
                            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                        })
                        .optional()
                        .map_err(|e| e.to_string())?;

                    let reusable_doc = existing_doc.and_then(|(doc_id, old_chars, o_doc, o_fin)| {
                        if o_doc.is_none() || (o_fin.is_some() && old_chars > 0) {
                            Some(doc_id)
                        } else {
                            None
                        }
                    });

                    if let Some(doc_id) = reusable_doc {
                        stmt_link_file
                            .execute(params![doc_id, item.file_id])
                            .map_err(|e| e.to_string())?;
                    } else {
                        let char_count: i64 = chunks
                            .iter()
                            .map(|c| c.text.chars().count() as i64)
                            .sum();
                        if chunks.is_empty() || char_count == 0 {
                            stmt_set_status
                                .execute(params!["no_text", Option::<String>::None, item.file_id])
                                .map_err(|e| e.to_string())?;
                        } else {
                            let doc_id = if let Some((old_id, _, _, _)) = existing_doc {
                                let mut stmt_cids = tx
                                    .prepare_cached("SELECT id FROM chunks WHERE doc_id = ?1")
                                    .map_err(|e| e.to_string())?;
                                let cids: Vec<i64> = stmt_cids
                                    .query_map(params![old_id], |r| r.get(0))
                                    .map_err(|e| e.to_string())?
                                    .collect::<Result<Vec<_>, _>>()
                                    .map_err(|e| e.to_string())?;
                                if !cids.is_empty() {
                                    let mut stmt_fts_del = tx
                                        .prepare_cached("DELETE FROM chunks_fts WHERE rowid = ?1")
                                        .map_err(|e| e.to_string())?;
                                    for cid in cids {
                                        stmt_fts_del.execute(params![cid]).map_err(|e| e.to_string())?;
                                    }
                                    tx.execute("DELETE FROM chunks WHERE doc_id = ?1", params![old_id])
                                        .map_err(|e| e.to_string())?;
                                }
                                tx.execute("DELETE FROM ocr_docs WHERE doc_id = ?1", params![old_id])
                                    .map_err(|e| e.to_string())?;
                                tx.execute(
                                    "UPDATE docs SET char_count = ?1 WHERE id = ?2",
                                    params![char_count, old_id],
                                )
                                .map_err(|e| e.to_string())?;
                                old_id
                            } else {
                                stmt_ins_doc
                                    .execute(params![hash, char_count])
                                    .map_err(|e| e.to_string())?;
                                tx.last_insert_rowid()
                            };

                            for (seq, chunk) in chunks.iter().enumerate() {
                                let compressed = compress_chunk_text(&chunk.text)?;
                                stmt_ins_chunk
                                    .execute(params![
                                        doc_id,
                                        seq as i64,
                                        &chunk.location,
                                        &chunk.kind,
                                        &compressed,
                                    ])
                                    .map_err(|e| e.to_string())?;
                                let chunk_id = tx.last_insert_rowid();
                                let tokens = bigram::tokenize(&chunk.text);
                                if !tokens.is_empty() {
                                    stmt_ins_fts
                                        .execute(params![chunk_id, tokens])
                                        .map_err(|e| e.to_string())?;
                                }
                            }

                            for sh in sheet_headers {
                                stmt_ins_header
                                    .execute(params![doc_id, &sh.sheet, &sh.header])
                                    .map_err(|e| e.to_string())?;
                            }

                            stmt_link_file
                                .execute(params![doc_id, item.file_id])
                                .map_err(|e| e.to_string())?;
                        }
                    }
                }
                ContentSaveOutcome::StatusOnly { status, error } => {
                    delete_archive_entries_for_file(&tx, item.file_id)?;
                    stmt_set_status
                        .execute(params![status, error, item.file_id])
                        .map_err(|e| e.to_string())?;
                }
                ContentSaveOutcome::ArchiveEntries(entries) => {
                    delete_archive_entries_for_file(&tx, item.file_id)?;
                    if !entries.is_empty() {
                        let mut stmt_ae_ins = tx
                            .prepare_cached(
                                "INSERT INTO archive_entries (archive_file_id, entry_index, entry_path, name, ext, size)
                                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            )
                            .map_err(|e| e.to_string())?;
                        let mut stmt_ae_fts = tx
                            .prepare_cached("INSERT INTO archive_entries_fts (rowid, body) VALUES (?1, ?2)")
                            .map_err(|e| e.to_string())?;
                        for e in entries {
                            stmt_ae_ins
                                .execute(params![
                                    item.file_id,
                                    e.index as i64,
                                    &e.entry_path,
                                    &e.name,
                                    &e.ext,
                                    e.size,
                                ])
                                .map_err(|err| err.to_string())?;
                            let ae_id = tx.last_insert_rowid();
                            let tokens = bigram::tokenize(&e.name);
                            if !tokens.is_empty() {
                                stmt_ae_fts
                                    .execute(params![ae_id, tokens])
                                    .map_err(|err| err.to_string())?;
                            }
                        }
                    }
                    stmt_set_status
                        .execute(params!["name_only", Option::<String>::None, item.file_id])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// 6-9차: 이미 만든 색인에 새 규칙을 한 번만 적용
/// - 개발 도구 폴더·라이선스 txt → 이름만(name_only), 본문 지움
/// - 30만 자 넘는 txt·csv → 다시 읽기(pending) — 다시 읽을 때 앞 30만 자만 남음
fn slim_index_once(conn: &mut Connection) -> Result<(), String> {
    const KEY: &str = "slim_v1";
    let done: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = ?1", [KEY], |r| r.get(0))
        .ok();
    if done.is_some() {
        return Ok(());
    }
    let mut to_name_only: Vec<i64> = Vec::new();
    let mut to_reparse: Vec<i64> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT f.id, f.path, f.ext, COALESCE(d.char_count, 0) FROM files f
                 LEFT JOIN docs d ON d.id = f.doc_id
                 WHERE f.doc_id IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (id, path, ext, chars) = r.map_err(|e| e.to_string())?;
            let ext = ext.to_ascii_lowercase();
            if crate::paths::is_name_only_path(&path, &ext) {
                to_name_only.push(id);
            } else if (ext == "txt" || ext == "csv") && chars as usize > crate::paths::PLAIN_TEXT_MAX_CHARS {
                to_reparse.push(id);
            }
        }
    }
    {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut s1 = tx
                .prepare("UPDATE files SET doc_id = NULL, status = 'name_only', error = NULL WHERE id = ?1")
                .map_err(|e| e.to_string())?;
            for id in &to_name_only {
                s1.execute([id]).map_err(|e| e.to_string())?;
            }
            let mut s2 = tx
                .prepare("UPDATE files SET doc_id = NULL, status = 'pending', error = NULL WHERE id = ?1")
                .map_err(|e| e.to_string())?;
            for id in &to_reparse {
                s2.execute([id]).map_err(|e| e.to_string())?;
            }
            tx.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, '1')", [KEY])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    if !to_name_only.is_empty() || !to_reparse.is_empty() {
        handle_prune_orphan_docs(conn)?;
    }
    Ok(())
}

fn handle_clear_archive_entries(conn: &mut Connection) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        "
        INSERT INTO archive_entries_fts(archive_entries_fts) VALUES('delete-all');
        DELETE FROM archive_entries;
        ",
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

fn handle_requeue_listable_archives(conn: &mut Connection) -> Result<usize, String> {
    let mut exts: Vec<&'static str> = vec!["zip"];
    exts.extend_from_slice(crate::fileinfo::TAR_ARCHIVE_EXTS);
    let marks = vec!["?"; exts.len()].join(", ");
    let sql = format!(
        "SELECT id, path, ext FROM files
         WHERE LOWER(ext) IN ({marks}) AND size <= 209715200 AND status = 'name_only'"
    );
    let ids: Vec<i64> = {
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(exts.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok())
            .filter(|(_, p, e)| !paths::is_name_only_path(p, &e.to_ascii_lowercase()))
            .map(|(id, _, _)| id)
            .collect()
    };
    if ids.is_empty() {
        return Ok(0);
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_upd = tx
            .prepare_cached("UPDATE files SET status = 'pending', error = NULL WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        for &id in &ids {
            stmt_upd.execute(params![id]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ids.len())
}

fn handle_ensure_archive_names_migrated(conn: &mut Connection) -> Result<usize, String> {
    const KEY: &str = "archive_names_v1";
    let done: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = ?1", [KEY], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if done.is_some() {
        return Ok(0);
    }
    let n = if paths::index_archive_names_enabled() {
        handle_requeue_listable_archives(conn)?
    } else {
        0
    };
    conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, '1')", [KEY])
        .map_err(|e| e.to_string())?;
    Ok(n)
}

fn handle_prune_orphan_docs(conn: &mut Connection) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt_chunks = tx
            .prepare(
                "SELECT c.id FROM chunks c
                 WHERE c.doc_id IN (
                     SELECT d.id FROM docs d
                     WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.doc_id = d.id)
                 )",
            )
            .map_err(|e| e.to_string())?;
        let chunk_ids: Vec<i64> = stmt_chunks
            .query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        if !chunk_ids.is_empty() {
            let mut stmt_fts_del = tx
                .prepare_cached("DELETE FROM chunks_fts WHERE rowid = ?1")
                .map_err(|e| e.to_string())?;
            for cid in chunk_ids {
                stmt_fts_del.execute(params![cid]).map_err(|e| e.to_string())?;
            }
        }
        tx.execute(
            "DELETE FROM docs
             WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.doc_id = docs.id)",
            [],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM ocr_docs
             WHERE NOT EXISTS (SELECT 1 FROM docs d WHERE d.id = ocr_docs.doc_id)",
            [],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_upsert_opened_batch(
    conn: &mut Connection,
    entries: &[(String, i64)],
) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        // Windows 최근 항목에서 전보다 10분 넘게 늦게 연 기록이면 한 번 연 것으로 센다(즐겨찾기 자동 항목)
        let mut fresh: Vec<(&String, i64)> = Vec::new();
        {
            let mut stmt_prev = tx
                .prepare_cached("SELECT opened_at FROM opened WHERE path = ?1")
                .map_err(|e| e.to_string())?;
            for (path, at) in entries {
                let prev: Option<i64> = stmt_prev.query_row([path], |r| r.get(0)).ok();
                if prev.map_or(true, |p| *at > p + OPEN_LOG_SAME_MS) {
                    fresh.push((path, *at));
                }
            }
        }
        let mut stmt_up = tx
            .prepare_cached(
                "INSERT INTO opened (path, opened_at) VALUES (?1, ?2)
                 ON CONFLICT(path) DO UPDATE SET
                     opened_at = MAX(opened.opened_at, excluded.opened_at)",
            )
            .map_err(|e| e.to_string())?;
        for (path, at) in entries {
            stmt_up
                .execute(params![path, at])
                .map_err(|e| e.to_string())?;
        }

        // files 테이블과 대소문자 무시로 매칭하여 더 늦은 열람 시각 반영
        let mut file_map: HashMap<String, (i64, i64, String)> = HashMap::new();
        {
            let mut stmt_files = tx
                .prepare("SELECT id, path, COALESCE(opened_at, 0) FROM files")
                .map_err(|e| e.to_string())?;
            let rows = stmt_files
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in rows {
                let (id, p, cur_opened) = r.map_err(|e| e.to_string())?;
                file_map.insert(normalize_for_compare(Path::new(&p)), (id, cur_opened, p));
            }
        }

        let mut stmt_upd = tx
            .prepare_cached("UPDATE files SET opened_at = ?1 WHERE id = ?2")
            .map_err(|e| e.to_string())?;
        for (path, at) in entries {
            if let Some(&(fid, cur_opened, _)) = file_map.get(path) {
                if *at > cur_opened {
                    stmt_upd
                        .execute(params![at, fid])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        // 색인에 있는 문서만, 색인의 경로 그대로 남긴다
        let now = entries.iter().map(|(_, at)| *at).max().unwrap_or(0);
        let mut stmt_log = tx
            .prepare_cached("INSERT INTO open_log (path, at) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;
        for (path, at) in fresh {
            if at < now - OPEN_LOG_KEEP_MS {
                continue;
            }
            if let Some((_, _, original)) = file_map.get(path) {
                stmt_log
                    .execute(params![original, at])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_touch_opened(conn: &mut Connection, path: &str, at: i64) -> Result<(), String> {
    let norm_key = normalize_for_compare(Path::new(path));
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO open_log (path, at) VALUES (?1, ?2)", params![path, at])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM open_log WHERE at < ?1", params![at - OPEN_LOG_KEEP_MS])
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO opened (path, opened_at) VALUES (?1, ?2)
         ON CONFLICT(path) DO UPDATE SET
             opened_at = MAX(opened.opened_at, excluded.opened_at)",
        params![&norm_key, at],
    )
    .map_err(|e| e.to_string())?;

    let updated = tx
        .execute(
            "UPDATE files SET opened_at = MAX(COALESCE(opened_at, 0), ?1) WHERE path = ?2",
            params![at, path],
        )
        .map_err(|e| e.to_string())?;
    if updated == 0 {
        let _ = tx.execute(
            "UPDATE files SET opened_at = MAX(COALESCE(opened_at, 0), ?1) WHERE path = ?2 COLLATE NOCASE",
            params![at, path],
        );
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_record_history(conn: &mut Connection, query: &str, at: i64, opened: bool) -> Result<(), String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO search_history (query, used_at, opens) VALUES (?1, ?2, ?3)
         ON CONFLICT(query) DO UPDATE SET used_at = excluded.used_at, opens = opens + excluded.opens",
        params![trimmed, at, opened as i64],
    )
    .map_err(|e| e.to_string())?;
    // 열어 본 적 있는 검색어(완성 추천 후보)를 먼저 남긴다
    tx.execute(
        "DELETE FROM search_history
         WHERE query NOT IN (
             SELECT query FROM search_history ORDER BY (opens > 0) DESC, used_at DESC LIMIT 300
         )",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_delete_query(conn: &mut Connection, query: &str) -> Result<(), String> {
    conn.execute("DELETE FROM search_history WHERE query = ?1", params![query])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_increment_picks(
    conn: &mut Connection,
    query_key: &str,
    file_ids: &[i64],
    at: i64,
) -> Result<(), String> {
    if query_key.is_empty() || file_ids.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO picks (query_key, file_id, count, last_at) VALUES (?1, ?2, 1, ?3)
                 ON CONFLICT(query_key, file_id) DO UPDATE SET
                     count = picks.count + 1,
                     last_at = excluded.last_at",
            )
            .map_err(|e| e.to_string())?;
        for &fid in file_ids {
            stmt.execute(params![query_key, fid, at])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_start_ocr_doc(
    conn: &mut Connection,
    file_id: i64,
    hash: &str,
    pages_total: usize,
    partial: bool,
) -> Result<OcrStartResult, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let existing: Option<(i64, i64, Option<i64>, Option<i64>, Option<i64>, Option<i64>)> = tx
        .query_row(
            "SELECT d.id, d.char_count, o.pages_total, o.pages_done, o.partial, o.finished_at
             FROM docs d
             LEFT JOIN ocr_docs o ON o.doc_id = d.id
             WHERE d.hash = ?1",
            params![hash],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let res = match existing {
        Some((doc_id, char_count, o_total, o_done, o_partial, o_finished)) => {
            if o_total.is_none() || (o_finished.is_some() && char_count > 0) {
                tx.execute(
                    "UPDATE files SET doc_id = ?1, status = 'ok', error = NULL WHERE id = ?2",
                    params![doc_id, file_id],
                )
                .map_err(|e| e.to_string())?;
                OcrStartResult::ReadyOk(doc_id)
            } else if o_finished.is_some() {
                tx.execute(
                    "UPDATE files SET doc_id = ?1, status = 'no_text', error = NULL WHERE id = ?2",
                    params![doc_id, file_id],
                )
                .map_err(|e| e.to_string())?;
                OcrStartResult::ReadyNoText(doc_id)
            } else {
                tx.execute(
                    "UPDATE files SET doc_id = ?1 WHERE id = ?2",
                    params![doc_id, file_id],
                )
                .map_err(|e| e.to_string())?;
                OcrStartResult::Active {
                    doc_id,
                    pages_done: o_done.unwrap_or(0).max(0) as usize,
                    partial: o_partial.unwrap_or(if partial { 1 } else { 0 }) != 0,
                }
            }
        }
        None => {
            tx.execute("INSERT INTO docs (hash, char_count) VALUES (?1, 0)", params![hash])
                .map_err(|e| e.to_string())?;
            let doc_id = tx.last_insert_rowid();
            tx.execute(
                "INSERT INTO ocr_docs (doc_id, pages_total, pages_done, partial, finished_at)
                 VALUES (?1, ?2, 0, ?3, NULL)",
                params![doc_id, pages_total as i64, if partial { 1i64 } else { 0i64 }],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE files SET doc_id = ?1 WHERE id = ?2",
                params![doc_id, file_id],
            )
            .map_err(|e| e.to_string())?;
            OcrStartResult::Active {
                doc_id,
                pages_done: 0,
                partial,
            }
        }
    };

    tx.commit().map_err(|e| e.to_string())?;
    Ok(res)
}

fn handle_link_ocr_doc(
    conn: &mut Connection,
    file_id: i64,
    doc_id: i64,
    status: Option<&str>,
) -> Result<(), String> {
    match status {
        Some(st) => conn
            .execute(
                "UPDATE files SET doc_id = ?1, status = ?2, error = NULL WHERE id = ?3",
                params![doc_id, st, file_id],
            )
            .map_err(|e| e.to_string())?,
        None => conn
            .execute(
                "UPDATE files SET doc_id = ?1 WHERE id = ?2",
                params![doc_id, file_id],
            )
            .map_err(|e| e.to_string())?,
    };
    Ok(())
}

fn handle_save_ocr_page(
    conn: &mut Connection,
    doc_id: i64,
    page_num: usize,
    text: Option<&str>,
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let seq = page_num as i64;

    if let Some(raw) = text {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT id FROM chunks WHERE doc_id = ?1 AND seq = ?2",
                    params![doc_id, seq],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;

            if exists.is_none() {
                let compressed = compress_chunk_text(trimmed)?;
                let location = format!("{page_num}쪽");
                tx.execute(
                    "INSERT INTO chunks (doc_id, seq, location, kind, text) VALUES (?1, ?2, ?3, 'text', ?4)",
                    params![doc_id, seq, &location, &compressed],
                )
                .map_err(|e| e.to_string())?;
                let chunk_id = tx.last_insert_rowid();
                let tokens = bigram::tokenize(trimmed);
                if !tokens.is_empty() {
                    tx.execute(
                        "INSERT INTO chunks_fts (rowid, body) VALUES (?1, ?2)",
                        params![chunk_id, tokens],
                    )
                    .map_err(|e| e.to_string())?;
                }
                let char_delta = trimmed.chars().count() as i64;
                tx.execute(
                    "UPDATE docs SET char_count = char_count + ?1 WHERE id = ?2",
                    params![char_delta, doc_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }

    tx.execute(
        "UPDATE ocr_docs SET pages_done = MAX(COALESCE(pages_done, 0), ?1) WHERE doc_id = ?2",
        params![seq, doc_id],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn handle_finish_ocr_doc(
    conn: &mut Connection,
    file_id: i64,
    doc_id: i64,
    min_chars: usize,
    finished_at: i64,
) -> Result<String, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut non_ws_chars = 0usize;
    let mut chunk_ids = Vec::new();
    {
        let mut stmt = tx
            .prepare("SELECT id, text FROM chunks WHERE doc_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![doc_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (cid, blob) = r.map_err(|e| e.to_string())?;
            chunk_ids.push(cid);
            if let Ok(text) = decompress_chunk_text(&blob) {
                non_ws_chars += text.chars().filter(|c| !c.is_whitespace()).count();
            }
        }
    }

    let final_status = if non_ws_chars < min_chars {
        if !chunk_ids.is_empty() {
            let mut stmt_fts_del = tx
                .prepare_cached("DELETE FROM chunks_fts WHERE rowid = ?1")
                .map_err(|e| e.to_string())?;
            for cid in chunk_ids {
                stmt_fts_del.execute(params![cid]).map_err(|e| e.to_string())?;
            }
            tx.execute("DELETE FROM chunks WHERE doc_id = ?1", params![doc_id])
                .map_err(|e| e.to_string())?;
        }
        tx.execute("UPDATE docs SET char_count = 0 WHERE id = ?1", params![doc_id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE ocr_docs SET finished_at = ?1 WHERE doc_id = ?2",
            params![finished_at, doc_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE files SET doc_id = ?1, status = 'no_text', error = NULL WHERE id = ?2 OR doc_id = ?1",
            params![doc_id, file_id],
        )
        .map_err(|e| e.to_string())?;
        "no_text".to_string()
    } else {
        tx.execute(
            "UPDATE ocr_docs SET finished_at = ?1 WHERE doc_id = ?2",
            params![finished_at, doc_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE files SET doc_id = ?1, status = 'ok', error = NULL WHERE id = ?2 OR doc_id = ?1",
            params![doc_id, file_id],
        )
        .map_err(|e| e.to_string())?;
        "ok".to_string()
    };

    tx.commit().map_err(|e| e.to_string())?;
    Ok(final_status)
}

impl DbWriter {
    pub fn begin_scan(&self) -> Result<u64, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::BeginScan(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn upsert_batch(
        &self,
        files: Vec<ScannedFile>,
        folders: Vec<ScannedFolder>,
        scan_gen: u64,
    ) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::UpsertBatch {
                files,
                folders,
                scan_gen,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn prune_stale(&self, scan_gen: u64) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::PruneStale {
                scan_gen,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn save_content_batch(&self, items: Vec<ContentSaveItem>) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::SaveContentBatch { items, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn prune_orphan_docs(&self) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::PruneOrphanDocs(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn checkpoint(&self) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::Checkpoint(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn upsert_opened_batch(&self, entries: Vec<(String, i64)>) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::UpsertOpenedBatch { entries, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn touch_opened(&self, path: String, at: i64) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::TouchOpened {
                path,
                at,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    /// opened: 이 검색어로 문서를 열거나 폴더를 열었으면 true (완성 추천에 쓰는 횟수가 오른다)
    pub fn record_history(&self, query: String, at: i64, opened: bool) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::RecordHistory {
                query,
                at,
                opened,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn delete_query(&self, query: String) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::DeleteQuery { query, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn increment_picks(
        &self,
        query_key: String,
        file_ids: Vec<i64>,
        at: i64,
    ) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::IncrementPicks {
                query_key,
                file_ids,
                at,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn start_ocr_doc(
        &self,
        file_id: i64,
        hash: String,
        pages_total: usize,
        partial: bool,
    ) -> Result<OcrStartResult, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::StartOcrDoc {
                file_id,
                hash,
                pages_total,
                partial,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn link_ocr_doc(
        &self,
        file_id: i64,
        doc_id: i64,
        status: Option<String>,
    ) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::LinkOcrDoc {
                file_id,
                doc_id,
                status,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn save_ocr_page(
        &self,
        doc_id: i64,
        page_num: usize,
        text: Option<String>,
    ) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::SaveOcrPage {
                doc_id,
                page_num,
                text,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn finish_ocr_doc(
        &self,
        file_id: i64,
        doc_id: i64,
        min_chars: usize,
        finished_at: i64,
    ) -> Result<String, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::FinishOcrDoc {
                file_id,
                doc_id,
                min_chars,
                finished_at,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn prune_stale_under(&self, root: String, scan_gen: u64) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::PruneStaleUnder {
                root,
                scan_gen,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn delete_under_path(&self, target: String) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::DeleteUnderPath { target, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn delete_by_exts(&self, exts: Vec<String>) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::DeleteByExts { exts, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn delete_outside_roots(&self, roots: Vec<String>) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::DeleteOutsideRoots { roots, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn clear_index_keep_history(&self) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::ClearIndexKeepHistory(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn set_usn_state(
        &self,
        volume: String,
        journal_id: u64,
        last_usn: i64,
    ) -> Result<(), String> {
        let updated_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::SetUsnState {
                volume,
                journal_id,
                last_usn,
                updated_at,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn delete_usn_state(&self, volume: String) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::DeleteUsnState { volume, reply: tx })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn clear_usn_state(&self) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::ClearUsnState(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn rewrite_path_prefix(&self, old_prefix: String, new_prefix: String) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::RewritePathPrefix {
                old_prefix,
                new_prefix,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn clear_archive_entries(&self) -> Result<(), String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::ClearArchiveEntries(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn requeue_listable_archives(&self) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::RequeueListableArchives(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn ensure_archive_names_migrated(&self) -> Result<usize, String> {
        let (tx, rx) = bounded(1);
        self.tx
            .send(WriteCmd::EnsureArchiveNamesMigrated(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    pub fn shutdown_sync(&self) {
        let (tx, rx) = bounded(1);
        if self.tx.send(WriteCmd::ShutdownSync(tx)).is_ok() {
            let _ = rx.recv();
        }
    }

    #[allow(dead_code)]
    pub fn shutdown(&self) {
        let _ = self.tx.send(WriteCmd::Shutdown);
    }
}

fn run_idx_only_prewarm(reader: &DbReader) -> Result<(), String> {
    set_background_thread_mode(true);
    let res = reader.with_conn(|conn| {
        let _: i64 = conn
            .query_row("SELECT COUNT(*) FROM chunks_fts_idx", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let _: i64 = conn
            .query_row("SELECT COUNT(doc_id) FROM chunks", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let _: i64 = conn
            .query_row("SELECT COUNT(doc_id) FROM files", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let _: i64 = conn
            .query_row("SELECT COUNT(ext) FROM files", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let _: i64 = conn
            .query_row("SELECT COUNT(*) FROM names_fts_idx", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(())
    });
    set_background_thread_mode(false);
    res
}

impl DbReader {
    pub fn close_conn(&self) {
        if let Ok(mut guard) = self.conn.lock() {
            if let Ok(mem) = Connection::open_in_memory() {
                *guard = mem;
            }
        }
    }

    pub fn open_sibling(&self) -> Result<DbReader, String> {
        let read_conn = Connection::open_with_flags(
            &self.db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("읽기 DB 연결을 열지 못했습니다: {e}"))?;
        configure_pragmas(&read_conn, false)
            .map_err(|e| format!("읽기 DB 설정에 실패했습니다: {e}"))?;
        Ok(DbReader {
            db_path: self.db_path.clone(),
            conn: Mutex::new(read_conn),
        })
    }

    /// 검색에 쓰는 인덱스 페이지를 백그라운드 우선순위로 미리 읽는다 (검색·색인 차단 안 함)
    pub fn prewarm_idx_only(&self) -> Result<(), String> {
        let sibling = self.open_sibling()?;
        run_idx_only_prewarm(&sibling)
    }

    /// 별도 스레드에서 idx_only 미리 읽기를 시작한다
    pub fn start_prewarm(&self) {
        let Ok(sibling) = self.open_sibling() else {
            return;
        };
        let _ = std::thread::Builder::new()
            .name("db-prewarm".to_string())
            .spawn(move || {
                let _ = run_idx_only_prewarm(&sibling);
            });
    }

    pub fn with_conn<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&Connection) -> Result<R, String>,
    {
        let guard = self
            .conn
            .lock()
            .map_err(|_| "DB 읽기 잠금 획득에 실패했습니다.".to_string())?;
        f(&guard)
    }

    pub fn queue_counts(&self) -> Result<QueueCounts, String> {
        self.with_conn(|conn| {
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            let pending: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM files WHERE status = 'pending'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let large_pending: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM files WHERE status = 'pending_large'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let pending_ocr_status: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM files WHERE status = 'pending_ocr'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let ocr_pending: i64 = conn
                .query_row(
                    "SELECT COUNT(*)
                     FROM files f
                     LEFT JOIN ocr_docs o ON o.doc_id = f.doc_id
                     WHERE f.status = 'pending_ocr'
                        OR (f.status = 'no_text' AND LOWER(f.ext) = 'pdf'
                            AND (o.doc_id IS NULL OR o.finished_at IS NULL))",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let p = pending.max(0) as usize;
            let lp = large_pending.max(0) as usize;
            let op = ocr_pending.max(0) as usize;
            let pos = pending_ocr_status.max(0) as usize;
            Ok(QueueCounts {
                total: total.max(0) as usize,
                pending: p,
                large_pending: lp,
                ocr_pending: op,
                unread: p + lp + pos,
            })
        })
    }

    pub fn pending_files(&self) -> Result<Vec<PendingFile>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id, path, ext, size, mtime
                     FROM files
                     WHERE status = 'pending'
                     ORDER BY strftime('%Y-%m', MAX(mtime, COALESCE(opened_at, 0)) / 1000, 'unixepoch', 'localtime') DESC,
                              root_priority ASC,
                              size ASC,
                              MAX(mtime, COALESCE(opened_at, 0)) DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(PendingFile {
                        id: row.get(0)?,
                        path: row.get(1)?,
                        ext: row.get(2)?,
                        size: row.get(3)?,
                        mtime: row.get(4)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    pub fn large_pending_files(&self) -> Result<Vec<PendingFile>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id, path, ext, size, mtime
                     FROM files
                     WHERE status = 'pending_large'
                     ORDER BY MAX(mtime, COALESCE(opened_at, 0)) DESC, id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(PendingFile {
                        id: row.get(0)?,
                        path: row.get(1)?,
                        ext: row.get(2)?,
                        size: row.get(3)?,
                        mtime: row.get(4)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    pub fn ocr_pending_files(&self) -> Result<Vec<OcrPendingFile>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT f.id, f.path, f.ext, f.size, f.mtime, f.doc_id
                     FROM files f
                     LEFT JOIN ocr_docs o ON o.doc_id = f.doc_id
                     WHERE f.status = 'pending_ocr'
                        OR (f.status = 'no_text' AND LOWER(f.ext) = 'pdf'
                            AND (o.doc_id IS NULL OR o.finished_at IS NULL))
                     ORDER BY MAX(f.mtime, COALESCE(f.opened_at, 0)) DESC, f.id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(OcrPendingFile {
                        id: row.get(0)?,
                        path: row.get(1)?,
                        ext: row.get(2)?,
                        size: row.get(3)?,
                        mtime: row.get(4)?,
                        doc_id: row.get(5)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    pub fn find_doc_by_hash(&self, hash: &str) -> Result<Option<i64>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT d.id
                 FROM docs d
                 LEFT JOIN ocr_docs o ON o.doc_id = d.id
                 WHERE d.hash = ?1
                   AND (o.doc_id IS NULL OR (o.finished_at IS NOT NULL AND d.char_count > 0))",
                params![hash],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
        })
    }

    pub fn find_ocr_doc_state(&self, hash: &str) -> Result<Option<OcrDocLookup>, String> {
        self.with_conn(|conn| {
            let row: Option<(i64, i64, Option<i64>, Option<i64>, Option<i64>, Option<i64>)> = conn
                .query_row(
                    "SELECT d.id, d.char_count, o.pages_total, o.pages_done, o.partial, o.finished_at
                     FROM docs d
                     LEFT JOIN ocr_docs o ON o.doc_id = d.id
                     WHERE d.hash = ?1",
                    params![hash],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(row.map(|(doc_id, char_count, pages_total, pages_done, partial, finished_at)| {
                match (pages_total, finished_at) {
                    (None, _) => OcrDocLookup::ReadyOk(doc_id),
                    (Some(_), Some(_)) => {
                        if char_count > 0 {
                            OcrDocLookup::ReadyOk(doc_id)
                        } else {
                            OcrDocLookup::ReadyNoText(doc_id)
                        }
                    }
                    (Some(pt), None) => OcrDocLookup::InProgress {
                        doc_id,
                        pages_total: pt.max(0) as usize,
                        pages_done: pages_done.unwrap_or(0).max(0) as usize,
                        partial: partial.unwrap_or(0) != 0,
                    },
                }
            }))
        })
    }

    /// 확장자별 파일 수 (「자세히」 목록에 있는 형식만 보이기)
    pub fn ext_counts(&self) -> Result<Vec<(String, i64)>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT ext, COUNT(*) FROM files GROUP BY ext")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| e.to_string())?;
            Ok(rows.filter_map(|r| r.ok()).collect())
        })
    }

    pub fn recent_docs(&self, limit: usize) -> Result<Vec<FileItem>, String> {
        self.with_conn(|conn| {
            let placeholders = crate::paths::recent_doc_exts()
                .iter()
                .map(|e| format!("'{e}'"))
                .collect::<Vec<_>>()
                .join(", ");
            // 같은 doc_id 사본이 있을 수 있으므로 여유 있게 조회 후 대표만 남긴다
            let fetch_limit = (limit.saturating_mul(4)).max(200) as i64;
            let sql = format!(
                "SELECT id, path, name, ext, size, mtime, opened_at, doc_id
                 FROM files
                 WHERE ext IN ({placeholders})
                 ORDER BY MAX(mtime, COALESCE(opened_at, 0)) DESC
                 LIMIT ?1"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![fetch_limit], |row| {
                    Ok((
                        file_item_from_row(
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                        ),
                        row.get::<_, Option<i64>>(7)?,
                    ))
                })
                .map_err(|e| e.to_string())?;

            let mut out = Vec::with_capacity(limit);
            let mut seen_docs = HashSet::new();
            for r in rows {
                let (item, doc_id) = r.map_err(|e| e.to_string())?;
                if let Some(did) = doc_id {
                    if !seen_docs.insert(did) {
                        continue;
                    }
                }
                out.push(item);
                if out.len() >= limit {
                    break;
                }
            }
            Ok(out)
        })
    }

    pub fn recent_queries(&self, limit: usize) -> Result<Vec<String>, String> {
        let lim = limit.clamp(1, 200) as i64;
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT query FROM search_history ORDER BY used_at DESC LIMIT ?1",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![lim], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    pub fn get_usn_state(&self, volume: &str) -> Result<Option<(u64, i64)>, String> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT journal_id, last_usn FROM usn_state WHERE volume = ?1",
                params![volume],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())
        })
    }

    pub fn suggest(&self, prefix: &str) -> Result<Option<SuggestResult>, String> {
        self.suggest_with_options(prefix, true)
    }

    /// 회색 완성 추천: 그 검색어로 문서·폴더를 한 번 이상 열어 본 검색어만, 많이 연 순(같으면 최근 순).
    /// 파일 이름으로는 추천하지 않는다(아무 문서나 떠서 헷갈림).
    pub fn suggest_with_options(
        &self,
        prefix: &str,
        include_history: bool,
    ) -> Result<Option<SuggestResult>, String> {
        if prefix.trim().is_empty() || !include_history {
            return Ok(None);
        }
        let prefix_lower = prefix.to_lowercase();
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT query FROM search_history WHERE opens > 0
                     ORDER BY opens DESC, used_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let q: String = row.get(0).map_err(|e| e.to_string())?;
                let ql = q.to_lowercase();
                if ql.starts_with(&prefix_lower) && ql != prefix_lower {
                    return Ok(Some(SuggestResult {
                        text: q,
                        from: "history".to_string(),
                    }));
                }
            }
            Ok(None)
        })
    }

    /// 즐겨찾기 자동 항목: since 이후 min번 이상 연 문서 경로(많이 연 순, 같으면 최근 순)
    pub fn frequent_opened(&self, since: i64, min: i64, limit: usize) -> Result<Vec<String>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT path, COUNT(*) AS c, MAX(at) AS last FROM open_log
                     WHERE at >= ?1 GROUP BY path HAVING c >= ?2
                     ORDER BY c DESC, last DESC LIMIT ?3",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![since, min, limit as i64], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        })
    }

    pub fn resolve_file_ids_by_paths(&self, paths: &[String]) -> Result<Vec<i64>, String> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT id FROM files WHERE path = ?1")
                .map_err(|e| e.to_string())?;
            let mut stmt_nocase = conn
                .prepare_cached("SELECT id FROM files WHERE path = ?1 COLLATE NOCASE")
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for p in paths {
                if let Some(id) = stmt
                    .query_row(params![p], |r| r.get::<_, i64>(0))
                    .optional()
                    .map_err(|e| e.to_string())?
                {
                    out.push(id);
                } else if let Some(id) = stmt_nocase
                    .query_row(params![p], |r| r.get::<_, i64>(0))
                    .optional()
                    .map_err(|e| e.to_string())?
                {
                    out.push(id);
                }
            }
            Ok(out)
        })
    }

    pub fn custom_priority_roots(&self) -> Result<Vec<String>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT path FROM roots WHERE priority = 0 AND enabled = 1")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    pub fn pending_files_under(&self, root: &str) -> Result<Vec<PendingFile>, String> {
        let root_path = Path::new(root);
        let all = self.pending_files()?;
        Ok(all
            .into_iter()
            .filter(|f| crate::paths::is_path_under(Path::new(&f.path), root_path))
            .collect())
    }

    pub fn pending_files_for_paths(&self, paths: &[String]) -> Result<Vec<PendingFile>, String> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let target_keys: HashSet<String> = paths
            .iter()
            .map(|p| normalize_for_compare(Path::new(p)))
            .collect();
        let all = self.pending_files()?;
        Ok(all
            .into_iter()
            .filter(|f| target_keys.contains(&normalize_for_compare(Path::new(&f.path))))
            .collect())
    }

    pub fn index_stats(&self) -> Result<IndexStatsSummary, String> {
        self.with_conn(|conn| {
            let counts = self.queue_counts_conn(conn)?;
            let ok_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM files WHERE status = 'ok'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            Ok(IndexStatsSummary {
                total: counts.total,
                ok_count: ok_count.max(0) as usize,
                large_pending: counts.large_pending,
                ocr_pending: counts.ocr_pending,
            })
        })
    }

    pub fn telemetry_snapshot(&self) -> Result<FinderTelemetrySnapshot, String> {
        let stats = self.index_stats()?;
        let ext_counts = self
            .ext_counts()
            .unwrap_or_default()
            .into_iter()
            .map(|(ext, c)| (ext, c.max(0) as usize))
            .collect();
        let errors: Vec<(String, usize)> = self
            .unreadable_summary()
            .unwrap_or_default()
            .into_iter()
            .map(|g| (g.reason, g.count))
            .collect();
        let drm_files = errors
            .iter()
            .find(|(r, _)| r == "drm")
            .map(|(_, c)| *c)
            .unwrap_or(0);
        let (large_50_100, large_100_200, large_over_200, scan_files, ocr_pages_sum) =
            self.with_conn(|conn| {
                let (l1, l2, l3): (i64, i64, i64) = conn
                    .query_row(
                        "SELECT
                            COALESCE(SUM(CASE WHEN size >= 52428800 AND size < 104857600 THEN 1 ELSE 0 END), 0),
                            COALESCE(SUM(CASE WHEN size >= 104857600 AND size <= 209715200 THEN 1 ELSE 0 END), 0),
                            COALESCE(SUM(CASE WHEN size > 209715200 THEN 1 ELSE 0 END), 0)
                         FROM files",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .map_err(|e| e.to_string())?;
                let (scan_files, ocr_pages_sum): (i64, i64) = conn
                    .query_row(
                        "SELECT COUNT(*), COALESCE(SUM(pages_done), 0) FROM ocr_docs",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .map_err(|e| e.to_string())?;
                Ok((
                    l1.max(0) as usize,
                    l2.max(0) as usize,
                    l3.max(0) as usize,
                    scan_files.max(0) as usize,
                    ocr_pages_sum.max(0) as usize,
                ))
            })?;
        Ok(FinderTelemetrySnapshot {
            total_files: stats.total,
            ok_docs: stats.ok_count,
            drm_files,
            ext_counts,
            large_50_100,
            large_100_200,
            large_over_200,
            scan_files,
            ocr_pages_sum,
            errors,
        })
    }

    fn queue_counts_conn(&self, conn: &Connection) -> Result<QueueCounts, String> {
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let pending: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM files WHERE status = 'pending'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let large_pending: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM files WHERE status = 'pending_large'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let pending_ocr_status: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM files WHERE status = 'pending_ocr'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let ocr_pending: i64 = conn
            .query_row(
                "SELECT COUNT(*)
                 FROM files f
                 LEFT JOIN ocr_docs o ON o.doc_id = f.doc_id
                 WHERE f.status = 'pending_ocr'
                    OR (f.status = 'no_text' AND LOWER(f.ext) = 'pdf'
                        AND (o.doc_id IS NULL OR o.finished_at IS NULL))",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let p = pending.max(0) as usize;
        let lp = large_pending.max(0) as usize;
        let op = ocr_pending.max(0) as usize;
        let pos = pending_ocr_status.max(0) as usize;
        Ok(QueueCounts {
            total: total.max(0) as usize,
            pending: p,
            large_pending: lp,
            ocr_pending: op,
            unread: p + lp + pos,
        })
    }

    pub fn unreadable_summary(&self) -> Result<Vec<UnreadableGroup>, String> {
        self.with_conn(|conn| {
            let mut counts = [0usize; 7];
            let mut stmt = conn
                .prepare_cached(
                    "SELECT status, COALESCE(error, ''), COUNT(*)
                     FROM files
                     WHERE status IN ('drm', 'encrypted', 'unreadable', 'skipped', 'error', 'no_text')
                     GROUP BY status, COALESCE(error, '')",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in rows {
                let (status, error, cnt) = r.map_err(|e| e.to_string())?;
                let c = cnt.max(0) as usize;
                let idx = match status.as_str() {
                    "drm" => 0,
                    "encrypted" => 1,
                    "skipped" => 3,
                    "error" if error == "너무 오래 걸림" => 4,
                    "error" if error == "읽다가 멈춤" => 5,
                    "unreadable" | "error" => 2,
                    "no_text" => 6,
                    _ => continue,
                };
                counts[idx] += c;
            }
            let defs = [
                ("drm", "문서보안"),
                ("encrypted", "암호"),
                ("corrupt", "손상"),
                ("too_large", "너무 큼"),
                ("timeout", "너무 오래 걸림"),
                ("crashed", "읽다가 멈춤"),
                ("no_text", "글자 없음"),
            ];
            Ok(defs
                .iter()
                .enumerate()
                .map(|(i, (reason, label))| UnreadableGroup {
                    reason: (*reason).to_string(),
                    label: (*label).to_string(),
                    count: counts[i],
                })
                .collect())
        })
    }

    pub fn unreadable_files(
        &self,
        reason: &str,
        limit: usize,
    ) -> Result<Vec<UnreadableFileItem>, String> {
        let lim = limit.clamp(1, 200) as i64;
        let cond = match reason {
            "drm" => "status = 'drm'",
            "encrypted" => "status = 'encrypted'",
            "corrupt" => "(status = 'unreadable' OR (status = 'error' AND COALESCE(error, '') NOT IN ('너무 오래 걸림', '읽다가 멈춤')))",
            "too_large" => "status = 'skipped'",
            "timeout" => "(status = 'error' AND error = '너무 오래 걸림')",
            "crashed" => "(status = 'error' AND error = '읽다가 멈춤')",
            "no_text" => "status = 'no_text'",
            _ => return Ok(Vec::new()),
        };
        let sql = format!(
            "SELECT id, path, name FROM files WHERE {cond} ORDER BY mtime DESC, id DESC LIMIT ?1"
        );
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![lim], |r| {
                    let id: i64 = r.get(0)?;
                    let path: String = r.get(1)?;
                    let name: String = r.get(2)?;
                    let dir = Path::new(&path)
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    Ok(UnreadableFileItem {
                        id,
                        path,
                        name,
                        dir,
                    })
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
    }

    /// 데이터 탭 「폴더 경로 바꾸기」 사전 확인 (새 폴더 실존 및 최대 20개 파일 존재 확인)
    pub fn preview_rewrite_path_prefix(
        &self,
        old_prefix: &str,
        new_prefix: &str,
    ) -> Result<RewritePathPreview, String> {
        let old_norm = paths::normalize_path_str(Path::new(old_prefix));
        let new_norm = paths::normalize_path_str(Path::new(new_prefix));
        if old_norm.is_empty() || new_norm.is_empty() {
            return Err("이전 경로와 새 경로를 모두 고르세요.".to_string());
        }
        if old_norm.to_lowercase() == new_norm.to_lowercase() {
            return Err("이전 경로와 새 경로가 같습니다.".to_string());
        }
        if !Path::new(&new_norm).is_dir() {
            return Err("새 경로 폴더가 실제로 존재하지 않습니다.".to_string());
        }
        let (matched_files, sample_paths) = self.with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT path FROM files ORDER BY id ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            let mut count = 0usize;
            let mut samples = Vec::with_capacity(20);
            for r in rows {
                let p = r.map_err(|e| e.to_string())?;
                if let Some(rewritten) = paths::replace_path_prefix(&p, &old_norm, &new_norm) {
                    count += 1;
                    if samples.len() < 20 {
                        samples.push(rewritten);
                    }
                }
            }
            Ok((count, samples))
        })?;
        let sampled = sample_paths.len();
        let found_in_new = sample_paths
            .iter()
            .filter(|p| Path::new(p.as_str()).is_file())
            .count();
        Ok(RewritePathPreview {
            old_prefix: old_norm,
            new_prefix: new_norm,
            matched_files,
            sampled,
            found_in_new,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::query;

    #[test]
    fn test_frequent_opened_counts_recent_opens() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_fav_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let (writer, reader) = open_db(&temp_dir.join("index.db")).unwrap();
        let day = 86_400_000i64;
        let now = 1_800_000_000_000i64;
        for k in 0..3 {
            writer.touch_opened(r"D:\fx\자주.hwp".into(), now - k * day).unwrap();
        }
        writer.touch_opened(r"D:\fx\두번.hwp".into(), now).unwrap();
        writer.touch_opened(r"D:\fx\두번.hwp".into(), now - day).unwrap();
        for k in 0..3 {
            writer.touch_opened(r"D:\fx\오래전.hwp".into(), now - (40 + k) * day).unwrap();
        }
        let got = reader.frequent_opened(now - 30 * day, 3, 5).unwrap();
        assert_eq!(got, vec![r"D:\fx\자주.hwp".to_string()]);
        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_db_content_dedup_search_and_prune() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_db2_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let db_path = temp_dir.join("index.db");

        let (writer, reader) = open_db(&db_path).unwrap();
        let gen1 = writer.begin_scan().unwrap();

        writer
            .upsert_batch(
                vec![
                    ScannedFile {
                        path: r"D:\fx\원본_보고서.txt".into(),
                        name: "원본_보고서.txt".into(),
                        ext: "txt".into(),
                        size: 100,
                        mtime: 5000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\사본_별칭.txt".into(),
                        name: "사본_별칭.txt".into(),
                        ext: "txt".into(),
                        size: 100,
                        mtime: 3000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\예산집행표.xlsx".into(),
                        name: "예산집행표.xlsx".into(),
                        ext: "xlsx".into(),
                        size: 200,
                        mtime: 4000,
                        root_priority: 0,
                    },
                ],
                vec![ScannedFolder {
                    path: r"D:\fx\경성자료".into(),
                    name: "경성자료".into(),
                    mtime: 2000,
                    root_priority: 0,
                }],
                gen1,
            )
            .unwrap();
        assert_eq!(writer.prune_stale(gen1).unwrap(), 3);

        let pending = reader.pending_files().unwrap();
        assert_eq!(pending.len(), 3);

        writer
            .save_content_batch(vec![
                ContentSaveItem {
                    file_id: 1,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "abcd1234".into(),
                        chunks: vec![WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "2026년 경성문화사 사무용품 견적 내역".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                ContentSaveItem {
                    file_id: 2,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "abcd1234".into(),
                        chunks: vec![WorkerChunk {
                            location: "1".into(),
                            kind: "text".into(),
                            text: "2026년 경성문화사 사무용품 견적 내역".into(),
                        }],
                        sheet_headers: vec![],
                    },
                },
                ContentSaveItem {
                    file_id: 3,
                    outcome: ContentSaveOutcome::Parsed {
                        hash: "efgh5678".into(),
                        chunks: vec![WorkerChunk {
                            location: "지출·2행".into(),
                            kind: "sheet_row".into(),
                            text: "2026.01.06\t경성문화사\t150000".into(),
                        }],
                        sheet_headers: vec![WorkerSheetHeader {
                            sheet: "지출".into(),
                            header: "일자\t업체\t금액".into(),
                        }],
                    },
                },
            ])
            .unwrap();

        // 사본 묶기: 같은 doc_id는 카드 1개 + copies 1개, recent_docs도 대표만
        let recent = reader.recent_docs(10).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].name, "원본_보고서.txt");

        let res = reader
            .with_conn(|c| query::search(c, "경성", None, None, None))
            .unwrap();
        // 파일 카드 2개(원본+사본 묶음 1개, 엑셀 1개) + 폴더 1개 = 3개
        assert_eq!(res.total, 3);
        let file_card = res
            .items
            .iter()
            .find(|i| i.name == "원본_보고서.txt")
            .unwrap();
        assert_eq!(file_card.copies.len(), 1);
        assert_eq!(file_card.copies[0].name, "사본_별칭.txt");
        assert!(file_card.snippet.is_some());

        let sheet_card = res
            .items
            .iter()
            .find(|i| i.name == "예산집행표.xlsx")
            .unwrap();
        assert!(sheet_card.sheet.is_some());
        assert_eq!(sheet_card.sheet.as_ref().unwrap().header.len(), 3);

        let folder_card = res.items.iter().find(|i| i.kind == "folder").unwrap();
        assert_eq!(folder_card.name, "경성자료");

        // 제외어 검색
        let res_ex = reader
            .with_conn(|c| query::search(c, "경성 -견적", None, None, None))
            .unwrap();
        assert_eq!(res_ex.total, 2); // 엑셀 + 폴더만 남음

        // 2회차 스캔에서 모두 제외 후 prune + orphan docs 정리
        let gen2 = writer.begin_scan().unwrap();
        writer.upsert_batch(vec![], vec![], gen2).unwrap();
        assert_eq!(writer.prune_stale(gen2).unwrap(), 0);
        writer.prune_orphan_docs().unwrap();
        let res_empty = reader
            .with_conn(|c| query::search(c, "경성", None, None, None))
            .unwrap();
        assert_eq!(res_empty.total, 0);

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_chunk_text_compress_roundtrip() {
        let original = "2026년 예산 집행 안내\n품의일\t업체명\t금액\n2026.01.06\t경성문화사\t150000";
        let blob = compress_chunk_text(original).unwrap();
        assert!(!blob.is_empty());
        let restored = decompress_chunk_text(&blob).unwrap();
        assert_eq!(restored, original);
        assert_eq!(decompress_chunk_text(&compress_chunk_text("").unwrap()).unwrap(), "");
    }

    #[test]
    fn test_ocr_docs_resume_threshold_and_metadata() {
        use crate::search::preview;

        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_ocr_db_test_{}",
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
                        path: r"D:\fx\스캔긴문서.pdf".into(),
                        name: "스캔긴문서.pdf".into(),
                        ext: "pdf".into(),
                        size: 5000,
                        mtime: 10_000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\빈그림.pdf".into(),
                        name: "빈그림.pdf".into(),
                        ext: "pdf".into(),
                        size: 1000,
                        mtime: 9_000,
                        root_priority: 0,
                    },
                ],
                vec![],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![
                ContentSaveItem {
                    file_id: 1,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "pending_ocr".into(),
                        error: None,
                    },
                },
                ContentSaveItem {
                    file_id: 2,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "no_text".into(),
                        error: None,
                    },
                },
            ])
            .unwrap();

        // 두 파일 모두 OCR 대상에 포함됨
        assert_eq!(reader.ocr_pending_files().unwrap().len(), 2);

        // 1번 문서: 45쪽 중 앞 30쪽 시작 -> 1쪽 저장 후 재개 확인 -> 30쪽 저장 후 완료
        let start1 = writer.start_ocr_doc(1, "hash_scan_1".into(), 45, true).unwrap();
        let doc1 = match start1 {
            OcrStartResult::Active { doc_id, pages_done, partial } => {
                assert_eq!(pages_done, 0);
                assert!(partial);
                doc_id
            }
            _ => panic!("expected Active"),
        };
        writer
            .save_ocr_page(doc1, 1, Some("주식회사 경성문화사 물품구매 계약서 내용입니다".into()))
            .unwrap();

        // 재실행 시 이어서 읽을 수 있는지 확인
        match reader.find_ocr_doc_state("hash_scan_1").unwrap().unwrap() {
            OcrDocLookup::InProgress { doc_id, pages_total, pages_done, partial } => {
                assert_eq!(doc_id, doc1);
                assert_eq!(pages_total, 45);
                assert_eq!(pages_done, 1);
                assert!(partial);
            }
            _ => panic!("expected InProgress"),
        }
        writer.save_ocr_page(doc1, 30, None).unwrap();
        let st1 = writer.finish_ocr_doc(1, doc1, 20, 20_000).unwrap();
        assert_eq!(st1, "ok");

        // 2번 문서: 20자 미만이면 no_text 그대로, 다시 OCR 대상에 들어가지 않음
        let start2 = writer.start_ocr_doc(2, "hash_scan_2".into(), 2, false).unwrap();
        let doc2 = match start2 {
            OcrStartResult::Active { doc_id, .. } => doc_id,
            _ => panic!("expected Active"),
        };
        writer.save_ocr_page(doc2, 1, Some("짧은글".into())).unwrap();
        let st2 = writer.finish_ocr_doc(2, doc2, 20, 20_000).unwrap();
        assert_eq!(st2, "no_text");
        assert_eq!(reader.ocr_pending_files().unwrap().len(), 0);

        // 검색·미리보기 응답에 ocr: {pages, partial} 포함 확인
        let sres = reader
            .with_conn(|c| query::search(c, "경성문화사", None, None, None))
            .unwrap();
        assert_eq!(sres.total, 1);
        let ocr_meta = sres.items[0].ocr.as_ref().unwrap();
        assert_eq!(ocr_meta.pages, 30);
        assert!(ocr_meta.partial);

        let pres = reader
            .with_conn(|c| preview::get_preview(c, None, 1, "경성"))
            .unwrap();
        assert_eq!(pres.status, "ok");
        assert_eq!(pres.ocr.as_ref().unwrap().pages, 30);
        assert!(pres.ocr.as_ref().unwrap().partial);

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_rewrite_path_prefix_preserves_content_and_merges_conflicts() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_rewrite_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        let old_dir = temp_dir.join("old").join("자료함");
        let new_dir = temp_dir.join("new").join("새자료함");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&new_dir).unwrap();
        let sample_file = new_dir.join("예산계획.hwp");
        std::fs::write(&sample_file, b"dummy").unwrap();

        let (writer, reader) = open_db(&temp_dir.join("index.db")).unwrap();
        let gen = writer.begin_scan().unwrap();
        let old_file_1 = old_dir.join("예산계획.hwp").to_string_lossy().into_owned();
        let old_file_2 = old_dir.join("하위").join("보고서.pdf").to_string_lossy().into_owned();
        let other_file = temp_dir.join("other.txt").to_string_lossy().into_owned();
        writer
            .upsert_batch(
                vec![
                    ScannedFile {
                        path: old_file_1.clone(),
                        name: "예산계획.hwp".into(),
                        ext: "hwp".into(),
                        size: 100,
                        mtime: 1000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: old_file_2.clone(),
                        name: "보고서.pdf".into(),
                        ext: "pdf".into(),
                        size: 200,
                        mtime: 2000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: other_file.clone(),
                        name: "other.txt".into(),
                        ext: "txt".into(),
                        size: 50,
                        mtime: 500,
                        root_priority: 1,
                    },
                ],
                vec![ScannedFolder {
                    path: old_dir.to_string_lossy().into_owned(),
                    name: "자료함".into(),
                    mtime: 1000,
                    root_priority: 0,
                }],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![ContentSaveItem {
                file_id: 1,
                outcome: ContentSaveOutcome::Parsed {
                    hash: "h_rewrite_1".into(),
                    chunks: vec![WorkerChunk {
                        location: "1".into(),
                        kind: "text".into(),
                        text: "경성시 2026년 예산 집행 지침".into(),
                    }],
                    sheet_headers: vec![],
                },
            }])
            .unwrap();
        writer.touch_opened(old_file_1, 5000).unwrap();

        let old_s = old_dir.to_string_lossy().into_owned();
        let new_s = new_dir.to_string_lossy().into_owned();
        let pv = reader.preview_rewrite_path_prefix(&old_s, &new_s).unwrap();
        assert_eq!(pv.matched_files, 2);
        assert_eq!(pv.sampled, 2);
        assert_eq!(pv.found_in_new, 1);

        let moved = writer.rewrite_path_prefix(old_s.clone(), new_s.clone()).unwrap();
        assert_eq!(moved, 2);

        // 재읽기 없이 본문 검색이 새 경로로 바로 나와야 한다
        let res = reader
            .with_conn(|c| query::search(c, "경성시", None, None, None))
            .unwrap();
        assert_eq!(res.total, 1);
        assert_eq!(
            res.items[0].path,
            sample_file.to_string_lossy().into_owned()
        );

        // 폴더 FTS 도 새 이름으로 갱신되어야 한다
        let f_res = reader
            .with_conn(|c| query::search(c, "새자료함", None, None, None))
            .unwrap();
        assert!(f_res.items.iter().any(|i| i.kind == "folder" && i.name == "새자료함"));

        // other_file 은 그대로 유지
        let has_other = reader
            .with_conn(|c| {
                c.query_row(
                    "SELECT id FROM files WHERE path = ?1",
                    params![&other_file],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .map_err(|e| e.to_string())
            })
            .unwrap()
            .is_some();
        assert!(has_other);

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_telemetry_snapshot_counts_drm_files() {
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_drm_stat_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let (writer, reader) = open_db(&temp_dir.join("index.db")).unwrap();
        let gen = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![
                    ScannedFile {
                        path: r"D:\fx\보안문서.hwp".into(),
                        name: "보안문서.hwp".into(),
                        ext: "hwp".into(),
                        size: 512,
                        mtime: 1000,
                        root_priority: 0,
                    },
                    ScannedFile {
                        path: r"D:\fx\일반문서.txt".into(),
                        name: "일반문서.txt".into(),
                        ext: "txt".into(),
                        size: 128,
                        mtime: 1000,
                        root_priority: 0,
                    },
                ],
                vec![],
                gen,
            )
            .unwrap();
        writer
            .save_content_batch(vec![
                ContentSaveItem {
                    file_id: 1,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "drm".into(),
                        error: None,
                    },
                },
                ContentSaveItem {
                    file_id: 2,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "no_text".into(),
                        error: None,
                    },
                },
            ])
            .unwrap();

        let snap = reader.telemetry_snapshot().unwrap();
        assert_eq!(snap.drm_files, 1);
        assert!(snap.errors.iter().any(|(r, c)| r == "drm" && *c == 1));

        writer.shutdown();
        drop(reader);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
