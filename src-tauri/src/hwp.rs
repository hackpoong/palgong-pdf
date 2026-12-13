use crate::state::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{self, Seek};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use uuid::Uuid;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const HWP_HELPER_CHANGED: &str = "한글 변환 보조 파일이 바뀌어 실행하지 않았어요.";
const SCRIPT_HASH: &str = env!("ONPDF_HWP_SCRIPT_SHA256");
const MODULE_HASH: &str = env!("ONPDF_HWP_MODULE_SHA256");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HwpResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct WorkerLine {
    id: u64,
    ok: Option<bool>,
    error: Option<String>,
    stage: Option<String>,
    access: Option<bool>,
    pid: Option<u32>,
    started: Option<u64>,
    clear: Option<bool>,
    cleared: Option<bool>,
}

#[derive(Clone, Serialize)]
pub struct HwpProgress {
    stage: String,
    access: bool,
}

#[derive(Clone, Copy)]
struct HwpIdentity {
    pid: u32,
    started: u64,
}

pub struct HwpWorker {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    line: Vec<u8>,
    identity: Option<HwpIdentity>,
    clear: Option<(u64, Instant)>,
    initialized: bool,
    _script: File,
    _dll: File,
    module_path: PathBuf,
    registration: Option<ModuleRegistration>,
}

pub struct HwpManager {
    worker: tokio::sync::Mutex<Option<HwpWorker>>,
    seq: AtomicU64,
    gen: AtomicU64,
    quitting: AtomicBool,
    outputs: std::sync::Mutex<HashSet<PathBuf>>,
    requests: std::sync::Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Default for HwpManager {
    fn default() -> Self {
        Self {
            worker: tokio::sync::Mutex::new(None),
            seq: AtomicU64::new(0),
            gen: AtomicU64::new(0),
            quitting: AtomicBool::new(false),
            outputs: std::sync::Mutex::new(HashSet::new()),
            requests: std::sync::Mutex::new(HashMap::new()),
        }
    }
}

pub fn is_hwp_path(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    lower.ends_with(".hwp") || lower.ends_with(".hwpx")
}

pub fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p
    }
}

fn find_script_and_dll(app: &AppHandle) -> Option<(PathBuf, PathBuf)> {
    #[cfg(debug_assertions)]
    {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let script = root.join("resources").join("hwp2pdf.ps1");
        let dll = root
            .join("vendor")
            .join("hwp")
            .join("FilePathCheckerModuleExample.dll");
        if script.is_file() {
            return Some((script, dll));
        }
    }
    let dir = strip_verbatim(app.path().resource_dir().ok()?);
    Some((dir.join("hwp2pdf.ps1"), dir.join("hwp").join("FilePathCheckerModuleExample.dll")))
}

fn verified_file(path: &Path, hash: &str) -> Result<File, &'static str> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::FILE_SHARE_READ;
        options.share_mode(FILE_SHARE_READ.0);
    }
    let mut file = options.open(path).map_err(|_| "helper-changed")?;
    let mut sha = Sha256::new();
    io::copy(&mut file, &mut sha).map_err(|_| "helper-changed")?;
    if format!("{:x}", sha.finalize()) != hash {
        return Err("helper-changed");
    }
    file.rewind().map_err(|_| "helper-changed")?;
    Ok(file)
}

const MODULE_NAME: &str = "FilePathCheckerModuleExample";

#[derive(Default)]
struct ModuleRegistration {
    name: Option<String>,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
}

impl ModuleRegistration {
    fn for_request(
        existing_matches: bool,
        create: impl FnOnce(&str) -> Option<Box<dyn FnOnce() + Send>>,
    ) -> Self {
        if existing_matches {
            return Self { name: Some(MODULE_NAME.into()), cleanup: None };
        }
        // A private value lets simultaneous conversions keep their own registrations.
        let name = format!("PalgongPDF-{}", Uuid::new_v4());
        let Some(cleanup) = create(&name) else { return Self::default() };
        Self { name: Some(name), cleanup: Some(cleanup) }
    }
}

impl Drop for ModuleRegistration {
    fn drop(&mut self) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup();
        }
    }
}

