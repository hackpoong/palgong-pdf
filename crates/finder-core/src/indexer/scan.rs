use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use crate::db::{set_background_thread_mode, DbReader, DbWriter, ScannedFile, ScannedFolder};
use crate::indexer::queue::{
    index_pending_items, run_battery_monitor, run_content_queue_with_slot, run_large_queue,
    run_ocr_queue, NormalQueueSlot, SlowCoord,
};
use crate::indexer::status::{IndexStatus, StatusTracker};
use crate::{ocr, paths};

const SCAN_THREADS: usize = 4;
const BATCH_SIZE: usize = 1000;

struct FolderQueue {
    state: Mutex<QueueState>,
    cv: Condvar,
}

struct QueueState {
    dirs: VecDeque<(PathBuf, i64)>,
    active: usize,
}

impl FolderQueue {
    fn new(initial: Vec<(PathBuf, i64)>) -> Self {
        Self {
            state: Mutex::new(QueueState {
                dirs: VecDeque::from(initial),
                active: 0,
            }),
            cv: Condvar::new(),
        }
    }

    fn pop(&self) -> Option<(PathBuf, i64)> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(item) = guard.dirs.pop_front() {
                guard.active += 1;
                return Some(item);
            }
            if guard.active == 0 {
                self.cv.notify_all();
                return None;
            }
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn push_many(&self, items: Vec<(PathBuf, i64)>) {
        if items.is_empty() {
            return;
        }
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for item in items {
            guard.dirs.push_back(item);
        }
        self.cv.notify_all();
    }

    fn finish_one(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active = guard.active.saturating_sub(1);
        if guard.dirs.is_empty() && guard.active == 0 {
            self.cv.notify_all();
        }
    }
}

#[cfg(windows)]
struct FindHandle(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for FindHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Storage::FileSystem::FindClose(self.0);
        }
    }
}

#[cfg(windows)]
fn filetime_to_unix_ms(ft: windows::Win32::Foundation::FILETIME) -> i64 {
    const MS_TO_UNIX_EPOCH: u64 = 11_644_473_600_000;
    let ticks = ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
    (ticks / 10_000).saturating_sub(MS_TO_UNIX_EPOCH) as i64
}

fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_under_any_exclude(path: &Path, excludes: &[PathBuf]) -> bool {
    excludes.iter().any(|ex| paths::is_path_under(path, ex))
}

/// 이 폴더 바로 안에 있는, 사용자가 「검색에서 제외」한 파일 이름(소문자).
/// 폴더마다 한 번만 견주고 파일마다는 이름만 본다(제외가 없으면 비용 없음).
fn excluded_names_in(dir: &Path, excludes: &[PathBuf]) -> Vec<String> {
    if excludes.is_empty() {
        return Vec::new();
    }
    let d = paths::normalize_for_compare(dir);
    excludes
        .iter()
        .filter_map(|ex| {
            let parent = ex.parent()?;
            if paths::normalize_for_compare(parent) == d {
                ex.file_name().map(|n| n.to_string_lossy().to_lowercase())
            } else {
                None
            }
        })
        .collect()
}

