use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use finder_core::paths;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct WindowBoundsState {
    pub maximized: bool,
    pub bounds: Option<Bounds>,
}

pub struct RestoredWindow {
    pub bounds: Option<Bounds>,
    pub width: f64,
    pub height: f64,
    #[allow(dead_code)]
    pub maximized: bool,
}

pub struct WindowController {
    pub last_maximized: AtomicBool,
    pub allow_close: AtomicBool,
    pub close_to_tray: AtomicBool,
    pub state: Mutex<WindowBoundsState>,
}

impl WindowController {
    pub fn new(initial: WindowBoundsState, close_to_tray: bool) -> Self {
        Self {
            last_maximized: AtomicBool::new(initial.maximized),
            allow_close: AtomicBool::new(false),
            close_to_tray: AtomicBool::new(close_to_tray),
            state: Mutex::new(initial),
        }
    }

    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::SeqCst);
    }

    pub fn flush_bounds(&self) {
        let snapshot = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        save_bounds_file(&snapshot);
    }
}

fn bounds_file_path() -> Option<PathBuf> {
    paths::data_dir().ok().map(|d| d.join("window.json"))
}

pub fn load_saved_bounds() -> WindowBoundsState {
    let Some(path) = bounds_file_path() else {
        return WindowBoundsState::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return WindowBoundsState::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_bounds_file(st: &WindowBoundsState) {
    let Some(path) = bounds_file_path() else {
        return;
    };
    if let Ok(json) = serde_json::to_string_pretty(st) {
        let _ = std::fs::write(path, json);
    }
}

pub fn restore_bounds(app: &AppHandle, saved: &WindowBoundsState) -> RestoredWindow {
    let maximized = saved.maximized;
    let mut restored_bounds = None;
    let mut width = 1280.0;
    let mut height = 800.0;

    if let Some(b) = saved.bounds.as_ref() {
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
                width = b.width.max(800.0);
                height = b.height.max(560.0);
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

fn capture_bounds(win: &WebviewWindow, ctrl: &WindowController) {
    if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = win.is_maximized().unwrap_or(false);
    let scale = win.scale_factor().unwrap_or(1.0);
    let mut guard = ctrl.state.lock().unwrap_or_else(|e| e.into_inner());
    guard.maximized = maximized;
    if !maximized {
        if let (Ok(pos), Ok(size)) = (win.outer_position(), win.inner_size()) {
            let lpos = pos.to_logical::<f64>(scale);
            let lsize = size.to_logical::<f64>(scale);
            if lsize.width >= 400.0 && lsize.height >= 300.0 {
                guard.bounds = Some(Bounds {
                    x: lpos.x.round(),
                    y: lpos.y.round(),
                    width: lsize.width.round().max(800.0),
                    height: lsize.height.round().max(560.0),
                });
            }
        }
    }
}

pub fn handle_window_event(
    win: &WebviewWindow,
    event: &WindowEvent,
    ctrl: &WindowController,
) {
    match event {
        WindowEvent::Resized(_) => {
            capture_bounds(win, ctrl);
            let max_now = win.is_maximized().unwrap_or(false);
            let prev = ctrl.last_maximized.swap(max_now, Ordering::SeqCst);
            if prev != max_now {
                let _ = win.emit("pf:win-state", json!({ "maximized": max_now }));
            }
        }
        WindowEvent::Moved(_) => {
            capture_bounds(win, ctrl);
        }
        WindowEvent::Focused(focused) => {
            let _ = win.emit("pf:win-focus", *focused);
        }
        WindowEvent::CloseRequested { api, .. } => {
            if ctrl.allow_close.load(Ordering::SeqCst) {
                capture_bounds(win, ctrl);
                ctrl.flush_bounds();
                return;
            }
            // 팔공 업무도구: Finder 창은 닫아도 숨기기만 한다(색인은 계속, 끝내기는 트레이에서)
            api.prevent_close();
            hide_main_window(&win.app_handle());
        }
        _ => {}
    }
}

/// 모니터 작업 영역(물리 px)과 DPI 배율 안에서 창 크기를 맞추고 가운데 좌표를 계산한다.
fn compute_centered_rect(
    work_left: i32,
    work_top: i32,
    work_right: i32,
    work_bottom: i32,
    scale: f64,
    logical_w: f64,
    logical_h: f64,
) -> (i32, i32, i32, i32, f64, f64, f64, f64) {
    let scale = if scale > 0.0 && scale.is_finite() {
        scale
    } else {
        1.0
    };
    let aw = (work_right - work_left).max(1);
    let ah = (work_bottom - work_top).max(1);
    let req_pw = (logical_w * scale).round() as i32;
    let req_ph = (logical_h * scale).round() as i32;
    let pw = req_pw.min(aw).max(1);
    let ph = req_ph.min(ah).max(1);
    let px = work_left + (aw - pw) / 2;
    let py = work_top + (ah - ph) / 2;
    let lw = (pw as f64) / scale;
    let lh = (ph as f64) / scale;
    let lx = (px as f64) / scale;
    let ly = (py as f64) / scale;
    (px, py, pw, ph, lx, ly, lw, lh)
}

#[cfg(windows)]
fn cursor_monitor_work_area(app: &AppHandle) -> Option<(i32, i32, i32, i32, f64)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut pt = POINT::default();
    unsafe {
        GetCursorPos(&mut pt).ok()?;
        let mon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(mon, &mut mi).as_bool() {
            return None;
        }
        let scale = app
            .available_monitors()
            .ok()
            .and_then(|mons| {
                mons.into_iter().find_map(|m| {
                    let p = m.position();
                    let s = m.size();
                    if pt.x >= p.x
                        && pt.x < p.x + s.width as i32
                        && pt.y >= p.y
                        && pt.y < p.y + s.height as i32
                    {
                        Some(m.scale_factor())
                    } else {
                        None
                    }
                })
            })
            .unwrap_or(1.0);
        Some((
            mi.rcWork.left,
            mi.rcWork.top,
            mi.rcWork.right,
            mi.rcWork.bottom,
            scale,
        ))
    }
}

/// Finder 창이 없으면 만든다(처음 부를 때). 색인 준비(WindowController)가 끝나기 전에는 만들지 않는다.
fn ensure_window(app: &AppHandle, center_cursor: bool) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window(super::LABEL) {
        return Some(w);
    }
    let ctrl = app.try_state::<WindowController>()?;
    let saved = ctrl.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let restored = restore_bounds(app, &saved);
    let mut cfg = app.config().app.windows.first()?.clone();
    cfg.label = super::LABEL.to_string();
    cfg.url = tauri::WebviewUrl::App("finder/index.html".into());
    cfg.title = "팔공Finder".to_string();
    cfg.min_width = Some(800.0);
    cfg.min_height = Some(560.0);
    #[cfg(windows)]
    let cursor_rect = if center_cursor {
        cursor_monitor_work_area(app).map(|(wl, wt, wr, wb, sc)| {
            compute_centered_rect(wl, wt, wr, wb, sc, restored.width, restored.height)
        })
    } else {
        None
    };
    #[cfg(not(windows))]
    let cursor_rect: Option<(i32, i32, i32, i32, f64, f64, f64, f64)> = None;

    let mut b = tauri::WebviewWindowBuilder::from_config(app, &cfg)
        .ok()?
        .visible(false)
        .decorations(false)
        .shadow(true)
        .on_navigation(|url| crate::trusted_url(url, None))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    if let Some((_px, _py, _pw, _ph, lx, ly, lw, lh)) = cursor_rect {
        b = b.inner_size(lw, lh).position(lx, ly);
    } else {
        b = b.inner_size(restored.width, restored.height);
        if let Some(bb) = restored.bounds.as_ref() {
            b = b.position(bb.x, bb.y);
        }
    }
    if let Some(args) = crate::boot::effective_browser_args() {
        b = b.additional_browser_args(&args);
    }
    let win = b.build().ok()?;
    if let Some((px, py, pw, ph, _, _, _, _)) = cursor_rect {
        if !restored.maximized {
            let _ = win.set_size(tauri::PhysicalSize::new(pw as u32, ph as u32));
            let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
        } else {
            let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
        }
    }
    if let Some(icon) = super::window_icon() {
        let _ = win.set_icon(icon);
    }
    #[cfg(windows)]
    super::set_window_aumid(&win);
    let event_win = win.clone();
    win.on_window_event(move |event| {
        let app_h = event_win.app_handle();
        if let Some(ctrl) = app_h.try_state::<WindowController>() {
            handle_window_event(&event_win, event, &ctrl);
        }
    });
    Some(win)
}

pub fn show_and_focus_window(app: &AppHandle) {
    show_and_focus_window_ex(app, false);
}

fn show_and_focus_window_ex(app: &AppHandle, center_cursor: bool) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        let existed = app_clone.get_webview_window(super::LABEL).is_some();
        let Some(win) = ensure_window(&app_clone, center_cursor) else {
            return;
        };
        let finish_show = move |win: WebviewWindow, app_h: AppHandle| {
            if let Some(ctrl) = app_h.try_state::<WindowController>() {
                let saved = ctrl.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if !win.is_visible().unwrap_or(false)
                    && saved.maximized
                    && !win.is_maximized().unwrap_or(false)
                {
                    let _ = win.maximize();
                }
            }
            #[cfg(windows)]
            if center_cursor {
                center_on_cursor_monitor(&win);
            }
            if win.is_minimized().unwrap_or(false) {
                let _ = win.unminimize();
            }
            let _ = win.show();

            #[cfg(windows)]
            if let Ok(hwnd) = win.hwnd() {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
                use windows::Win32::UI::WindowsAndMessaging::{
                    BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId,
                    SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
                };
                let hwnd = HWND(hwnd.0);
                unsafe {
                    if win.is_minimized().unwrap_or(false) {
                        let _ = ShowWindow(hwnd, SW_RESTORE);
                    } else {
                        let _ = ShowWindow(hwnd, SW_SHOW);
                    }
                    if !SetForegroundWindow(hwnd).as_bool() {
                        let fg = GetForegroundWindow();
                        let fg_tid = if !fg.0.is_null() {
                            GetWindowThreadProcessId(fg, None)
                        } else {
                            0
                        };
                        let cur_tid = GetCurrentThreadId();
                        if fg_tid != 0 && fg_tid != cur_tid {
                            let _ = AttachThreadInput(cur_tid, fg_tid, true);
                            let _ = BringWindowToTop(hwnd);
                            let _ = SetForegroundWindow(hwnd);
                            let _ = AttachThreadInput(cur_tid, fg_tid, false);
                        } else {
                            let _ = BringWindowToTop(hwnd);
                            let _ = SetForegroundWindow(hwnd);
                        }
                    }
                }
            }

            let _ = win.set_focus();
            let _ = win.emit("pf:win-focus", true);
            // 8-5-1: 다시 부르면 검색창에 커서를 두고 이전 검색어를 전체 선택한다
            let _ = win.emit("pf:summon", ());
        };
        let state = app_clone.state::<std::sync::Arc<crate::state::AppState>>();
        let app_for_cb = app_clone.clone();
        if existed {
            crate::resident::restore_finder(&win, &state, move |w| finish_show(w, app_for_cb));
        } else {
            crate::resident::finder_opened(&state);
            finish_show(win, app_for_cb);
        }
    });
}