#[cfg(windows)]
fn register_module(path: &Path) -> ModuleRegistration {
    use windows::core::{w, HSTRING};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
        HKEY, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
    };

    if crate::state::is_test_mode() || std::env::var_os("ONPDF_REG_DRYRUN").is_some_and(|v| !v.is_empty()) {
        return ModuleRegistration::default();
    }
    const KEY: windows::core::PCWSTR = w!(r"Software\HNC\HwpAutomation\Modules");
    fn value(name: &HSTRING) -> Option<Vec<u16>> {
        let mut bytes = 0;
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, KEY, name, RRF_RT_REG_SZ, None, None, Some(&mut bytes))
        };
        if status != ERROR_SUCCESS || bytes == 0 || bytes % 2 != 0 {
            return None;
        }
        let mut data = vec![0u16; bytes as usize / 2];
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, KEY, name, RRF_RT_REG_SZ, None, Some(data.as_mut_ptr().cast()), Some(&mut bytes))
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        data.truncate(bytes as usize / 2);
        data.pop();
        Some(data)
    }

    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let existing_matches = value(&HSTRING::from(MODULE_NAME))
        .and_then(|value| PathBuf::from(std::ffi::OsString::from_wide(&value)).canonicalize().ok())
        .is_some_and(|registered| strip_verbatim(registered) == path);
    ModuleRegistration::for_request(existing_matches, |name| {
        let name = HSTRING::from(name);
        let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
        let nul_terminated: Vec<u16> = raw.iter().copied().chain([0]).collect();
        let status = unsafe {
            let mut key = HKEY::default();
            let status = RegCreateKeyW(HKEY_CURRENT_USER, KEY, &mut key);
            if status != ERROR_SUCCESS { return None; }
            let _ = RegCloseKey(key);
            RegSetKeyValueW(HKEY_CURRENT_USER, KEY, &name, REG_SZ.0,
                Some(nul_terminated.as_ptr().cast()), (nul_terminated.len() * 2) as u32)
        };
        if status != ERROR_SUCCESS { return None; }
        Some(Box::new(move || {
            if value(&name).as_ref() == Some(&raw) {
                unsafe { let _ = RegDeleteKeyValueW(HKEY_CURRENT_USER, KEY, &name); }
            }
        }))
    })
}

#[cfg(not(windows))]
fn register_module(_: &Path) -> ModuleRegistration {
    ModuleRegistration::default()
}

fn spawn_worker(app: &AppHandle) -> Result<HwpWorker, &'static str> {
    let (script, module_path) = find_script_and_dll(app).ok_or("helper-changed")?;
    let script = strip_verbatim(script.canonicalize().map_err(|_| "helper-changed")?);
    let module_path = strip_verbatim(module_path.canonicalize().map_err(|_| "helper-changed")?);
    let script_file = verified_file(&script, SCRIPT_HASH)?;
    let dll_file = verified_file(&module_path, MODULE_HASH)?;
    let sys_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let ps_exe = sys_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");

    let mut cmd = Command::new(ps_exe);
    cmd.arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-File")
        .arg(&script)
        .arg("-RegistryManagedByApp");
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|_| "worker")?;
    let stdin = child.stdin.take().ok_or("worker")?;
    let stdout = child.stdout.take().ok_or("worker")?;
    Ok(HwpWorker {
        child,
        stdin: Some(stdin),
        stdout: BufReader::new(stdout),
        line: Vec::new(),
        identity: None,
        clear: None,
        initialized: false,
        _script: script_file,
        _dll: dll_file,
        module_path,
        registration: None,
    })
}

#[cfg(windows)]
fn terminate_owned_hwp(identity: HwpIdentity) {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE,
    };
    unsafe {
        let Ok(process) = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            false,
            identity.pid,
        ) else {
            return;
        };
        let (mut start, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if GetProcessTimes(process, &mut start, &mut exit, &mut kernel, &mut user).is_ok() {
            let actual = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
            if actual == identity.started {
                let _ = TerminateProcess(process, 1);
            }
        }
        let _ = CloseHandle(process);
    }
}