#[cfg(windows)]
fn read_dir_entries(
    dir: &Path,
    root_priority: i64,
    skip_dirs: &HashSet<String>,
    non_empty_skip_dirs: &HashSet<String>,
    excludes: &[PathBuf],
    out_files: &mut Vec<ScannedFile>,
    out_folders: &mut Vec<ScannedFolder>,
    out_subdirs: &mut Vec<(PathBuf, i64)>,
) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_ATTRIBUTE_SYSTEM, FIND_FIRST_EX_LARGE_FETCH, WIN32_FIND_DATAW,
    };

    const BASE_SKIP_ATTRS: u32 = FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0;

    let dir_str = paths::normalize_path_str(dir);
    let pattern = if dir_str.ends_with('\\') {
        format!(r"\\?\{dir_str}*")
    } else if dir_str.len() >= 2 && dir_str.as_bytes()[1] == b':' {
        format!(r"\\?\{dir_str}\*")
    } else {
        format!(r"{dir_str}\*")
    };

    let wide: Vec<u16> = std::ffi::OsStr::new(&pattern)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut data = WIN32_FIND_DATAW::default();
    let handle = unsafe {
        match FindFirstFileExW(
            PCWSTR(wide.as_ptr()),
            FindExInfoBasic,
            &mut data as *mut WIN32_FIND_DATAW as *mut core::ffi::c_void,
            FindExSearchNameMatch,
            None,
            FIND_FIRST_EX_LARGE_FETCH,
        ) {
            Ok(h) => FindHandle(h),
            Err(_) => return false,
        }
    };

    let files_before = out_files.len();
    let mut has_skipped_target = false;
    let mut candidate_subdirs: Vec<(String, PathBuf, i64)> = Vec::new();
    let mut has_cargo_toml = false;
    let mut has_csproj = false;
    let skip_names = excluded_names_in(dir, excludes);
    let skipped = |name: &str| !skip_names.is_empty() && skip_names.contains(&name.to_lowercase());

    loop {
        let nul_pos = data
            .cFileName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(data.cFileName.len());
        let name = String::from_utf16_lossy(&data.cFileName[..nul_pos]);

        if name != "." && name != ".." {
            let attrs = data.dwFileAttributes;
            if (attrs & BASE_SKIP_ATTRS) == 0 {
                let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
                let full_path_str = if dir_str.ends_with('\\') {
                    format!("{dir_str}{name}")
                } else {
                    format!("{dir_str}\\{name}")
                };
                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) == 0
                    || paths::is_allowed_reparse_entry(Path::new(&full_path_str), data.dwReserved0)
                {
                    let mtime = filetime_to_unix_ms(data.ftLastWriteTime);

                    if is_dir {
                        candidate_subdirs.push((name, PathBuf::from(full_path_str), mtime));
                    } else {
                        if name.eq_ignore_ascii_case("cargo.toml") {
                            has_cargo_toml = true;
                        } else if name.len() >= 7
                            && name.as_bytes()[name.len() - 7..].eq_ignore_ascii_case(b".csproj")
                        {
                            has_csproj = true;
                        }
                        if let Some(ext) = paths::is_target_file(&name).filter(|_| !skipped(&name)) {
                            let size =
                                (((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64))
                                    as i64;
                            out_files.push(ScannedFile {
                                path: full_path_str,
                                name,
                                ext: ext.to_string(),
                                size,
                                mtime,
                                root_priority,
                            });
                        }
                    }
                }
            }
        }

        let has_next = unsafe { FindNextFileW(handle.0, &mut data).is_ok() };
        if !has_next {
            break;
        }
    }

    for (sub_name, sub_path, sub_mtime) in candidate_subdirs {
        if paths::is_excluded_dir_name(&sub_name) {
            continue;
        }
        if is_under_any_exclude(&sub_path, excludes) {
            continue;
        }
        // 같은 폴더에 Cargo.toml이 있을 때만 target 제외
        if has_cargo_toml && sub_name.eq_ignore_ascii_case("target") {
            continue;
        }
        // 같은 폴더에 *.csproj가 있을 때만 obj·bin 제외
        if has_csproj
            && (sub_name.eq_ignore_ascii_case("obj") || sub_name.eq_ignore_ascii_case("bin"))
        {
            continue;
        }
        if !skip_dirs.is_empty() {
            let norm = paths::normalize_for_compare(&sub_path);
            if skip_dirs.contains(&norm) {
                if non_empty_skip_dirs.contains(&norm) {
                    has_skipped_target = true;
                }
                continue;
            }
        }
        let norm_str = paths::normalize_path_str(&sub_path);
        out_folders.push(ScannedFolder {
            path: norm_str,
            name: sub_name,
            mtime: sub_mtime,
            root_priority,
        });
        out_subdirs.push((sub_path, root_priority));
    }

    out_files.len() > files_before || has_skipped_target
}

