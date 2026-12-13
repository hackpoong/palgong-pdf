//! 팔공 업무도구: 팔공Finder (팔공PDF와 같은 프로그램 안의 두 번째 앱, 창은 따로)
//! - 색인·검색은 crates/finder-core, 문서 읽기·OCR은 같은 exe의 `--finder-worker` 작업 프로세스
//! - 명령은 `pf_` 앞말, 이벤트는 `pf:` 앞말 (팔공PDF와 겹치지 않게)
//! - 데이터: 팔공PDF 데이터 폴더\finder (처음 한 번 독립판 색인을 복사해 옴)
pub mod autostart;
pub mod clipboard;
pub mod commands;
#[cfg(windows)]
pub mod dragimage;
pub mod fileops;
pub mod hotkey;
pub mod open;
pub mod window;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use commands::{AppState as FinderState, IndexerRuntime};
use finder_core::db;
use finder_core::indexer::status::{IndexStatus, StatusSink, StatusTracker};
use finder_core::paths;
use finder_core::recent;
use finder_core::search::preview::{PdfOpenHint, PreviewCache};
use finder_core::settings;
use hotkey::HotkeyManager;
use tauri::{AppHandle, Emitter, Manager};
use window::WindowController;

pub const LABEL: &str = "finder";

/// Finder가 켜져 있는지, 준비(색인 DB 열기 등)가 끝났는지
pub struct FinderHost {
    pub enabled: AtomicBool,
    pub ready: AtomicBool,
    pub show_when_ready: AtomicBool,
    /// 마지막으로 창을 부른 길: "hotkey"(단축키) · "other"(아이콘·트레이·팔공PDF). 창이 가져가면 비운다
    pub show_via: Mutex<Option<&'static str>>,
    /// WebView 해제 후 새로 띄울 때 이전 검색어를 돌려주기 위한 메모리 보관값(디스크 미저장)
    pub last_query: Mutex<String>,
    /// 팔공PDF 홈 「팔공Finder로 찾기」에서 넘긴 검색어(창 생성 전 도착 시)
    pub pending_query: Mutex<Option<String>>,
    /// resident.rs 메모리 등급에 따른 색인 제한 (0: 정상, 1: 느린 큐 멈춤, 2: 전체 멈춤)
    pub memory_limit: AtomicU8,
    /// 설치·업데이트 직후(--after-install) 첫 색인을 사용자 열기/다음 로그온까지 미뤘는지
    pub deferred_initial_scan: AtomicBool,
    /// 사용자가 직접 Finder 창을 열었는지
    pub user_opened: AtomicBool,
}

/// resident.rs 메모리 등급에 맞춰 색인 큐 강도를 즉시 조절한다.
pub fn apply_memory_grade(app: &AppHandle, level: u8) {
    if let Some(host) = app.try_state::<FinderHost>() {
        host.memory_limit.store(level, Ordering::SeqCst);
    }
    if let Some(st) = app.try_state::<FinderState>() {
        st.status.set_memory_limit(level);
    }
}

/// 창을 부른 길을 적어 두고 창에 알린다(창은 pf_take_show_via로 가져간다: 막 뜬 창도 놓치지 않게)
pub fn note_show(app: &AppHandle, via: &'static str) {
    if let Some(host) = app.try_state::<FinderHost>() {
        *host.show_via.lock().unwrap_or_else(|e| e.into_inner()) = Some(via);
    }
    let _ = app.emit_to(LABEL, "pf:shown", via);
}

/// `--finder-worker`면 작업 프로세스로 돌고 true (main 맨 처음에 부른다)
pub fn worker_main(args: &[String]) -> bool {
    if args.iter().any(|a| a == "--finder-worker") {
        let background = args.iter().any(|a| a == "--background");
        finder_core::worker::run_worker_stdio(background);
        return true;
    }
    false
}