/// 6-9차: 단축키로 부를 때 마우스가 있는 모니터의 가운데로 (최대화 상태면 그대로)
#[cfg(windows)]
fn center_on_cursor_monitor(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    if win.is_maximized().unwrap_or(false) {
        return;
    }
    let mut pt = POINT::default();
    unsafe {
        if GetCursorPos(&mut pt).is_err() {
            return;
        }
        let mon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(mon, &mut mi).as_bool() {
            return;
        }
        let wa = mi.rcWork;
        let Ok(size) = win.outer_size() else { return };
        let (px, py, pw, ph, _, _, _, _) = compute_centered_rect(
            wa.left,
            wa.top,
            wa.right,
            wa.bottom,
            1.0,
            size.width as f64,
            size.height as f64,
        );
        if pw != size.width as i32 || ph != size.height as i32 {
            let _ = win.set_size(tauri::PhysicalSize::new(pw as u32, ph as u32));
        }
        let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
    }
}

fn hide_window_on_main(app: &AppHandle) {
    let Some(win) = app.get_webview_window(super::LABEL) else {
        return;
    };
    if let Some(ctrl) = app.try_state::<WindowController>() {
        capture_bounds(&win, &ctrl);
        ctrl.flush_bounds();
    }
    let state = app.state::<std::sync::Arc<crate::state::AppState>>();
    crate::resident::hide_finder(&win, &state);
}