#[cfg(not(windows))]
fn read_dir_entries(
    dir: &Path,
    root_priority: i64,
    skip_dirs: &HashSet<String>,
    non_empty_skip_dirs: &HashSet<String>,
    excludes: &[PathBuf],
    out_files: &mut Vec<ScannedFile>,
    out_folders: &mut Vec<ScannedFolder>,
    out_subdirs: &mut Vec<(PathBuf, i64)>,
) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    let files_before = out_files.len();
    let mut has_skipped_target = false;
    let mut candidate_subdirs = Vec::new();
    let mut has_cargo_toml = false;
    let mut has_csproj = false;
    let skip_names = excluded_names_in(dir, excludes);
    let skipped = |name: &str| !skip_names.is_empty() && skip_names.contains(&name.to_lowercase());

    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = entry.metadata() else { continue };
        let mtime = mtime_millis(&meta);
        if ft.is_dir() {
            candidate_subdirs.push((name, entry.path(), mtime));
        } else if ft.is_file() {
            if name.eq_ignore_ascii_case("cargo.toml") {
                has_cargo_toml = true;
            } else if name.to_ascii_lowercase().ends_with(".csproj") {
                has_csproj = true;
            }
            if let Some(ext) = paths::is_target_file(&name).filter(|_| !skipped(&name)) {
                out_files.push(ScannedFile {
                    path: paths::normalize_path_str(&entry.path()),
                    name,
                    ext: ext.to_string(),
                    size: meta.len() as i64,
                    mtime,
                    root_priority,
                });
            }
        }
    }

    for (sub_name, sub_path, sub_mtime) in candidate_subdirs {
        if paths::is_excluded_dir_name(&sub_name) {
            continue;
        }
        if is_under_any_exclude(&sub_path, excludes) {
            continue;
        }
        if has_cargo_toml && sub_name.eq_ignore_ascii_case("target") {
            continue;
        }
        if has_csproj
            && (sub_name.eq_ignore_ascii_case("obj") || sub_name.eq_ignore_ascii_case("bin"))
        {
            continue;
        }
        if !skip_dirs.is_empty() {
            let norm = paths::normalize_for_compare(&sub_path);
            if skip_dirs.contains(&norm) {
                if non_empty_skip_dirs.contains(&norm) {
                    has_skipped_target = true;
                }
                continue;
            }
        }
        out_folders.push(ScannedFolder {
            path: paths::normalize_path_str(&sub_path),
            name: sub_name,
            mtime: sub_mtime,
            root_priority,
        });
        out_subdirs.push((sub_path, root_priority));
    }

    out_files.len() > files_before || has_skipped_target
}