/// 설정의 finderEnabled(기본 켜짐). 시험 모드에서는 시험용 폴더(PALGONGFINDER_ROOTS)를 줄 때만 켠다.
pub fn enabled_from_state(state: &serde_json::Value) -> bool {
    if std::env::var("ONPDF_FINDER").map(|v| v == "0").unwrap_or(false) {
        return false;
    }
    if crate::state::is_test_mode() && std::env::var_os("PALGONGFINDER_ROOTS").is_none() {
        return false;
    }
    state["settings"]["finderEnabled"].as_bool().unwrap_or(true)
}

/// 팔공PDF 쪽(PDF 창)을 켰는지 (설치 구성 요소). 끈 경우 Finder의 PDF는 Windows 기본 프로그램으로 연다.
pub fn pdf_enabled(app: &AppHandle) -> bool {
    app.try_state::<Arc<crate::state::AppState>>()
        .map(|s| s.data.lock().unwrap().state["settings"]["pdfEnabled"].as_bool().unwrap_or(true))
        .unwrap_or(true)
}

pub fn is_enabled(app: &AppHandle) -> bool {
    app.try_state::<FinderHost>()
        .map(|h| h.enabled.load(Ordering::SeqCst))
        .unwrap_or(false)
}

pub fn data_base(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("finder")
}

/// 팔공PDF setup에서 부른다. 무거운 준비는 별도 스레드에서 해서 팔공PDF 창이 늦게 뜨지 않게 한다.
pub fn start(
    app: &AppHandle,
    app_data_dir: &Path,
    enabled: bool,
    background: bool,
    after_install: bool,
    want_finder: bool,
) {
    app.manage(FinderHost {
        enabled: AtomicBool::new(enabled),
        ready: AtomicBool::new(false),
        show_when_ready: AtomicBool::new(false),
        show_via: Mutex::new(None),
        last_query: Mutex::new(String::new()),
        pending_query: Mutex::new(None),
        memory_limit: AtomicU8::new(0),
        deferred_initial_scan: AtomicBool::new(false),
        user_opened: AtomicBool::new(want_finder),
    });
    if !enabled {
        return;
    }
    let base = data_base(app_data_dir);
    paths::set_base_data_dir(base.clone());
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("finder-init".to_string())
        .spawn(move || {
            if let Err(e) = init_blocking(&app, &base, background, after_install) {
                eprintln!("팔공Finder 준비 실패 · {e}");
            }
        });
}

/// 업데이트 직후 보류해 둔 첫 색인을 사용자가 창을 열 때 바로 시작한다.
pub fn trigger_deferred_scan(app: &AppHandle) {
    let Some(host) = app.try_state::<FinderHost>() else {
        return;
    };
    host.user_opened.store(true, Ordering::SeqCst);
    if !host.enabled.load(Ordering::SeqCst) {
        return;
    }
    if host.deferred_initial_scan.swap(false, Ordering::SeqCst) {
        if let Some(st) = app.try_state::<FinderState>() {
            let cfg = st.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            st.runtime.start_initial(&cfg, 0);
        }
    }
}

/// 설정에서 팔공Finder를 켰을 때 색인·실시간 감시·단축키를 바로 시작한다.
pub fn enable_runtime(app: &AppHandle, app_data_dir: &Path) {
    if let Some(host) = app.try_state::<FinderHost>() {
        host.enabled.store(true, Ordering::SeqCst);
        host.deferred_initial_scan.store(false, Ordering::SeqCst);
    } else {
        start(app, app_data_dir, true, false, false, true);
        return;
    }
    if let Some(st) = app.try_state::<FinderState>() {
        let cfg = st.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let _ = st.hotkey.update(cfg.hotkey.enabled, cfg.hotkey.keys.clone());
        st.runtime.start_initial(&cfg, 0);
        return;
    }
    let base = data_base(app_data_dir);
    paths::set_base_data_dir(base.clone());
    let app_c = app.clone();
    let _ = std::thread::Builder::new()
        .name("finder-init".to_string())
        .spawn(move || {
            if let Err(e) = init_blocking(&app_c, &base, false, false) {
                eprintln!("팔공Finder 준비 실패 · {e}");
            }
        });
}

