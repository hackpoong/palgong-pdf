#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod boot;
mod clipboard;
mod components;
mod dialogs;
mod drag_drop;
mod files;
mod finder;
mod gwannae;
mod hwp;
mod net;
mod ocr;
mod print;
mod proxy;
#[allow(dead_code)]
mod migration;
mod register;
mod resident;
mod scratch;
mod stamps;
mod state;
mod telemetry;
mod update;
mod verbs;
mod window;

use hwp::HwpManager;
use percent_encoding::percent_decode_str;
use state::{flush_state, load_state, user_data_dir, AppState, DialogStubQueue, StartupTiming, StateStore};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::http::{header, Method, Response, StatusCode};
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow, WebviewWindowBuilder};
use update::UpdateManager;
use verbs::VerbManager;

fn is_version_below_1_1_0(v: &str) -> bool {
    let core = v.trim().split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let Some(major_str) = parts.next().filter(|s| !s.is_empty()) else {
        return false;
    };
    let Ok(major) = major_str.parse::<u64>() else {
        return false;
    };
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (major, minor) < (1, 1)
}

fn is_supported_open_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".pdf") || lower.ends_with(".hwp") || lower.ends_with(".hwpx")
}

fn open_from_argv(argv: &[String], cwd: &Path) -> (Vec<String>, Option<state::OpenJump>) {
    if argv
        .iter()
        .any(|a| matches!(a.as_str(), "--merge" | "--compress" | "--to-pdf"))
    {
        return (Vec::new(), None);
    }
    let mut out = Vec::new();
    let mut page: Option<i64> = None;
    let mut find: Option<String> = None;
    let mut iter = argv.iter().skip(1);
    while let Some(a) = iter.next() {
        if a == "--page" {
            if let Some(val) = iter.next() {
                if let Ok(n) = val.trim().parse::<i64>() {
                    page = Some(n);
                }
            }
            continue;
        }
        if a == "--find" {
            if let Some(val) = iter.next() {
                if !val.trim().is_empty() {
                    find = Some(val.clone());
                }
            }
            continue;
        }
        if a.is_empty() || a.starts_with('-') || !is_supported_open_file(a) {
            continue;
        }
        let joined = cwd.join(a);
        let p = std::path::absolute(&joined).unwrap_or(joined);
        if std::fs::metadata(&p).map(|m| m.is_file()).unwrap_or(false) {
            out.push(p.to_string_lossy().into_owned());
        }
    }
    let jump = if page.is_some() || find.is_some() {
        out.iter()
            .find(|p| p.to_ascii_lowercase().ends_with(".pdf"))
            .cloned()
            .map(|path| state::OpenJump { path, page, find })
    } else {
        None
    };
    (out, jump)
}

fn mime_for_path(path: &str) -> Option<&'static str> {
    Some(match Path::new(path).extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "ttc" | "otc" => "font/collection",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "hwp" | "hwpx" => "application/octet-stream",
        _ => return None,
    })
}

fn allowed_origin(origin: &str, dev_origin: Option<&str>) -> bool {
    matches!(origin, "http://tauri.localhost" | "https://tauri.localhost") || dev_origin == Some(origin)
}

pub(crate) fn trusted_url(url: &url::Url, dev_origin: Option<&str>) -> bool {
    allowed_origin(&url.origin().ascii_serialization(), dev_origin)
}

fn dev_origin(app: &AppHandle) -> Option<String> {
    #[cfg(debug_assertions)]
    return app.config().build.dev_url.as_ref().map(|url| url.origin().ascii_serialization());
    #[cfg(not(debug_assertions))]
    { let _ = app; None }
}

fn error_response(status: StatusCode, msg: &'static str, origin: Option<&str>) -> Response<Vec<u8>> {
    let mut response = Response::builder().status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(origin) = origin { response = response.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin); }
    response.body(msg.as_bytes().to_vec()).unwrap()
}

