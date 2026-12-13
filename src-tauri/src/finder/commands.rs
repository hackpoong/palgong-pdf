use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{SystemTime, UNIX_EPOCH};

use finder_core::db::{
    DbReader, DbWriter, FileItem, IndexStatsSummary, SuggestResult, UnreadableFileItem,
    UnreadableGroup,
};
use finder_core::indexer::queue::{NormalQueueSlot, SlowCoord};
use finder_core::indexer::scan::{
    self, index_single_file, scan_and_index_single_root, ScanOptions,
};
use finder_core::indexer::status::{IndexStatus, StatusTracker};
use finder_core::ocr;
use finder_core::paths::{self, SpecialFolder};
use finder_core::search::preview::{self, PdfOpenHint, PreviewCache, PreviewResponse};
use finder_core::worker::PreviewCall;
use finder_core::search::query::{self, SearchFilters, SearchResponse};
use finder_core::settings::{self, AppSettings};
use finder_core::watcher::{self, WatcherHandle};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use super::hotkey::HotkeyManager;
use super::window::WindowController;
use super::{autostart, clipboard, open};

pub struct IndexerRuntime {
    pub db_writer: DbWriter,
    pub db_reader: DbReader,
    pub status: Arc<StatusTracker>,
    pub worker_exe: PathBuf,
    pub queue_slot: NormalQueueSlot,
    watcher: Mutex<Option<WatcherHandle>>,
    scan_thread: Mutex<Option<JoinHandle<()>>>,
    slow_coord: Mutex<Option<Arc<SlowCoord>>>,
    on_first_normal_done: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl IndexerRuntime {
    pub fn new(
        db_writer: DbWriter,
        db_reader: DbReader,
        status: Arc<StatusTracker>,
        worker_exe: PathBuf,
    ) -> Self {
        Self {
            db_writer,
            db_reader,
            status,
            worker_exe,
            queue_slot: NormalQueueSlot::new(),
            watcher: Mutex::new(None),
            scan_thread: Mutex::new(None),
            slow_coord: Mutex::new(None),
            on_first_normal_done: Mutex::new(None),
        }
    }

    pub fn set_on_first_normal_done(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self
            .on_first_normal_done
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(cb);
    }

    fn excludes_paths(cfg: &AppSettings) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = cfg
            .excludes
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| PathBuf::from(paths::normalize_path_str(Path::new(s))))
            .collect();
        if let Ok(d) = paths::data_dir() {
            out.push(d);
        }
        if let Ok(b) = paths::base_data_dir() {
            if !out
                .iter()
                .any(|x| paths::is_path_under(&b, x) && paths::is_path_under(x, &b))
            {
                out.push(b);
            }
        }
        out
    }

    pub fn start_watcher_only(&self, cfg: &AppSettings) {
        let Ok(reader) = self.db_reader.open_sibling() else {
            return;
        };
        let wcfg = watcher::build_watch_config(&cfg.extra_roots, cfg.full_drives, &cfg.excludes);
        let handle = watcher::start_watcher(
            wcfg,
            self.db_writer.clone(),
            reader,
            self.status.clone(),
            self.worker_exe.clone(),
            self.queue_slot.clone(),
        );
        *self.watcher.lock().unwrap_or_else(|e| e.into_inner()) = handle;
    }

    pub fn stop_watcher(&self) {
        let prev = self
            .watcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(w) = prev {
            w.stop();
        }
    }

    pub fn restart_watcher(&self, cfg: &AppSettings) {
        self.stop_watcher();
        self.start_watcher_only(cfg);
    }

    pub fn start_scan_only(&self, cfg: &AppSettings, delay_secs: u64) {
        let Ok(reader) = self.db_reader.open_sibling() else {
            return;
        };
        self.status.reset_cancel();
        let coord = Arc::new(SlowCoord::new());
        *self.slow_coord.lock().unwrap_or_else(|e| e.into_inner()) = Some(coord.clone());
        let on_first_normal_done = self
            .on_first_normal_done
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let opts = ScanOptions {
            extra_roots: cfg.extra_roots.clone(),
            full_drives: cfg.full_drives,
            excludes: Self::excludes_paths(cfg),
            delay_secs,
            queue_slot: Some(self.queue_slot.clone()),
            slow_coord: Some(coord),
            on_first_normal_done,
        };
        let handle = scan::start_scan_with_options(
            self.db_writer.clone(),
            reader,
            self.status.clone(),
            self.worker_exe.clone(),
            opts,
        );
        *self.scan_thread.lock().unwrap_or_else(|e| e.into_inner()) = handle;
    }

    pub fn stop_scan(&self) {
        self.status.cancel();
        if let Some(c) = self
            .slow_coord
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            c.notify_new_work();
        }
        let handle = self
            .scan_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = handle {
            let _ = h.join();
        }
        self.status.reset_cancel();
    }

    pub fn stop_all(&self) {
        self.stop_watcher();
        self.stop_scan();
    }

    pub fn start_initial(&self, cfg: &AppSettings, delay_secs: u64) {
        // 시작 시 실시간 감시를 먼저 걸고, 그다음에 훑기를 시작한다
        self.start_watcher_only(cfg);
        self.start_scan_only(cfg, delay_secs);
    }

    pub fn sync_status_counts(&self) {
        if let Ok(counts) = self.db_reader.queue_counts() {
            self.status.mutate(true, |st| {
                st.total = counts.total;
                st.large_pending = counts.large_pending;
                st.large_total = st.large_done + counts.large_pending;
                st.ocr_pending = counts.ocr_pending;
                st.ocr_total = st.ocr_done + counts.ocr_pending;
                st.unread = counts.unread;
            });
        }
    }
}

