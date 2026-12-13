use crate::net::{set_update_reach, Reach};
use crate::state::{flush_state, save_state_soon, AppState};
use serde::Serialize;
use serde_json::json;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const FIRST_CHECK: Duration = Duration::from_secs(30);
const FIRST_CHECK_AFTER_CHANGE: Duration = Duration::from_secs(5);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const UPDATE_FAILED: &str = "업데이트를 설치하지 못했어요";

pub fn initial_check_delay(last_run: Option<&str>, current: &str) -> Duration {
    if last_run.is_some_and(|v| v == current) {
        FIRST_CHECK
    } else {
        FIRST_CHECK_AFTER_CHANGE
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLastCheck {
    pub status: String,
    pub at: String,
    pub version: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub configured: bool,
    pub last_check: Option<UpdateLastCheck>,
    pub downloaded_version: Option<String>,
}

#[derive(Default)]
pub struct UpdateManager {
    configured: std::sync::atomic::AtomicBool,
    last_check: Mutex<Option<UpdateLastCheck>>,
    downloaded: Mutex<Option<(Update, Vec<u8>)>>,
    downloaded_at: Mutex<Option<std::time::Instant>>,
    check_gate: tokio::sync::Mutex<()>,
}

impl UpdateManager {
    fn info(&self) -> UpdateInfo {
        UpdateInfo {
            configured: self.configured.load(Ordering::SeqCst),
            last_check: self.last_check.lock().unwrap().clone(),
            downloaded_version: self.downloaded.lock().unwrap().as_ref()
                .map(|(update, _)| update.version.clone()),
        }
    }

    fn checked(&self, app: &AppHandle, status: &str, version: Option<String>) {
        *self.last_check.lock().unwrap() = Some(UpdateLastCheck {
            status: status.to_string(),
            at: iso_now(),
            version,
        });
        let payload = self.info();
        for label in ["main", crate::finder::LABEL] {
            if let Some(win) = app.get_webview_window(label) {
                let _ = win.emit("app:update-status", payload.clone());
            }
        }
    }
}

fn iso_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let d = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = d.as_secs();
    let ms = d.subsec_millis();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil-from-days (1970-01-01 기준)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{ms:03}Z")
}

pub(crate) fn env_update_url() -> Option<String> {
    std::env::var("ONPDF_UPDATE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn config_has_endpoints(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("endpoints"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|e| e.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false))
        })
        .unwrap_or(false)
}

