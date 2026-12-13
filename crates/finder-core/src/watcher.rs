use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, UNIX_EPOCH};

use crossbeam_channel::{unbounded, RecvTimeoutError, Sender};

use crate::db::{DbReader, DbWriter, PendingFile, ScannedFile};
use crate::indexer::queue::{index_pending_items, NormalQueueSlot};
use crate::indexer::scan::rescan_single_root_list_only;
use crate::indexer::status::StatusTracker;
use crate::paths;

const WATCH_BUF_BYTES: usize = 65536;
const DEBOUNCE_IDLE: Duration = Duration::from_secs(2);
const DEBOUNCE_MAX: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchConfig {
    pub roots: Vec<PathBuf>,
    pub priority_roots: Vec<PathBuf>,
    pub excludes: Vec<PathBuf>,
    pub app_data_dirs: Vec<PathBuf>,
}

/// 설정과 환경변수를 바탕으로 감시 대상 경로와 제외 목록을 계산한다
pub fn build_watch_config(
    extra_roots: &[String],
    full_drives: bool,
    excludes: &[String],
) -> WatchConfig {
    let plan = paths::scan_plan_with_settings(extra_roots, full_drives);
    let mut all_roots = plan.priority_roots.clone();
    all_roots.extend(plan.drive_roots);
    let roots = paths::dedup_watch_roots(&all_roots);

    let mut ex: Vec<PathBuf> = excludes
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(paths::normalize_path_str(Path::new(s))))
        .collect();
    let mut app_dirs = Vec::new();
    if let Ok(d) = paths::data_dir() {
        app_dirs.push(d);
    }
    if let Ok(b) = paths::base_data_dir() {
        if !app_dirs.iter().any(|x| paths::is_path_under(&b, x) && paths::is_path_under(x, &b)) {
            app_dirs.push(b);
        }
    }
    // 중복 제거
    ex.dedup();
    WatchConfig {
        roots,
        priority_roots: plan.priority_roots,
        excludes: ex,
        app_data_dirs: app_dirs,
    }
}

/// 감시 알림 경로를 즉시 버려야 하는지 판정한다.
/// `is_dir`: `Some(true)`=폴더, `Some(false)`=파일, `None`=삭제 등으로 디스크에서 확인 불가.
pub fn should_ignore_watch_path(
    path: &Path,
    is_dir: Option<bool>,
    excludes: &[PathBuf],
    app_data_dirs: &[PathBuf],
) -> bool {
    // 1. 경로 어느 부분이든 기본 제외 폴더 이름에 해당하면 버린다
    for comp in path.components() {
        if let Component::Normal(os_str) = comp {
            let s = os_str.to_string_lossy();
            if paths::is_excluded_dir_name(&s) {
                return true;
            }
        }
    }

    // 2. 앱 데이터 폴더 아래면 버린다
    if app_data_dirs.iter().any(|d| paths::is_path_under(path, d)) {
        return true;
    }

    // 3. 사용자 설정 제외 폴더 아래면 버린다
    if excludes.iter().any(|ex| paths::is_path_under(path, ex)) {
        return true;
    }

    // 4. 파일임이 확인됐는데 대상 확장자가 아니면 버린다
    if is_dir == Some(false) {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return true;
        };
        if paths::is_target_file(name).is_none() {
            return true;
        }
    }

    false
}

#[derive(Debug)]
enum WatchMsg {
    Path(PathBuf),
    Overflow(PathBuf),
    Stop,
}

#[repr(C, align(4))]
struct AlignedWatchBuf([u8; WATCH_BUF_BYTES]);