pub struct AppState {
    pub db_reader: DbReader,
    pub db_writer: DbWriter,
    pub status: Arc<StatusTracker>,
    pub preview_cache: Arc<PreviewCache>,
    /// 미리보기용 파일 읽기는 작업 프로세스에서 (본 프로세스는 문서 속을 읽지 않음)
    pub preview_proc: Arc<finder_core::preview_proc::PreviewProc>,
    pub settings: Mutex<AppSettings>,
    pub runtime: Arc<IndexerRuntime>,
    pub hotkey: HotkeyManager,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn record_file_action(
    db_reader: &DbReader,
    db_writer: &DbWriter,
    paths: &[String],
    q: Option<&str>,
    file_id: Option<i64>,
    count_pick: bool,
    mark_opened: bool,
) {
    let now = now_unix_ms();
    if mark_opened {
        for p in paths {
            if let Some(name) = Path::new(p).file_name().and_then(|n| n.to_str()) {
                if paths::is_target_file(name).is_some() {
                    let _ = db_writer.touch_opened(p.clone(), now);
                }
            }
        }
    }
    if let Some(q_raw) = q {
        let trimmed = q_raw.trim();
        if !trimmed.is_empty() {
            // 열기·폴더 열기(mark_opened)만 완성 추천 횟수로 센다
            let _ = db_writer.record_history(trimmed.to_string(), now, mark_opened);
            if count_pick {
                let q_key = query::normalize_query_key(trimmed);
                if !q_key.is_empty() {
                    let fids = if let Some(fid) = file_id {
                        vec![fid]
                    } else {
                        db_reader
                            .resolve_file_ids_by_paths(paths)
                            .unwrap_or_default()
                    };
                    if !fids.is_empty() {
                        let _ = db_writer.increment_picks(q_key, fids, now);
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub fn pf_get_status(state: State<'_, AppState>) -> IndexStatus {
    state.status.snapshot()
}

#[tauri::command]
pub fn pf_set_paused(app: AppHandle, state: State<'_, AppState>, paused: bool) -> IndexStatus {
    let st = state.status.set_paused(paused);
    crate::boot::set_tray_paused(&app, paused);
    st
}

#[tauri::command]
pub async fn pf_search(
    state: State<'_, AppState>,
    q: String,
    sort: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    kinds: Option<Vec<String>>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    under: Option<Vec<String>>,
    no_convert: Option<bool>,
    flat: Option<bool>,
    group: Option<bool>,
    split: Option<bool>,
    date_edges: Option<Vec<i64>>,
    date_by_mtime: Option<bool>,
) -> Result<SearchResponse, String> {
    let filters = SearchFilters {
        date_edges: date_edges.unwrap_or_default(),
        date_by_mtime: date_by_mtime.unwrap_or(false),
        kinds: kinds.unwrap_or_default(),
        date_from,
        date_to,
        under: under.unwrap_or_default(),
        flat: flat.unwrap_or(false),
        group: group.unwrap_or(false),
        split: split.unwrap_or(false),
    };
    let no_conv = no_convert.unwrap_or(false);
    let hide_recent = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .hide_recent;
    if offset.unwrap_or(0) == 0 && !q.trim().is_empty() {
        finder_core::indexer::status::metrics::record_search();
    }
    state.db_reader.with_conn(|conn| {
        query::search_with_picks_option(
            conn,
            &q,
            sort.as_deref(),
            offset,
            limit,
            &filters,
            no_conv,
            !hide_recent,
        )
    })
}

#[tauri::command]
pub async fn pf_get_preview(
    state: State<'_, AppState>,
    file_id: i64,
    q: Option<String>,
) -> Result<PreviewResponse, String> {
    let q_str = q.unwrap_or_default();
    let cache = state.preview_cache.clone();
    let mut res = state
        .db_reader
        .with_conn(|conn| preview::get_preview(conn, Some(&cache), file_id, &q_str))?;
    // 한글·HWPX 표 모양은 DB를 놓은 뒤 작업 프로세스가 파일에서 읽음 (6-6차).
    // 큰 한글 파일은 읽는 데 몇 초 걸리므로, 같은 파일(경로·크기·고친 시각이 같으면)은 최근 몇 개를 기억해 둔다.
    if let Some((path, ext)) = preview::layout_target(&res) {
        let proc = state.preview_proc.clone();
        res = blocking(move || {
            let key = layout_key(&path);
            let layout = match key.as_ref().and_then(layout_cache_get) {
                Some(hit) => Some(hit),
                None => match proc.call::<Option<Vec<LayoutBlock>>>(
                    PreviewCall::Layout { path, ext },
                    std::time::Duration::from_secs(15),
                ) {
                    Ok(v) => {
                        let v = Arc::new(v);
                        if let Some(key) = key {
                            layout_cache_put(key, v.clone());
                        }
                        Some(v)
                    }
                    Err(_) => None,
                },
            };
            if let Some(layout) = layout.as_deref().and_then(|v| v.as_deref()) {
                preview::apply_layout(&mut res, &q_str, layout);
            }
            Ok(res)
        })
        .await?;
    }
    Ok(res)
}

type LayoutBlock = finder_core::parsers::layout::LayoutBlock;
type LayoutKey = (String, u64, u128);
const LAYOUT_CACHE_MAX: usize = 6;
static LAYOUT_CACHE: Mutex<Vec<(LayoutKey, Arc<Option<Vec<LayoutBlock>>>)>> = Mutex::new(Vec::new());

fn layout_key(path: &str) -> Option<LayoutKey> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some((path.to_lowercase(), meta.len(), mtime))
}

fn layout_cache_get(key: &LayoutKey) -> Option<Arc<Option<Vec<LayoutBlock>>>> {
    let mut cache = LAYOUT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let pos = cache.iter().position(|(k, _)| k == key)?;
    let entry = cache.remove(pos);
    let hit = entry.1.clone();
    cache.push(entry);
    Some(hit)
}

fn layout_cache_put(key: LayoutKey, value: Arc<Option<Vec<LayoutBlock>>>) {
    let mut cache = LAYOUT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|(k, _)| k.0 != key.0);
    cache.push((key, value));
    if cache.len() > LAYOUT_CACHE_MAX {
        cache.remove(0);
    }
}

/// PDF 쪽 그림 미리보기 (6-6차): 쪽 수와 쪽 크기
#[tauri::command]
pub async fn pf_pdf_info(state: State<'_, AppState>, file_id: i64) -> Result<finder_core::pdfview::PdfInfo, String> {
    let path = indexed_path(&state, file_id)?;
    blocking(move || finder_core::pdfview::info(Path::new(&path))).await
}

/// PDF 한 쪽을 그림(PNG)으로. page는 0부터
#[tauri::command]
pub async fn pf_pdf_page_image(
    state: State<'_, AppState>,
    file_id: i64,
    page: u32,
    width: u32,
) -> Result<tauri::ipc::Response, String> {
    let path = indexed_path(&state, file_id)?;
    let png = blocking(move || finder_core::pdfview::page_png(Path::new(&path), page, width)).await?;
    Ok(tauri::ipc::Response::new(png))
}

/// PDF 쪽마다 찾은 낱말 자리. pages는 1부터
#[tauri::command]
pub async fn pf_pdf_hits(
    state: State<'_, AppState>,
    file_id: i64,
    pages: Vec<u32>,
    q: String,
) -> Result<Vec<finder_core::pdfview::PageHits>, String> {
    let path = indexed_path(&state, file_id)?;
    let terms: Vec<String> = query::parse_query(&q)
        .includes
        .into_iter()
        .map(|t| t.raw)
        .filter(|s| !s.is_empty())
        .collect();
    if terms.is_empty() || pages.is_empty() {
        return Ok(Vec::new());
    }
    let proc = state.preview_proc.clone();
    blocking(move || proc.call(PreviewCall::PdfHits { path, pages, terms }, std::time::Duration::from_secs(20))).await
}

#[tauri::command]
pub fn pf_special_folders(state: State<'_, AppState>) -> Result<Vec<SpecialFolder>, String> {
    let mut out = paths::special_folders();
    let mut seen: HashSet<String> = out
        .iter()
        .map(|f| paths::normalize_for_compare(Path::new(&f.path)))
        .collect();

    let extra_roots = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .extra_roots
        .clone();

    for raw in extra_roots
        .into_iter()
        .chain(state.db_reader.custom_priority_roots().unwrap_or_default())
    {
        let norm = paths::normalize_path_str(Path::new(&raw));
        let p = Path::new(&norm);
        if !p.is_dir() {
            continue;
        }
        let key = paths::normalize_for_compare(p);
        if seen.insert(key) {
            let label = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| norm.clone());
            out.push(SpecialFolder { label, path: norm });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn pf_recent_docs(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<FileItem>, String> {
    let hide_recent = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .hide_recent;
    if hide_recent {
        return Ok(Vec::new());
    }
    let lim = limit.unwrap_or(100);
    state.db_reader.recent_docs(lim)
}

#[tauri::command]
pub async fn pf_open_path(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    q: Option<String>,
    file_id: Option<i64>,
    page: Option<usize>,
    find: Option<bool>,
) -> Result<(), String> {
    let is_pdf = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    // 이름으로 찾은 파일(find=false)은 검색어를 넘기지 않는다
    let hint = if is_pdf && find.unwrap_or(true) {
        if let (Some(fid), Some(q_str)) = (file_id, q.as_deref()) {
            if !q_str.trim().is_empty() {
                state
                    .db_reader
                    .with_conn(|conn| preview::find_pdf_open_hint(conn, fid, q_str))
                    .ok()
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    // 6-9차: 미리보기에서 보던 쪽이 있으면 그 쪽에서 (찾을 낱말은 그대로)
    let hint = match (is_pdf, page) {
        (true, Some(p)) if p > 0 => Some(PdfOpenHint {
            page: Some(p),
            find: hint.and_then(|h| h.find),
        }),
        _ => hint,
    };

    let open_target = path.clone();
    // 팔공 업무도구: PDF는 같은 프로그램 안의 팔공PDF 창으로 연다(팔공PDF를 켠 경우)
    if !(is_pdf && super::open_pdf_in_suite(&app, &open_target, hint.as_ref())) {
        // 팔공PDF를 끈 경우(또는 PDF가 아닌 파일): Windows 기본 프로그램
        tauri::async_runtime::spawn_blocking(move || open::open_path(&open_target))
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;
    }

    record_file_action(
        &state.db_reader,
        &state.db_writer,
        &[path],
        q.as_deref(),
        file_id,
        true,
        true,
    );
    Ok(())
}

#[tauri::command]
pub async fn pf_reveal_path(
    state: State<'_, AppState>,
    path: String,
    q: Option<String>,
    file_id: Option<i64>,
) -> Result<(), String> {
    let reveal_target = path.clone();
    tauri::async_runtime::spawn_blocking(move || open::reveal_path(&reveal_target))
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;

    record_file_action(
        &state.db_reader,
        &state.db_writer,
        &[path],
        q.as_deref(),
        file_id,
        true,
        true,
    );
    Ok(())
}

#[tauri::command]
pub async fn pf_file_info(
    state: State<'_, AppState>,
    path: String,
) -> Result<finder_core::fileinfo::FileInfo, String> {
    let mut info = state
        .db_reader
        .with_conn(|conn| finder_core::fileinfo::file_info(conn, &path))?;
    // 작성자·쪽 수는 작업 프로세스가 파일에서 읽음. 실패해도 조용히 넘어간다.
    if finder_core::fileinfo::doc_props_wanted(&info) {
        let proc = state.preview_proc.clone();
        let call = PreviewCall::DocProps {
            path: info.path.clone(),
            ext: info.ext.clone(),
            size: info.size.unwrap_or(0),
        };
        if let Ok(props) = blocking(move || proc.call(call, std::time::Duration::from_secs(5))).await {
            finder_core::fileinfo::apply_doc_props(&mut info, props);
        }
    }
    Ok(info)
}

/// 색인에 있는 파일 id → 경로 (미리보기용 파일 읽기는 색인된 파일만 허용)
fn indexed_path(state: &State<'_, AppState>, file_id: i64) -> Result<String, String> {
    state.db_reader.with_conn(|conn| {
        conn.query_row("SELECT path FROM files WHERE id = ?1", [file_id], |r| r.get::<_, String>(0))
            .map_err(|_| "파일을 찾을 수 없습니다.".to_string())
    })
}

const IMAGE_VIEW_EXTS: &[&str] = &["jpg", "jpeg", "png", "gif", "bmp", "webp", "svg"];
const IMAGE_VIEW_MAX: u64 = 40 * 1024 * 1024;

/// 그림 미리보기(6-2차): 그림 파일 바이트를 그대로 넘긴다
#[tauri::command]
pub fn pf_read_image(state: State<'_, AppState>, file_id: i64) -> Result<tauri::ipc::Response, String> {
    let path = indexed_path(&state, file_id)?;
    let ext = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !IMAGE_VIEW_EXTS.contains(&ext.as_str()) {
        return Err("그림 파일이 아닙니다.".to_string());
    }
    let meta = std::fs::metadata(&path).map_err(|_| "파일을 열 수 없습니다.".to_string())?;
    if meta.len() > IMAGE_VIEW_MAX {
        return Err("그림이 너무 커서 미리보기를 만들지 않았습니다.".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|_| "파일을 열 수 없습니다.".to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// zip 미리보기(6-2차): 안에 든 파일 목록
#[tauri::command]
pub async fn pf_zip_list(
    state: State<'_, AppState>,
    file_id: i64,
) -> Result<finder_core::fileinfo::ZipListing, String> {
    let path = indexed_path(&state, file_id)?;
    if !finder_core::fileinfo::is_listable_archive(&path) {
        return Err("압축 파일이 아닙니다.".to_string());
    }
    let proc = state.preview_proc.clone();
    blocking(move || proc.call(PreviewCall::ZipList { path }, std::time::Duration::from_secs(10))).await
}

/// 폴더 미리보기: 폴더 안 항목 (이름·크기·날짜만 읽음)
#[tauri::command]
pub async fn pf_folder_list(path: String) -> Result<finder_core::fileinfo::FolderListing, String> {
    blocking(move || finder_core::fileinfo::folder_listing(&path)).await
}

/// zip 미리보기에서 파일을 두 번 눌렀을 때.
/// 팔공Finder가 다루는 형식이면 작업 프로세스가 그 파일만 임시 폴더에 풀어 연다("opened"),
/// 그 밖의 형식이면 zip을 압축 프로그램으로 연다("zip"). 풀지 못하면 역시 압축 프로그램으로("fallback").
#[tauri::command]
pub async fn pf_zip_open(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: i64,
    index: usize,
    name: String,
) -> Result<String, String> {
    let zip_path = indexed_path(&state, file_id)?;
    if !finder_core::fileinfo::is_listable_archive(&zip_path) {
        return Err("압축 파일이 아닙니다.".to_string());
    }
    let open_zip = |p: String| async move {
        tauri::async_runtime::spawn_blocking(move || open::open_path(&p))
            .await
            .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))?
    };
    if !finder_core::fileinfo::zip_entry_openable(&name) {
        open_zip(zip_path).await?;
        return Ok("zip".to_string());
    }
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest_dir = finder_core::fileinfo::zip_tmp_root()?
        .join(format!("{stamp}-{}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)))
        .to_string_lossy()
        .into_owned();
    let proc = state.preview_proc.clone();
    let zp = zip_path.clone();
    let extracted: Result<String, String> = blocking(move || {
        proc.call(PreviewCall::ZipExtract { path: zp, index, dest_dir }, std::time::Duration::from_secs(60))
    })
    .await;
    let Ok(target) = extracted else {
        open_zip(zip_path).await?;
        return Ok("fallback".to_string());
    };
    let is_pdf = target.to_ascii_lowercase().ends_with(".pdf");
    if !(is_pdf && super::open_pdf_in_suite(&app, &target, None)) {
        let t = target.clone();
        tauri::async_runtime::spawn_blocking(move || open::open_path(&t))
            .await
            .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;
    }
    Ok("opened".to_string())
}

/// Windows 「속성」 창 (탐색기의 Alt+Enter와 같음)
#[tauri::command]
pub fn pf_show_properties(app: AppHandle, path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::{SHObjectProperties, SHOP_FILEPATH};
        if !Path::new(&path).exists() {
            return Err("파일을 찾을 수 없습니다.".to_string());
        }
        let hwnd = app
            .get_webview_window(super::LABEL)
            .and_then(|w| w.hwnd().ok())
            .ok_or_else(|| "창을 찾을 수 없습니다.".to_string())?;
        let wide: Vec<u16> = std::ffi::OsStr::new(&path.replace('/', "\\"))
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            SHObjectProperties(
                Some(windows::Win32::Foundation::HWND(hwnd.0)),
                SHOP_FILEPATH,
                PCWSTR(wide.as_ptr()),
                PCWSTR::null(),
            )
        };
        if !ok.as_bool() {
            return Err("속성 창을 열지 못했습니다.".to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, path);
        Err("지원하지 않는 환경입니다.".to_string())
    }
}

#[tauri::command]
pub fn pf_recent_queries(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let hide_recent = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .hide_recent;
    if hide_recent {
        return Ok(Vec::new());
    }
    state.db_reader.recent_queries(limit.unwrap_or(20))
}

#[tauri::command]
pub fn pf_delete_query(state: State<'_, AppState>, query: String) -> Result<(), String> {
    state.db_writer.delete_query(query)
}

#[tauri::command]
pub fn pf_suggest(
    state: State<'_, AppState>,
    prefix: String,
) -> Result<Option<SuggestResult>, String> {
    let hide_recent = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .hide_recent;
    state
        .db_reader
        .suggest_with_options(&prefix, !hide_recent)
}

#[tauri::command]
pub async fn pf_copy_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
    q: Option<String>,
    cut: Option<bool>,
) -> Result<(), String> {
    let copy_targets = paths.clone();
    let cut = cut.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || clipboard::copy_files(&copy_targets, cut))
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;

    record_file_action(
        &state.db_reader,
        &state.db_writer,
        &paths,
        q.as_deref(),
        None,
        true,
        false,
    );
    Ok(())
}

#[tauri::command]
pub async fn pf_copy_text(
    state: State<'_, AppState>,
    text: String,
    q: Option<String>,
) -> Result<(), String> {
    let text_clone = text.clone();
    tauri::async_runtime::spawn_blocking(move || clipboard::copy_text(&text_clone))
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;

    if let Some(q_raw) = q {
        let trimmed = q_raw.trim();
        if !trimmed.is_empty() {
            let _ = state
                .db_writer
                .record_history(trimmed.to_string(), now_unix_ms(), false);
        }
    }
    Ok(())
}

// ===== 파일 관리 (6-3차) =====
fn main_hwnd(app: &AppHandle) -> isize {
    app.get_webview_window(super::LABEL)
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .unwrap_or(0)
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))?
}

#[tauri::command]
pub async fn pf_file_move(app: AppHandle, paths: Vec<String>, dest: String, copy: Option<bool>) -> Result<super::fileops::OpResult, String> {
    if paths.is_empty() {
        return Err("고른 파일이 없습니다.".to_string());
    }
    if !Path::new(&dest).is_dir() {
        return Err("옮길 폴더를 찾을 수 없습니다.".to_string());
    }
    let hwnd = main_hwnd(&app);
    let copy = copy.unwrap_or(false);
    blocking(move || super::fileops::move_or_copy(hwnd, &paths, &dest, copy)).await
}

#[tauri::command]
pub async fn pf_file_recycle(app: AppHandle, paths: Vec<String>) -> Result<super::fileops::OpResult, String> {
    if paths.is_empty() {
        return Err("고른 파일이 없습니다.".to_string());
    }
    let hwnd = main_hwnd(&app);
    blocking(move || super::fileops::recycle(hwnd, &paths)).await
}

#[tauri::command]
pub async fn pf_file_restore(app: AppHandle, paths: Vec<String>) -> Result<super::fileops::OpResult, String> {
    let hwnd = main_hwnd(&app);
    blocking(move || super::fileops::restore(hwnd, &paths)).await
}

#[tauri::command]
pub async fn pf_file_rename(app: AppHandle, path: String, new_name: String) -> Result<super::fileops::OpResult, String> {
    let name = super::fileops::valid_new_name(&new_name)?;
    if !Path::new(&path).exists() {
        return Err("파일을 찾을 수 없습니다.".to_string());
    }
    let hwnd = main_hwnd(&app);
    blocking(move || super::fileops::rename(hwnd, &path, &name)).await
}

/// 파일의 Windows 아이콘 (6-5차). 앞 8바이트 = 너비·높이(u32 LE), 뒤 = 미리 곱한 BGRA (위에서 아래로)
#[tauri::command]
pub async fn pf_file_icon(path: String, size: Option<i32>) -> Result<tauri::ipc::Response, String> {
    let size = size.unwrap_or(32).clamp(16, 256);
    blocking(move || {
        super::fileops::with_com_pub(|| {
            #[cfg(windows)]
            {
                let (w, h, px) = super::dragimage::icon_bgra(&path, size)?;
                let mut out = Vec::with_capacity(8 + px.len());
                out.extend_from_slice(&(w as u32).to_le_bytes());
                out.extend_from_slice(&(h as u32).to_le_bytes());
                out.extend_from_slice(&px);
                Ok(tauri::ipc::Response::new(out))
            }
            #[cfg(not(windows))]
            {
                let _ = (path, size);
                Err("지원하지 않는 운영체제입니다.".to_string())
            }
        })
    })
    .await
}

#[tauri::command]
pub fn pf_missing_paths(paths: Vec<String>) -> Vec<String> {
    super::fileops::missing_paths(&paths)
}

#[tauri::command]
pub async fn pf_read_clipboard_text() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(clipboard::read_text)
        .await
        .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))?
}

#[tauri::command]
pub async fn pf_start_drag(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    q: Option<String>,
) -> Result<bool, String> {
    let valid_paths = clipboard::validate_existing_paths(&paths)?;
    let drag_paths = valid_paths.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(clipboard::start_drag_on_main_thread(&drag_paths));
    })
    .map_err(|e| format!("메인 스레드 실행 실패: {e}"))?;

    let dropped = tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|_| "끌기 결과를 받지 못했습니다.".to_string())?
    })
    .await
    .map_err(|e| format!("작업 실행에 실패했습니다: {e}"))??;

    if dropped {
        record_file_action(
            &state.db_reader,
            &state.db_writer,
            &valid_paths,
            q.as_deref(),
            None,
            true,
            false,
        );
    }
    Ok(dropped)
}

// ───────────── 설정 · 색인 관리 · 데이터 관리 ─────────────

fn dir_used_bytes(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut sum = 0u64;
    for entry in rd.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                sum = sum.saturating_add(meta.len());
            }
        }
    }
    sum
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsStateResponse {
    pub settings: AppSettings,
    pub autorun: bool,
    pub hotkey_error: Option<String>,
    pub default_roots: Vec<SpecialFolder>,
    pub data_dir: String,
    pub data_used_bytes: u64,
    pub app_version: String,
    /// settings.excludes 와 같은 순서: 파일이면 true(「검색에서 제외」한 파일)
    pub exclude_files: Vec<bool>,
    /// 「찾을 파일 형식」 묶음과 지금 켜진 형식
    pub ext_groups: Vec<ExtGroupInfo>,
    pub exts_enabled: Vec<String>,
    pub index_archive_names: bool,
    /// 빠른 색인 서비스 상태 ("on" | "off" | "blocked" | "outdated")
    pub fast_index: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtGroupInfo {
    pub id: &'static str,
    pub label: &'static str,
    pub default_on: bool,
    pub exts: Vec<&'static str>,
}

fn build_settings_state(app: &AppHandle, state: &AppState) -> SettingsStateResponse {
    let cfg = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let ddir = paths::data_dir().unwrap_or_default();
    let used = dir_used_bytes(&ddir);
    let exclude_files = cfg.excludes.iter().map(|p| Path::new(p).is_file()).collect();
    let fi = finder_core::indexer::fastscan::current_state();
    let index_archive_names = cfg.index_archive_names;
    SettingsStateResponse {
        settings: cfg,
        autorun: autostart::is_autostart_enabled(app),
        hotkey_error: state.hotkey.last_error(),
        default_roots: paths::default_priority_folders_info(),
        data_dir: paths::normalize_path_str(&ddir),
        data_used_bytes: used,
        app_version: app.package_info().version.to_string(),
        exclude_files,
        ext_groups: paths::EXTRA_GROUPS
            .iter()
            .map(|g| ExtGroupInfo { id: g.id, label: g.label, default_on: g.default_on, exts: g.exts.to_vec() })
            .collect(),
        exts_enabled: paths::extra_exts().into_iter().map(String::from).collect(),
        index_archive_names,
        fast_index: fi.as_str().to_string(),
    }
}

/// 확장자별 파일 수 (「자세히」에 있는 형식만·개수 보이기)
#[tauri::command]
pub async fn pf_ext_counts(state: State<'_, AppState>) -> Result<std::collections::HashMap<String, i64>, String> {
    Ok(state.db_reader.ext_counts()?.into_iter().collect())
}

/// 「찾을 파일 형식」 켜고 끄기. 끈 형식은 목록에서 바로 빼고, 켠 형식은 다시 훑어서 넣는다.
#[tauri::command]
pub fn pf_set_exts(
    app: AppHandle,
    state: State<'_, AppState>,
    exts: Vec<String>,
    enabled: bool,
) -> Result<SettingsStateResponse, String> {
    let exts: Vec<String> = exts
        .into_iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| paths::is_extra_ext(e))
        .collect();
    if exts.is_empty() {
        return Ok(build_settings_state(&app, &state));
    }
    let before = paths::extra_exts();
    let cfg_snapshot = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        for e in &exts {
            let default_on = paths::EXTRA_GROUPS
                .iter()
                .any(|g| g.default_on && g.exts.contains(&e.as_str()));
            cfg.exts_on.retain(|x| x != e);
            cfg.exts_off.retain(|x| x != e);
            if enabled != default_on {
                if enabled {
                    cfg.exts_on.push(e.clone());
                } else {
                    cfg.exts_off.push(e.clone());
                }
            }
        }
        settings::save_settings(&cfg)?;
        paths::set_extra_exts(&cfg.exts_on, &cfg.exts_off);
        cfg.clone()
    };
    let changed: Vec<String> = exts
        .into_iter()
        .filter(|e| before.contains(&e.as_str()) != enabled)
        .collect();
    if !changed.is_empty() {
        if enabled {
            // 여러 개를 잇달아 켜도 한 번만 훑도록 조금 기다렸다 시작한다
            let _ = state.db_writer.clear_usn_state();
            state.runtime.stop_scan();
            state.runtime.start_scan_only(&cfg_snapshot, 3);
        } else {
            let _ = state.db_writer.delete_by_exts(changed);
            state.runtime.sync_status_counts();
        }
    }
    Ok(build_settings_state(&app, &state))
}

