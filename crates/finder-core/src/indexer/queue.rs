use std::collections::{HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{bounded, unbounded, Receiver, RecvTimeoutError};
use xxhash_rust::xxh3::Xxh3;

use crate::db::{
    set_background_thread_mode, ContentSaveItem, ContentSaveOutcome, DbReader, DbWriter,
    OcrDocLookup, OcrStartResult, PendingFile,
};
use crate::indexer::status::StatusTracker;
use crate::ocr::{is_battery_power, ocr_page_limit, OCR_MAX_PAGES, OCR_MIN_DOC_CHARS};
use crate::worker::{WorkerRequest, WorkerResponse};

const MAX_READ_BYTES: u64 = 200 * 1024 * 1024;
const LARGE_FILE_BYTES: u64 = 50 * 1024 * 1024;
const TXT_MAX_BYTES: u64 = 5 * 1024 * 1024;
const SAVE_BATCH_SIZE: usize = 200;
const PARSE_TIMEOUT: Duration = Duration::from_secs(10);
const ARCHIVE_LIST_TIMEOUT: Duration = Duration::from_secs(20);
const ARCHIVE_MAX_ENTRIES: usize = 5000;
const LARGE_PARSE_TIMEOUT: Duration = Duration::from_secs(300);
const OCR_PAGE_TIMEOUT: Duration = Duration::from_secs(60);
const WORKER_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
const BATTERY_POLL_INTERVAL: Duration = Duration::from_secs(60);

const ZIP_SIG: &[u8] = b"PK\x03\x04";
const OLE_SIG: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Default)]
pub struct SlowCoord {
    pub normal_done: AtomicBool,
    pub slow_done: AtomicBool,
    lock: Mutex<()>,
    cv: Condvar,
}

impl SlowCoord {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn notify_new_work(&self) {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }

    pub fn mark_normal_done(&self) {
        self.normal_done.store(true, Ordering::SeqCst);
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }

    pub fn mark_slow_done(&self) {
        self.slow_done.store(true, Ordering::SeqCst);
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }

    pub fn wait_work_or_timeout(&self, timeout: Duration) {
        let g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.cv.wait_timeout(g, timeout);
    }
}

#[cfg(windows)]
pub(crate) struct JobObject(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for JobObject {}
#[cfg(windows)]
unsafe impl Sync for JobObject {}

#[cfg(windows)]
impl JobObject {
    pub(crate) fn new() -> Option<Self> {
        use windows::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(None, None).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let _ = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            Some(Self(job))
        }
    }

    fn assign(&self, child: &Child) {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let _ = AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle()));
        }
    }
}

#[cfg(windows)]
impl Drop for JobObject {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(not(windows))]
pub(crate) struct JobObject;
#[cfg(not(windows))]
impl JobObject {
    pub(crate) fn new() -> Option<Self> {
        Some(Self)
    }
    fn assign(&self, _child: &Child) {}
}

pub(crate) struct WorkerProc {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    lines_rx: Receiver<Option<String>>,
}

impl WorkerProc {
    fn spawn(exe: &Path, job: Option<&JobObject>, background: bool) -> Result<Self, String> {
        Self::spawn_with(exe, job, background, true)
    }