#[cfg(windows)]
fn spawn_root_watcher(
    root: PathBuf,
    excludes: Vec<PathBuf>,
    app_data_dirs: Vec<PathBuf>,
    tx: Sender<WatchMsg>,
    stop_flag: Arc<AtomicBool>,
) -> Option<(JoinHandle<()>, isize)> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_NOTIFY_ENUM_DIR,
        ERROR_OPERATION_ABORTED, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadDirectoryChangesW, FILE_ACTION_ADDED, FILE_ACTION_MODIFIED,
        FILE_ACTION_REMOVED, FILE_ACTION_RENAMED_NEW_NAME, FILE_ACTION_RENAMED_OLD_NAME,
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE};
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    let stop_event = unsafe { CreateEventW(None, true, false, None).ok()? };
    let stop_event_raw = stop_event.0 as isize;

    let handle = std::thread::Builder::new()
        .name(format!("fs-watch-{}", root.display()))
        .spawn(move || {
            let stop_ev = HANDLE(stop_event_raw as *mut _);
            let io_ev = match unsafe { CreateEventW(None, true, false, None) } {
                Ok(h) => h,
                Err(_) => {
                    unsafe { let _ = CloseHandle(stop_ev); }
                    return;
                }
            };

            let root_str = paths::normalize_path_str(&root);
            let wide_root: Vec<u16> = std::ffi::OsStr::new(&root_str)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let dir_handle = unsafe {
                CreateFileW(
                    PCWSTR(wide_root.as_ptr()),
                    FILE_LIST_DIRECTORY.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    None,
                )
            };

            let Ok(dir_handle) = dir_handle else {
                unsafe {
                    let _ = CloseHandle(io_ev);
                    let _ = CloseHandle(stop_ev);
                }
                return;
            };
            if dir_handle == INVALID_HANDLE_VALUE {
                unsafe {
                    let _ = CloseHandle(io_ev);
                    let _ = CloseHandle(stop_ev);
                }
                return;
            }

            let mut buf = Box::new(AlignedWatchBuf([0u8; WATCH_BUF_BYTES]));
            let filter = FILE_NOTIFY_CHANGE_FILE_NAME
                | FILE_NOTIFY_CHANGE_DIR_NAME
                | FILE_NOTIFY_CHANGE_LAST_WRITE
                | FILE_NOTIFY_CHANGE_SIZE;

            while !stop_flag.load(Ordering::Acquire) {
                unsafe {
                    let _ = windows::Win32::System::Threading::ResetEvent(io_ev);
                }
                let mut overlapped = OVERLAPPED::default();
                overlapped.hEvent = io_ev;
                let mut bytes_returned = 0u32;

                let ok = unsafe {
                    ReadDirectoryChangesW(
                        dir_handle,
                        buf.0.as_mut_ptr() as *mut _,
                        WATCH_BUF_BYTES as u32,
                        true,
                        filter,
                        Some(&mut bytes_returned),
                        Some(&mut overlapped),
                        None,
                    )
                };

                if ok.is_err() {
                    let err = unsafe { GetLastError() };
                    if err == ERROR_NOTIFY_ENUM_DIR {
                        let _ = tx.send(WatchMsg::Overflow(root.clone()));
                        continue;
                    }
                    if err != ERROR_IO_PENDING {
                        break;
                    }
                }

                let wait_handles = [io_ev, stop_ev];
                let wait_res = unsafe { WaitForMultipleObjects(&wait_handles, false, INFINITE) };
                if wait_res.0 == WAIT_OBJECT_0.0 + 1 || stop_flag.load(Ordering::Acquire) {
                    unsafe {
                        let _ = CancelIoEx(dir_handle, Some(&overlapped));
                    }
                    break;
                }
                if wait_res != WAIT_OBJECT_0 {
                    break;
                }

                let mut transferred = 0u32;
                let res = unsafe {
                    GetOverlappedResult(dir_handle, &overlapped, &mut transferred, false)
                };
                if res.is_err() {
                    let err = unsafe { GetLastError() };
                    if err == ERROR_OPERATION_ABORTED {
                        break;
                    }
                    if err == ERROR_NOTIFY_ENUM_DIR {
                        let _ = tx.send(WatchMsg::Overflow(root.clone()));
                        continue;
                    }
                    break;
                }

                if transferred == 0 {
                    let _ = tx.send(WatchMsg::Overflow(root.clone()));
                    continue;
                }

                let mut offset = 0usize;
                let limit = (transferred as usize).min(WATCH_BUF_BYTES);
                let fn_offset = std::mem::offset_of!(FILE_NOTIFY_INFORMATION, FileName);
                while offset + fn_offset <= limit {
                    let info_ptr =
                        unsafe { buf.0.as_ptr().add(offset) as *const FILE_NOTIFY_INFORMATION };
                    let info = unsafe { &*info_ptr };
                    let name_len = (info.FileNameLength as usize) / 2;
                    let name_offset = offset + fn_offset;
                    if name_offset + name_len * 2 > limit {
                        break;
                    }
                    let slice = unsafe {
                        std::slice::from_raw_parts(info.FileName.as_ptr(), name_len)
                    };
                    let rel = String::from_utf16_lossy(slice);
                    let full_path = root.join(&rel);

                    let exists_hint = match info.Action {
                        FILE_ACTION_REMOVED | FILE_ACTION_RENAMED_OLD_NAME => Some(false),
                        FILE_ACTION_ADDED
                        | FILE_ACTION_MODIFIED
                        | FILE_ACTION_RENAMED_NEW_NAME => Some(true),
                        _ => None,
                    };

                    let is_dir_and_valid = if exists_hint == Some(false) {
                        Some(None)
                    } else {
                        match std::fs::symlink_metadata(&full_path) {
                            Ok(meta) => {
                                use std::os::windows::fs::MetadataExt;
                                let attrs = meta.file_attributes();
                                let base_skip = FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0;
                                if meta.file_type().is_symlink()
                                    || (attrs & base_skip) != 0
                                    || paths::is_skippable_reparse(&full_path, attrs)
                                {
                                    None
                                } else {
                                    Some(Some(meta.is_dir()))
                                }
                            }
                            Err(_) => Some(None),
                        }
                    };

                    if let Some(is_dir) = is_dir_and_valid {
                        if !should_ignore_watch_path(&full_path, is_dir, &excludes, &app_data_dirs)
                        {
                            let _ = tx.send(WatchMsg::Path(full_path));
                        }
                    }

                    if info.NextEntryOffset == 0 {
                        break;
                    }
                    offset += info.NextEntryOffset as usize;
                }
            }

            unsafe {
                let _ = CloseHandle(dir_handle);
                let _ = CloseHandle(io_ev);
                let _ = CloseHandle(stop_ev);
            }
        })
        .ok()?;

    // stop_event는 스레드 종료 시 닫히므로 호출자가 SetEvent만 호출해야 한다
    let _ = SetEvent;
    Some((handle, stop_event_raw))
}

