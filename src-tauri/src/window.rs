use crate::state::{flush_state, save_state_soon, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, Emitter, Manager, State, UserAttentionType, WebviewWindow, WindowEvent};

#[derive(Deserialize, Serialize, Clone)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct WindowState {
    pub maximized: bool,
    pub bounds: Option<Bounds>,
}

pub struct RestoredWindow {
    pub bounds: Option<Bounds>,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

pub fn restore_bounds(app: &AppHandle, state: &AppState) -> RestoredWindow {
    let win_val = {
        let store = state.data.lock().unwrap();
        store.state.get("window").cloned().unwrap_or(Value::Null)
    };
    let saved: Option<WindowState> = serde_json::from_value(win_val).ok();
    let maximized = saved.as_ref().map(|w| w.maximized).unwrap_or(false);
    let mut restored_bounds = None;
    let mut width = 1280.0;
    let mut height = 860.0;

    if let Some(b) = saved.and_then(|w| w.bounds) {
        if let Ok(monitors) = app.available_monitors() {
            let visible = monitors.iter().any(|m| {
                let scale = m.scale_factor();
                let area = m.work_area();
                let pos = area.position.to_logical::<f64>(scale);
                let sz = area.size.to_logical::<f64>(scale);
                b.x < pos.x + sz.width - 80.0
                    && b.x + b.width > pos.x + 80.0
                    && b.y >= pos.y - 10.0
                    && b.y < pos.y + sz.height - 60.0
            });
            if visible {
                width = b.width.max(720.0);
                height = b.height.max(480.0);
                restored_bounds = Some(Bounds {
                    x: b.x,
                    y: b.y,
                    width,
                    height,
                });
            }
        }
    }

    RestoredWindow {
        bounds: restored_bounds,
        width,
        height,
        maximized,
    }
}

fn remember_bounds(win: &WebviewWindow, app_state: &Arc<AppState>) {
    if !app_state.window_shown.load(Ordering::SeqCst) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = win.is_maximized().unwrap_or(false);
    let scale = win.scale_factor().unwrap_or(1.0);
    {
        let mut store = app_state.data.lock().unwrap();
        let prev_bounds = store
            .state
            .get("window")
            .and_then(|w| w.get("bounds"))
            .cloned();
        let bounds_val = if maximized {
            prev_bounds.unwrap_or(Value::Null)
        } else if let (Ok(pos), Ok(size)) = (win.outer_position(), win.inner_size()) {
            let lpos = pos.to_logical::<f64>(scale);
            let lsize = size.to_logical::<f64>(scale);
            json!({
                "x": lpos.x.round(),
                "y": lpos.y.round(),
                "width": lsize.width.round().max(720.0),
                "height": lsize.height.round().max(480.0),
            })
        } else {
            prev_bounds.unwrap_or(Value::Null)
        };
        if let Some(obj) = store.state.as_object_mut() {
            obj.insert(
                "window".to_string(),
                json!({
                    "maximized": maximized,
                    "bounds": bounds_val,
                }),
            );
        }
    }
    save_state_soon(app_state);
}

pub fn handle_window_event(win: &WebviewWindow, event: &WindowEvent, app_state: &Arc<AppState>) {
    match event {
        WindowEvent::Resized(_) => {
            remember_bounds(win, app_state);
            let max_now = win.is_maximized().unwrap_or(false);
            let prev = app_state.last_maximized.swap(max_now, Ordering::SeqCst);
            if prev != max_now {
                let _ = win.emit("win:state", json!({ "maximized": max_now }));
            }
        }
        WindowEvent::Moved(_) => {
            remember_bounds(win, app_state);
        }
        WindowEvent::Focused(focused) => {
            if *focused {
                let _ = win.request_user_attention(None);
            }
            let _ = win.emit("win:focus", *focused);
        }
        WindowEvent::CloseRequested { api, .. } => {
            if app_state.allow_close.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            crate::resident::close_requested(win, app_state);
        }
        _ => {}
    }
}

pub fn show_main_window(win: &WebviewWindow, state: &AppState) {
    // 미리 띄우거나 닫은 창은 사용자가 부를 때(boot::reveal)까지 숨긴다.
    if state.start_hidden.load(Ordering::SeqCst) {
        return;
    }
    let first = !state.window_shown.swap(true, Ordering::SeqCst);
    let splash = state.splash.lock().unwrap().take();
    let hwnd = crate::boot::hwnd_of(win);
    if first {
        state.timing.mark("window_shown");
        let show_ms = state.timing.start.elapsed().as_millis() as u64;
        let show_key = format!("winShowMs.{}", crate::telemetry::bucket_ms(show_ms));
        state.native_telemetry.record(&state.data_dir, &[], &[(&show_key, 1)], false);
        crate::resident::record_show_memory(state);
        // 시작 화면에서 넘어갈 때는 나타나는 애니메이션 없이 바로 바꾼다.
        #[cfg(windows)]
        if let (Some(_), Some(h)) = (splash, hwnd) {
            crate::boot::splash::transitions(h, false);
        }
        let _ = win.show();
        let _ = win.set_focus();
    }
    if let Some(s) = splash {
        if !first {
            let _ = win.set_focus();
        }
        // 본창이 첫 그림을 내는 동안(몇 프레임) 바탕이 비지 않도록, 시작 화면은 본창 아래에 잠시 두었다가 닫는다.
        #[cfg(windows)]
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            crate::boot::splash::close(s);
            if let Some(h) = hwnd {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                crate::boot::splash::transitions(h, true);
            }
        });
        #[cfg(not(windows))]
        let _ = s;
    }
}