    /// low_priority: 색인은 낮은 우선순위, 미리보기는 보통 우선순위
    pub(crate) fn spawn_with(
        exe: &Path,
        job: Option<&JobObject>,
        background: bool,
        low_priority: bool,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(exe);
        cmd.arg("--finder-worker");
        if background {
            cmd.arg("--background");
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows::Win32::System::Threading::{
                BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
            };
            let prio = if low_priority { BELOW_NORMAL_PRIORITY_CLASS.0 } else { 0 };
            cmd.creation_flags(prio | CREATE_NO_WINDOW.0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("작업 프로세스 실행 실패: {e}"))?;

        if let Some(j) = job {
            j.assign(&child);
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "작업 프로세스 표준 입력 연결 실패".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "작업 프로세스 표준 출력 연결 실패".to_string())?;

        let (tx, rx) = bounded::<Option<String>>(1);
        std::thread::Builder::new()
            .name("worker-stdout".to_string())
            .spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    match line {
                        Ok(l) => {
                            if tx.send(Some(l)).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let _ = tx.send(None);
            })
            .ok();

        Ok(Self {
            child,
            stdin: BufWriter::new(stdin),
            lines_rx: rx,
        })
    }

    pub(crate) fn request(
        &mut self,
        req: &WorkerRequest,
        timeout: Duration,
    ) -> Result<WorkerResponse, WorkerCallError> {
        if serde_json::to_writer(&mut self.stdin, req).is_err()
            || writeln!(self.stdin).is_err()
            || self.stdin.flush().is_err()
        {
            return Err(WorkerCallError::Crashed);
        }

        match self.lines_rx.recv_timeout(timeout) {
            Ok(Some(line)) => match serde_json::from_str::<WorkerResponse>(&line) {
                Ok(resp) => Ok(resp),
                Err(_) => Err(WorkerCallError::Crashed),
            },
            Ok(None) | Err(RecvTimeoutError::Disconnected) => Err(WorkerCallError::Crashed),
            Err(RecvTimeoutError::Timeout) => Err(WorkerCallError::Timeout),
        }
    }

    pub(crate) fn finish(mut self) {
        drop(self.stdin);
        let _ = self.child.wait();
    }

    pub(crate) fn kill_and_wait(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(crate) enum WorkerCallError {
    Timeout,
    Crashed,
}

struct ContentItemResult {
    save: ContentSaveItem,
    wakes_slow: bool,
}

use crate::parsers::has_drm_marker;

/// 해시 계산과 앞 4KB 읽기
fn hash_and_peek(path: &Path) -> Result<(String, Vec<u8>), String> {
    let mut file = File::open(path).map_err(|_| "파일을 열 수 없음".to_string())?;
    let mut hasher = Xxh3::new();
    let mut buf = [0u8; 65536];
    let mut head = Vec::with_capacity(4096);

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|_| "파일 읽기 실패".to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        if head.len() < 4096 {
            let take = (4096 - head.len()).min(n);
            head.extend_from_slice(&buf[..take]);
        }
    }

    Ok((format!("{:016x}", hasher.digest()), head))
}

enum PreCheck {
    Done {
        status: String,
        error: Option<String>,
    },
    Deduped(i64),
    ArchiveList,
    NeedParse {
        hash: String,
    },
}

fn precheck_file(item: &PendingFile, reader: &DbReader, allow_large: bool) -> PreCheck {
    // 클라우드 전용(OneDrive Files On-Demand) 파일은 열거나 해시하지 않고 이름만 색인(내려받기 유발 금지)
    if crate::paths::is_cloud_only_file(Path::new(&item.path)) {
        return PreCheck::Done {
            status: "name_only".to_string(),
            error: None,
        };
    }
    let meta = match std::fs::metadata(&item.path) {
        Ok(m) => m,
        Err(_) => {
            return PreCheck::Done {
                status: "error".to_string(),
                error: Some("파일을 열 수 없음".to_string()),
            }
        }
    };
    let size = meta.len();
    let ext = item.ext.as_str();
    if ext == "txt" && size > TXT_MAX_BYTES {
        return PreCheck::Done {
            status: "name_only".to_string(),
            error: None,
        };
    }
    if size > MAX_READ_BYTES {
        return PreCheck::Done {
            status: "skipped".to_string(),
            error: None,
        };
    }
    if ext == "csv" && size > TXT_MAX_BYTES {
        return PreCheck::Done {
            status: "skipped".to_string(),
            error: None,
        };
    }
    if crate::paths::index_archive_names_enabled()
        && crate::fileinfo::is_listable_archive(&item.path)
        && !crate::paths::is_name_only_path(&item.path, ext)
    {
        return PreCheck::ArchiveList;
    }
    if crate::paths::is_name_only_ext(ext) || crate::paths::is_name_only_path(&item.path, ext) {
        return PreCheck::Done {
            status: "name_only".to_string(),
            error: None,
        };
    }
    if ext == "tif" || ext == "tiff" {
        return PreCheck::Done {
            status: "pending_ocr".to_string(),
            error: None,
        };
    }
    if !allow_large && size > LARGE_FILE_BYTES {
        return PreCheck::Done {
            status: "pending_large".to_string(),
            error: None,
        };
    }

    let (hash, head) = match hash_and_peek(Path::new(&item.path)) {
        Ok(v) => v,
        Err(e) => {
            return PreCheck::Done {
                status: "error".to_string(),
                error: Some(e),
            }
        }
    };

    if let Ok(Some(doc_id)) = reader.find_doc_by_hash(&hash) {
        return PreCheck::Deduped(doc_id);
    }

    if head.is_empty() {
        return PreCheck::Done {
            status: "no_text".to_string(),
            error: None,
        };
    }

    // 형식·DRM 확인
    match ext {
        "hwpx" | "docx" | "pptx" | "xlsx" => {
            if !head.starts_with(ZIP_SIG) {
                if head.starts_with(OLE_SIG) {
                    // 암호 걸린 Office 문서인지(OLE 속 EncryptedPackage)는 작업 프로세스가 본다
                    return PreCheck::NeedParse { hash };
                }
                let status = if has_drm_marker(&head) {
                    "drm"
                } else {
                    "unreadable"
                };
                return PreCheck::Done {
                    status: status.to_string(),
                    error: None,
                };
            }
        }
        "hwp" | "xls" => {
            if !head.starts_with(OLE_SIG) {
                let status = if has_drm_marker(&head) {
                    "drm"
                } else {
                    "unreadable"
                };
                return PreCheck::Done {
                    status: status.to_string(),
                    error: None,
                };
            }
        }
        "pdf" => {
            let prefix = &head[..head.len().min(1024)];
            if !prefix.windows(5).any(|w| w == b"%PDF-") && has_drm_marker(&head) {
                return PreCheck::Done {
                    status: "drm".to_string(),
                    error: None,
                };
            }
        }
        _ => {}
    }

    PreCheck::NeedParse { hash }
}

fn parse_with_worker(
    proc_opt: &mut Option<WorkerProc>,
    worker_exe: &Path,
    job: Option<&JobObject>,
    background: bool,
    item: &PendingFile,
    hash: String,
    timeout: Duration,
    timeout_status: &str,
    timeout_error: Option<&str>,
) -> ContentItemResult {
    if proc_opt.is_none() {
        match WorkerProc::spawn(worker_exe, job, background) {
            Ok(p) => *proc_opt = Some(p),
            Err(e) => {
                return ContentItemResult {
                    save: ContentSaveItem {
                        file_id: item.id,
                        outcome: ContentSaveOutcome::StatusOnly {
                            status: "error".to_string(),
                            error: Some(e),
                        },
                    },
                    wakes_slow: false,
                };
            }
        }
    }

    let req = WorkerRequest::Parse {
        id: item.id,
        path: item.path.clone(),
        ext: item.ext.clone(),
    };
    let proc = proc_opt.as_mut().unwrap();
    match proc.request(&req, timeout) {
        Ok(resp) => {
            if resp.status == "ok" {
                let mut chunks = resp.chunks;
                if item.ext == "txt" || item.ext == "csv" {
                    cap_chunks(&mut chunks, crate::paths::PLAIN_TEXT_MAX_CHARS);
                }
                ContentItemResult {
                    save: ContentSaveItem {
                        file_id: item.id,
                        outcome: ContentSaveOutcome::Parsed {
                            hash,
                            chunks,
                            sheet_headers: resp.sheet_headers,
                        },
                    },
                    wakes_slow: false,
                }
            } else {
                let st = resp.status;
                let wakes_slow =
                    st == "pending_large" || st == "pending_ocr" || (st == "no_text" && item.ext == "pdf");
                ContentItemResult {
                    save: ContentSaveItem {
                        file_id: item.id,
                        outcome: ContentSaveOutcome::StatusOnly {
                            status: st,
                            error: resp.error,
                        },
                    },
                    wakes_slow,
                }
            }
        }
        Err(WorkerCallError::Timeout) => {
            if let Some(p) = proc_opt.take() {
                p.kill_and_wait();
            }
            ContentItemResult {
                save: ContentSaveItem {
                    file_id: item.id,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: timeout_status.to_string(),
                        error: timeout_error.map(|s| s.to_string()),
                    },
                },
                wakes_slow: timeout_status == "pending_large",
            }
        }
        Err(WorkerCallError::Crashed) => {
            if let Some(p) = proc_opt.take() {
                p.kill_and_wait();
            }
            ContentItemResult {
                save: ContentSaveItem {
                    file_id: item.id,
                    outcome: ContentSaveOutcome::StatusOnly {
                        status: "error".to_string(),
                        error: Some("읽다가 멈춤".to_string()),
                    },
                },
                wakes_slow: false,
            }
        }
    }
}

/// 6-9차: txt·csv는 앞 max_chars 글자까지만 색인 (긴 기록·자료 파일이 색인을 키우지 않게)
fn cap_chunks(chunks: &mut Vec<crate::parsers::WorkerChunk>, max_chars: usize) {
    let mut left = max_chars;
    let mut keep = 0;
    for c in chunks.iter_mut() {
        if left == 0 {
            break;
        }
        let n = c.text.chars().count();
        if n > left {
            let cut = c.text.char_indices().nth(left).map(|(i, _)| i).unwrap_or(c.text.len());
            c.text.truncate(cut);
            left = 0;
        } else {
            left -= n;
        }
        keep += 1;
    }
    chunks.truncate(keep);
}

fn sync_queue_counts_to_status(db_reader: &DbReader, status: &StatusTracker, force: bool) {
    if let Ok(counts) = db_reader.queue_counts() {
        status.mutate(force, |st| {
            st.total = counts.total;
            st.large_pending = counts.large_pending;
            st.large_total = st.large_done + counts.large_pending;
            st.ocr_pending = counts.ocr_pending;
            st.ocr_total = st.ocr_done + counts.ocr_pending;
            st.unread = counts.unread;
        });
    }
}

/// 실행 중인 일반 큐에 접근해 감시된 파일을 맨 앞에 넣기 위한 핸들
#[derive(Clone, Default)]
pub struct NormalQueueSlot {
    active: Arc<Mutex<Option<Arc<Mutex<VecDeque<PendingFile>>>>>>,
}

impl NormalQueueSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, q: Option<Arc<Mutex<VecDeque<PendingFile>>>>) {
        *self.active.lock().unwrap_or_else(|e| e.into_inner()) = q;
    }

    /// 일반 큐가 돌고 있으면 맨 앞에 넣고 true를 반환한다
    pub fn push_front_if_active(&self, items: &[PendingFile]) -> bool {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let Some(q) = guard.as_ref() else {
            return false;
        };
        let mut q_guard = q.lock().unwrap_or_else(|e| e.into_inner());
        // 뒤에서부터 push_front 하면 입력 순서를 유지한 채 맨 앞에 들어간다
        for item in items.iter().rev() {
            q_guard.retain(|x| x.id != item.id);
            q_guard.push_front(item.clone());
        }
        true
    }
}