// 시작 화면 자리(물리 좌표)와 배율. 저장된 위치가 없으면 주 모니터 가운데로 정하고 본창도 같은 자리에 둔다.
#[cfg(windows)]
fn splash_rect(restored: &window::RestoredWindow, pos: &mut Option<(f64, f64)>) -> (i32, i32, i32, i32, f64) {
    let (s0, work0) = boot::splash::monitor_at(0, 0);
    let (s, work) = match *pos {
        Some((bx, by)) => boot::splash::monitor_at((bx * s0) as i32 + 20, (by * s0) as i32 + 20),
        None => (s0, work0),
    };
    if restored.maximized {
        return (work.left, work.top, work.right - work.left, work.bottom - work.top, s);
    }
    let w = (restored.width * s).round() as i32;
    let h = (restored.height * s).round() as i32;
    if let Some((bx, by)) = *pos {
        return ((bx * s).round() as i32, (by * s).round() as i32, w, h, s);
    }
    let x = work.left + ((work.right - work.left) - w) / 2;
    let y = work.top + ((work.bottom - work.top) - h) / 2;
    *pos = Some((x as f64 / s, y as f64 / s));
    (x, y, w, h, s)
}

fn create_main_window(app: &AppHandle, state: &Arc<AppState>) -> tauri::Result<WebviewWindow> {
    state.allow_close.store(false, Ordering::SeqCst);
    state.renderer_ready.store(false, Ordering::SeqCst);
    state.window_shown.store(false, Ordering::SeqCst);
    let restored = window::restore_bounds(app, state);
    let mut win_cfg = app.config().app.windows[0].clone();
    win_cfg.url = tauri::WebviewUrl::App(boot::page_file().into());
    let test = state::is_test_mode();
    let hidden_start = state.start_hidden.load(Ordering::SeqCst);
    let multi = std::env::var_os("ONPDF_MULTI").map(|v| !v.is_empty()).unwrap_or(false);
    // 시작 화면: 앱 모양의 틀을 바로 보이고, 본창은 그림이 준비되면 바꿔 보인다.
    // 이미 다른 팔공PDF가 떠 있으면(파일만 넘기고 끝날 실행) 띄우지 않는다.
    #[cfg(windows)]
    let use_splash = !test
        && !hidden_start
        && boot::splash_enabled()
        && (multi || !boot::splash::another_instance(&app.config().identifier));
    #[cfg(not(windows))]
    let use_splash = false;
    // 시작 화면을 끈 경우: 창을 먼저 띄운다(배경색만 칠한 틀). 테스트(ONPDF_TEST)는 첫 그림 뒤에 보인다.
    let early = !test && !hidden_start && !use_splash;
    let mut pos = restored.bounds.as_ref().map(|b| (b.x, b.y));
    #[cfg(windows)]
    if use_splash {
        let first = state.pending_open.lock().unwrap().first().cloned();
        let msg = match first {
            Some(f) => format!(
                "{} 여는 중…",
                Path::new(&f).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(f)
            ),
            None => "불러오는 중…".to_string(),
        };
        let (x, y, w, h, scale) = splash_rect(&restored, &mut pos);
        if let Some(sp) = boot::splash::show(x, y, w, h, scale, &msg) {
            *state.splash.lock().unwrap() = Some(sp);
        }
        state.timing.mark("splash_shown");
    }
    let dev = dev_origin(app);
    let permission_origin = dev.clone();
    let mut builder = WebviewWindowBuilder::from_config(app, &win_cfg)?
        .visible(early)
        .inner_size(restored.width, restored.height)
        .maximized(restored.maximized)
        // 제목 줄은 화면이 그린다(탭 줄 + 창 버튼). 테두리 그림자와 가장자리 크기 조절은 유지.
        .decorations(false)
        .shadow(true)
        .on_navigation(move |url| trusted_url(url, dev.as_deref()))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(move |webview, kind| match kind {
            PermissionKind::LocalFonts | PermissionKind::ClipboardRead => {
                if webview.url().is_ok_and(|url| trusted_url(&url, permission_origin.as_deref())) {
                    PermissionResponse::Allow
                } else { PermissionResponse::Deny }
            }
            _ => PermissionResponse::Default,
        });
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    }
    // 파일로 시작하면 화면 모듈보다 엔진 워커를 먼저 띄우도록 알려 준다(app/js/boot.js).
    let n_files = state.pending_open.lock().unwrap().len();
    let test_worker_timeout = if test {
        std::env::var("ONPDF_WORKER_TIMEOUT_MS").ok().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0)
    } else { 0 };
    builder = builder.initialization_script(&format!(
        "window.__ONPDF_BOOT={{files:{},early:{},hidden:{},testWorkerTimeout:{}}};",
        n_files,
        boot::early_engine(),
        hidden_start,
        test_worker_timeout
    ));
    if let Some(args) = boot::effective_browser_args() {
        builder = builder.additional_browser_args(&args);
    }
    state.timing.mark("before_win_build");
    let win = builder.build()?;
    state.timing.mark("webview_created");
    if early {
        state.window_shown.store(true, Ordering::SeqCst);
    }
    // owned 방식: WebView2가 만들어지면 본창을 바로 시작 화면 아래에 보인다(시작 화면은 소유 창이라 늘 위).
    // 첫 그림 뒤 app_show가 시작 화면만 닫는다.
    #[cfg(windows)]
    if boot::splash_owned() {
        let sp = *state.splash.lock().unwrap();
        if let (Some(s), Some(h)) = (sp, boot::hwnd_of(&win)) {
            boot::splash::set_owner(s, h);
            boot::splash::transitions(h, false);
            state.window_shown.store(true, Ordering::SeqCst);
            let _ = win.show();
        }
    }
    let event_state = Arc::clone(state);
    let event_win = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
            let mut grants = event_state.write_paths.lock().unwrap();
            for path in paths {
                if path.is_file() {
                    grants.select_file(path);
                }
            }
        }
        window::handle_window_event(&event_win, event, &event_state);
    });
    // 안전장치: 첫 그림 신호가 3초 안에 오지 않으면 창을 그냥 보인다.
    let timer_state = Arc::clone(state);
    let timer_win = win.clone();
    tauri::async_runtime::spawn(async move {
        // 안전장치: 첫 그림 신호가 없으면 5초 뒤 보인다(처음 실행 때 WebView2 프로필 만들기가 3초를 넘기도 한다).
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        window::show_main_window(&timer_win, &timer_state);
    });
    Ok(win)
}