pub fn hide_main_window(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        hide_window_on_main(&app_clone);
    });
}

/// 메모리 부족 또는 장기 유휴 시 WebView 창만 놓아준다(색인·감시는 계속).
pub fn destroy_window_for_release(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = app_clone.get_webview_window(super::LABEL) else {
            return;
        };
        if let Some(ctrl) = app_clone.try_state::<WindowController>() {
            capture_bounds(&win, &ctrl);
            ctrl.flush_bounds();
        }
        let _ = win.destroy();
    });
}

pub fn toggle_window_from_hotkey(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = app_clone.get_webview_window(super::LABEL) else {
            super::note_show(&app_clone, "hotkey");
            super::trigger_deferred_scan(&app_clone);
            show_and_focus_window_ex(&app_clone, true);
            return;
        };
        let is_vis = win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false);
        let is_fg = {
            #[cfg(windows)]
            {
                use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
                win.hwnd()
                    .map(|h| unsafe { GetForegroundWindow().0 == h.0 })
                    .unwrap_or(false)
            }
            #[cfg(not(windows))]
            {
                win.is_focused().unwrap_or(false)
            }
        };
        if is_vis && is_fg {
            hide_window_on_main(&app_clone);
        } else {
            super::note_show(&app_clone, "hotkey");
            super::trigger_deferred_scan(&app_clone);
            show_and_focus_window_ex(&app_clone, true);
        }
    });
}