fn archive_list_with_worker(
    proc_opt: &mut Option<WorkerProc>,
    worker_exe: &Path,
    job: Option<&JobObject>,
    item: &PendingFile,
) -> ContentItemResult {
    let fallback = || ContentItemResult {
        save: ContentSaveItem {
            file_id: item.id,
            outcome: ContentSaveOutcome::StatusOnly {
                status: "name_only".to_string(),
                error: None,
            },
        },
        wakes_slow: false,
    };
    if proc_opt.is_none() {
        match WorkerProc::spawn(worker_exe, job, false) {
            Ok(p) => *proc_opt = Some(p),
            Err(_) => return fallback(),
        }
    }
    let req = WorkerRequest::ArchiveList {
        id: item.id,
        path: item.path.clone(),
        max_entries: ARCHIVE_MAX_ENTRIES,
    };
    let proc = proc_opt.as_mut().unwrap();
    match proc.request(&req, ARCHIVE_LIST_TIMEOUT) {
        Ok(resp) if resp.status == "ok" => {
            let entries: Vec<crate::fileinfo::ArchiveIndexEntry> = resp
                .value
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            ContentItemResult {
                save: ContentSaveItem {
                    file_id: item.id,
                    outcome: ContentSaveOutcome::ArchiveEntries(entries),
                },
                wakes_slow: false,
            }
        }
        Ok(_) => fallback(),
        Err(WorkerCallError::Timeout | WorkerCallError::Crashed) => {
            if let Some(p) = proc_opt.take() {
                p.kill_and_wait();
            }
            fallback()
        }
    }
}

