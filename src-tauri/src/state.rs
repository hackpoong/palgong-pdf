use crate::hwp::HwpManager;
use crate::update::UpdateManager;
use crate::verbs::VerbManager;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};

pub struct StartupTiming {
    pub enabled: bool,
    pub start: Instant,
    pub events: Mutex<Vec<(&'static str, f64)>>,
}

impl StartupTiming {
    pub fn new(start: Instant) -> Self {
        let enabled = std::env::var_os("ONPDF_DEBUG")
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        Self {
            enabled,
            start,
            events: Mutex::new(if enabled {
                vec![("proc_start", 0.0)]
            } else {
                Vec::new()
            }),
        }
    }

    pub fn mark(&self, label: &'static str) {
        if !self.enabled {
            return;
        }
        let ms = self.start.elapsed().as_secs_f64() * 1000.0;
        if let Ok(mut ev) = self.events.lock() {
            ev.push((label, ms));
        }
    }
}

#[derive(Default)]
pub struct DialogStubQueue {
    pub stubbed: bool,
    pub open: VecDeque<Vec<String>>,
    pub save: VecDeque<String>,
}

pub struct StateStore {
    pub state: Value,
    pub dirty: bool,
    pub save_scheduled: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenJump {
    pub path: String,
    pub page: Option<i64>,
    pub find: Option<String>,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub state_path: PathBuf,
    pub data: Mutex<StateStore>,
    pub pending_open: Mutex<Vec<String>>,
    pub pending_jump: Mutex<Option<OpenJump>>,
    pub write_paths: Mutex<crate::files::WritePaths>,
    pub pending_verbs: Mutex<Vec<Value>>,
    pub renderer_ready: AtomicBool,
    pub quit_when_ready: AtomicBool,
    pub window_shown: AtomicBool,
    pub allow_close: AtomicBool,
    pub last_maximized: AtomicBool,
    pub fullscreen: AtomicBool,
    pub stamps_lock: tokio::sync::Mutex<()>,
    pub ocr_lock: tokio::sync::Mutex<()>,
    pub dialog_stubs: Mutex<DialogStubQueue>,
    pub hwp: HwpManager,
    pub verbs: VerbManager,
    pub converting: AtomicUsize,
    pub update: UpdateManager,
    pub net: crate::net::NetState,
    pub native_telemetry: crate::telemetry::NativeTelemetry,
    pub previous_run_version: Mutex<Option<String>>,
    pub timing: StartupTiming,
    /// 미리 띄우거나 닫은 창은 사용자가 부를 때까지 보이지 않는다.
    pub start_hidden: AtomicBool,
    pub resident: AtomicBool,
    pub residency: crate::resident::Resident,
    /// 네이티브 시작 화면 창(본창이 그려지면 닫는다)
    pub splash: Mutex<Option<isize>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyInfo {
    pub files: Vec<String>,
    pub verbs: Vec<Value>,
    pub version: String,
    pub previous_version: Option<String>,
    pub state: Value,
    pub packaged: bool,
    pub kind: &'static str,
    pub no_bar: bool,
    pub test: bool,
    pub report_issue_test: bool,
    pub redact: Vec<String>,
    pub debug: bool,
    pub rust_ms: f64,
}

pub fn is_test_mode() -> bool {
    std::env::var_os("ONPDF_TEST")
        .map(|v| !v.is_empty())
        .unwrap_or(false)
}

pub fn test_browser_args() -> Option<String> {
    if !is_test_mode() {
        return None;
    }
    let extra = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok()?;
    let extra = extra.trim();
    if extra.is_empty() {
        return None;
    }
    Some(format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {extra}"
    ))
}

pub fn user_data_dir() -> PathBuf {
    if let Some(v) = std::env::var_os("ONPDF_USERDATA") {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    if let Some(appdata) = std::env::var_os("LOCALAPPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("PalgongPDF");
        }
    }
    PathBuf::from(".").join("PalgongPDF")
}

pub fn load_state(state_path: &Path) -> Value {
    let mut state = json!({ "settings": {}, "recents": [], "window": null });
    if let Ok(text) = std::fs::read_to_string(state_path) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) {
            if let Some(obj) = state.as_object_mut() {
                for (k, v) in map {
                    obj.insert(k, v);
                }
            }
        }
    }
    if !state.get("recents").map(|v| v.is_array()).unwrap_or(false) {
        state["recents"] = json!([]);
    }
    if !state.get("settings").map(|v| v.is_object()).unwrap_or(false) {
        state["settings"] = json!({});
    }
    state
}