#[cfg(not(windows))]
fn spawn_root_watcher(
    _root: PathBuf,
    _excludes: Vec<PathBuf>,
    _app_data_dirs: Vec<PathBuf>,
    _tx: Sender<WatchMsg>,
    _stop_flag: Arc<AtomicBool>,
) -> Option<(JoinHandle<()>, isize)> {
    None
}

struct WatchContentPump {
    queue: Mutex<VecDeque<PendingFile>>,
    stop: AtomicBool,
    cv: Condvar,
}

impl WatchContentPump {
    fn new() -> Self {
        Self {
            queue: Mutex::new(VecDeque::new()),
            stop: AtomicBool::new(false),
            cv: Condvar::new(),
        }
    }

    fn push_front_many(&self, items: Vec<PendingFile>) {
        if items.is_empty() {
            return;
        }
        let mut g = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        for item in items.into_iter().rev() {
            g.retain(|x| x.id != item.id);
            g.push_front(item);
        }
        self.cv.notify_all();
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        let _g = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }
}

fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub struct WatcherHandle {
    stop_flag: Arc<AtomicBool>,
    stop_events: Vec<isize>,
    tx: Sender<WatchMsg>,
    pump: Arc<WatchContentPump>,
    threads: Vec<JoinHandle<()>>,
}