fn process_one_pending_item(
    item: &PendingFile,
    reader: &DbReader,
    proc_opt: &mut Option<WorkerProc>,
    worker_exe: &Path,
    job: Option<&JobObject>,
) -> ContentItemResult {
    match precheck_file(item, reader, false) {
        PreCheck::Done { status, error } => {
            let wakes_slow = status == "pending_large"
                || status == "pending_ocr"
                || (status == "no_text" && item.ext == "pdf");
            ContentItemResult {
                save: ContentSaveItem {
                    file_id: item.id,
                    outcome: ContentSaveOutcome::StatusOnly { status, error },
                },
                wakes_slow,
            }
        }
        PreCheck::Deduped(doc_id) => ContentItemResult {
            save: ContentSaveItem {
                file_id: item.id,
                outcome: ContentSaveOutcome::LinkDoc(doc_id),
            },
            wakes_slow: false,
        },
        PreCheck::ArchiveList => archive_list_with_worker(proc_opt, worker_exe, job, item),
        PreCheck::NeedParse { hash } => parse_with_worker(
            proc_opt,
            worker_exe,
            job,
            false,
            item,
            hash,
            PARSE_TIMEOUT,
            "pending_large",
            None,
        ),
    }
}

/// 실시간 감시·새 폴더 추가 등에서 나온 소량 대기 파일을 바로 색인한다
pub fn index_pending_items(
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    items: &[PendingFile],
) {
    if items.is_empty() || status.is_cancelled() {
        return;
    }
    let job = JobObject::new();
    let mut proc_opt: Option<WorkerProc> = None;
    let mut batch = Vec::with_capacity(items.len().min(SAVE_BATCH_SIZE));

    for item in items {
        status.wait_if_paused();
        if status.is_cancelled() {
            break;
        }
        let res = process_one_pending_item(item, db_reader, &mut proc_opt, worker_exe, job.as_ref());
        batch.push(res.save);
        if batch.len() >= SAVE_BATCH_SIZE {
            let _ = db_writer.save_content_batch(std::mem::take(&mut batch));
        }
    }
    if !batch.is_empty() {
        let _ = db_writer.save_content_batch(batch);
    }
    if let Some(p) = proc_opt.take() {
        p.finish();
    }
    sync_queue_counts_to_status(db_reader, status, true);
}

