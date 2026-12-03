use crate::state::{flush_state, AppState};
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const FIRST_CHECK: Duration = Duration::from_secs(30);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const UPDATE_FAILED: &str = "확인하지 못했어요";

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
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit("app:update-status", self.info());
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

fn env_update_url() -> Option<String> {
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
    let env_url = env_update_url();
    let configured = env_url.is_some()
        || (!crate::state::is_test_mode() && !cfg!(debug_assertions) && config_has_endpoints(app));
    state.update.configured.store(configured, Ordering::SeqCst);
    if !configured {
        return;
    }

    let app_handle = app.clone();
    let state_cloned = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            check_once(&app_handle, &state_cloned).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

async fn check_once(app: &AppHandle, state: &AppState) {
    let manager = &state.update;
    let _check = manager.check_gate.lock().await;
    match download_update(app, manager).await {
        Ok(Some(version)) => manager.checked(app, "downloaded", Some(version)),
        Ok(None) => manager.checked(app, "up-to-date", None),
        Err(_) => manager.checked(app, "error", None),
    };
}

async fn download_update(app: &AppHandle, manager: &UpdateManager) -> Result<Option<String>, ()> {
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
        }
        builder = builder.endpoints(vec![endpoint]).map_err(|_| ())?;
    }
    let updater = builder.build().map_err(|_| ())?;
    let Some(update) = updater.check().await.map_err(|_| ())? else {
        return Ok(None);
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
    }
    Ok(Some(version))
}

#[tauri::command]
pub fn app_update_info(state: State<'_, Arc<AppState>>) -> UpdateInfo {
    state.update.info()
}

#[tauri::command]
pub async fn app_check_update(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<UpdateInfo, ()> {
    if state.update.configured.load(Ordering::SeqCst) {
        check_once(&app, &state).await;
    }
    Ok(state.update.info())
}

#[tauri::command]
pub fn app_install_update(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<bool, String> {
    let downloaded = state.update.downloaded.lock().unwrap();
    let Some((update, bytes)) = downloaded.as_ref() else {
        return Ok(false);
    };
    flush_state(&state);
    let result = update.verify(bytes).map_err(|_| ()).and_then(|()| launch_installer(&state, bytes));
    drop(downloaded);
    if result.is_err() {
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