pub fn init_updates(app: &AppHandle, state: &Arc<AppState>) {
    let current_version = app.package_info().version.to_string();
    let delay = {
        let mut store = state.data.lock().unwrap();
        let last_run = store
            .state
            .get("lastRunVersion")
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let delay = initial_check_delay(last_run.as_deref(), &current_version);
        if last_run.as_deref() != Some(current_version.as_str()) {
            if let Some(obj) = store.state.as_object_mut() {
                obj.insert("lastRunVersion".to_string(), json!(current_version));
                store.dirty = true;
            }
        }
        delay
    };
    save_state_soon(state);

    let env_url = env_update_url();
    let configured = env_url.is_some()
        || (!crate::state::is_test_mode() && !cfg!(debug_assertions) && config_has_endpoints(app));
    state.update.configured.store(configured, Ordering::SeqCst);
    if !configured {
        state.native_telemetry.record(&state.data_dir, &[("update.check.auto.unconfigured", 1)], &[], false);
        return;
    }

    let app_handle = app.clone();
    let state_cloned = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        loop {
            check_once(&app_handle, &state_cloned, false).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

enum DownloadOutcome {
    UpToDate,
    Downloaded(String),
    AlreadyDownloaded(String),
}

async fn check_once(app: &AppHandle, state: &AppState, manual: bool) {
    let manager = &state.update;
    let _check = manager.check_gate.lock().await;
    let kind = if manual { "manual" } else { "auto" };
    match download_update(app, manager).await {
        Ok(DownloadOutcome::Downloaded(version)) => {
            set_update_reach(app, state, Reach::Ok);
            manager.checked(app, "downloaded", Some(version));
            let key = format!("update.check.{kind}.downloaded");
            state.native_telemetry.record(&state.data_dir, &[(&key, 1)], &[], false);
        }
        Ok(DownloadOutcome::AlreadyDownloaded(version)) => {
            set_update_reach(app, state, Reach::Ok);
            manager.checked(app, "downloaded", Some(version));
            let key = format!("update.check.{kind}.already");
            state.native_telemetry.record(&state.data_dir, &[(&key, 1)], &[], false);
        }
        Ok(DownloadOutcome::UpToDate) => {
            set_update_reach(app, state, Reach::Ok);
            manager.checked(app, "up-to-date", None);
            let key = format!("update.check.{kind}.latest");
            state.native_telemetry.record(&state.data_dir, &[(&key, 1)], &[], false);
        }
        Err(_) => {
            set_update_reach(app, state, Reach::No);
            manager.checked(app, "error", None);
            let key = format!("update.check.{kind}.error");
            state.native_telemetry.record(&state.data_dir, &[(&key, 1)], &[], false);
        }
    };
}

pub(crate) fn updater_endpoint_url(app: &AppHandle) -> Option<url::Url> {
    if let Some(raw) = env_update_url() {
        return url::Url::parse(&raw).ok();
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("endpoints"))
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.iter().filter_map(|e| e.as_str()).find(|s| !s.trim().is_empty()))
        .and_then(|s| url::Url::parse(s.trim()).ok())
}

async fn download_update(app: &AppHandle, manager: &UpdateManager) -> Result<DownloadOutcome, ()> {
    let test = crate::state::is_test_mode();
    let mut builder = app.updater_builder().timeout(Duration::from_secs(60));
    if let Some(raw) = env_update_url() {
        let endpoint = url::Url::parse(&raw).map_err(|_| ())?;
        if test {
            if endpoint.scheme() != "https" || endpoint.host_str() != Some("127.0.0.1") {
                return Err(());
            }
            // 로컬 시험 서버의 자체 서명 인증서만 허용한다.
            builder = builder.no_proxy().configure_client(|c| c.danger_accept_invalid_certs(true));
        } else if let Some(proxy_url) = crate::proxy::resolve_proxy_for_url(&endpoint) {
            builder = builder.proxy(proxy_url);
        } else {
            builder = builder.no_proxy();
        }
        builder = builder.endpoints(vec![endpoint]).map_err(|_| ())?;
    } else if let Some(endpoint) = updater_endpoint_url(app) {
        if let Some(proxy_url) = crate::proxy::resolve_proxy_for_url(&endpoint) {
            builder = builder.proxy(proxy_url);
        } else {
            builder = builder.no_proxy();
        }
    }
    let updater = builder.build().map_err(|_| ())?;
    let Some(update) = updater.check().await.map_err(|_| ())? else {
        return Ok(DownloadOutcome::UpToDate);
    };
    if update.download_url.scheme() != "https"
        || (test && update.download_url.host_str() != Some("127.0.0.1"))
    {
        return Err(());
    }
    let version = update.version.clone();
    let already = manager.downloaded.lock().unwrap().as_ref()
        .is_some_and(|(saved, _)| saved.version == version && saved.signature == update.signature);
    if !already {
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| ())?;
        *manager.downloaded.lock().unwrap() = Some((update, bytes));
        *manager.downloaded_at.lock().unwrap() = Some(std::time::Instant::now());
        Ok(DownloadOutcome::Downloaded(version))
    } else {
        Ok(DownloadOutcome::AlreadyDownloaded(version))
    }
}

#[tauri::command]
pub fn app_update_info(state: State<'_, Arc<AppState>>) -> UpdateInfo {
    state.update.info()
}