#[allow(clippy::too_many_arguments)]
fn scan_root_parallel(
    root: &Path,
    root_priority: i64,
    stage: &str,
    is_rescan: bool,
    respect_pause: bool,
    skip_dirs: &HashSet<String>,
    non_empty_skip_dirs: &HashSet<String>,
    excludes: &[PathBuf],
    scan_gen: u64,
    found: &Arc<AtomicUsize>,
    db: &DbWriter,
    status: &StatusTracker,
) -> bool {
    if status.is_cancelled() || is_under_any_exclude(root, excludes) {
        return false;
    }
    let current = paths::normalize_path_str(root);
    if !is_rescan {
        let cur_found = found.load(Ordering::Relaxed);
        status.mutate(true, |s| {
            s.stage = stage.to_string();
            s.current = current.clone();
            s.found = cur_found;
        });
    }

    // 드라이브 루트가 아닌 시작 폴더 자체도 폴더 색인에 넣는다
    let mut initial_folders = Vec::new();
    if !paths::is_drive_root(root) {
        if let Ok(meta) = std::fs::metadata(root) {
            let name = root
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| current.clone());
            initial_folders.push(ScannedFolder {
                path: current.clone(),
                name,
                mtime: mtime_millis(&meta),
                root_priority,
            });
        }
    }
    if !initial_folders.is_empty() {
        let _ = db.upsert_batch(Vec::new(), initial_folders, scan_gen);
    }

    let queue = Arc::new(FolderQueue::new(vec![(root.to_path_buf(), root_priority)]));
    let skip_arc = Arc::new(skip_dirs.clone());
    let non_empty_skip_arc = Arc::new(non_empty_skip_dirs.clone());
    let excludes_arc = Arc::new(excludes.to_vec());
    let collected = Arc::new(Mutex::new(Vec::<(Vec<ScannedFolder>, Vec<String>)>::new()));

    std::thread::scope(|s| {
        for idx in 0..SCAN_THREADS {
            let q = queue.clone();
            let skip = skip_arc.clone();
            let non_empty_skip = non_empty_skip_arc.clone();
            let ex = excludes_arc.clone();
            let found_ref = found.clone();
            let cur_label = current.clone();
            let stage_str = stage.to_string();
            let collected_ref = collected.clone();

            std::thread::Builder::new()
                .name(format!("scan-worker-{idx}"))
                .spawn_scoped(s, move || {
                    if is_rescan {
                        set_background_thread_mode(true);
                    }
                    let mut file_batch = Vec::with_capacity(BATCH_SIZE);
                    let mut local_folders = Vec::new();
                    let mut local_hit_dirs = Vec::new();
                    let mut subdirs = Vec::new();

                    while let Some((dir, prio)) = {
                        if respect_pause {
                            status.wait_if_paused();
                        }
                        if status.is_cancelled() {
                            None
                        } else {
                            q.pop()
                        }
                    } {
                        struct FinishGuard<'a>(&'a FolderQueue);
                        impl Drop for FinishGuard<'_> {
                            fn drop(&mut self) {
                                self.0.finish_one();
                            }
                        }
                        let _finish_guard = FinishGuard(&q);

                        if status.is_cancelled() {
                            break;
                        }

                        subdirs.clear();
                        let prev_files = file_batch.len();
                        let dir_has_target = read_dir_entries(
                            &dir,
                            prio,
                            &skip,
                            &non_empty_skip,
                            &ex,
                            &mut file_batch,
                            &mut local_folders,
                            &mut subdirs,
                        );
                        if dir_has_target {
                            local_hit_dirs.push(paths::normalize_path_str(&dir));
                        }
                        let added = file_batch.len() - prev_files;
                        if added > 0 {
                            let new_found = found_ref.fetch_add(added, Ordering::Relaxed) + added;
                            if is_rescan {
                                status.mutate(false, |st| {
                                    st.stage = "rescan".to_string();
                                    st.found = new_found;
                                });
                            } else {
                                status.mutate(false, |st| {
                                    st.stage = stage_str.clone();
                                    st.current = cur_label.clone();
                                    st.found = new_found;
                                });
                            }
                        }

                        if !subdirs.is_empty() {
                            q.push_many(std::mem::take(&mut subdirs));
                        }
                        drop(_finish_guard);

                        if file_batch.len() >= BATCH_SIZE {
                            let f_send = std::mem::take(&mut file_batch);
                            let _ = db.upsert_batch(f_send, Vec::new(), scan_gen);
                        }
                    }

                    if !file_batch.is_empty() {
                        let _ = db.upsert_batch(file_batch, Vec::new(), scan_gen);
                    }
                    if !local_folders.is_empty() || !local_hit_dirs.is_empty() {
                        collected_ref
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push((local_folders, local_hit_dirs));
                    }
                    if is_rescan {
                        set_background_thread_mode(false);
                    }
                })
                .ok();
        }
    });

    // 대상 문서가 직접 또는 하위 폴더에 들어 있는 폴더만 추려 저장한다
    let chunks = std::mem::take(&mut *collected.lock().unwrap_or_else(|e| e.into_inner()));
    let root_compare = paths::normalize_for_compare(root);
    let mut active_dirs = HashSet::new();
    let mut any_hits = false;

    for (_, hit_dirs) in &chunks {
        for hit_dir in hit_dirs {
            any_hits = true;
            let mut cur = Some(Path::new(hit_dir.as_str()));
            while let Some(p) = cur {
                if paths::is_drive_root(p) {
                    break;
                }
                let key = paths::normalize_for_compare(p);
                if !active_dirs.insert(key.clone()) {
                    break;
                }
                if key == root_compare {
                    break;
                }
                cur = p.parent();
            }
        }
    }

    if !any_hits {
        return false;
    }

    let mut folder_batch = Vec::with_capacity(BATCH_SIZE);
    for (folders, _) in chunks {
        for folder in folders {
            if active_dirs.contains(&paths::normalize_for_compare(Path::new(&folder.path))) {
                folder_batch.push(folder);
                if folder_batch.len() >= BATCH_SIZE {
                    let _ = db.upsert_batch(Vec::new(), std::mem::take(&mut folder_batch), scan_gen);
                }
            }
        }
    }
    if !folder_batch.is_empty() {
        let _ = db.upsert_batch(Vec::new(), folder_batch, scan_gen);
    }

    true
}