async fn stop_worker_instance(mut worker: HwpWorker, force: bool) {
    drop(worker.stdin.take());
    if force
        || tokio::time::timeout(Duration::from_secs(2), worker.child.wait())
            .await
            .is_err()
    {
        let _ = worker.child.kill().await;
        #[cfg(windows)]
        if let Some(identity) = worker.identity {
            terminate_owned_hwp(identity);
        }
    }
}

async fn stop_current_worker(mgr: &HwpManager) {
    let taken = mgr.worker.lock().await.take();
    if let Some(w) = taken {
        stop_worker_instance(w, false).await;
    }
}

fn schedule_idle_stop(state: &Arc<AppState>, generation: u64) {
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5 * 60)).await;
        let mut guard = state.hwp.worker.lock().await;
        if state.hwp.gen.load(Ordering::SeqCst) == generation
            && !state.hwp.quitting.load(Ordering::SeqCst)
        {
            if let Some(w) = guard.take() {
                stop_worker_instance(w, false).await;
            }
        }
    });
}

fn canceled(state: &AppState, cancel: Option<&AtomicBool>) -> bool {
    state.hwp.quitting.load(Ordering::SeqCst)
        || cancel.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

async fn read_worker(
    worker: &mut HwpWorker,
    state: &AppState,
    cancel: Option<&AtomicBool>,
    deadline: Instant,
    timeout: &'static str,
) -> Result<WorkerLine, &'static str> {
    loop {
        if canceled(state, cancel) {
            return Err("canceled");
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(timeout);
        }
        match tokio::time::timeout(
            remaining.min(Duration::from_millis(100)),
            worker.stdout.read_until(b'\n', &mut worker.line),
        )
        .await
        {
            Err(_) => continue,
            Ok(Ok(n)) if n > 0 => {
                let parsed = serde_json::from_slice(&worker.line);
                worker.line.clear();
                if let Ok(parsed) = parsed {
                    return Ok(parsed);
                }
            }
            _ => return Err("worker"),
        }
    }
}

async fn clear_finished(guard: &mut Option<HwpWorker>, state: &AppState) {
    let Some(worker) = guard.as_mut() else {
        return;
    };
    let Some((id, deadline)) = worker.clear.take() else {
        return;
    };
    let ok = loop {
        match read_worker(worker, state, None, deadline, "timeout").await {
            Ok(line) if line.id == id && line.cleared.is_some() => {
                break line.cleared == Some(true)
            }
            Ok(_) => (),
            Err(_) => break false,
        }
    };
    if !ok {
        if let Some(w) = guard.take() {
            stop_worker_instance(w, true).await;
        }
    } else {
        worker.registration = None;
    }
}