/// 「압축 파일 속 이름도 찾기」 켜고 끄기
#[tauri::command]
pub fn pf_set_index_archive_names(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SettingsStateResponse, String> {
    let cfg_snapshot = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.index_archive_names = enabled;
        settings::save_settings(&cfg)?;
        paths::set_index_archive_names(enabled);
        cfg.clone()
    };
    if enabled {
        let _ = state.db_writer.requeue_listable_archives();
        if state.status.snapshot().stage == "done" {
            state.runtime.stop_scan();
            state.runtime.start_scan_only(&cfg_snapshot, 1);
        }
    } else {
        let _ = state.db_writer.clear_archive_entries();
    }
    Ok(build_settings_state(&app, &state))
}

#[cfg(windows)]
pub(crate) fn runas_install_index_svc(svc_exe: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::WaitForSingleObject;
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };

    let exe_w: Vec<u16> = svc_exe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dir_w: Vec<u16> = svc_exe
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut sei = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(exe_w.as_ptr()),
        lpParameters: w!("--install"),
        lpDirectory: PCWSTR(dir_w.as_ptr()),
        nShow: 0, // SW_HIDE
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut sei) }
        .map_err(|_| "관리자 권한 확인이 취소되었거나 실행하지 못했습니다.".to_string())?;
    if !sei.hProcess.is_invalid() {
        unsafe {
            let _ = WaitForSingleObject(sei.hProcess, 30_000);
            let _ = CloseHandle(sei.hProcess);
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn runas_install_index_svc(_svc_exe: &Path) -> Result<(), String> {
    Err("Windows에서만 지원됩니다.".to_string())
}

#[tauri::command]
pub async fn pf_enable_fast_index(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SettingsStateResponse, String> {
    let exe = std::env::current_exe().map_err(|e| format!("실행 파일 확인 실패: {e}"))?;
    let svc_exe = exe.with_file_name("PalgongIndexSvc.exe");
    if !svc_exe.is_file() {
        return Err("빠른 색인 서비스 파일(PalgongIndexSvc.exe)을 찾을 수 없습니다.".to_string());
    }

    let _ = blocking(move || {
        let _ = runas_install_index_svc(&svc_exe);
        Ok(())
    })
    .await;

    let fast_st = blocking(move || Ok(finder_core::indexer::fastscan::probe_service())).await?;
    if fast_st == finder_core::indexer::fastscan::FastIndexState::On {
        let cfg_snap = state
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if state.status.snapshot().stage == "done" {
            state.runtime.stop_scan();
            state.runtime.start_scan_only(&cfg_snap, 0);
        }
    }
    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub async fn pf_retry_fast_index(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SettingsStateResponse, String> {
    let fast_st = blocking(move || Ok(finder_core::indexer::fastscan::probe_service())).await?;
    if fast_st == finder_core::indexer::fastscan::FastIndexState::On
        && state.status.snapshot().stage == "done"
    {
        let cfg_snap = state
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        state.runtime.stop_scan();
        state.runtime.start_scan_only(&cfg_snap, 0);
    }
    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_get_settings_state(app: AppHandle, state: State<'_, AppState>) -> SettingsStateResponse {
    build_settings_state(&app, &state)
}

#[tauri::command]
pub fn pf_set_theme(
    app: AppHandle,
    state: State<'_, AppState>,
    theme: String,
) -> Result<SettingsStateResponse, String> {
    if !matches!(theme.as_str(), "light" | "dark" | "system") {
        return Err("지원하지 않는 테마 값입니다.".to_string());
    }
    {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.theme = theme;
        settings::save_settings(&cfg)?;
    }
    Ok(build_settings_state(&app, &state))
}

/// 6-9차: 맨 위에 고정한 파일·폴더 (빈 검색 첫 화면용)
#[tauri::command]
pub async fn pf_pinned_items(state: State<'_, AppState>) -> Result<SearchResponse, String> {
    let paths = state.settings.lock().unwrap_or_else(|e| e.into_inner()).pinned.clone();
    if paths.is_empty() {
        return state.db_reader.with_conn(|conn| query::pinned_items(conn, &[]));
    }
    state.db_reader.with_conn(|conn| query::pinned_items(conn, &paths))
}

/// 즐겨찾기: 직접 고정한 것(정한 순서) + 최근 30일에 3번 이상 연 문서(많이 연 순, 5개까지)
#[derive(serde::Serialize)]
pub struct FavoritesResponse {
    pinned: SearchResponse,
    auto: SearchResponse,
}

const FAV_AUTO_DAYS: i64 = 30;
const FAV_AUTO_MIN: i64 = 3;
const FAV_AUTO_MAX: usize = 5;

#[tauri::command]
pub async fn pf_favorites(state: State<'_, AppState>) -> Result<FavoritesResponse, String> {
    let (pins, hidden) = {
        let cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (cfg.pinned.clone(), cfg.fav_hidden.clone())
    };
    let since = now_unix_ms() - FAV_AUTO_DAYS * 86_400_000;
    let listed = |p: &String, list: &[String]| list.iter().any(|x| x.eq_ignore_ascii_case(p));
    let auto_paths: Vec<String> = state
        .db_reader
        .frequent_opened(since, FAV_AUTO_MIN, 40)
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !listed(p, &pins) && !listed(p, &hidden))
        .collect();
    let pinned = state.db_reader.with_conn(|conn| query::pinned_items(conn, &pins))?;
    let mut auto = state.db_reader.with_conn(|conn| query::pinned_items(conn, &auto_paths))?;
    // 색인에서 빠진 문서는 건너뛰고 5개까지
    auto.items.truncate(FAV_AUTO_MAX);
    auto.total = auto.items.len();
    Ok(FavoritesResponse { pinned, auto })
}

/// 편집에서 정한 고정 순서(자동 항목을 옮기면 그 자리에 고정으로 들어온다)
#[tauri::command]
pub fn pf_set_pin_order(state: State<'_, AppState>, paths: Vec<String>) -> Result<Vec<String>, String> {
    let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    let mut next: Vec<String> = Vec::new();
    for p in paths {
        if !next.iter().any(|x| x.eq_ignore_ascii_case(&p)) {
            next.push(p);
        }
    }
    next.truncate(30);
    cfg.fav_hidden.retain(|h| !next.iter().any(|x| x.eq_ignore_ascii_case(h)));
    cfg.pinned = next;
    settings::save_settings(&cfg)?;
    Ok(cfg.pinned.clone())
}

/// 즐겨찾기에서 뺀 것은 자주 열어도 자동으로 다시 올라오지 않게 기억한다
fn hide_favorite(cfg: &mut settings::AppSettings, path: &str) {
    cfg.pinned.retain(|x| !x.eq_ignore_ascii_case(path));
    if !cfg.fav_hidden.iter().any(|x| x.eq_ignore_ascii_case(path)) {
        cfg.fav_hidden.push(path.to_string());
        if cfg.fav_hidden.len() > 300 {
            let cut = cfg.fav_hidden.len() - 300;
            cfg.fav_hidden.drain(..cut);
        }
    }
}

/// 즐겨찾기에서 빼기 (고정한 것이든 자동으로 올라온 것이든)
#[tauri::command]
pub fn pf_remove_favorite(state: State<'_, AppState>, path: String) -> Result<Vec<String>, String> {
    let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    hide_favorite(&mut cfg, &path);
    settings::save_settings(&cfg)?;
    Ok(cfg.pinned.clone())
}

/// 고정하기·풀기. 고친 뒤 고정 목록을 돌려줌
#[tauri::command]
pub fn pf_set_pinned(state: State<'_, AppState>, paths: Vec<String>, on: bool) -> Result<Vec<String>, String> {
    let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
    for p in paths {
        if !on {
            hide_favorite(&mut cfg, &p);
            continue;
        }
        let same = |x: &String| x.eq_ignore_ascii_case(&p);
        cfg.pinned.retain(|x| !same(x));
        cfg.fav_hidden.retain(|x| !same(x));
        cfg.pinned.push(p);
    }
    const MAX_PINS: usize = 30;
    if cfg.pinned.len() > MAX_PINS {
        let cut = cfg.pinned.len() - MAX_PINS;
        cfg.pinned.drain(..cut);
    }
    settings::save_settings(&cfg)?;
    Ok(cfg.pinned.clone())
}

#[tauri::command]
pub fn pf_set_hide_recent(
    app: AppHandle,
    state: State<'_, AppState>,
    hide_recent: bool,
) -> Result<SettingsStateResponse, String> {
    {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.hide_recent = hide_recent;
        settings::save_settings(&cfg)?;
    }
    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_set_close_to_tray(
    app: AppHandle,
    state: State<'_, AppState>,
    ctrl: State<'_, WindowController>,
    close_to_tray: bool,
) -> Result<SettingsStateResponse, String> {
    {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.close_to_tray = close_to_tray;
        settings::save_settings(&cfg)?;
    }
    ctrl.set_close_to_tray(close_to_tray);
    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_set_autorun(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SettingsStateResponse, String> {
    autostart::set_autostart(&app, enabled)?;
    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_set_hotkey(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
    keys: String,
) -> Result<SettingsStateResponse, String> {
    let trimmed = keys.trim().to_string();
    if trimmed.is_empty() {
        return Err("단축키가 비어 있습니다.".to_string());
    }
    let (old_enabled, old_keys) = {
        let cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (cfg.hotkey.enabled, cfg.hotkey.keys.clone())
    };
    let err = state.hotkey.update(enabled, trimmed.clone());
    // 6-4차: 다른 프로그램이 쓰는 키면 저장하지 않고 원래 키로 되돌린다
    if enabled && err.is_some() && trimmed != old_keys {
        state.hotkey.update(old_enabled, old_keys.clone());
        return Err(format!(
            "{trimmed}는 다른 프로그램이 쓰고 있어서 원래 키({old_keys})로 되돌렸습니다. 다른 키를 골라 주세요."
        ));
    }
    {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.hotkey.enabled = enabled;
        cfg.hotkey.keys = trimmed;
        settings::save_settings(&cfg)?;
    }
    Ok(build_settings_state(&app, &state))
}

/// 설정 창에서 새 단축키를 누르는 동안 지금 단축키를 잠시 끈다 (안 끄면 창이 숨어 버림)
#[tauri::command]
pub fn pf_hotkey_pause(state: State<'_, AppState>, paused: bool) {
    let (enabled, keys) = {
        let cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (cfg.hotkey.enabled, cfg.hotkey.keys.clone())
    };
    state.hotkey.update(enabled && !paused, keys);
}

#[tauri::command]
pub async fn pf_pick_folder(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let mut dlg = rfd::AsyncFileDialog::new()
        .set_title(title.as_deref().unwrap_or("폴더 선택"));
    if let Some(win) = app.get_webview_window(super::LABEL) {
        dlg = dlg.set_parent(&win);
    }
    Ok(dlg
        .pick_folder()
        .await
        .map(|h| paths::normalize_path_str(h.path())))
}

#[tauri::command]
pub fn pf_add_extra_root(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<SettingsStateResponse, String> {
    let norm = paths::normalize_path_str(Path::new(path.trim()));
    let target = PathBuf::from(&norm);
    if !target.is_dir() {
        return Err("존재하지 않는 폴더입니다.".to_string());
    }
    let norm_cmp = paths::normalize_for_compare(&target);
    let defaults: Vec<String> = paths::default_priority_folders_info()
        .into_iter()
        .map(|f| paths::normalize_for_compare(Path::new(&f.path)))
        .collect();

    let cfg_snapshot = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        let already = defaults.iter().any(|d| d == &norm_cmp)
            || cfg
                .extra_roots
                .iter()
                .any(|r| paths::normalize_for_compare(Path::new(r)) == norm_cmp);
        if !already {
            cfg.extra_roots.push(norm.clone());
            settings::save_settings(&cfg)?;
        }
        cfg.clone()
    };

    state.runtime.restart_watcher(&cfg_snapshot);
    let rt = state.runtime.clone();
    let excludes = IndexerRuntime::excludes_paths(&cfg_snapshot);
    std::thread::Builder::new()
        .name("add-root-scan".to_string())
        .spawn(move || {
            scan_and_index_single_root(
                &target,
                0,
                &excludes,
                &rt.db_writer,
                &rt.db_reader,
                &rt.status,
                &rt.worker_exe,
                Some(&rt.queue_slot),
            );
        })
        .ok();

    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_remove_extra_root(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<SettingsStateResponse, String> {
    let target_cmp = paths::normalize_for_compare(Path::new(path.trim()));
    let cfg_snapshot = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.extra_roots
            .retain(|r| paths::normalize_for_compare(Path::new(r)) != target_cmp);
        settings::save_settings(&cfg)?;
        cfg.clone()
    };

    state.runtime.restart_watcher(&cfg_snapshot);

    if !cfg_snapshot.full_drives {
        let target_path = Path::new(&path);
        let remaining_priority: Vec<PathBuf> = paths::default_priority_folders_info()
            .into_iter()
            .map(|f| PathBuf::from(f.path))
            .chain(cfg_snapshot.extra_roots.iter().map(PathBuf::from))
            .collect();
        let still_covered = remaining_priority
            .iter()
            .any(|rp| paths::is_path_under(target_path, rp));
        if !still_covered {
            let _ = state
                .db_writer
                .delete_under_path(paths::normalize_path_str(target_path));
            let _ = state.db_writer.prune_orphan_docs();
            state.runtime.sync_status_counts();
        }
    }

    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_set_full_drives(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SettingsStateResponse, String> {
    let cfg_snapshot = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        cfg.full_drives = enabled;
        settings::save_settings(&cfg)?;
        cfg.clone()
    };

    state.runtime.restart_watcher(&cfg_snapshot);

    if !enabled {
        state.runtime.stop_scan();
        let keep_roots: Vec<String> = paths::default_priority_folders_info()
            .into_iter()
            .map(|f| f.path)
            .chain(cfg_snapshot.extra_roots.iter().cloned())
            .collect();
        let _ = state.db_writer.delete_outside_roots(keep_roots);
        state.runtime.sync_status_counts();
    } else {
        let _ = state.db_writer.clear_usn_state();
        state.runtime.stop_scan();
        state.runtime.start_scan_only(&cfg_snapshot, 0);
    }

    Ok(build_settings_state(&app, &state))
}

#[tauri::command]
pub fn pf_set_excludes(
    app: AppHandle,
    state: State<'_, AppState>,
    excludes: Vec<String>,
) -> Result<SettingsStateResponse, String> {
    let mut cleaned = Vec::new();
    let mut seen = HashSet::new();
    for raw in excludes {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let norm = paths::normalize_path_str(Path::new(trimmed));
        let key = paths::normalize_for_compare(Path::new(&norm));
        if seen.insert(key) {
            cleaned.push(norm);
        }
    }

    let (old_excludes, cfg_snapshot) = {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        let old = cfg.excludes.clone();
        cfg.excludes = cleaned.clone();
        settings::save_settings(&cfg)?;
        (old, cfg.clone())
    };

    let old_set: HashSet<String> = old_excludes
        .iter()
        .map(|s| paths::normalize_for_compare(Path::new(s)))
        .collect();
    let new_set: HashSet<String> = cleaned
        .iter()
        .map(|s| paths::normalize_for_compare(Path::new(s)))
        .collect();

    let added: Vec<String> = cleaned
        .iter()
        .filter(|s| !old_set.contains(&paths::normalize_for_compare(Path::new(s))))
        .cloned()
        .collect();
    let removed: Vec<String> = old_excludes
        .iter()
        .filter(|s| !new_set.contains(&paths::normalize_for_compare(Path::new(s))))
        .cloned()
        .collect();

    state.runtime.restart_watcher(&cfg_snapshot);

    if !added.is_empty() {
        for p in &added {
            let _ = state.db_writer.delete_under_path(p.clone());
        }
        let _ = state.db_writer.prune_orphan_docs();
        state.runtime.sync_status_counts();
    }

    if !removed.is_empty() {
        let plan =
            paths::scan_plan_with_settings(&cfg_snapshot.extra_roots, cfg_snapshot.full_drives);
        let all_excludes = IndexerRuntime::excludes_paths(&cfg_snapshot);
        let rt = state.runtime.clone();
        std::thread::Builder::new()
            .name("unexclude-scan".to_string())
            .spawn(move || {
                for raw in removed {
                    let rp = PathBuf::from(&raw);
                    let is_file = rp.is_file();
                    if !rp.is_dir() && !is_file {
                        continue;
                    }
                    let in_priority = plan
                        .priority_roots
                        .iter()
                        .any(|pr| paths::is_path_under(&rp, pr));
                    let in_drives = plan
                        .drive_roots
                        .iter()
                        .any(|dr| paths::is_path_under(&rp, dr));
                    if !in_priority && !in_drives {
                        continue;
                    }
                    let prio = if in_priority { 0 } else { 1 };
                    // 「검색에서 제외」했던 파일 하나: 그 파일만 다시 넣는다
                    if is_file {
                        index_single_file(
                            &rp,
                            prio,
                            &rt.db_writer,
                            &rt.db_reader,
                            &rt.status,
                            &rt.worker_exe,
                            Some(&rt.queue_slot),
                        );
                        continue;
                    }
                    scan_and_index_single_root(
                        &rp,
                        prio,
                        &all_excludes,
                        &rt.db_writer,
                        &rt.db_reader,
                        &rt.status,
                        &rt.worker_exe,
                        Some(&rt.queue_slot),
                    );
                }
            })
            .ok();
    }

    Ok(build_settings_state(&app, &state))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDetailsResponse {
    pub stats: IndexStatsSummary,
    pub ocr_available: bool,
    pub unreadable: Vec<UnreadableGroup>,
}

#[tauri::command]
pub fn pf_get_index_details(state: State<'_, AppState>) -> Result<IndexDetailsResponse, String> {
    let stats = state.db_reader.index_stats()?;
    let unreadable = state.db_reader.unreadable_summary()?;
    Ok(IndexDetailsResponse {
        stats,
        ocr_available: ocr::is_korean_ocr_available(),
        unreadable,
    })
}

#[tauri::command]
pub fn pf_get_unreadable_files(
    state: State<'_, AppState>,
    reason: String,
    limit: Option<usize>,
) -> Result<Vec<UnreadableFileItem>, String> {
    state
        .db_reader
        .unreadable_files(&reason, limit.unwrap_or(200))
}

#[tauri::command]
pub async fn pf_rebuild_index(state: State<'_, AppState>) -> Result<(), String> {
    let rt = state.runtime.clone();
    let cfg = state
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let cache = state.preview_cache.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        rt.stop_all();
        rt.db_writer.clear_index_keep_history()?;
        cache.clear();
        rt.status.update(
            IndexStatus {
                ocr_available: ocr::is_korean_ocr_available(),
                slow_paused_by_battery: ocr::is_battery_power(),
                memory_limit: rt.status.memory_limit(),
                paused: rt.status.is_paused(),
                ..IndexStatus::default()
            },
            true,
        );
        rt.start_initial(&cfg, 0);
        Ok(())
    })
    .await
    .map_err(|e| format!("색인 다시 만들기 실패: {e}"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataMoveCheckResponse {
    pub ok: bool,
    pub target_dir: String,
    pub required_gb_text: String,
    pub error: Option<String>,
}

#[cfg(windows)]
fn available_disk_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let mut check = path;
    while !check.exists() {
        check = check.parent()?;
    }
    let wide: Vec<u16> = check
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut free_bytes_avail = 0u64;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free_bytes_avail),
            None,
            None,
        )
    };
    if ok.is_ok() {
        Some(free_bytes_avail)
    } else {
        None
    }
}

#[cfg(not(windows))]
fn available_disk_bytes(_path: &Path) -> Option<u64> {
    None
}

#[tauri::command]
pub fn pf_check_data_move_target(target_parent: String) -> Result<DataMoveCheckResponse, String> {
    let parent = PathBuf::from(paths::normalize_path_str(Path::new(target_parent.trim())));
    if !parent.is_dir() {
        return Err("선택한 폴더를 찾을 수 없습니다.".to_string());
    }
    let target_dir = parent.join("PalgongFinder");
    let target_str = paths::normalize_path_str(&target_dir);
    let current_dir = paths::data_dir()?;
    if paths::normalize_for_compare(&target_dir) == paths::normalize_for_compare(&current_dir) {
        return Ok(DataMoveCheckResponse {
            ok: false,
            target_dir: target_str,
            required_gb_text: String::new(),
            error: Some("현재 저장 위치와 같습니다.".to_string()),
        });
    }

    let used = dir_used_bytes(&current_dir);
    let required = ((used as f64) * 1.1).ceil() as u64;
    if let Some(free) = available_disk_bytes(&parent) {
        if free < required {
            let gb = (required as f64) / 1_073_741_824.0;
            let gb_text = if gb >= 10.0 {
                format!("{:.0}", gb)
            } else {
                format!("{:.1}", gb.max(0.1))
            };
            return Ok(DataMoveCheckResponse {
                ok: false,
                target_dir: target_str,
                required_gb_text: gb_text,
                error: None,
            });
        }
    }

    Ok(DataMoveCheckResponse {
        ok: true,
        target_dir: target_str,
        required_gb_text: String::new(),
        error: None,
    })
}

#[tauri::command]
pub async fn pf_move_data_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    ctrl: State<'_, WindowController>,
    target_dir: String,
) -> Result<(), String> {
    let new_dir = PathBuf::from(paths::normalize_path_str(Path::new(target_dir.trim())));
    let old_dir = paths::data_dir()?;
    if paths::normalize_for_compare(&new_dir) == paths::normalize_for_compare(&old_dir) {
        return Err("현재 저장 위치와 같습니다.".to_string());
    }

    std::fs::create_dir_all(&new_dir)
        .map_err(|e| format!("대상 폴더를 만들지 못했습니다: {e}"))?;

    // 창 위치 저장 후 색인·감시 중단 및 DB 닫기
    ctrl.flush_bounds();
    let rt = state.runtime.clone();
    let db_writer = state.db_writer.clone();
    let db_reader = &state.db_reader;

    rt.stop_all();
    let _ = db_writer.checkpoint();
    db_writer.shutdown_sync();
    rt.db_reader.close_conn();
    db_reader.close_conn();
    finder_core::search::query::stop_browse_cache();

    // 파일 복사 및 크기 검증
    for fname in ["index.db", "index.db-wal", "index.db-shm", "settings.json", "window.json"] {
        let src = old_dir.join(fname);
        if !src.is_file() {
            continue;
        }
        let src_len = std::fs::metadata(&src)
            .map_err(|e| format!("{fname} 크기 확인 실패: {e}"))?
            .len();
        if src_len == 0 && (fname.ends_with("-wal") || fname.ends_with("-shm")) {
            continue;
        }
        let dst = new_dir.join(fname);
        std::fs::copy(&src, &dst)
            .map_err(|e| format!("{fname} 복사 실패: {e}"))?;
        let dst_len = std::fs::metadata(&dst)
            .map_err(|e| format!("{fname} 복사 검증 실패: {e}"))?
            .len();
        if src_len != dst_len {
            return Err(format!("{fname} 복사 크기가 일치하지 않습니다."));
        }
    }

    // 새 위치에서 정상 켜진 뒤 예전 파일을 정리하기 위한 표식
    let marker = new_dir.join(".cleanup_old");
    let _ = std::fs::write(&marker, paths::normalize_path_str(&old_dir));

    settings::write_location_json(&new_dir)?;

    state.hotkey.stop();
    ctrl.allow_close.store(true, std::sync::atomic::Ordering::SeqCst);
    super::restart_suite(&app)?;
    Ok(())
}

#[tauri::command]
pub async fn pf_reset_all_data(
    app: AppHandle,
    state: State<'_, AppState>,
    ctrl: State<'_, WindowController>,
) -> Result<(), String> {
    let data_dir = paths::data_dir()?;
    let base_dir = paths::base_data_dir()?;

    state.runtime.stop_all();
    state.db_writer.shutdown_sync();
    state.runtime.db_reader.close_conn();
    state.db_reader.close_conn();
    finder_core::search::query::stop_browse_cache();

    for fname in [
        "index.db",
        "index.db-wal",
        "index.db-shm",
        "settings.json",
        "window.json",
        ".cleanup_old",
    ] {
        let p = data_dir.join(fname);
        if p.exists() {
            let _ = std::fs::remove_file(&p);
        }
    }
    if paths::normalize_for_compare(&data_dir) != paths::normalize_for_compare(&base_dir) {
        let _ = std::fs::remove_dir(&data_dir);
    }

    let _ = settings::remove_location_json();

    state.hotkey.stop();
    ctrl.allow_close.store(true, std::sync::atomic::Ordering::SeqCst);
    super::restart_suite(&app)?;
    Ok(())
}

#[tauri::command]
pub async fn pf_open_data_dir() -> Result<(), String> {
    let dir = paths::data_dir()?;
    let s = paths::normalize_path_str(&dir);
    tauri::async_runtime::spawn_blocking(move || open::open_path(&s))
        .await
        .map_err(|e| format!("폴더 열기 실패: {e}"))?
}

fn rewrite_settings_vec(list: &mut Vec<String>, old_prefix: &str, new_prefix: &str) -> bool {
    let mut changed = false;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for item in list.drain(..) {
        let next = match paths::replace_path_prefix(&item, old_prefix, new_prefix) {
            Some(replaced) => {
                changed = true;
                replaced
            }
            None => item,
        };
        let key = next.to_lowercase();
        if seen.insert(key) {
            out.push(next);
        }
    }
    *list = out;
    changed
}

#[tauri::command]
pub async fn pf_preview_path_rewrite(
    state: State<'_, AppState>,
    old_prefix: String,
    new_prefix: String,
) -> Result<finder_core::db::RewritePathPreview, String> {
    let reader = state.db_reader.open_sibling()?;
    blocking(move || reader.preview_rewrite_path_prefix(&old_prefix, &new_prefix)).await
}

#[tauri::command]
pub async fn pf_rewrite_path_prefix(
    state: State<'_, AppState>,
    old_prefix: String,
    new_prefix: String,
) -> Result<usize, String> {
    let old_norm = paths::normalize_path_str(Path::new(&old_prefix));
    let new_norm = paths::normalize_path_str(Path::new(&new_prefix));
    if old_norm.is_empty() || new_norm.is_empty() {
        return Err("이전 경로와 새 경로를 모두 고르세요.".to_string());
    }
    if old_norm.to_lowercase() == new_norm.to_lowercase() {
        return Err("이전 경로와 새 경로가 같습니다.".to_string());
    }
    if !Path::new(&new_norm).is_dir() {
        return Err("새 경로 폴더가 실제로 존재하지 않습니다.".to_string());
    }

    let writer = state.db_writer.clone();
    let old_for_db = old_norm.clone();
    let new_for_db = new_norm.clone();
    let moved = blocking(move || writer.rewrite_path_prefix(old_for_db, new_for_db)).await?;

    {
        let mut cfg = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        let mut changed = false;
        changed |= rewrite_settings_vec(&mut cfg.extra_roots, &old_norm, &new_norm);
        changed |= rewrite_settings_vec(&mut cfg.excludes, &old_norm, &new_norm);
        changed |= rewrite_settings_vec(&mut cfg.pinned, &old_norm, &new_norm);
        changed |= rewrite_settings_vec(&mut cfg.fav_hidden, &old_norm, &new_norm);
        if changed {
            let _ = settings::save_settings(&cfg);
        }
    }
    if let Ok(mut cache) = LAYOUT_CACHE.lock() {
        cache.clear();
    }
    state.runtime.sync_status_counts();
    Ok(moved)
}

/// 오른쪽 클릭 「팔공PDF로 합치기」: 팔공PDF 창의 PDF 합치기 도구에 넘긴다(탐색기 메뉴와 같은 길)
#[tauri::command]
pub fn pf_merge_in_suite(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    if !super::pdf_enabled(&app) {
        return Err("팔공PDF를 설치하지 않아 합칠 수 없어요.".to_string());
    }
    let files: Vec<String> = paths
        .into_iter()
        .filter(|p| p.to_ascii_lowercase().ends_with(".pdf") && Path::new(p).is_file())
        .collect();
    if files.len() < 2 {
        return Err("합칠 PDF를 2개 이상 고르세요.".to_string());
    }
    let suite = app.state::<Arc<crate::state::AppState>>().inner().clone();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        crate::boot::reveal(&handle);
        crate::verbs::queue_verb(&handle, &suite, crate::verbs::VerbBatchInput { verb: "merge".to_string(), files });
    })
    .map_err(|e| e.to_string())
}

/// 오른쪽 클릭 「PDF로 바꾸기」: 한글 파일 옆에 같은 이름의 PDF를 만든다(한글 프로그램 필요)
#[tauri::command]
pub async fn pf_hwp_to_pdf(app: AppHandle, paths: Vec<String>) -> Result<serde_json::Value, String> {
    let files: Vec<String> = paths
        .into_iter()
        .filter(|p| crate::hwp::is_hwp_path(p) && Path::new(p).is_file())
        .collect();
    if files.is_empty() {
        return Err("바꿀 한글 파일이 없어요.".to_string());
    }
    let suite = app.state::<Arc<crate::state::AppState>>().inner().clone();
    crate::files::select_files(&suite, files.iter().map(String::as_str));
    let (message, failed) = crate::verbs::convert_files(&app, &suite, &files).await;
    Ok(serde_json::json!({ "message": message, "failed": failed }))
}

#[tauri::command]
pub fn telemetry_finder_stats(app: AppHandle) -> serde_json::Value {
    let Some(state) = app.try_state::<AppState>() else {
        return serde_json::json!({ "enabled": false });
    };
    let metrics = finder_core::indexer::status::metrics::take_all();
    let snapshot = state.db_reader.telemetry_snapshot().ok();
    let fast_index = finder_core::indexer::fastscan::current_state().as_str();
    serde_json::json!({
        "enabled": true,
        "fastIndex": fast_index,
        "metrics": metrics,
        "snapshot": snapshot,
    })
}