#[derive(Clone, Default)]
pub struct ScanOptions {
    pub extra_roots: Vec<String>,
    pub full_drives: bool,
    pub excludes: Vec<PathBuf>,
    pub delay_secs: u64,
    pub queue_slot: Option<NormalQueueSlot>,
    pub slow_coord: Option<Arc<SlowCoord>>,
    pub on_first_normal_done: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// 단일 폴더를 다시 훑고 새로 발견·변경된 대기 파일 목록을 반환한다 (일시정지 중에도 목록 반영)
pub fn rescan_single_root_list_only(
    root: &Path,
    root_priority: i64,
    excludes: &[PathBuf],
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
) -> Vec<crate::db::PendingFile> {
    if status.is_cancelled() || !root.is_dir() || is_under_any_exclude(root, excludes) {
        return Vec::new();
    }
    let Ok(scan_gen) = db_writer.begin_scan() else {
        return Vec::new();
    };
    let found = Arc::new(AtomicUsize::new(0));
    let empty_skip = HashSet::new();
    scan_root_parallel(
        root,
        root_priority,
        "rescan",
        true,
        false,
        &empty_skip,
        &empty_skip,
        excludes,
        scan_gen,
        &found,
        db_writer,
        status,
    );
    if status.is_cancelled() {
        return Vec::new();
    }
    let norm_root = paths::normalize_path_str(root);
    let _ = db_writer.prune_stale_under(norm_root.clone(), scan_gen);
    let _ = db_writer.prune_orphan_docs();

    if let Ok(counts) = db_reader.queue_counts() {
        status.mutate(true, |st| {
            st.total = counts.total;
            st.large_pending = counts.large_pending;
            st.large_total = st.large_done + counts.large_pending;
            st.ocr_pending = counts.ocr_pending;
            st.ocr_total = st.ocr_done + counts.ocr_pending;
            st.unread = counts.unread;
        });
    }

    db_reader.pending_files_under(&norm_root).unwrap_or_default()
}

/// 단일 폴더를 다시 훑고 새로 발견·변경된 파일의 본문을 즉시 읽는다
#[allow(clippy::too_many_arguments)]
pub fn scan_and_index_single_root(
    root: &Path,
    root_priority: i64,
    excludes: &[PathBuf],
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    queue_slot: Option<&NormalQueueSlot>,
) {
    let pending =
        rescan_single_root_list_only(root, root_priority, excludes, db_writer, db_reader, status);
    if !pending.is_empty() {
        let pushed = queue_slot
            .map(|slot| slot.push_front_if_active(&pending))
            .unwrap_or(false);
        if !pushed {
            index_pending_items(db_writer, db_reader, status, worker_exe, &pending);
            let _ = db_writer.prune_orphan_docs();
            let _ = db_writer.checkpoint();
        }
    }
}

/// 파일 하나를 목록에 다시 넣고 본문 읽기를 맡긴다(「검색에서 제외」를 되돌릴 때)
#[allow(clippy::too_many_arguments)]
pub fn index_single_file(
    file: &Path,
    root_priority: i64,
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    queue_slot: Option<&NormalQueueSlot>,
) {
    let Ok(meta) = std::fs::metadata(file) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let Some(ext) = paths::is_target_file(name) else {
        return;
    };
    let norm = paths::normalize_path_str(file);
    let Ok(gen) = db_writer.begin_scan() else {
        return;
    };
    let item = ScannedFile {
        path: norm.clone(),
        name: name.to_string(),
        ext: ext.to_string(),
        size: meta.len() as i64,
        mtime: mtime_millis(&meta),
        root_priority,
    };
    if db_writer.upsert_batch(vec![item], Vec::new(), gen).is_err() {
        return;
    }
    let pending = db_reader.pending_files_for_paths(&[norm]).unwrap_or_default();
    if !pending.is_empty() {
        let pushed = queue_slot
            .map(|slot| slot.push_front_if_active(&pending))
            .unwrap_or(false);
        if !pushed {
            index_pending_items(db_writer, db_reader, status, worker_exe, &pending);
            let _ = db_writer.checkpoint();
        }
    }
}

/// 백그라운드 파일 목록 훑기 및 본문 읽기 실행 (동기 실행 가능)
pub fn run_scan_and_content(
    db_writer: DbWriter,
    db_reader: DbReader,
    status: Arc<StatusTracker>,
    worker_exe: PathBuf,
) {
    run_scan_and_content_with_options(
        db_writer,
        db_reader,
        status,
        worker_exe,
        ScanOptions {
            full_drives: true,
            ..ScanOptions::default()
        },
    );
}

pub fn run_scan_and_content_with_options(
    db_writer: DbWriter,
    db_reader: DbReader,
    status: Arc<StatusTracker>,
    worker_exe: PathBuf,
    opts: ScanOptions,
) {
    if opts.delay_secs > 0 {
        let mut waited_ms = 0u64;
        let target_ms = opts.delay_secs * 1000;
        while waited_ms < target_ms {
            if status.is_cancelled() {
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
            waited_ms += 200;
        }
    }
    if status.is_cancelled() {
        return;
    }
    let scan_started = std::time::Instant::now();

    let pre_counts = db_reader.queue_counts().unwrap_or_default();
    let is_rescan = pre_counts.total > 0;
    let ocr_available = ocr::is_korean_ocr_available();
    let slow_battery = ocr::is_battery_power();
    status.set_battery_paused(slow_battery);

    if is_rescan {
        // 두 번째 실행에서는 다시 훑기가 끝날 때까지 '바뀐 파일 확인 중' 표시
        status.update(
            IndexStatus {
                stage: "rescan".to_string(),
                current: String::new(),
                found: 0,
                total: pre_counts.total,
                content_done: 0,
                content_total: 0,
                large_pending: pre_counts.large_pending,
                ocr_pending: pre_counts.ocr_pending,
                large_done: 0,
                large_total: pre_counts.large_pending,
                ocr_done: 0,
                ocr_total: pre_counts.ocr_pending,
                slow_paused_by_battery: slow_battery,
                memory_limit: status.memory_limit(),
                ocr_available,
                unread: pre_counts.unread,
                paused: status.is_paused(),
            },
            true,
        );
    } else {
        status.mutate(true, |st| {
            st.stage = "priority".to_string();
            st.current.clear();
            st.found = 0;
            st.total = 0;
            st.content_done = 0;
            st.content_total = 0;
            st.large_done = 0;
            st.large_total = 0;
            st.large_pending = 0;
            st.ocr_done = 0;
            st.ocr_total = 0;
            st.ocr_pending = 0;
            st.unread = 0;
            st.ocr_available = ocr_available;
            st.slow_paused_by_battery = slow_battery;
        });
    }

    let Ok(scan_gen) = db_writer.begin_scan() else {
        return;
    };
    let plan = paths::scan_plan_with_settings(&opts.extra_roots, opts.full_drives);
    let found = Arc::new(AtomicUsize::new(0));
    let empty_skip = HashSet::new();

    let has_env_roots = std::env::var_os("PALGONGFINDER_ROOTS")
        .map(|v| !v.to_string_lossy().trim().is_empty())
        .unwrap_or(false);

    let fast_outcome = if !has_env_roots {
        crate::indexer::fastscan::try_fast_scan_volumes(
            &plan.priority_roots,
            &plan.drive_roots,
            opts.full_drives,
            &opts.excludes,
            &db_writer,
            &db_reader,
            &status,
            scan_gen,
            is_rescan,
            &found,
        )
    } else {
        None
    };

    let used_fast = fast_outcome.is_some();
    if let Some(ref outcome) = fast_outcome {
        crate::indexer::status::metrics::record_fast_scan(outcome.elapsed_ms);
    }

    let volume_handled = |p: &Path| -> bool {
        let Some(ref outcome) = fast_outcome else {
            return false;
        };
        let norm = paths::normalize_path_str(p);
        let b = norm.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            let vol = (b[0] as char).to_ascii_uppercase();
            outcome.handled_volumes.contains(&vol)
        } else {
            false
        }
    };

    // 1. 주요 폴더 (바탕화면 → 다운로드 → 문서 + 추가 폴더 또는 PALGONGFINDER_ROOTS)
    let mut non_empty_priority_roots = HashSet::new();
    for root in &plan.priority_roots {
        if volume_handled(root) {
            continue;
        }
        status.wait_if_paused();
        if status.is_cancelled() {
            return;
        }
        let has_docs = scan_root_parallel(
            root,
            0,
            "priority",
            is_rescan,
            true,
            &empty_skip,
            &empty_skip,
            &opts.excludes,
            scan_gen,
            &found,
            &db_writer,
            &status,
        );
        if has_docs {
            non_empty_priority_roots.insert(paths::normalize_for_compare(root));
        }
        if used_fast && !opts.full_drives {
            let _ = db_writer.prune_stale_under(paths::normalize_path_str(root), scan_gen);
        }
    }

    // 2. 고정 드라이브 전체 (이미 훑은 주요 폴더 제외)
    if !plan.drive_roots.is_empty() {
        let skip_dirs: HashSet<String> = plan
            .priority_roots
            .iter()
            .map(|p| paths::normalize_for_compare(p))
            .collect();
        for drive in &plan.drive_roots {
            if volume_handled(drive) {
                continue;
            }
            status.wait_if_paused();
            if status.is_cancelled() {
                return;
            }
            scan_root_parallel(
                drive,
                1,
                "drives",
                is_rescan,
                true,
                &skip_dirs,
                &non_empty_priority_roots,
                &opts.excludes,
                scan_gen,
                &found,
                &db_writer,
                &status,
            );
            if used_fast {
                let _ = db_writer.prune_stale_under(paths::normalize_path_str(drive), scan_gen);
            }
        }
    }

    if status.is_cancelled() {
        return;
    }

    let total = if used_fast {
        db_reader
            .queue_counts()
            .map(|c| c.total)
            .unwrap_or_else(|_| found.load(Ordering::Relaxed))
    } else {
        db_writer
            .prune_stale(scan_gen)
            .unwrap_or_else(|_| found.load(Ordering::Relaxed))
    };
    let post_counts = db_reader.queue_counts().unwrap_or_default();

    status.mutate(true, |st| {
        st.total = total;
        st.found = if is_rescan { total } else { found.load(Ordering::Relaxed) };
        st.large_pending = post_counts.large_pending;
        st.large_total = st.large_done + post_counts.large_pending;
        st.ocr_pending = post_counts.ocr_pending;
        st.ocr_total = st.ocr_done + post_counts.ocr_pending;
        st.ocr_available = ocr_available;
        st.unread = post_counts.unread;
    });

    // 3. 일반 큐 + 큰 파일 큐 + 스캔 파일 큐 + 배터리 감시 동시 실행
    let coord = opts
        .slow_coord
        .clone()
        .unwrap_or_else(|| Arc::new(SlowCoord::new()));
    let large_done_flag = AtomicBool::new(false);

    std::thread::scope(|s| {
        let large_reader = db_reader.open_sibling().ok();
        let ocr_reader = db_reader.open_sibling().ok();

        let battery_handle = std::thread::Builder::new()
            .name("battery-monitor".to_string())
            .spawn_scoped(s, || {
                run_battery_monitor(&status, &coord);
            })
            .ok();

        let large_handle = std::thread::Builder::new()
            .name("large-queue".to_string())
            .spawn_scoped(s, || {
                if let Some(reader) = large_reader {
                    run_large_queue(&db_writer, &reader, &status, &worker_exe, &coord);
                }
                large_done_flag.store(true, Ordering::Release);
                coord.notify_new_work();
            })
            .ok();

        let ocr_handle = std::thread::Builder::new()
            .name("ocr-queue".to_string())
            .spawn_scoped(s, || {
                if let Some(reader) = ocr_reader {
                    run_ocr_queue(
                        &db_writer,
                        &reader,
                        &status,
                        &worker_exe,
                        &coord,
                        &large_done_flag,
                    );
                }
            })
            .ok();

        status.wait_if_paused();
        if !status.is_cancelled() {
            run_content_queue_with_slot(
                &db_writer,
                &db_reader,
                &status,
                &worker_exe,
                Some(&coord),
                opts.queue_slot.as_ref(),
            );
        }
        coord.mark_normal_done();

        if !status.is_cancelled() {
            // 4. 일반 큐 완료: 고아 docs 정리, WAL 체크포인트 및 메인 상태 완료 표시
            let _ = db_writer.prune_orphan_docs();
            let _ = db_writer.checkpoint();

            let mid_counts = db_reader.queue_counts().unwrap_or_default();
            status.mutate(true, |st| {
                st.stage = "done".to_string();
                st.current.clear();
                st.total = mid_counts.total;
                st.large_pending = mid_counts.large_pending;
                st.large_total = st.large_done + mid_counts.large_pending;
                st.ocr_pending = mid_counts.ocr_pending;
                st.ocr_total = st.ocr_done + mid_counts.ocr_pending;
                st.unread = mid_counts.unread;
            });

            // 새 색인을 처음 만든 경우 미리 읽기를 한 번 더 수행
            if !is_rescan && mid_counts.total > 0 {
                let _ = db_reader.prewarm_idx_only();
                if let Some(cb) = &opts.on_first_normal_done {
                    cb();
                }
            }
        }

        if let Some(h) = large_handle {
            let _ = h.join();
        }
        large_done_flag.store(true, Ordering::Release);
        coord.notify_new_work();

        if let Some(h) = ocr_handle {
            let _ = h.join();
        }
        coord.mark_slow_done();
        if let Some(h) = battery_handle {
            let _ = h.join();
        }
    });

    if status.is_cancelled() {
        return;
    }

    let _ = db_writer.checkpoint();
    let final_counts = db_reader.queue_counts().unwrap_or_default();
    crate::indexer::status::metrics::record_index_run(scan_started.elapsed().as_millis() as u64);
    status.mutate(true, |st| {
        st.stage = "done".to_string();
        st.current.clear();
        st.total = final_counts.total;
        st.large_pending = final_counts.large_pending;
        st.large_total = st.large_done + final_counts.large_pending;
        st.ocr_pending = final_counts.ocr_pending;
        st.ocr_total = st.ocr_done + final_counts.ocr_pending;
        st.unread = final_counts.unread;
    });
}

/// 백그라운드 스레드에서 훑기 + 본문 읽기 시작
pub fn start_scan(
    db_writer: DbWriter,
    db_reader: DbReader,
    status: Arc<StatusTracker>,
    worker_exe: PathBuf,
) {
    let _ = start_scan_with_options(
        db_writer,
        db_reader,
        status,
        worker_exe,
        ScanOptions {
            full_drives: true,
            ..ScanOptions::default()
        },
    );
}

pub fn start_scan_with_options(
    db_writer: DbWriter,
    db_reader: DbReader,
    status: Arc<StatusTracker>,
    worker_exe: PathBuf,
    opts: ScanOptions,
) -> Option<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("indexer-main".to_string())
        .spawn(move || {
            run_scan_and_content_with_options(db_writer, db_reader, status, worker_exe, opts);
        })
        .ok()
}