/// 설정에서 팔공Finder를 껐을 때 창을 닫고 색인·실시간 감시·단축키를 멈춘다.
pub fn disable_runtime(app: &AppHandle) {
    if let Some(host) = app.try_state::<FinderHost>() {
        host.enabled.store(false, Ordering::SeqCst);
        host.show_when_ready.store(false, Ordering::SeqCst);
        host.deferred_initial_scan.store(false, Ordering::SeqCst);
    }
    window::destroy_window_for_release(app);
    if let Some(st) = app.try_state::<FinderState>() {
        let _ = st.hotkey.update(false, String::new());
        st.runtime.stop_all();
    }
}

fn io_err(e: String) -> String {
    e
}

fn cleanup_old_data_dir_if_pending(current_dir: &Path) {
    let marker = current_dir.join(".cleanup_old");
    let Ok(raw) = std::fs::read_to_string(&marker) else {
        return;
    };
    let old_dir = PathBuf::from(raw.trim());
    if !old_dir.as_os_str().is_empty()
        && paths::normalize_for_compare(&old_dir) != paths::normalize_for_compare(current_dir)
    {
        for fname in ["index.db", "index.db-wal", "index.db-shm", "settings.json", "window.json"] {
            let p = old_dir.join(fname);
            if p.is_file() {
                let _ = std::fs::remove_file(&p);
            }
        }
        if let Ok(base_dir) = paths::base_data_dir() {
            if paths::normalize_for_compare(&old_dir) != paths::normalize_for_compare(&base_dir) {
                let _ = std::fs::remove_dir(&old_dir);
            }
        }
    }
    let _ = std::fs::remove_file(&marker);
}