async fn convert_request(
    w: &mut HwpWorker,
    state: &AppState,
    id: u64,
    req_line: &str,
    cancel: Option<&AtomicBool>,
    progress: Option<&Channel<HwpProgress>>,
) -> Result<(), &'static str> {
    let mut stage = if w.initialized { "" } else { "init" };
    let mut access_started: Option<Instant> = None;
    let mut deadline = Instant::now() + Duration::from_secs(if stage == "init" { 90 } else { 30 });
    let send = async {
        let stdin = w.stdin.as_mut().ok_or("worker")?;
        stdin
            .write_all(req_line.as_bytes())
            .await
            .map_err(|_| "worker")?;
        stdin.flush().await.map_err(|_| "worker")
    };
    tokio::time::timeout(deadline.saturating_duration_since(Instant::now()), send)
        .await
        .map_err(|_| {
            if stage == "init" {
                "timeout-init"
            } else {
                "timeout"
            }
        })??;
    loop {
        let code = match stage {
            "init" => "timeout-init",
            "open" => "timeout-open",
            "save" => "timeout-save",
            _ => "timeout",
        };
        let line = read_worker(w, state, cancel, deadline, code).await?;
        if line.id != id {
            continue;
        }
        if let (Some(pid), Some(started)) = (line.pid, line.started) {
            w.identity = Some(HwpIdentity { pid, started });
        }
        if let Some(next) = line.stage.as_deref() {
            let access = line.access.unwrap_or(false);
            if access && access_started.is_none() {
                access_started = Some(Instant::now());
            } else if !access {
                if let Some(t0) = access_started.take() {
                    let ms = t0.elapsed().as_millis() as u64;
                    let key = format!("hwpAccessMs.{}", crate::telemetry::bucket_ms(ms));
                    state.native_telemetry.record(&state.data_dir, &[("hwp.access_wait", 1)], &[(&key, 1)], false);
                }
            }
            let (name, secs) = match next {
                "init" => ("init", 90),
                "module" => ("module", 30),
                "open" => ("open", if access { 300 } else { 120 }),
                "save" => ("save", 180),
                "clear" => ("clear", 30),
                _ => continue,
            };
            if stage != name {
                deadline = Instant::now() + Duration::from_secs(secs);
            }
            stage = name;
            if let Some(progress) = progress {
                let _ = progress.send(HwpProgress {
                    stage: name.into(),
                    access,
                });
            }
        }
        if let Some(ok) = line.ok {
            if let Some(t0) = access_started.take() {
                let ms = t0.elapsed().as_millis() as u64;
                let key = format!("hwpAccessMs.{}", crate::telemetry::bucket_ms(ms));
                state.native_telemetry.record(&state.data_dir, &[("hwp.access_wait", 1)], &[(&key, 1)], false);
            }
            w.initialized |= ok;
            if line.clear == Some(true) {
                w.clear = Some((id, deadline));
            }
            return if ok {
                Ok(())
            } else {
                Err(match line.error.as_deref() {
                    Some("nohwp") => "nohwp",
                    Some("open") => "open",
                    Some("save") => "save",
                    _ => "worker",
                })
            };
        }
    }
}

async fn request_worker(
    app: &AppHandle,
    state: &Arc<AppState>,
    src: Option<&str>,
    out: Option<&str>,
    cancel: Option<&AtomicBool>,
    progress: Option<&Channel<HwpProgress>>,
) -> Result<(), &'static str> {
    if !cfg!(windows) {
        return Err("nohwp");
    }
    let mut guard = loop {
        if canceled(state, cancel) {
            return Err("canceled");
        }
        if let Ok(guard) =
            tokio::time::timeout(Duration::from_millis(100), state.hwp.worker.lock()).await
        {
            if guard.as_ref().is_none_or(|worker| worker.clear.is_none()) {
                break guard;
            }
            drop(guard);
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    if canceled(state, cancel) {
        return Err("canceled");
    }
    let generation = state.hwp.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let id = state.hwp.seq.fetch_add(1, Ordering::SeqCst) + 1;
    for attempt in 0..2 {
        if guard.is_none() {
            *guard = Some(spawn_worker(app)?);
        }
        let worker = guard.as_mut().unwrap();
        worker.registration = src.map(|_| register_module(&worker.module_path));
        let module = worker.registration.as_ref().and_then(|registration| registration.name.as_deref());
        let req_line = serde_json::json!({ "id": id, "src": src, "out": out, "module": module }).to_string() + "\n";
        let result = convert_request(worker, state, id, &req_line, cancel, progress).await;
        if let Err(code) = result {
            if matches!(
                code,
                "worker"
                    | "nohwp"
                    | "canceled"
                    | "timeout"
                    | "timeout-init"
                    | "timeout-open"
                    | "timeout-save"
            ) {
                if let Some(w) = guard.take() {
                    stop_worker_instance(w, code != "nohwp").await;
                }
                if code == "timeout-init" && attempt == 0 && !canceled(state, cancel) {
                    continue;
                }
                return Err(code);
            }
        }
        let clearing = worker.clear.is_some();
        if !clearing { worker.registration = None; }
        drop(guard);
        if clearing {
            let state = Arc::clone(state);
            tauri::async_runtime::spawn(async move {
                let mut guard = state.hwp.worker.lock().await;
                if guard
                    .as_ref()
                    .and_then(|w| w.clear)
                    .is_some_and(|(pending, _)| pending == id)
                {
                    clear_finished(&mut guard, &state).await;
                }
            });
        }
        schedule_idle_stop(state, generation);
        return result;
    }
    unreachable!()
}
pub async fn remove_output(state: &AppState, file: &Path) {
    if tokio::fs::remove_file(file).await.is_ok() || !file.exists() {
        state.hwp.outputs.lock().unwrap().remove(file);
    }
}

pub async fn to_pdf(app: &AppHandle, state: &Arc<AppState>, src: &str) -> HwpResult {
    convert_pdf(app, state, src, None, None).await
}

async fn convert_pdf(
    app: &AppHandle,
    state: &Arc<AppState>,
    src: &str,
    cancel: Option<&AtomicBool>,
    progress: Option<&Channel<HwpProgress>>,
) -> HwpResult {
    if !is_hwp_path(src) || !Path::new(src).is_absolute() {
        return HwpResult {
            ok: false,
            pdf_path: None,
            error: Some("open".to_string()),
        };
    }
    if tokio::fs::metadata(src).await.is_ok_and(|m| crate::files::file_too_large(m.len())) {
        return HwpResult { ok: false, pdf_path: None, error: Some("file-too-large".into()) };
    }
    if state.hwp.quitting.load(Ordering::SeqCst) {
        return HwpResult {
            ok: false,
            pdf_path: None,
            error: Some("worker".to_string()),
        };
    }
    let dir = crate::scratch::root(state).join("hwp");
    let pdf_path = dir.join(format!("{}.pdf", Uuid::new_v4()));
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return HwpResult {
            ok: false,
            pdf_path: None,
            error: Some("save".to_string()),
        };
    }
    state.hwp.outputs.lock().unwrap().insert(pdf_path.clone());
    let out_str = pdf_path.to_string_lossy().into_owned();
    match request_worker(app, state, Some(src), Some(&out_str), cancel, progress).await {
        Ok(()) => HwpResult {
            ok: true,
            pdf_path: Some(out_str),
            error: None,
        },
        Err(code) => {
            remove_output(state, &pdf_path).await;
            HwpResult {
                ok: false,
                pdf_path: None,
                error: Some(code.to_string()),
            }
        }
    }
}