/// 본문 읽기 큐 실행 (일반 큐)
pub fn run_content_queue(
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    coord: Option<&SlowCoord>,
) {
    run_content_queue_with_slot(db_writer, db_reader, status, worker_exe, coord, None);
}

pub fn run_content_queue_with_slot(
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    coord: Option<&SlowCoord>,
    slot: Option<&NormalQueueSlot>,
) {
    let Ok(pending) = db_reader.pending_files() else {
        return;
    };
    let content_total = pending.len();
    if content_total == 0 {
        return;
    }

    let initial_counts = db_reader.queue_counts().unwrap_or_default();
    status.mutate(true, |st| {
        st.stage = "content".to_string();
        st.current.clear();
        st.content_done = 0;
        st.content_total = content_total;
        st.large_pending = initial_counts.large_pending;
        st.large_total = st.large_done + initial_counts.large_pending;
        st.ocr_pending = initial_counts.ocr_pending;
        st.ocr_total = st.ocr_done + initial_counts.ocr_pending;
        st.unread = initial_counts.unread;
    });

    let num_workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .saturating_sub(1)
        .clamp(1, 4);

    let queue = Arc::new(Mutex::new(VecDeque::from(pending)));
    if let Some(s) = slot {
        s.set(Some(queue.clone()));
    }
    let job = Arc::new(JobObject::new());
    let (res_tx, res_rx) = unbounded::<ContentItemResult>();

    std::thread::scope(|s| {
        for idx in 0..num_workers {
            let q = queue.clone();
            let job_ref = job.clone();
            let tx = res_tx.clone();
            let sibling_reader = db_reader.open_sibling().ok();

            std::thread::Builder::new()
                .name(format!("content-worker-{idx}"))
                .spawn_scoped(s, move || {
                    let reader = match sibling_reader {
                        Some(r) => r,
                        None => return,
                    };
                    let mut proc_opt: Option<WorkerProc> = None;

                    loop {
                        status.wait_if_paused();
                        if status.is_cancelled() {
                            break;
                        }
                        let item = {
                            let mut guard = q.lock().unwrap_or_else(|e| e.into_inner());
                            guard.pop_front()
                        };
                        let Some(item) = item else {
                            break;
                        };

                        let result = process_one_pending_item(
                            &item,
                            &reader,
                            &mut proc_opt,
                            worker_exe,
                            job_ref.as_ref().as_ref(),
                        );

                        if tx.send(result).is_err() {
                            break;
                        }
                    }

                    if let Some(p) = proc_opt.take() {
                        p.finish();
                    }
                })
                .ok();
        }
        drop(res_tx);

        // 결과 수집 및 200개씩 묶어 DB 저장
        let mut batch = Vec::with_capacity(SAVE_BATCH_SIZE);
        let mut batch_wakes_slow = false;
        let mut last_flush = Instant::now();
        let mut content_done = 0usize;

        let flush_batch = |batch: &mut Vec<ContentSaveItem>, wakes: &mut bool| {
            if batch.is_empty() {
                return;
            }
            let _ = db_writer.save_content_batch(std::mem::take(batch));
            if *wakes {
                *wakes = false;
                if let Some(c) = coord {
                    c.notify_new_work();
                }
            }
            sync_queue_counts_to_status(db_reader, status, false);
        };

        loop {
            match res_rx.recv_timeout(Duration::from_secs(2)) {
                Ok(item) => {
                    content_done += 1;
                    batch_wakes_slow |= item.wakes_slow;
                    batch.push(item.save);

                    if batch.len() >= SAVE_BATCH_SIZE {
                        flush_batch(&mut batch, &mut batch_wakes_slow);
                        last_flush = Instant::now();
                    }

                    status.mutate(false, |st| {
                        st.stage = "content".to_string();
                        st.content_done = content_done;
                        st.content_total = content_total.max(content_done);
                    });
                }
                Err(RecvTimeoutError::Timeout) => {
                    if !batch.is_empty() && last_flush.elapsed() >= Duration::from_secs(2) {
                        flush_batch(&mut batch, &mut batch_wakes_slow);
                        last_flush = Instant::now();
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }

        flush_batch(&mut batch, &mut batch_wakes_slow);
        status.mutate(true, |st| {
            st.content_done = content_done;
        });
        sync_queue_counts_to_status(db_reader, status, true);
    });
    if let Some(s) = slot {
        s.set(None);
    }
}

/// 큰 파일 큐 실행 (작업 프로세스 1개, 백그라운드 모드, 파일당 5분 제한)
pub fn run_large_queue(
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    coord: &SlowCoord,
) {
    set_background_thread_mode(true);
    let job = JobObject::new();
    let mut proc_opt: Option<WorkerProc> = None;
    let mut processed_ids: HashSet<i64> = HashSet::new();
    let mut large_done = 0usize;

    loop {
        status.wait_if_slow_paused();
        if status.is_cancelled() {
            break;
        }
        let items: Vec<PendingFile> = db_reader
            .large_pending_files()
            .unwrap_or_default()
            .into_iter()
            .filter(|it| !processed_ids.contains(&it.id))
            .collect();

        if items.is_empty() {
            status.mutate(true, |st| {
                st.large_done = large_done;
                st.large_pending = 0;
                st.large_total = large_done;
            });
            if coord.normal_done.load(Ordering::Acquire) || status.is_cancelled() {
                break;
            }
            coord.wait_work_or_timeout(Duration::from_secs(2));
            continue;
        }

        sync_queue_counts_to_status(db_reader, status, true);

        for item in items {
            status.wait_if_slow_paused();
            if status.is_cancelled() {
                break;
            }
            let item_start = Instant::now();
            let result = match precheck_file(&item, db_reader, true) {
                PreCheck::Done { status, error } => ContentItemResult {
                    save: ContentSaveItem {
                        file_id: item.id,
                        outcome: ContentSaveOutcome::StatusOnly { status, error },
                    },
                    wakes_slow: false,
                },
                PreCheck::Deduped(doc_id) => ContentItemResult {
                    save: ContentSaveItem {
                        file_id: item.id,
                        outcome: ContentSaveOutcome::LinkDoc(doc_id),
                    },
                    wakes_slow: false,
                },
                PreCheck::ArchiveList => archive_list_with_worker(
                    &mut proc_opt,
                    worker_exe,
                    job.as_ref(),
                    &item,
                ),
                PreCheck::NeedParse { hash } => parse_with_worker(
                    &mut proc_opt,
                    worker_exe,
                    job.as_ref(),
                    true,
                    &item,
                    hash,
                    LARGE_PARSE_TIMEOUT,
                    "error",
                    Some("너무 오래 걸림"),
                ),
            };

            let _ = db_writer.save_content_batch(vec![result.save]);
            crate::indexer::status::metrics::record_large_file(item_start.elapsed().as_millis() as u64);
            if result.wakes_slow {
                coord.notify_new_work();
            }
            processed_ids.insert(item.id);
            large_done += 1;

            let counts = db_reader.queue_counts().unwrap_or_default();
            status.mutate(true, |st| {
                st.large_done = large_done;
                st.large_pending = counts.large_pending;
                st.large_total = large_done + counts.large_pending;
                st.ocr_pending = counts.ocr_pending;
                st.ocr_total = st.ocr_done + counts.ocr_pending;
                st.unread = counts.unread;
            });
        }
    }

    if let Some(p) = proc_opt.take() {
        p.finish();
    }
    set_background_thread_mode(false);
}

/// 스캔 파일 큐 실행 (작업 프로세스 1개, 백그라운드 모드, 쪽당 60초 제한, 문서당 앞 30쪽)
pub fn run_ocr_queue(
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    coord: &SlowCoord,
    large_done_flag: &AtomicBool,
) {
    if !status.snapshot().ocr_available {
        return;
    }

    set_background_thread_mode(true);
    let job = JobObject::new();
    let mut proc_opt: Option<WorkerProc> = None;
    let mut attempted_ids: HashSet<i64> = HashSet::new();
    let mut ocr_done = 0usize;

    loop {
        status.wait_if_slow_paused();
        if status.is_cancelled() {
            break;
        }
        let items: Vec<crate::db::OcrPendingFile> = db_reader
            .ocr_pending_files()
            .unwrap_or_default()
            .into_iter()
            .filter(|it| !attempted_ids.contains(&it.id))
            .collect();

        if items.is_empty() {
            status.mutate(true, |st| {
                st.ocr_done = ocr_done;
                st.ocr_pending = 0;
                st.ocr_total = ocr_done;
            });
            if (coord.normal_done.load(Ordering::Acquire)
                && large_done_flag.load(Ordering::Acquire))
                || status.is_cancelled()
            {
                break;
            }
            coord.wait_work_or_timeout(Duration::from_secs(2));
            continue;
        }

        sync_queue_counts_to_status(db_reader, status, true);

        for item in items {
            status.wait_if_slow_paused();
            if status.is_cancelled() {
                break;
            }
            let ocr_start = Instant::now();
            process_one_ocr_file(
                &item,
                db_writer,
                db_reader,
                status,
                worker_exe,
                job.as_ref(),
                &mut proc_opt,
            );
            crate::indexer::status::metrics::record_ocr_file(ocr_start.elapsed().as_millis() as u64);
            attempted_ids.insert(item.id);
            ocr_done += 1;

            let counts = db_reader.queue_counts().unwrap_or_default();
            status.mutate(true, |st| {
                st.ocr_done = ocr_done;
                st.ocr_pending = counts.ocr_pending;
                st.ocr_total = ocr_done + counts.ocr_pending;
                st.large_pending = counts.large_pending;
                st.large_total = st.large_done + counts.large_pending;
                st.unread = counts.unread;
            });
        }
    }

    if let Some(p) = proc_opt.take() {
        p.finish();
    }
    set_background_thread_mode(false);
}

fn save_status_only(db_writer: &DbWriter, file_id: i64, status: &str, error: Option<String>) {
    let _ = db_writer.save_content_batch(vec![ContentSaveItem {
        file_id,
        outcome: ContentSaveOutcome::StatusOnly {
            status: status.to_string(),
            error,
        },
    }]);
}

fn ensure_worker<'a>(
    proc_opt: &'a mut Option<WorkerProc>,
    worker_exe: &Path,
    job: Option<&JobObject>,
) -> Result<&'a mut WorkerProc, String> {
    if proc_opt.is_none() {
        *proc_opt = Some(WorkerProc::spawn(worker_exe, job, true)?);
    }
    Ok(proc_opt.as_mut().unwrap())
}

fn process_one_ocr_file(
    item: &crate::db::OcrPendingFile,
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    worker_exe: &Path,
    job: Option<&JobObject>,
    proc_opt: &mut Option<WorkerProc>,
) {
    if crate::paths::is_cloud_only_file(Path::new(&item.path)) {
        save_status_only(db_writer, item.id, "name_only", None);
        return;
    }
    let meta = match std::fs::metadata(&item.path) {
        Ok(m) => m,
        Err(_) => {
            save_status_only(db_writer, item.id, "error", Some("파일을 열 수 없음".to_string()));
            return;
        }
    };
    if meta.len() > MAX_READ_BYTES {
        save_status_only(db_writer, item.id, "skipped", None);
        return;
    }

    let (hash, head) = match hash_and_peek(Path::new(&item.path)) {
        Ok(v) => v,
        Err(e) => {
            save_status_only(db_writer, item.id, "error", Some(e));
            return;
        }
    };

    if head.is_empty() {
        if let Ok(OcrStartResult::Active { doc_id, .. }) =
            db_writer.start_ocr_doc(item.id, hash, 0, false)
        {
            let _ = db_writer.finish_ocr_doc(item.id, doc_id, OCR_MIN_DOC_CHARS, now_unix_ms());
        }
        return;
    }

    let (doc_id, start_page, target_pages) = match db_reader.find_ocr_doc_state(&hash) {
        Ok(Some(OcrDocLookup::ReadyOk(doc_id))) => {
            let _ = db_writer.link_ocr_doc(item.id, doc_id, Some("ok".to_string()));
            return;
        }
        Ok(Some(OcrDocLookup::ReadyNoText(doc_id))) => {
            let _ = db_writer.link_ocr_doc(item.id, doc_id, Some("no_text".to_string()));
            return;
        }
        Ok(Some(OcrDocLookup::InProgress {
            doc_id,
            pages_total,
            pages_done,
            ..
        })) => {
            let _ = db_writer.link_ocr_doc(item.id, doc_id, None);
            let (limit, _) = ocr_page_limit(pages_total);
            (doc_id, pages_done.min(limit), limit)
        }
        _ => {
            let worker = match ensure_worker(proc_opt, worker_exe, job) {
                Ok(w) => w,
                Err(e) => {
                    save_status_only(db_writer, item.id, "error", Some(e));
                    return;
                }
            };
            let init_req = WorkerRequest::OcrInit {
                id: item.id,
                path: item.path.clone(),
                ext: item.ext.clone(),
            };
            let pages_total = match worker.request(&init_req, OCR_PAGE_TIMEOUT) {
                Ok(resp) if resp.status == "ok" => resp.pages.unwrap_or(0),
                Ok(resp) if resp.status == "no_text" => {
                    if let Ok(OcrStartResult::Active { doc_id, .. }) =
                        db_writer.start_ocr_doc(item.id, hash, 0, false)
                    {
                        let _ = db_writer.finish_ocr_doc(
                            item.id,
                            doc_id,
                            OCR_MIN_DOC_CHARS,
                            now_unix_ms(),
                        );
                    }
                    return;
                }
                Ok(resp) => {
                    save_status_only(db_writer, item.id, &resp.status, resp.error);
                    return;
                }
                Err(WorkerCallError::Timeout) => {
                    if let Some(p) = proc_opt.take() {
                        p.kill_and_wait();
                    }
                    save_status_only(
                        db_writer,
                        item.id,
                        "error",
                        Some("너무 오래 걸림".to_string()),
                    );
                    return;
                }
                Err(WorkerCallError::Crashed) => {
                    if let Some(p) = proc_opt.take() {
                        p.kill_and_wait();
                    }
                    save_status_only(
                        db_writer,
                        item.id,
                        "error",
                        Some("읽다가 멈춤".to_string()),
                    );
                    return;
                }
            };

            let (limit, partial) = ocr_page_limit(pages_total);
            match db_writer.start_ocr_doc(item.id, hash, pages_total, partial) {
                Ok(OcrStartResult::ReadyOk(_)) | Ok(OcrStartResult::ReadyNoText(_)) => return,
                Ok(OcrStartResult::Active {
                    doc_id, pages_done, ..
                }) => (doc_id, pages_done.min(limit), limit.min(OCR_MAX_PAGES)),
                Err(e) => {
                    save_status_only(db_writer, item.id, "error", Some(e));
                    return;
                }
            }
        }
    };

    for page_idx in start_page..target_pages {
        status.wait_if_slow_paused();
        if status.is_cancelled() {
            return;
        }
        let Ok(worker) = ensure_worker(proc_opt, worker_exe, job) else {
            let _ = db_writer.save_ocr_page(doc_id, page_idx + 1, None);
            continue;
        };
        let req = WorkerRequest::OcrPage {
            id: item.id,
            path: item.path.clone(),
            ext: item.ext.clone(),
            page_index: page_idx,
        };
        match worker.request(&req, OCR_PAGE_TIMEOUT) {
            Ok(resp) if resp.status == "ok" => {
                let _ = db_writer.save_ocr_page(doc_id, page_idx + 1, resp.text);
            }
            Ok(_) => {
                let _ = db_writer.save_ocr_page(doc_id, page_idx + 1, None);
            }
            Err(WorkerCallError::Timeout) | Err(WorkerCallError::Crashed) => {
                if let Some(p) = proc_opt.take() {
                    p.kill_and_wait();
                }
                // 쪽 하나당 60초 제한 초과 또는 크래시 시 해당 쪽만 건너뛰고 진행 기록
                let _ = db_writer.save_ocr_page(doc_id, page_idx + 1, None);
            }
        }
    }

    if let Some(worker) = proc_opt.as_mut() {
        if worker
            .request(&WorkerRequest::OcrClose, WORKER_CLOSE_TIMEOUT)
            .is_err()
        {
            if let Some(p) = proc_opt.take() {
                p.kill_and_wait();
            }
        }
    }

    let _ = db_writer.finish_ocr_doc(item.id, doc_id, OCR_MIN_DOC_CHARS, now_unix_ms());
}

/// 60초마다 배터리 여부를 확인해 느린 큐만 일시정지/재개한다
pub fn run_battery_monitor(status: &StatusTracker, coord: &SlowCoord) {
    status.set_battery_paused(is_battery_power());
    while !coord.slow_done.load(Ordering::Acquire) && !status.is_cancelled() {
        coord.wait_work_or_timeout(BATTERY_POLL_INTERVAL);
        if coord.slow_done.load(Ordering::Acquire) || status.is_cancelled() {
            break;
        }
        status.set_battery_paused(is_battery_power());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn offline_cloud_file_returns_name_only_in_precheck() {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_OFFLINE,
        };

        let root = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\cloud-precheck-test");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("cloud_only.pdf");
        std::fs::write(&file, b"%PDF-1.4 stub").unwrap();

        let wide: Vec<u16> = file
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe { SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_ATTRIBUTE_OFFLINE) }.unwrap();

        assert!(crate::paths::is_cloud_only_file(&file));

        let db_path = root.join("idx.db");
        let (_writer, reader) = crate::db::open_db(&db_path).unwrap();
        let pending = PendingFile {
            id: 1,
            path: file.to_string_lossy().into_owned(),
            ext: "pdf".to_string(),
            size: 13,
            mtime: 0,
        };
        match precheck_file(&pending, &reader, false) {
            PreCheck::Done { status, error } => {
                assert_eq!(status, "name_only");
                assert_eq!(error, None);
            }
            _ => panic!("클라우드 전용 파일은 name_only로 바로 끝나야 합니다"),
        }
        let _ = unsafe { SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_ATTRIBUTE_NORMAL) };
        let _ = std::fs::remove_dir_all(&root);
    }
}