fn init_blocking(app: &AppHandle, base: &Path, background: bool, after_install: bool) -> Result<(), String> {
    if app.try_state::<FinderState>().is_some() {
        return Ok(());
    }
    // 독립 팔공Finder를 쓰던 PC: 색인·설정을 처음 한 번 복사해 온다(원본은 그대로)
    let mut copied_standalone = false;
    if !crate::state::is_test_mode() {
        match finder_core::migrate::copy_standalone_once(base) {
            Ok(true) => {
                eprintln!("팔공Finder: 독립판 색인을 복사해 왔습니다");
                copied_standalone = true;
            }
            Ok(false) => {}
            Err(e) => eprintln!("팔공Finder: 독립판 색인 복사 실패 · {e}"),
        }
    }
    let data_dir = paths::data_dir().map_err(io_err)?;
    // zip 미리보기에서 지난번에 풀어 연 파일 지우기
    finder_core::fileinfo::clear_zip_tmp();
    let db_path = paths::index_db_path().map_err(io_err)?;
    let (db_writer, db_reader) = db::open_db(&db_path).map_err(io_err)?;
    cleanup_old_data_dir_if_pending(&data_dir);

    let mut cfg = settings::load_settings();
    if copied_standalone && !cfg.first_index_toast_done {
        cfg.first_index_toast_done = true;
        let _ = settings::save_settings(&cfg);
    }
    paths::set_extra_exts(&cfg.exts_on, &cfg.exts_off);
    paths::set_index_archive_names(cfg.index_archive_names);
    let _ = db_writer.ensure_archive_names_migrated();
    let scan_reader = db_reader.open_sibling().map_err(io_err)?;
    let counts = db_reader.queue_counts().unwrap_or_default();

    if counts.total > 0 {
        db_reader.start_prewarm();
    }
    let ocr_available = finder_core::ocr::is_korean_ocr_available();
    let slow_paused_by_battery = finder_core::ocr::is_battery_power();
    let memory_limit = app
        .try_state::<FinderHost>()
        .map(|h| h.memory_limit.load(Ordering::SeqCst))
        .unwrap_or(0);
    let should_defer = after_install
        && !crate::state::is_test_mode()
        && app
            .try_state::<FinderHost>()
            .map(|h| !h.user_opened.load(Ordering::SeqCst))
            .unwrap_or(false);
    let initial_status = if counts.total > 0 {
        IndexStatus {
            stage: if background || should_defer {
                "done".to_string()
            } else {
                "rescan".to_string()
            },
            current: String::new(),
            found: 0,
            total: counts.total,
            content_done: 0,
            content_total: 0,
            large_pending: counts.large_pending,
            ocr_pending: counts.ocr_pending,
            large_done: 0,
            large_total: counts.large_pending,
            ocr_done: 0,
            ocr_total: counts.ocr_pending,
            slow_paused_by_battery,
            memory_limit,
            ocr_available,
            unread: counts.unread,
            paused: false,
        }
    } else {
        IndexStatus {
            ocr_available,
            slow_paused_by_battery,
            memory_limit,
            ..IndexStatus::default()
        }
    };

    let browse_app = app.clone();
    finder_core::search::query::start_browse_cache(&db_reader, move || {
        let _ = browse_app.emit_to(LABEL, "pf:browse-updated", ());
    });

    let sink_app = app.clone();
    let sink: StatusSink = Arc::new(move |st: &IndexStatus| {
        let _ = sink_app.emit_to(LABEL, "pf:index-status", st.clone());
    });
    let fi_app = app.clone();
    finder_core::indexer::fastscan::set_state_sink(move |st| {
        let _ = fi_app.emit_to(LABEL, "pf:fast-index-status", st.as_str());
    });
    let status = Arc::new(StatusTracker::new(sink, initial_status));

    let worker_exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let preview_proc = finder_core::preview_proc::PreviewProc::new(worker_exe.clone());
    let runtime = Arc::new(IndexerRuntime::new(
        db_writer.clone(),
        scan_reader,
        status.clone(),
        worker_exe,
    ));

    let hk_app = app.clone();
    let hotkey = HotkeyManager::start(cfg.hotkey.enabled, cfg.hotkey.keys.clone(), move || {
        window::toggle_window_from_hotkey(&hk_app);
    });

    let saved_bounds = window::load_saved_bounds();
    app.manage(WindowController::new(saved_bounds, true));
    app.manage(FinderState {
        db_reader,
        db_writer: db_writer.clone(),
        status: status.clone(),
        preview_cache: Arc::new(PreviewCache::new()),
        preview_proc,
        settings: Mutex::new(cfg.clone()),
        runtime: runtime.clone(),
        hotkey,
    });
    crate::boot::set_tray_paused(app, status.is_paused());

    let toast_app = app.clone();
    runtime.set_on_first_normal_done(Arc::new(move || {
        let should_toast = if let Some(st) = toast_app.try_state::<FinderState>() {
            let mut s = st.settings.lock().unwrap_or_else(|e| e.into_inner());
            if !s.first_index_toast_done {
                s.first_index_toast_done = true;
                let _ = settings::save_settings(&s);
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_toast {
            crate::verbs::show_finder_toast(
                &toast_app,
                "팔공Finder 색인을 마쳤어요",
                "이제 문서 내용으로도 찾을 수 있어요",
            );
        }
    }));

    recent::start_recent_sync(db_writer);
    if should_defer {
        // 설치·업데이트 직후 실행에서는 사용자가 창을 열거나 다음 로그온 상주 때까지 첫 색인을 미룬다
        runtime.start_watcher_only(&cfg);
        if let Some(host) = app.try_state::<FinderHost>() {
            host.deferred_initial_scan.store(true, Ordering::SeqCst);
        }
    } else {
        // 로그온 실행이면 팔공PDF의 로그온 유예와 같게 2분 뒤에 훑기·색인을 시작한다
        let delay = if background { 120 } else { 0 };
        runtime.start_initial(&cfg, delay);
    }

    if let Some(host) = app.try_state::<FinderHost>() {
        host.ready.store(true, Ordering::SeqCst);
        if host.show_when_ready.swap(false, Ordering::SeqCst) {
            window::show_and_focus_window(app);
        }
        if host.user_opened.load(Ordering::SeqCst) && host.deferred_initial_scan.load(Ordering::SeqCst)
        {
            trigger_deferred_scan(app);
        }
    }
    Ok(())
}

/// 트레이·단축키·`--app finder`로 Finder 창을 부른다
pub fn show(app: &AppHandle) {
    let Some(host) = app.try_state::<FinderHost>() else {
        return;
    };
    if !host.enabled.load(Ordering::SeqCst) {
        return;
    }
    note_show(app, "other");
    trigger_deferred_scan(app);
    if host.ready.load(Ordering::SeqCst) {
        window::show_and_focus_window(app);
    } else {
        host.show_when_ready.store(true, Ordering::SeqCst);
    }
}

/// 팔공PDF 홈 「팔공Finder로 찾기」를 보일지
#[tauri::command]
pub fn suite_finder_enabled(app: AppHandle) -> bool {
    is_enabled(&app)
}

/// 팔공PDF 홈 「팔공Finder로 찾기」: Finder 창을 부르고, 찾을 말이 있으면 검색창에 넣는다
#[tauri::command]
pub fn suite_finder_open(app: AppHandle, q: Option<String>) -> bool {
    if !is_enabled(&app) {
        return false;
    }
    let q = q.unwrap_or_default().trim().to_string();
    if !q.is_empty() {
        if let Some(host) = app.try_state::<FinderHost>() {
            *host.pending_query.lock().unwrap_or_else(|e| e.into_inner()) = Some(q.clone());
        }
    }
    show(&app);
    if !q.is_empty() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(win) = handle.get_webview_window(LABEL) {
                if let Some(host) = handle.try_state::<FinderHost>() {
                    *host.pending_query.lock().unwrap_or_else(|e| e.into_inner()) = None;
                }
                let _ = win.emit("pf:query", q);
            }
        });
    }
    true
}