#[cfg(windows)]
fn set_app_user_model_id() {
    use windows::core::w;
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(w!("kr.palgongpdf.app"));
    }
}

fn main() {
    let proc_start = Instant::now();
    // 팔공 업무도구: 문서 읽기·OCR 작업 프로세스는 창 없이 여기서 끝난다
    let early_args: Vec<String> = std::env::args().collect();
    if finder::worker_main(&early_args) {
        return;
    }
    // Finder 데이터 옮기기·초기화 뒤 다시 시작: 앞 프로세스가 끝나길 기다린다
    finder::wait_for_previous(&early_args);
    #[cfg(windows)]
    set_app_user_model_id();

    if early_args.iter().any(|a| a == "--install-latest") {
        let status_file = early_args
            .windows(2)
            .find(|w| w[0] == "--status-file")
            .map(|w| PathBuf::from(&w[1]));
        let code = match tauri::Builder::default()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(tauri::generate_context!())
        {
            Ok(app) => update::run_install_latest(app.handle(), status_file),
            Err(_) => 0,
        };
        std::process::exit(code);
    }

    let timing = StartupTiming::new(proc_start);
    let argv: Vec<String> = std::env::args().collect();
    if register::handle_setup_flag(&argv) {
        std::process::exit(0);
    }

    let data_dir = user_data_dir();
    // 온PDF 이전 기능은 배포 전 단계라 뺐다(2026-11-29). migration_default_pdf는 표시가 없으면 false.
    let state_path = data_dir.join("onpdf-state.json");
    let initial_state = load_state(&state_path);
    timing.mark("state_loaded");
    let initial_maximized = initial_state
        .get("window")
        .and_then(|w| w.get("maximized"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let (initial_files, initial_jump) = open_from_argv(&argv, &cwd);
    let mut write_paths = files::WritePaths::default();
    for path in &initial_files {
        write_paths.select_file(path);
    }
    if let Some(recents) = initial_state["recents"].as_array() {
        for path in recents.iter().filter_map(|recent| recent["path"].as_str()) {
            write_paths.select_file(path);
        }
    }
    let initial_verb = verbs::verb_from_argv(&argv, &cwd);
    let quit = boot::has_flag(&argv, "--quit");
    let background = boot::has_flag(&argv, "--background");
    let after_install = boot::has_flag(&argv, "--after-install");
    let auto_start = cfg!(windows) && initial_state["settings"]["quickStart"].as_bool().unwrap_or(true);
    let finder_on = finder::enabled_from_state(&initial_state);
    let pdf_on = initial_state["settings"]["pdfEnabled"].as_bool().unwrap_or(true);
    // 팔공PDF를 끄고 설치한 경우: 파일 없이 켜면 Finder 창
    let want_finder = finder_on && (finder::wants_finder(&argv) || (!pdf_on && initial_files.is_empty()));
    let residency = resident::Resident::new(proc_start, &data_dir, &initial_state, background, after_install);
    let previous_run_version = initial_state
        .get("lastRunVersion")
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    let shared_state = Arc::new(AppState {
        data_dir,
        state_path,
        data: Mutex::new(StateStore {
            state: initial_state,
            dirty: false,
            save_scheduled: false,
        }),
        pending_open: Mutex::new(initial_files),
        pending_jump: Mutex::new(initial_jump),
        write_paths: Mutex::new(write_paths),
        pending_verbs: Mutex::new(Vec::new()),
        renderer_ready: AtomicBool::new(false),
        quit_when_ready: AtomicBool::new(false),
        window_shown: AtomicBool::new(false),
        allow_close: AtomicBool::new(false),
        last_maximized: AtomicBool::new(initial_maximized),
        fullscreen: AtomicBool::new(false),
        stamps_lock: tokio::sync::Mutex::new(()),
        ocr_lock: tokio::sync::Mutex::new(()),
        dialog_stubs: Mutex::new(DialogStubQueue::default()),
        hwp: HwpManager::default(),
        verbs: VerbManager::default(),
        converting: AtomicUsize::new(0),
        update: UpdateManager::default(),
        net: net::NetState::default(),
        native_telemetry: telemetry::NativeTelemetry::default(),
        previous_run_version: Mutex::new(previous_run_version),
        timing,
        start_hidden: AtomicBool::new(background),
        resident: AtomicBool::new(auto_start),
        residency,
        splash: Mutex::new(None),
    });

    let mut builder = tauri::Builder::default()
        .manage(Arc::clone(&shared_state))
        .plugin(tauri_plugin_updater::Builder::new().build());

    let multi = std::env::var_os("ONPDF_MULTI")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    if !multi {
        let single_state = Arc::clone(&shared_state);
        builder = builder.plugin(tauri_plugin_single_instance::init(
            move |app, argv, cwd| {
                if boot::has_flag(&argv, "--quit") {
                    let app = app.clone();
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        resident::request_quit(&handle);
                    });
                    return;
                }
                if boot::has_flag(&argv, "--background") {
                    return;
                }
                if finder::wants_finder(&argv) || (!finder::pdf_enabled(app) && argv.len() <= 1) {
                    finder::show(app);
                    return;
                }
                let cwd_path = Path::new(&cwd);
                let (files, jump) = open_from_argv(&argv, cwd_path);
                let verb = verbs::verb_from_argv(&argv, cwd_path);
                // WM_COPYDATA가 창을 만들거나 WebView2를 깨우는 동안 기다리지 않도록 이벤트 루프에 넘긴다.
                let handle = app.clone();
                let state = Arc::clone(&single_state);
                let dispatcher = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = dispatcher.run_on_main_thread(move || {
                        if verb.as_ref().map(|v| v.verb.as_str()) != Some("to-pdf") {
                            boot::reveal_files(&handle, files, jump);
                        }
                        if let Some(v) = verb {
                            verbs::queue_verb(&handle, &state, v);
                        }
                    });
                });
            },
        ));
    }

    let setup_verb = initial_verb.clone();
    let app = builder
        .register_asynchronous_uri_scheme_protocol("onpdf-local", |ctx, request, responder| {
            let origin = request.headers().get(header::ORIGIN).and_then(|value| value.to_str().ok());
            let dev = dev_origin(ctx.app_handle());
            let Some(origin) = origin.filter(|value| allowed_origin(value, dev.as_deref())).map(str::to_owned) else {
                responder.respond(error_response(StatusCode::FORBIDDEN, "forbidden origin", None));
                return;
            };
            if request.method() != Method::GET {
                responder.respond(error_response(StatusCode::METHOD_NOT_ALLOWED, "GET required", Some(&origin)));
                return;
            }
            let raw_path = request.uri().path().trim_start_matches('/').to_string();
            tauri::async_runtime::spawn_blocking(move || {
                let decoded = match percent_decode_str(&raw_path).decode_utf8() {
                    Ok(s) if Path::new(s.as_ref()).is_absolute() => s.into_owned(),
                    _ => {
                        responder.respond(error_response(StatusCode::BAD_REQUEST, "invalid path", Some(&origin)));
                        return;
                    }
                };
                let Some(content_type) = mime_for_path(&decoded) else {
                    responder.respond(error_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported file type", Some(&origin)));
                    return;
                };
                match files::read_open_file(&decoded) {
                        Ok(Some(bytes)) => {
                            let resp = Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, content_type)
                                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, &origin)
                                .header(header::VARY, "Origin")
                                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                                .header(header::CACHE_CONTROL, "no-store")
                                .body(bytes)
                                .unwrap();
                            responder.respond(resp);
                        }
                        Ok(None) => {
                            responder.respond(error_response(StatusCode::PAYLOAD_TOO_LARGE, "file too large", Some(&origin)));
                        }
                        Err(_) => {
                            responder.respond(error_response(StatusCode::NOT_FOUND, "read failed", Some(&origin)));
                        }
                }
            });
        })
        .invoke_handler(tauri::generate_handler![
            state::app_ready,
            migration::migration_default_pdf,
            state::debug_timing,
            state::state_set,
            telemetry::telemetry_environment,
            telemetry::telemetry_drain_native,
            finder::commands::telemetry_finder_stats,
            files::fs_write,
            files::fs_stat,
            files::fs_unique,
            files::fs_trash,
            files::path_info,
            files::path_join,
            files::path_special,
            files::shell_open,
            files::shell_reveal,
            files::shell_external,
            dialogs::test_stub_dialogs,
            dialogs::dialog_open,
            dialogs::dialog_save,
            dialogs::dialog_folder,
            dialogs::stamps_pick,
            clipboard::clipboard_write,
            clipboard::clipboard_read_text,
            clipboard::clipboard_image,
            clipboard::stamps_clipboard,
            stamps::stamps_list,
            stamps::stamps_seeded,
            stamps::stamps_read,
            stamps::stamps_save,
            stamps::stamps_init_builtin,
            stamps::stamps_rename,
            stamps::stamps_remove,
            stamps::stamps_set_last_size,
            gwannae::gwannae_docs_list,
            gwannae::gwannae_docs_write,
            window::app_show,
            window::win_title,
            window::win_close,
            window::win_fullscreen,
            window::win_progress,
            window::win_attention,
            window::win_overlay,
            window::win_minimize,
            window::win_toggle_maximize,
            window::win_is_maximized,
            window::win_request_close,
            window::win_snap_layouts,
            print::print_ui,
            print::print_direct,
            print::printers_list,
            drag_drop::drag_start,
            ocr::ocr_available,
            ocr::ocr_recognize,
            ocr::ocr_font,
            hwp::hwp_available,
            hwp::hwp_to_pdf,
            hwp::hwp_to_pdf_beside,
            hwp::hwp_cancel,
            register::app_default_info,
            register::app_set_default,
            update::app_update_info,
            update::app_check_update,
            update::app_install_update,
            net::app_net_status,
            net::app_net_probe,
            boot::win_hide,
            boot::app_set_resident,
            components::suite_get_components,
            components::suite_apply_component,
            components::suite_enable_fast_index,
            components::suite_retry_fast_index,
            resident::resident_ready,
            resident::resident_reduced,
            resident::resident_status,
            finder::commands::pf_get_status,
            finder::commands::pf_set_paused,
            finder::commands::pf_search,
            finder::commands::pf_get_preview,
            finder::commands::pf_pdf_info,
            finder::commands::pf_pdf_page_image,
            finder::commands::pf_pdf_hits,
            finder::commands::pf_special_folders,
            finder::commands::pf_recent_docs,
            finder::commands::pf_open_path,
            finder::commands::pf_reveal_path,
            finder::commands::pf_file_info,
            finder::commands::pf_read_image,
            finder::commands::pf_zip_list,
            finder::commands::pf_zip_open,
            finder::commands::pf_folder_list,
            finder::commands::pf_show_properties,
            finder::commands::pf_recent_queries,
            finder::commands::pf_delete_query,
            finder::commands::pf_suggest,
            finder::commands::pf_copy_files,
            finder::commands::pf_copy_text,
            finder::commands::pf_file_move,
            finder::commands::pf_file_recycle,
            finder::commands::pf_file_restore,
            finder::commands::pf_file_rename,
            finder::commands::pf_file_icon,
            finder::commands::pf_missing_paths,
            finder::commands::pf_read_clipboard_text,
            finder::commands::pf_start_drag,
            finder::commands::pf_get_settings_state,
            finder::commands::pf_set_theme,
            finder::commands::pf_pinned_items,
            finder::commands::pf_set_pinned,
            finder::commands::pf_favorites,
            finder::commands::pf_set_pin_order,
            finder::commands::pf_remove_favorite,
            finder::commands::pf_set_hide_recent,
            finder::commands::pf_set_close_to_tray,
            finder::commands::pf_set_autorun,
            finder::commands::pf_set_hotkey,
            finder::commands::pf_hotkey_pause,
            finder::commands::pf_pick_folder,
            finder::commands::pf_add_extra_root,
            finder::commands::pf_remove_extra_root,
            finder::commands::pf_set_full_drives,
            finder::commands::pf_set_excludes,
            finder::commands::pf_set_exts,
            finder::commands::pf_set_index_archive_names,
            finder::commands::pf_ext_counts,
            finder::commands::pf_get_index_details,
            finder::commands::pf_get_unreadable_files,
            finder::commands::pf_rebuild_index,
            finder::commands::pf_enable_fast_index,
            finder::commands::pf_retry_fast_index,
            finder::commands::pf_check_data_move_target,
            finder::commands::pf_move_data_dir,
            finder::suite_finder_enabled,
            finder::suite_finder_open,
            finder::commands::pf_merge_in_suite,
            finder::commands::pf_hwp_to_pdf,
            finder::commands::pf_reset_all_data,
            finder::commands::pf_open_data_dir,
            finder::commands::pf_preview_path_rewrite,
            finder::commands::pf_rewrite_path_prefix,
            finder::window::pf_win_minimize,
            finder::window::pf_win_toggle_maximize,
            finder::window::pf_win_is_maximized,
            finder::window::pf_win_close,
            finder::window::pf_win_escape,
            finder::window::pf_win_snap_layouts,
            finder::window::pf_take_show_via,
            finder::pf_set_last_query,
            finder::pf_take_initial_query,
        ])
        .on_page_load(|webview, payload| {
            let state = webview.state::<Arc<AppState>>();
            if webview.label() == "main" {
                match payload.event() {
                    PageLoadEvent::Started => state.timing.mark("page_load_started"),
                    PageLoadEvent::Finished => state.timing.mark("page_load_finished"),
                }
            }
        })
        .setup(move |app| {
            // The single-instance plugin forwards --quit before setup runs.
            if quit {
                app.handle().exit(0);
                return Ok(());
            }
            let state = app.state::<Arc<AppState>>();
            state.timing.mark("setup_enter");
            let recovery_dir = state.data_dir.join("recovery");
            let scratch_dir = scratch::root(&state);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                let _ = tokio::fs::remove_dir_all(recovery_dir).await;
                let _ = tauri::async_runtime::spawn_blocking(move || scratch::cleanup(&scratch_dir)).await;
            });
            if !state::is_test_mode() {
                if let Err(error) = boot::app_autostart(auto_start) {
                    eprintln!("Windows 시작 설정 · {error}");
                }
            }
            let is_to_pdf = setup_verb.as_ref().map(|v| v.verb.as_str()) == Some("to-pdf");
            if let Some(v) = setup_verb {
                verbs::queue_verb(app.handle(), &state, v);
            }
            // 팔공 업무도구: Finder 준비(별도 스레드) + 트레이는 Finder가 켜져 있으면 늘 보인다
            finder::start(
                app.handle(),
                &state.data_dir,
                finder_on,
                background,
                after_install,
                want_finder,
            );
            if finder_on {
                boot::show_tray(app.handle());
            }
            if !is_to_pdf && !background && !want_finder {
                resident::opened(&state);
                create_main_window(app.handle(), &state)?;
            }
            if want_finder {
                finder::show(app.handle());
            }
            resident::start(app.handle(), &state, background);
            if finder_on {
                let prev_below = state
                    .previous_run_version
                    .lock()
                    .unwrap()
                    .as_deref()
                    .map(is_version_below_1_1_0)
                    .unwrap_or(false);
                let mut should_notify = false;
                let mut changed = false;
                {
                    let mut store = state.data.lock().unwrap();
                    if store.state.get("settings").and_then(|v| v.as_object()).is_none() {
                        if let Some(root) = store.state.as_object_mut() {
                            root.insert("settings".to_string(), serde_json::json!({}));
                        }
                    }
                    let done = store.state["settings"]["finderAddedNoticeDone"]
                        .as_bool()
                        .unwrap_or(false);
                    let pending = store.state["settings"]["finderAddedNoticePending"]
                        .as_bool()
                        .unwrap_or(false);
                    if prev_below && !done && !pending {
                        if let Some(s) = store.state.get_mut("settings").and_then(|v| v.as_object_mut()) {
                            s.insert("finderAddedNoticePending".to_string(), serde_json::json!(true));
                            store.dirty = true;
                            changed = true;
                        }
                    }
                    let now_pending = store.state["settings"]["finderAddedNoticePending"]
                        .as_bool()
                        .unwrap_or(false);
                    if background && !after_install && now_pending && !done {
                        if let Some(s) = store.state.get_mut("settings").and_then(|v| v.as_object_mut()) {
                            s.insert("finderAddedNoticePending".to_string(), serde_json::json!(false));
                            s.insert("finderAddedNoticeDone".to_string(), serde_json::json!(true));
                            store.dirty = true;
                            changed = true;
                            should_notify = true;
                        }
                    }
                }
                if changed {
                    state::save_state_soon(&state);
                }
                if should_notify {
                    verbs::show_finder_toast(
                        app.handle(),
                        "팔공Finder가 추가되었어요",
                        "Alt+Space를 누르면 언제든 내 PC 문서를 찾을 수 있어요",
                    );
                }
            }
            update::init_updates(app.handle(), &state);
            net::init_net(app.handle(), &state);
            if finder_on {
                telemetry::start_finder_telemetry_loop(app.handle(), &state);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("팔공PDF Tauri 초기화 실패");

    let exit_state = Arc::clone(&shared_state);
    app.run(move |app_handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // 창을 모두 닫아도 Finder가 켜져 있으면 프로그램은 트레이에 남는다(끝내기는 트레이 메뉴)
            if code.is_none() && (verbs::has_pending_work(&exit_state) || finder::is_enabled(app_handle)) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            if !exit_state.window_shown.load(Ordering::SeqCst)
                && !exit_state.start_hidden.load(Ordering::SeqCst)
            {
                exit_state.native_telemetry.record(
                    &exit_state.data_dir,
                    &[("startup.abort_before_show", 1)],
                    &[],
                    true,
                );
            }
            finder::shutdown(app_handle);
            resident::stopped(&exit_state, "exit");
            flush_state(&exit_state);
            hwp::shutdown(&exit_state);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::is_version_below_1_1_0;

    #[test]
    fn detects_versions_below_1_1_0() {
        assert!(is_version_below_1_1_0("1.0.9"));
        assert!(is_version_below_1_1_0("1.0.0"));
        assert!(is_version_below_1_1_0("0.9.5"));
        assert!(!is_version_below_1_1_0("1.1.0"));
        assert!(!is_version_below_1_1_0("1.1.1"));
        assert!(!is_version_below_1_1_0("2.0.0"));
        assert!(!is_version_below_1_1_0(""));
    }
}