/// 창을 부른 길을 가져가고 비운다 ("hotkey" · "other" · 없음)
#[tauri::command]
pub fn pf_take_show_via(app: AppHandle) -> Option<String> {
    let host = app.try_state::<super::FinderHost>()?;
    let via = host.show_via.lock().unwrap_or_else(|e| e.into_inner()).take();
    via.map(str::to_string)
}

#[tauri::command]
pub fn pf_win_minimize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window(super::LABEL) {
        let _ = win.minimize();
    }
    true
}

#[tauri::command]
pub fn pf_win_toggle_maximize(app: AppHandle) -> bool {
    let Some(win) = app.get_webview_window(super::LABEL) else {
        return false;
    };
    let max = win.is_maximized().unwrap_or(false);
    let _ = if max { win.unmaximize() } else { win.maximize() };
    !max
}

#[tauri::command]
pub fn pf_win_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window(super::LABEL)
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
pub fn pf_win_close(app: AppHandle) -> bool {
    hide_main_window(&app);
    true
}

#[tauri::command]
pub fn pf_win_escape(app: AppHandle) -> bool {
    hide_main_window(&app);
    true
}

/// 최대화 단추에 마우스를 올리면 Windows 11 스냅 배치 메뉴를 띄운다(Win+Z).
#[tauri::command]
pub fn pf_win_snap_layouts(app: AppHandle) -> bool {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
            KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_LWIN,
        };
        let Some(win) = app.get_webview_window(super::LABEL) else {
            return false;
        };
        if !win.is_focused().unwrap_or(false)
            || win.is_fullscreen().unwrap_or(false)
            || windows_build() < 22000
        {
            return false;
        }
        let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let z = VIRTUAL_KEY(0x5A);
        let inputs = [
            key(VK_LWIN, false),
            key(z, false),
            key(z, true),
            key(VK_LWIN, true),
        ];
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
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let mut buf = [0u16; 16];
    let mut size = (buf.len() * 2) as u32;
    let ok = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"),
            w!("CurrentBuildNumber"),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut size),
        )
    };
    if ok.is_err() {
        return 0;
    }
    let s: String = String::from_utf16_lossy(&buf)
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    s.parse().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::compute_centered_rect;

    #[test]
    fn centers_on_negative_offset_and_high_dpi_monitor() {
        // 왼쪽 보조 모니터(-1920..0, 작업 표시줄 제외 bottom=1040), 배율 1.25, 창 논리 크기 1280x800
        let (px, py, pw, ph, lx, ly, lw, lh) =
            compute_centered_rect(-1920, 0, 0, 1040, 1.25, 1280.0, 800.0);
        assert_eq!(pw, 1600);
        assert_eq!(ph, 1000);
        assert_eq!(px, -1920 + (1920 - 1600) / 2);
        assert_eq!(py, (1040 - 1000) / 2);
        assert!((lw - 1280.0).abs() < 0.01);
        assert!((lh - 800.0).abs() < 0.01);
        assert!((lx - (px as f64 / 1.25)).abs() < 0.01);
        assert!((ly - (py as f64 / 1.25)).abs() < 0.01);

        // 작은 모니터에서는 작업 영역 안으로 줄여서 맞춘다
        let (sx, sy, sw, sh, _, _, _, _) =
            compute_centered_rect(1920, 40, 2944, 760, 1.0, 1280.0, 800.0);
        assert_eq!(sw, 1024);
        assert_eq!(sh, 720);
        assert_eq!(sx, 1920);
        assert_eq!(sy, 40);
    }
}