#[tauri::command]
pub fn app_show(app: AppHandle, state: State<'_, Arc<AppState>>) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        show_main_window(&win, &state);
    }
    true
}

#[tauri::command]
pub fn win_title(app: AppHandle, t: String) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let title = if t.is_empty() {
            "팔공PDF".to_string()
        } else {
            format!("{t} - 팔공PDF")
        };
        let _ = win.set_title(&title);
    }
    true
}

#[tauri::command]
pub fn win_close(app: AppHandle, state: State<'_, Arc<AppState>>) -> bool {
    state.allow_close.store(true, Ordering::SeqCst);
    flush_state(&state);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.close();
    }
    true
}

#[tauri::command]
pub fn win_fullscreen(app: AppHandle, state: State<'_, Arc<AppState>>, on: bool) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        if win.set_fullscreen(on).is_ok() {
            state.fullscreen.store(on, Ordering::SeqCst);
            let _ = win.emit("win:fs", on);
        }
    }
    true
}

#[tauri::command]
pub fn win_progress(app: AppHandle, p: Option<f64>) -> bool {
    let Some(win) = app.get_webview_window("main") else {
        return false;
    };
    let bar = match p {
        Some(v) if v.is_finite() && v >= 0.0 => ProgressBarState {
            status: Some(ProgressBarStatus::Normal),
            progress: Some((v.clamp(0.0, 1.0) * 100.0).round() as u64),
        },
        _ => ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        },
    };
    let _ = win.set_progress_bar(bar);
    true
}

#[tauri::command]
pub fn win_attention(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        if !win.is_focused().unwrap_or(false) {
            let _ = win.request_user_attention(Some(UserAttentionType::Informational));
        }
    }
    true
}

#[tauri::command]
pub fn win_overlay(_o: Value) -> bool {
    // Tauri 판은 창 버튼을 화면(app.js)이 직접 그리므로 Electron의 제목 줄 덧그림 색은 쓰지 않는다.
    true
}

// ───────── 창 버튼(최소화·최대화·닫기) — 화면이 그린 버튼에서 부른다 ─────────
#[tauri::command]
pub fn win_minimize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
    true
}

#[tauri::command]
pub fn win_toggle_maximize(app: AppHandle) -> bool {
    let Some(win) = app.get_webview_window("main") else { return false };
    let max = win.is_maximized().unwrap_or(false);
    let _ = if max { win.unmaximize() } else { win.maximize() };
    !max
}

#[tauri::command]
pub fn win_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

// 닫기 단추: 일반 닫기 요청과 같게 처리한다(저장 안 한 문서 확인 → win_close).
#[tauri::command]
pub fn win_request_close(app: AppHandle, state: State<'_, Arc<AppState>>) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        crate::resident::close_requested(&win, &state);
    }
    true
}

// 최대화 단추에 마우스를 올리면 Windows 11 창 배치(스냅) 메뉴를 띄운다(Win+Z와 같다).
// Windows 10(빌드 22000 미만)에는 이 메뉴가 없으므로 아무것도 하지 않는다.
#[tauri::command]
pub fn win_snap_layouts(app: AppHandle) -> bool {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_LWIN,
        };
        let Some(win) = app.get_webview_window("main") else { return false };
        if !win.is_focused().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) || windows_build() < 22000 {
            return false;
        }
        let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: 0 },
            },
        };
        let z = VIRTUAL_KEY(0x5A);
        let inputs = [key(VK_LWIN, false), key(z, false), key(z, true), key(VK_LWIN, true)];
        unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        return true;
    }
    #[allow(unreachable_code)]
    {
        let _ = app;
        false
    }
}

#[cfg(windows)]
fn windows_build() -> u32 {
    // 레지스트리의 CurrentBuildNumber를 읽는다(호환 모드 영향 없음).
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let mut buf = [0u16; 16];
    let mut size = (buf.len() * 2) as u32;
    let ok = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"), w!("CurrentBuildNumber"),
            RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size))
    };
    if ok.is_err() { return 0; }
    let s: String = String::from_utf16_lossy(&buf).chars().take_while(|c| c.is_ascii_digit()).collect();
    s.parse().unwrap_or(0)
}