pub async fn save_converted(state: &AppState, src_file: &str, pdf_path: &Path) -> Result<String, ()> {
    let p = Path::new(src_file);
    let selected = crate::files::selected_target(state, p).ok_or(())?;
    let dir = selected.parent().ok_or(())?;
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("document");
    for n in 0usize.. {
        let name = if n == 0 {
            format!("{stem}.pdf")
        } else {
            format!("{stem} ({n}).pdf")
        };
        let dest = dir.join(name);
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dest)
            .await
        {
            Ok(mut f) => {
                let write = async {
                    let mut input = tokio::fs::File::open(pdf_path).await?;
                    tokio::io::copy(&mut input, &mut f).await?;
                    f.flush().await
                }.await;
                drop(f);
                if write.is_err() {
                    let _ = tokio::fs::remove_file(&dest).await;
                    return Err(());
                }
                let dest = strip_verbatim(dest).to_string_lossy().into_owned();
                crate::files::select_files(state, [dest.as_str()]);
                return Ok(dest);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(()),
        }
    }
    Err(())
}

#[tauri::command]
pub async fn hwp_available(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<bool, String> {
    match request_worker(&app, &state, None, None, None, None).await {
        Ok(()) => Ok(true),
        Err("helper-changed") => Err(HWP_HELPER_CHANGED.into()),
        Err(_) => Ok(false),
    }
}

async fn interactive_convert(
    app: &AppHandle,
    state: &Arc<AppState>,
    file: &str,
    request: Option<String>,
    progress: Option<Channel<HwpProgress>>,
) -> HwpResult {
    let Some(request) = request else {
        return to_pdf(app, state, file).await;
    };
    let flag = Arc::new(AtomicBool::new(false));
    state
        .hwp
        .requests
        .lock()
        .unwrap()
        .insert(request.clone(), Arc::clone(&flag));
    let result = convert_pdf(app, state, file, Some(&flag), progress.as_ref()).await;
    state.hwp.requests.lock().unwrap().remove(&request);
    result
}

#[tauri::command]
pub fn hwp_cancel(state: State<'_, Arc<AppState>>, request: String) {
    if let Some(flag) = state.hwp.requests.lock().unwrap().get(&request) {
        flag.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
pub async fn hwp_to_pdf(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file: String,
    request: Option<String>,
    progress: Channel<HwpProgress>,
) -> Result<HwpResult, String> {
    Ok(interactive_convert(&app, &state, &file, request, Some(progress)).await)
}

#[tauri::command]
pub async fn hwp_to_pdf_beside(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file: String,
    request: Option<String>,
    progress: Channel<HwpProgress>,
) -> Result<HwpResult, String> {
    if !crate::files::selected_file(&state, Path::new(&file)) {
        return Ok(HwpResult { ok: false, pdf_path: None, error: Some("write-path".to_string()) });
    }
    let result = interactive_convert(&app, &state, &file, request, Some(progress)).await;
    if !result.ok {
        return Ok(result);
    }
    let Some(tmp_pdf) = result.pdf_path.as_deref() else {
        return Ok(HwpResult {
            ok: false,
            pdf_path: None,
            error: Some("save".to_string()),
        });
    };
    let tmp_path = PathBuf::from(tmp_pdf);
    let saved = save_converted(&state, &file, &tmp_path).await;
    remove_output(&state, &tmp_path).await;
    Ok(match saved {
        Ok(dest) => HwpResult {
            ok: true,
            pdf_path: Some(dest),
            error: None,
        },
        Err(()) => HwpResult {
            ok: false,
            pdf_path: None,
            error: Some("save".to_string()),
        },
    })
}

pub fn shutdown(state: &Arc<AppState>) {
    state.hwp.quitting.store(true, Ordering::SeqCst);
    tauri::async_runtime::block_on(stop_current_worker(&state.hwp));
    let remaining: Vec<PathBuf> = state.hwp.outputs.lock().unwrap().drain().collect();
    for p in remaining {
        let _ = std::fs::remove_file(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn helpers_match_embedded_hash_and_modified_copies_are_rejected() {
        let dir = crate::files::fixture_dir();
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        for (name, source, hash) in [
            ("hwp2pdf.ps1", "resources/hwp2pdf.ps1", SCRIPT_HASH),
            ("FilePathCheckerModuleExample.dll", "vendor/hwp/FilePathCheckerModuleExample.dll", MODULE_HASH),
        ] {
            if hash.is_empty() {
                continue;
            }
            let original = std::fs::read(root.join(source)).unwrap();
            let good = dir.join(name);
            let changed = dir.join(format!("changed-{name}"));
            std::fs::write(&good, &original).unwrap();
            assert!(verified_file(&good, hash).is_ok());
            let mut altered = original;
            altered[0] ^= 1;
            std::fs::write(&changed, altered).unwrap();
            assert_eq!(verified_file(&changed, hash).err(), Some("helper-changed"));
        }
    }

    #[test]
    fn registry_registration_only_removes_own_values_even_on_error() {
        let fake = Arc::new(Mutex::new(HashMap::from([(MODULE_NAME.to_string(), "user.dll")])));
        let create = |name: &str| -> Option<Box<dyn FnOnce() + Send>> {
            assert!(fake.lock().unwrap().insert(name.to_string(), "verified.dll").is_none());
            let (fake, name) = (Arc::clone(&fake), name.to_string());
            Some(Box::new(move || {
                fake.lock().unwrap().remove(&name);
            }))
        };
        let reused = ModuleRegistration::for_request(true, |_| panic!("must preserve registration"));
        assert_eq!(reused.name.as_deref(), Some(MODULE_NAME));
        drop(reused);
        let convert = |success| {
            let registration = ModuleRegistration::for_request(false, create);
            let name = registration.name.as_ref().unwrap();
            assert_eq!(fake.lock().unwrap().get(name), Some(&"verified.dll"));
            if success { Ok(()) } else { Err("conversion failed") }
        };
        assert!(convert(true).is_ok());
        assert_eq!(*fake.lock().unwrap(), HashMap::from([(MODULE_NAME.to_string(), "user.dll")]));
        assert!(convert(false).is_err());
        assert_eq!(*fake.lock().unwrap(), HashMap::from([(MODULE_NAME.to_string(), "user.dll")]));
    }
}