impl WatcherHandle {
    pub fn stop(mut self) {
        self.stop_flag.store(true, Ordering::Release);
        #[cfg(windows)]
        for ev_raw in self.stop_events.drain(..) {
            unsafe {
                let _ = windows::Win32::System::Threading::SetEvent(
                    windows::Win32::Foundation::HANDLE(ev_raw as *mut _),
                );
            }
        }
        let _ = self.tx.send(WatchMsg::Stop);
        self.pump.stop();
        for th in self.threads.drain(..) {
            let _ = th.join();
        }
    }
}

pub fn start_watcher(
    config: WatchConfig,
    db_writer: DbWriter,
    db_reader: DbReader,
    status: Arc<StatusTracker>,
    worker_exe: PathBuf,
    queue_slot: NormalQueueSlot,
) -> Option<WatcherHandle> {
    if config.roots.is_empty() {
        return None;
    }
    let stop_flag = Arc::new(AtomicBool::new(false));
    let (tx, rx) = unbounded::<WatchMsg>();
    let pump = Arc::new(WatchContentPump::new());
    let mut threads = Vec::new();
    let mut stop_events = Vec::new();

    // 일시정지 중에도 감시 목록 반영은 계속하되 본문 읽기만 멈추기 위한 전용 펌프 스레드
    {
        let pump_ref = pump.clone();
        let w = db_writer.clone();
        let r = db_reader.open_sibling().ok()?;
        let st = status.clone();
        let exe = worker_exe.clone();
        if let Ok(th) = std::thread::Builder::new()
            .name("watch-content".to_string())
            .spawn(move || loop {
                st.wait_if_paused();
                if pump_ref.stop.load(Ordering::Acquire) || st.is_cancelled() {
                    break;
                }
                let batch = {
                    let mut g = pump_ref.queue.lock().unwrap_or_else(|e| e.into_inner());
                    while g.is_empty()
                        && !pump_ref.stop.load(Ordering::Acquire)
                        && !st.is_cancelled()
                    {
                        g = pump_ref.cv.wait(g).unwrap_or_else(|e| e.into_inner());
                    }
                    if pump_ref.stop.load(Ordering::Acquire) || st.is_cancelled() {
                        break;
                    }
                    g.drain(..).collect::<Vec<_>>()
                };
                if !batch.is_empty() {
                    index_pending_items(&w, &r, &st, &exe, &batch);
                    let _ = w.prune_orphan_docs();
                    let _ = w.checkpoint();
                }
            })
        {
            threads.push(th);
        }
    }

    for root in &config.roots {
        if let Some((th, ev)) = spawn_root_watcher(
            root.clone(),
            config.excludes.clone(),
            config.app_data_dirs.clone(),
            tx.clone(),
            stop_flag.clone(),
        ) {
            threads.push(th);
            stop_events.push(ev);
        }
    }

    // 디바운스(2초 정적, 최대 10초) + 배치 반영 스레드
    let proc_stop = stop_flag.clone();
    let proc_pump = pump.clone();
    let proc_cfg = config;
    let proc_th = std::thread::Builder::new()
        .name("watch-debounce".to_string())
        .spawn(move || {
            let mut pending: HashMap<String, PathBuf> = HashMap::new();
            let mut overflows: HashSet<String> = HashSet::new();
            let mut overflow_paths: HashMap<String, PathBuf> = HashMap::new();
            let mut first_at: Option<Instant> = None;
            let mut last_at: Option<Instant> = None;

            loop {
                if proc_stop.load(Ordering::Acquire) {
                    break;
                }

                let timeout = match (first_at, last_at) {
                    (Some(first), Some(last)) => {
                        let idle_dl = last + DEBOUNCE_IDLE;
                        let max_dl = first + DEBOUNCE_MAX;
                        let dl = if idle_dl < max_dl { idle_dl } else { max_dl };
                        dl.saturating_duration_since(Instant::now())
                    }
                    _ => Duration::from_secs(3600),
                };

                let msg = if first_at.is_some() {
                    match rx.recv_timeout(timeout) {
                        Ok(m) => Some(m),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match rx.recv() {
                        Ok(m) => Some(m),
                        Err(_) => break,
                    }
                };

                if let Some(m) = msg {
                    match m {
                        WatchMsg::Stop => break,
                        WatchMsg::Path(path) => {
                            let key = paths::normalize_for_compare(&path);
                            pending.insert(key, path);
                            let now = Instant::now();
                            if first_at.is_none() {
                                first_at = Some(now);
                            }
                            last_at = Some(now);
                        }
                        WatchMsg::Overflow(root) => {
                            let key = paths::normalize_for_compare(&root);
                            overflows.insert(key.clone());
                            overflow_paths.insert(key, root);
                            let now = Instant::now();
                            if first_at.is_none() {
                                first_at = Some(now);
                            }
                            last_at = Some(now);
                        }
                    }
                    // 아직 마감 시간이 남았으면 계속 모은다
                    if let (Some(first), Some(last)) = (first_at, last_at) {
                        let now = Instant::now();
                        if now < last + DEBOUNCE_IDLE && now < first + DEBOUNCE_MAX {
                            continue;
                        }
                    }
                }

                // 배치 처리
                first_at = None;
                last_at = None;
                let batch_paths = std::mem::take(&mut pending);
                let batch_overflows = std::mem::take(&mut overflows);
                let batch_overflow_map = std::mem::take(&mut overflow_paths);

                if batch_paths.is_empty() && batch_overflows.is_empty() {
                    continue;
                }

                let mut overflow_roots_list: Vec<PathBuf> = Vec::new();
                for key in &batch_overflows {
                    if let Some(rp) = batch_overflow_map.get(key) {
                        overflow_roots_list.push(rp.clone());
                        let prio = if proc_cfg
                            .priority_roots
                            .iter()
                            .any(|pr| paths::is_path_under(rp, pr))
                        {
                            0
                        } else {
                            1
                        };
                        let pending_items = rescan_single_root_list_only(
                            rp,
                            prio,
                            &proc_cfg.excludes,
                            &db_writer,
                            &db_reader,
                            &status,
                        );
                        if !pending_items.is_empty()
                            && !queue_slot.push_front_if_active(&pending_items)
                        {
                            proc_pump.push_front_many(pending_items);
                        }
                    }
                }

                let mut upsert_files: Vec<ScannedFile> = Vec::new();
                let mut upsert_file_paths: Vec<String> = Vec::new();
                let mut new_dirs: Vec<(PathBuf, i64)> = Vec::new();
                let mut deleted_paths: Vec<String> = Vec::new();

                for (_key, p) in batch_paths {
                    if overflow_roots_list
                        .iter()
                        .any(|oroot| paths::is_path_under(&p, oroot))
                    {
                        continue;
                    }
                    if should_ignore_watch_path(
                        &p,
                        None,
                        &proc_cfg.excludes,
                        &proc_cfg.app_data_dirs,
                    ) {
                        continue;
                    }
                    match std::fs::symlink_metadata(&p) {
                        Ok(meta) => {
                            #[cfg(windows)]
                            let attrs = {
                                use std::os::windows::fs::MetadataExt;
                                meta.file_attributes()
                            };
                            #[cfg(not(windows))]
                            let attrs = 0u32;
                            if meta.file_type().is_symlink()
                                || paths::is_skippable_reparse(&p, attrs)
                            {
                                continue;
                            }
                            let prio = if proc_cfg
                                .priority_roots
                                .iter()
                                .any(|pr| paths::is_path_under(&p, pr))
                            {
                                0
                            } else {
                                1
                            };
                            if meta.is_dir() {
                                new_dirs.push((p, prio));
                            } else if meta.is_file() {
                                let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                                    continue;
                                };
                                let Some(ext) = paths::is_target_file(name) else {
                                    continue;
                                };
                                let norm = paths::normalize_path_str(&p);
                                upsert_file_paths.push(norm.clone());
                                upsert_files.push(ScannedFile {
                                    path: norm,
                                    name: name.to_string(),
                                    ext: ext.to_string(),
                                    size: meta.len() as i64,
                                    mtime: mtime_millis(&meta),
                                    root_priority: prio,
                                });
                            }
                        }
                        Err(_) => {
                            deleted_paths.push(paths::normalize_path_str(&p));
                        }
                    }
                }

                let mut any_db_change = false;
                for del in deleted_paths {
                    let _ = db_writer.delete_under_path(del);
                    any_db_change = true;
                }

                if !upsert_files.is_empty() {
                    if let Ok(scan_gen) = db_writer.begin_scan() {
                        let _ = db_writer.upsert_batch(upsert_files, Vec::new(), scan_gen);
                        any_db_change = true;
                    }
                }

                if any_db_change {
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
                }

                if !upsert_file_paths.is_empty() {
                    if let Ok(pending_items) = db_reader.pending_files_for_paths(&upsert_file_paths)
                    {
                        if !pending_items.is_empty()
                            && !queue_slot.push_front_if_active(&pending_items)
                        {
                            proc_pump.push_front_many(pending_items);
                        }
                    }
                }

                for (dir_path, prio) in new_dirs {
                    let pending_items = rescan_single_root_list_only(
                        &dir_path,
                        prio,
                        &proc_cfg.excludes,
                        &db_writer,
                        &db_reader,
                        &status,
                    );
                    if !pending_items.is_empty()
                        && !queue_slot.push_front_if_active(&pending_items)
                    {
                        proc_pump.push_front_many(pending_items);
                    }
                }
            }
        })
        .ok()?;
    threads.push(proc_th);

    Some(WatcherHandle {
        stop_flag,
        stop_events,
        tx,
        pump,
        threads,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_ignore_watch_path() {
        let excludes = vec![PathBuf::from(r"D:\Docs\Private")];
        let app_data = vec![PathBuf::from(r"C:\Users\Tester\AppData\Local\PalgongFinder")];

        // 1. 기본 제외 폴더 (.git, node_modules, Windows 등)
        assert!(should_ignore_watch_path(
            Path::new(r"D:\Work\.git\index"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(should_ignore_watch_path(
            Path::new(r"D:\Work\node_modules\pkg\readme.txt"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(should_ignore_watch_path(
            Path::new(r"C:\Windows\Temp\a.pdf"),
            Some(false),
            &excludes,
            &app_data
        ));

        // 2. 사용자 제외 폴더
        assert!(should_ignore_watch_path(
            Path::new(r"D:\Docs\Private\secret.docx"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(should_ignore_watch_path(
            Path::new(r"d:\docs\private"),
            Some(true),
            &excludes,
            &app_data
        ));
        // 비슷하지만 다른 접두어 폴더는 허용
        assert!(!should_ignore_watch_path(
            Path::new(r"D:\Docs\Private2\note.pdf"),
            Some(false),
            &excludes,
            &app_data
        ));

        // 3. 앱 데이터 폴더
        assert!(should_ignore_watch_path(
            Path::new(r"C:\Users\Tester\AppData\Local\PalgongFinder\index.db"),
            Some(false),
            &excludes,
            &app_data
        ));

        // 4. 대상 확장자가 아닌 파일 vs 대상 파일 vs 폴더
        assert!(should_ignore_watch_path(
            Path::new(r"D:\Docs\temp.tmp"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(should_ignore_watch_path(
            Path::new(r"D:\Docs\~$보고서.docx"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(!should_ignore_watch_path(
            Path::new(r"D:\Docs\보고서.pdf"),
            Some(false),
            &excludes,
            &app_data
        ));
        assert!(!should_ignore_watch_path(
            Path::new(r"D:\Docs\새폴더"),
            Some(true),
            &excludes,
            &app_data
        ));
    }
}