#[tauri::command]
pub fn pf_set_last_query(app: AppHandle, q: String) {
    if let Some(host) = app.try_state::<FinderHost>() {
        *host.last_query.lock().unwrap_or_else(|e| e.into_inner()) = q;
    }
}

#[tauri::command]
pub fn pf_take_initial_query(app: AppHandle) -> (Option<String>, String) {
    let Some(host) = app.try_state::<FinderHost>() else {
        return (None, String::new());
    };
    let pending = host.pending_query.lock().unwrap_or_else(|e| e.into_inner()).take();
    let last = host.last_query.lock().unwrap_or_else(|e| e.into_inner()).clone();
    (pending, last)
}

pub fn is_paused(app: &AppHandle) -> bool {
    app.try_state::<FinderState>()
        .map(|st| st.status.is_paused())
        .unwrap_or(false)
}

/// 트레이 「색인 잠시 멈춤」
pub fn toggle_pause(app: &AppHandle) -> Option<bool> {
    let st = app.try_state::<FinderState>()?;
    let next = !st.status.is_paused();
    st.status.set_paused(next);
    Some(next)
}

/// 프로그램을 끝낼 때(RunEvent::Exit) 색인을 멈추고 DB를 닫는다
pub fn shutdown(app: &AppHandle) {
    if let Some(suite) = app.try_state::<Arc<crate::state::AppState>>() {
        crate::telemetry::persist_finder_metrics(&suite);
    }
    if let Some(ctrl) = app.try_state::<WindowController>() {
        ctrl.allow_close.store(true, Ordering::SeqCst);
        ctrl.flush_bounds();
    }
    if let Some(st) = app.try_state::<FinderState>() {
        st.hotkey.stop();
        st.runtime.stop_all();
        st.db_writer.shutdown_sync();
        st.runtime.db_reader.close_conn();
        st.db_reader.close_conn();
        finder_core::search::query::stop_browse_cache();
    }
}