#[tauri::command]
pub async fn app_check_update(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<UpdateInfo, ()> {
    if state.update.configured.load(Ordering::SeqCst) {
        check_once(&app, &state, true).await;
    }
    Ok(state.update.info())
}

#[tauri::command]
pub fn app_install_update(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<bool, String> {
    let downloaded = state.update.downloaded.lock().unwrap();
    let Some((update, bytes)) = downloaded.as_ref() else {
        return Ok(false);
    };
    let wait_ms = state
        .update
        .downloaded_at
        .lock()
        .unwrap()
        .map(|t| t.elapsed().as_millis() as u64);
    if let Some(ms) = wait_ms {
        let key = format!("updateWaitMs.{}", crate::telemetry::bucket_ms(ms));
        state.native_telemetry.record(&state.data_dir, &[("update.install.trigger", 1)], &[(&key, 1)], true);
    } else {
        state.native_telemetry.record(&state.data_dir, &[("update.install.trigger", 1)], &[], true);
    }
    flush_state(&state);
    let result = update.verify(bytes).map_err(|_| ()).and_then(|()| launch_installer(&state, bytes));
    drop(downloaded);
    if result.is_err() {
        // 받아 둔 업데이트를 버린다: 남겨 두면 창을 닫을 때마다 다시 실패해 닫히지 않는다
        state.update.downloaded.lock().unwrap().take();
        state.update.checked(&app, "error", None);
        return Err(UPDATE_FAILED.into());
    }
    if !crate::state::is_test_mode() {
        app.exit(0);
    }
    Ok(true)
}

#[cfg(windows)]
fn launch_installer(state: &AppState, bytes: &[u8]) -> Result<(), ()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    // 창을 닫을 때 조용히(/S) 제자리 업데이트한다. 다시 켜지 않고(/R 없음) 다음 실행부터 새 버전이 된다.
    const ARGS: &str = "/S /UPDATE";
    if crate::state::is_test_mode() {
        if std::env::var_os("ONPDF_USERDATA").is_none_or(|v| v.is_empty()) {
            return Err(());
        }
        return std::fs::write(state.data_dir.join("update-installer-args.txt"), ARGS).map_err(|_| ());
    }

    let dir = std::env::temp_dir().join(format!("palgongpdf-update-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).map_err(|_| ())?;
    let exe = dir.join("PalgongPDF-Setup.exe");
    let result = std::fs::write(&exe, bytes).map_err(|_| ()).and_then(|()| {
        let file: Vec<_> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
        let args: Vec<_> = ARGS.encode_utf16().chain(Some(0)).collect();
        let result = unsafe {
            ShellExecuteW(None, w!("open"), PCWSTR(file.as_ptr()), PCWSTR(args.as_ptr()), PCWSTR::null(), SW_SHOWNORMAL)
        };
        if result.0 as isize > 32 { Ok(()) } else { Err(()) }
    });
    if result.is_err() {
        let _ = std::fs::remove_file(exe);
        let _ = std::fs::remove_dir(dir);
    }
    result
}

#[cfg(not(windows))]
fn launch_installer(_state: &AppState, _bytes: &[u8]) -> Result<(), ()> {
    Err(())
}

fn write_latest_status(path: Option<&std::path::Path>, text: &str) {
    if let Some(p) = path {
        let _ = std::fs::write(p, text);
    }
}

pub fn run_install_latest(app: &AppHandle, status_file: Option<std::path::PathBuf>) -> i32 {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return 0;
    };
    rt.block_on(install_latest_async(app, status_file.as_deref()))
}

async fn install_latest_async(app: &AppHandle, status_file: Option<&std::path::Path>) -> i32 {
    let start = std::time::Instant::now();
    let test = crate::state::is_test_mode();
    let endpoint = if let Some(raw) = env_update_url() {
        let Ok(url) = url::Url::parse(&raw) else {
            return 0;
        };
        if test && (url.scheme() != "https" || url.host_str() != Some("127.0.0.1")) {
            return 0;
        }
        url
    } else if !test && !cfg!(debug_assertions) {
        let Some(url) = updater_endpoint_url(app) else {
            return 0;
        };
        url
    } else {
        return 0;
    };

    let mut builder = app.updater_builder().timeout(Duration::from_secs(60));
    if test {
        builder = builder
            .no_proxy()
            .configure_client(|c| {
                c.danger_accept_invalid_certs(true)
                    .connect_timeout(Duration::from_secs(5))
            });
        if let Ok(pk) = std::env::var("ONPDF_UPDATE_PUBKEY") {
            let pk = pk.trim();
            if !pk.is_empty() {
                builder = builder.pubkey(pk);
            }
        }
    } else {
        builder = builder.configure_client(|c| c.connect_timeout(Duration::from_secs(5)));
        if let Some(proxy_url) = crate::proxy::resolve_proxy_for_url(&endpoint) {
            builder = builder.proxy(proxy_url);
        } else {
            builder = builder.no_proxy();
        }
    }

    let Ok(builder) = builder.endpoints(vec![endpoint]) else {
        return 0;
    };
    let Ok(updater) = builder.build() else {
        return 0;
    };

    let Ok(Ok(Some(update))) = tokio::time::timeout(Duration::from_secs(5), updater.check()).await else {
        return 0;
    };
    if update.download_url.scheme() != "https"
        || (test && update.download_url.host_str() != Some("127.0.0.1"))
    {
        return 0;
    }

    write_latest_status(status_file, "downloading");
    let dl_budget = Duration::from_secs(85)
        .saturating_sub(start.elapsed())
        .max(Duration::from_secs(5));
    let Ok(Ok(bytes)) = tokio::time::timeout(dl_budget, update.download(|_, _| {}, || {})).await else {
        return 0;
    };
    if update.verify(&bytes).is_err() {
        return 0;
    }

    if test {
        if let Some(dir) = std::env::var_os("ONPDF_USERDATA").filter(|v| !v.is_empty()) {
            let hook_path = std::path::PathBuf::from(dir).join("install-latest-hook.json");
            let payload = serde_json::json!({
                "version": update.version,
                "args": "/S /UPDATE",
                "exitCode": 10
            });
            let _ = std::fs::write(hook_path, payload.to_string());
        }
        write_latest_status(status_file, &format!("installed:{}", update.version));
        return 10;
    }

    if run_silent_setup(&bytes, start).is_ok() {
        write_latest_status(status_file, &format!("installed:{}", update.version));
        10
    } else {
        0
    }
}

#[cfg(windows)]
fn run_silent_setup(bytes: &[u8], start: std::time::Instant) -> Result<(), ()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let dir = std::env::temp_dir().join(format!("palgongpdf-latest-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).map_err(|_| ())?;
    let exe = dir.join("PalgongPDF-Setup.exe");
    let res = (|| -> Result<(), ()> {
        std::fs::write(&exe, bytes).map_err(|_| ())?;
        let mut child = std::process::Command::new(&exe)
            .args(["/S", "/UPDATE"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|_| ())?;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    return if status.success() { Ok(()) } else { Err(()) };
                }
                Ok(None) => {
                    if start.elapsed() >= Duration::from_secs(88) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(());
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                Err(_) => return Err(()),
            }
        }
    })();
    let _ = std::fs::remove_file(&exe);
    let _ = std::fs::remove_dir(&dir);
    res
}

#[cfg(not(windows))]
fn run_silent_setup(_bytes: &[u8], _start: std::time::Instant) -> Result<(), ()> {
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_delay_uses_5s_only_when_version_changed_or_missing() {
        assert_eq!(initial_check_delay(None, "1.1.0"), Duration::from_secs(5));
        assert_eq!(initial_check_delay(Some("1.0.2"), "1.1.0"), Duration::from_secs(5));
        assert_eq!(initial_check_delay(Some("1.1.0"), "1.1.0"), Duration::from_secs(30));
    }
}