/// 설치 프로그램이 부른다: `--components pdf=1,auto=1,finder=1` → 설정의 pdfEnabled·automation·finderEnabled
pub fn write_components(spec: &str) {
    let path = user_data_dir().join("onpdf-state.json");
    let mut state = load_state(&path);
    for part in spec.split(',') {
        let mut kv = part.splitn(2, '=');
        let (Some(k), Some(v)) = (kv.next(), kv.next()) else { continue };
        let on = v.trim() == "1";
        let key = match k.trim() {
            "pdf" => "pdfEnabled",
            "auto" => "automation",
            "finder" => "finderEnabled",
            _ => continue,
        };
        state["settings"][key] = json!(on);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = PathBuf::from(format!("{}.tmp", path.display()));
    if let Ok(text) = serde_json::to_string(&state) {
        if std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn flush_state(app_state: &AppState) {
    let snapshot = {
        let mut store = app_state.data.lock().unwrap();
        store.save_scheduled = false;
        if !store.dirty {
            return;
        }
        store.dirty = false;
        store.state.clone()
    };

    if let Some(parent) = app_state.state_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = PathBuf::from(format!("{}.tmp", app_state.state_path.display()));
    if let Ok(json_str) = serde_json::to_string(&snapshot) {
        if std::fs::write(&tmp, json_str).is_ok() {
            if std::fs::rename(&tmp, &app_state.state_path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        } else {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn save_state_soon(app_state: &Arc<AppState>) {
    let should_spawn = {
        let mut store = app_state.data.lock().unwrap();
        store.dirty = true;
        if store.save_scheduled {
            false
        } else {
            store.save_scheduled = true;
            true
        }
    };
    if should_spawn {
        let cloned = Arc::clone(app_state);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            flush_state(&cloned);
        });
    }
}

#[tauri::command]
pub fn app_ready(app: AppHandle, state: State<'_, Arc<AppState>>) -> ReadyInfo {
    state.timing.mark("app_ready");
    let rust_ms = state.timing.start.elapsed().as_secs_f64() * 1000.0;
    let files = {
        let mut pending = state.pending_open.lock().unwrap();
        std::mem::take(&mut *pending)
    };
    let verbs = {
        let mut pending = state.pending_verbs.lock().unwrap();
        std::mem::take(&mut *pending)
    };
    let saved_state = {
        let store = state.data.lock().unwrap();
        store.state.clone()
    };
    let packaged = !cfg!(debug_assertions);
    let no_bar = std::env::var_os("ONPDF_NO_DEFAULT_BAR")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let test = is_test_mode();
    let previous_version = state.previous_run_version.lock().unwrap().clone();
    ReadyInfo {
        files,
        verbs,
        version: app.package_info().version.to_string(),
        previous_version,
        state: saved_state,
        packaged,
        kind: crate::register::kind(),
        no_bar,
        test,
        report_issue_test: test && std::env::var("ONPDF_REPORT_ISSUE_TEST").as_deref() == Ok("1"),
        redact: ["USERNAME", "USERDOMAIN", "COMPUTERNAME"].iter()
            .filter_map(|key| std::env::var(key).ok())
            .filter(|value| !value.is_empty())
            .collect(),
        debug: state.timing.enabled,
        rust_ms,
    }
}

#[tauri::command]
pub fn debug_timing(state: State<'_, Arc<AppState>>, payload: Value) {
    if !state.timing.enabled {
        return;
    }
    let rust_events: Vec<(&'static str, f64)> = state
        .timing
        .events
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let report = json!({
        "rust": rust_events,
        "js": payload,
    });
    eprintln!("[ONPDF_TIMING] {report}");
}

#[tauri::command]
pub fn state_set(state: State<'_, Arc<AppState>>, key: String, value: Value) -> bool {
    if key != "settings" && key != "recents" {
        return true;
    }
    {
        let mut store = state.data.lock().unwrap();
        if let Some(obj) = store.state.as_object_mut() {
            let value = if key == "recents" {
                let Some(entries) = value.as_array() else { return false };
                let previous: std::collections::HashSet<_> = obj.get("recents").and_then(Value::as_array)
                    .into_iter().flatten().filter_map(|entry| entry["path"].as_str()).collect();
                Value::Array(entries.iter().filter(|entry| {
                    entry["path"].as_str().is_some_and(|path| previous.contains(path)
                        || crate::files::selected_file(&state, Path::new(path)))
                }).cloned().collect())
            } else { value };
            obj.insert(key, value);
        }
    }
    save_state_soon(&*state);
    true
}