/// Finder에서 PDF 열기 → 같은 프로그램의 팔공PDF 창(해당 쪽·찾을 낱말). 팔공PDF를 끈 경우 false.
pub fn open_pdf_in_suite(app: &AppHandle, path: &str, hint: Option<&PdfOpenHint>) -> bool {
    if !pdf_enabled(app) {
        return false;
    }
    let jump = hint.map(|h| crate::state::OpenJump {
        path: path.to_string(),
        page: h.page.map(|p| p as i64),
        find: h.find.clone(),
    });
    let handle = app.clone();
    let files = vec![path.to_string()];
    app.run_on_main_thread(move || {
        crate::boot::reveal_files(&handle, files, jump);
    })
    .is_ok()
}

/// 데이터 위치 바꾸기·초기화 뒤: 새 프로세스가 이 프로세스가 끝나길 기다렸다가 Finder 창으로 다시 뜬다.
/// 팔공PDF에 저장하지 않은 문서가 있으면 평소의 저장 확인을 거친다.
pub fn restart_suite(app: &AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("실행 파일 확인 실패: {e}"))?;
    std::process::Command::new(exe)
        .arg("--wait-pid")
        .arg(std::process::id().to_string())
        .arg("--app")
        .arg("finder")
        .spawn()
        .map_err(|e| format!("다시 시작 실패: {e}"))?;
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::resident::request_quit(&handle));
    Ok(())
}

/// 실행 인자에 `--app finder`가 있는지
pub fn wants_finder(argv: &[String]) -> bool {
    argv.windows(2).any(|w| w[0] == "--app" && w[1] == "finder")
}

/// `--wait-pid N`: 앞 프로세스가 끝날 때까지(최대 10초) 기다린다
pub fn wait_for_previous(argv: &[String]) {
    let Some(pid) = argv
        .windows(2)
        .find(|w| w[0] == "--wait-pid")
        .and_then(|w| w[1].parse::<u32>().ok())
    else {
        return;
    };
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
        if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            let res = WaitForSingleObject(handle, 10_000);
            let _ = CloseHandle(handle);
            if res != WAIT_OBJECT_0 {
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
}

/// 작업 표시줄·시작 메뉴 바로가기와 같은 ID (설치 프로그램의 팔공Finder 바로가기도 이 ID)
pub const AUMID: &str = "kr.palgongpdf.finder";

/// Finder 창에 따로 AppUserModelID를 준다: 작업 표시줄에서 팔공PDF와 따로 묶이고, 고정하면 Finder로 다시 뜬다.
#[cfg(windows)]
pub fn set_window_aumid(win: &tauri::WebviewWindow) {
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Storage::EnhancedStorage::{
        PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand,
        PKEY_AppUserModel_RelaunchDisplayNameResource, PKEY_AppUserModel_RelaunchIconResource,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
    let Ok(h) = win.hwnd() else { return };
    let Ok(exe) = std::env::current_exe() else { return };
    let icon = exe.with_file_name("finder.ico");
    unsafe {
        let Ok(store) = SHGetPropertyStoreForWindow::<IPropertyStore>(HWND(h.0)) else { return };
        let relaunch = format!("\"{}\" --app finder", exe.display());
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchCommand, &PROPVARIANT::from(relaunch.as_str()));
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchDisplayNameResource, &PROPVARIANT::from("팔공Finder"));
        let icon_res = format!("{},0", icon.display());
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchIconResource, &PROPVARIANT::from(icon_res.as_str()));
        let _ = store.SetValue(&PKEY_AppUserModel_ID, &PROPVARIANT::from(AUMID));
        let _ = store.Commit();
    }
}

/// Finder 창 아이콘(파란 돋보기)
pub fn window_icon() -> Option<tauri::image::Image<'static>> {
    let bytes: &[u8] = include_bytes!("../../icons/finder-128.png");
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let mut rgba = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut rgba).ok()?;
    if info.color_type != png::ColorType::Rgba {
        return None;
    }
    rgba.truncate(info.buffer_size());
    Some(tauri::image::Image::new_owned(rgba, info.width, info.height))
}
