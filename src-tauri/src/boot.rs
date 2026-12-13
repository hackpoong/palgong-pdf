// 시작 가속(베타).
//  - WebView2 인자(코드 캐시 등), 시작 화면(네이티브 GDI), 빠른 시작(상주·트레이),
//    Windows 시작 시 미리 띄우기(Run 키 --background).
//  - 측정용 스위치(환경변수): ONPDF_SPLASH=0, ONPDF_SPLASH_MODE=hidden|owned,
//    ONPDF_PAGE=modules, ONPDF_EARLY_ENGINE=0, ONPDF_WV2_ARGS="..."
use crate::state::{flush_state, AppState};
use serde_json::json;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// 기본 WebView2 인자(wry 기본값과 같음). 추가 플래그는 측정 결과 오히려 느려서 뺐다.
pub const BETA_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

fn env_str(k: &str) -> Option<String> {
    std::env::var(k)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn env_off(k: &str) -> bool {
    env_str(k)
        .map(|v| v == "0" || v.eq_ignore_ascii_case("off"))
        .unwrap_or(false)
}

pub fn browser_args() -> String {
    env_str("ONPDF_WV2_ARGS").unwrap_or_else(|| BETA_ARGS.to_string())
}

pub fn effective_browser_args() -> Option<String> {
    if crate::state::is_test_mode() {
        crate::state::test_browser_args()
    } else {
        Some(browser_args())
    }
}

pub fn page_file() -> &'static str {
    if env_str("ONPDF_PAGE").as_deref() == Some("modules") {
        "index-modules.html"
    } else {
        "index.html"
    }
}

pub fn early_engine() -> bool {
    !env_off("ONPDF_EARLY_ENGINE")
}

/// 시작 화면은 기본으로 끈다(측정 결과: 본창을 숨긴 채 만들면 WebView2가 0.5초 이상 늦게 뜬다 — 전경 우선순위를 못 받는 것으로 보임).
/// ONPDF_SPLASH=1이면 켠다(비교 측정용).
pub fn splash_enabled() -> bool {
    env_str("ONPDF_SPLASH").as_deref() == Some("1")
}

/// 기본(hidden): 본창은 화면이 다 만들어지면 보이고, 시작 화면은 그 아래에서 잠시 뒤 닫는다.
/// owned(측정용): 본창을 WebView2가 만들어지는 즉시 시작 화면 아래에 보인다. 가려진 WebView2가 그리기를 멈춰 느리다.
pub fn splash_owned() -> bool {
    env_str("ONPDF_SPLASH_MODE").as_deref() == Some("owned")
}

pub fn has_flag(argv: &[String], flag: &str) -> bool {
    argv.iter().any(|a| a == flag)
}

// ───────────── 본창 보이기·숨기기 ─────────────

pub fn reveal_files(app: &AppHandle, files: Vec<String>, jump: Option<crate::state::OpenJump>) {
    let state = app.state::<Arc<AppState>>();
    crate::files::select_files(&state, files.iter().map(String::as_str));
    let Some(win) = app.get_webview_window("main") else {
        state.pending_open.lock().unwrap().extend(files);
        if let Some(jump) = jump {
            *state.pending_jump.lock().unwrap() = Some(jump);
        }
        state.start_hidden.store(false, Ordering::SeqCst);
        crate::resident::opened(&state);
        if crate::create_main_window(app, &state).is_err() {
            crate::resident::quit(app, "window-error");
        }
        return;
    };
    let shared = Arc::clone(&state);
    crate::resident::restore(&win, &state, move |win| {
        shared.start_hidden.store(false, Ordering::SeqCst);
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        if shared.window_shown.load(Ordering::SeqCst) {
            let _ = win.show();
            let _ = win.set_focus();
        } else if shared.renderer_ready.load(Ordering::SeqCst) {
            crate::window::show_main_window(&win, &shared);
        }
        let _ = win.emit("app:resident-open", !files.is_empty());
        if !files.is_empty() {
            if shared.renderer_ready.load(Ordering::SeqCst) {
                let _ = win.emit("app:open-files", files);
            } else {
                shared.pending_open.lock().unwrap().extend(files);
            }
        }
        if let Some(jump) = jump {
            if shared.renderer_ready.load(Ordering::SeqCst) {
                let _ = win.emit("app:open-at", jump);
            } else {
                *shared.pending_jump.lock().unwrap() = Some(jump);
            }
        }
    });
}

pub fn reveal(app: &AppHandle) {
    reveal_files(app, Vec::new(), None);
}

pub fn show_tray(app: &AppHandle) {
    if app.tray_by_id("main").is_none() {
        if let Err(error) = build_tray(app) {
            eprintln!("트레이를 만들지 못했습니다: {error}");
        }
    }
}

pub fn hide_tray(app: &AppHandle) {
    // Finder가 켜져 있으면 트레이는 늘 둔다
    if crate::finder::is_enabled(app) {
        return;
    }
    let _ = app.remove_tray_by_id("main");
}

/// 구성 요소 변경 시 트레이 아이콘과 메뉴를 현재 상태에 맞게 다시 만든다.
pub fn refresh_tray(app: &AppHandle) {
    let _ = app.remove_tray_by_id("main");
    *TRAY_PAUSE.lock().unwrap() = None;
    let finder_on = crate::finder::is_enabled(app);
    let resident_on = app
        .try_state::<Arc<crate::state::AppState>>()
        .is_some_and(|s| crate::resident::enabled(&s));
    if finder_on || resident_on {
        show_tray(app);
    }
}

pub fn hwnd_of(win: &WebviewWindow) -> Option<isize> {
    #[cfg(windows)]
    {
        win.hwnd().ok().map(|h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = win;
        None
    }
}

#[cfg(windows)]
pub fn memory_low(core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;
    if let Ok(core) = core.cast::<ICoreWebView2_19>() {
        let target = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
        let _ = unsafe { core.SetMemoryUsageTargetLevel(target) };
    }
}

#[tauri::command]
pub fn win_hide(app: AppHandle, state: State<'_, Arc<AppState>>, activation: u64) -> bool {
    app.get_webview_window("main").is_some_and(|win| crate::resident::hide(&win, &state, activation))
}

// ───────────── 트레이(빠른 시작) ─────────────

#[tauri::command]
pub fn app_set_resident(state: State<'_, Arc<AppState>>, on: bool) -> Result<(), String> {
    set_resident(&state, on)
}

/// 빠른 시작(상주 + Windows 시작 시 실행). Finder 설정의 「Windows 시작 시 실행」도 이것을 쓴다(공통 설정).
pub fn set_resident(state: &AppState, on: bool) -> Result<(), String> {
    if !crate::state::is_test_mode() {
        app_autostart(on)?;
    }
    state.resident.store(on, Ordering::SeqCst);
    {
        let mut store = state.data.lock().unwrap();
        store.state["settings"]["quickStart"] = json!(on);
        store.dirty = true;
    }
    flush_state(&state);
    Ok(())
}

#[cfg(windows)]
fn windows_tray_icon(finder: bool) -> Option<tauri::image::Image<'static>> {
    use std::io::Cursor;
    use windows::core::w;
    use windows::Win32::UI::HiDpi::{GetDpiForSystem, GetDpiForWindow, GetSystemMetricsForDpi};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, LookupIconIdFromDirectoryEx, LR_DEFAULTCOLOR, SM_CXSMICON, SM_CYSMICON,
    };

    let (width, height) = unsafe {
        let dpi = FindWindowW(w!("Shell_TrayWnd"), None)
            .map(|hwnd| GetDpiForWindow(hwnd))
            .ok()
            .filter(|dpi| *dpi != 0)
            .unwrap_or_else(|| GetDpiForSystem());
        (
            GetSystemMetricsForDpi(SM_CXSMICON, dpi),
            GetSystemMetricsForDpi(SM_CYSMICON, dpi),
        )
    };
    // 팔공 업무도구: Finder가 켜져 있으면 트레이는 파란 Finder 그림
    let ico: &[u8] = if finder {
        include_bytes!("../icons/finder.ico")
    } else {
        include_bytes!("../icons/icon.ico")
    };
    let count = u16::from_le_bytes([ico[4], ico[5]]);
    // Windows expects GRPICONDIR, whose entries end in a resource ID instead of a file offset.
    let mut group = ico[..6].to_vec();
    let frames = ico[6..6 + 16 * usize::from(count)].chunks_exact(16);
    for (index, frame) in (1..=count).zip(frames.clone()) {
        group.extend_from_slice(&frame[..12]);
        group.extend_from_slice(&index.to_le_bytes());
    }
    let id = unsafe { LookupIconIdFromDirectoryEx(group.as_ptr(), true, width, height, LR_DEFAULTCOLOR) };
    let frame = frames.clone().nth(usize::try_from(id.checked_sub(1)?).ok()?)?;
    let length = u32::from_le_bytes(frame[8..12].try_into().ok()?) as usize;
    let offset = u32::from_le_bytes(frame[12..16].try_into().ok()?) as usize;
    let mut decoder = png::Decoder::new(Cursor::new(ico.get(offset..offset.checked_add(length)?)?));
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

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let finder = crate::finder::is_enabled(app);
    let open = MenuItem::with_id(app, "open", "팔공PDF 열기", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", if finder { "종료" } else { "완전히 종료" }, true, None::<&str>)?;
    let menu = if finder {
        let open_finder = MenuItem::with_id(app, "open-finder", "팔공Finder 열기", true, None::<&str>)?;
        let pause = MenuItem::with_id(app, "pause", pause_label(crate::finder::is_paused(app)), true, None::<&str>)?;
        let sep2 = PredefinedMenuItem::separator(app)?;
        let menu = if crate::finder::pdf_enabled(app) {
            Menu::with_items(app, &[&open, &open_finder, &sep, &pause, &sep2, &quit])?
        } else {
            Menu::with_items(app, &[&open_finder, &sep, &pause, &sep2, &quit])?
        };
        *TRAY_PAUSE.lock().unwrap() = Some(pause);
        menu
    } else {
        Menu::with_items(app, &[&open, &sep, &quit])?
    };
    let mut b = TrayIconBuilder::with_id("main")
        .tooltip(if finder { "팔공 업무도구" } else { "팔공PDF" })
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "open" => reveal(app),
            "open-finder" => crate::finder::show(app),
            "pause" => {
                if let Some(paused) = crate::finder::toggle_pause(app) {
                    set_tray_paused(app, paused);
                }
            }
            "quit" => crate::resident::request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                // 트레이 그림이 Finder면 왼쪽 클릭도 Finder
                if crate::finder::is_enabled(tray.app_handle()) {
                    crate::finder::show(tray.app_handle());
                } else {
                    reveal(tray.app_handle());
                }
            }
        });
    #[cfg(windows)]
    let icon = windows_tray_icon(finder);
    #[cfg(not(windows))]
    let icon = None;
    if let Some(icon) = icon.or_else(|| app.default_window_icon().cloned()) {
        b = b.icon(icon);
    }
    b.build(app)?;
    Ok(())
}

static TRAY_PAUSE: std::sync::Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>> = std::sync::Mutex::new(None);

fn pause_label(paused: bool) -> &'static str {
    if paused {
        "색인 다시 시작"
    } else {
        "색인 잠시 멈춤"
    }
}

/// Finder 색인 멈춤 상태를 트레이 메뉴 글자에 맞춘다
pub fn set_tray_paused(_app: &AppHandle, paused: bool) {
    if let Some(item) = TRAY_PAUSE.lock().unwrap().as_ref() {
        let _ = item.set_text(pause_label(paused));
    }
}

// ───────────── Windows 시작 시 미리 띄우기 ─────────────

/// 개발용 빌드(`register::kind() == "dev"`)이거나 `\target\` 폴더에서 실행 중인지 판정한다.
fn is_target_exe_path(path: &std::path::Path) -> bool {
    let norm = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    norm.contains("\\target\\")
}

pub fn is_dev_autostart_blocked() -> bool {
    crate::register::kind() == "dev"
        || std::env::current_exe()
            .ok()
            .is_some_and(|p| is_target_exe_path(&p))
}

/// NSIS 제거 단계에서도 같은 Run 값 이름을 사용한다.
pub fn app_autostart(on: bool) -> Result<(), String> {
    if is_dev_autostart_blocked() {
        return Ok(());
    }
    #[cfg(windows)]
    unsafe {
        use windows::core::w;
        use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS};
        use windows::Win32::System::Registry::{RegDeleteKeyValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
        let key = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let name = w!("PalgongPDF");
        let result = if on {
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let val: Vec<u16> = format!("\"{}\" --background\0", exe.display()).encode_utf16().collect();
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    key,
                    name,
                    REG_SZ.0,
                    Some(val.as_ptr() as *const _),
                    (val.len() * 2) as u32,
                )
        } else {
            RegDeleteKeyValueW(HKEY_CURRENT_USER, key, name)
        };
        if result == ERROR_SUCCESS || (!on && matches!(result, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND)) {
            Ok(())
        } else {
            Err(format!("레지스트리에 쓰지 못했습니다({})", result.0))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = on;
        Ok(())
    }
}

// ───────────── 시작 화면(네이티브) ─────────────

#[cfg(windows)]
pub mod splash {
    use std::sync::Mutex;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect,
        GetMonitorInfoW, MonitorFromPoint, SelectObject, SetBkMode, SetTextColor, UpdateWindow,
        CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DT_CENTER, DT_END_ELLIPSIS,
        DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, HDC, MONITORINFO,
        MONITOR_DEFAULTTOPRIMARY, OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyIcon, DrawIconEx, FindWindowW, GetClientRect,
        LoadCursorW, LoadImageW, PostMessageW, RegisterClassExW, SetWindowLongPtrW, ShowWindow,
        CS_HREDRAW, CS_VREDRAW, DI_NORMAL, GWLP_HWNDPARENT, HICON, IDC_APPSTARTING, IMAGE_ICON,
        LR_DEFAULTCOLOR, SW_SHOW, WM_CLOSE, WM_ERASEBKGND, WM_PAINT, WNDCLASSEXW,
        WS_EX_TOOLWINDOW, WS_POPUP,
    };

    struct Paint {
        text: Vec<u16>,
        scale: f64,
    }
    static PAINT: Mutex<Option<Paint>> = Mutex::new(None);

    /// (배율, 작업 영역) — 물리 좌표 기준 점이 있는 모니터(없으면 주 모니터)
    pub fn monitor_at(x: i32, y: i32) -> (f64, RECT) {
        unsafe {
            let mon = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTOPRIMARY);
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let _ = GetMonitorInfoW(mon, &mut mi);
            let (mut dx, mut dy) = (96u32, 96u32);
            let _ = GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
            (dx as f64 / 96.0, mi.rcWork)
        }
    }

    /// 단일 인스턴스 플러그인의 숨은 창이 있으면 다른 팔공PDF가 이미 떠 있다.
    pub fn another_instance(identifier: &str) -> bool {
        let class: Vec<u16> = format!("{identifier}-sic\0").encode_utf16().collect();
        let name: Vec<u16> = format!("{identifier}-siw\0").encode_utf16().collect();
        unsafe {
            FindWindowW(PCWSTR(class.as_ptr()), PCWSTR(name.as_ptr()))
                .map(|h| !h.is_invalid())
                .unwrap_or(false)
        }
    }

    pub fn show(x: i32, y: i32, w: i32, h: i32, scale: f64, text: &str) -> Option<isize> {
        unsafe {
            let hinst = GetModuleHandleW(None).ok()?;
            let cls = w!("PalgongPdfSplash");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wndproc),
                hInstance: hinst.into(),
                hCursor: LoadCursorW(None, IDC_APPSTARTING).unwrap_or_default(),
                lpszClassName: cls,
                ..Default::default()
            };
            RegisterClassExW(&wc);
            *PAINT.lock().unwrap() = Some(Paint {
                text: text.encode_utf16().collect(),
                scale,
            });
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                cls,
                w!("팔공PDF"),
                WS_POPUP,
                x,
                y,
                w,
                h,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .ok()?;
            let pref = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &pref as *const _ as *const _,
                std::mem::size_of_val(&pref) as u32,
            );
            // 더블클릭한 앱답게 바로 앞으로 나온다(본창이 뜨면 같은 프로세스라 포커스를 넘겨받는다).
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = UpdateWindow(hwnd);
            Some(hwnd.0 as isize)
        }
    }

    pub fn close(h: isize) {
        unsafe {
            let _ = PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }

    /// 시작 화면을 본창 위에 붙여 둔다(소유 창은 늘 소유자 위에 있다).
    pub fn set_owner(h: isize, owner: isize) {
        unsafe {
            SetWindowLongPtrW(HWND(h as *mut _), GWLP_HWNDPARENT, owner);
        }
    }

    /// 창이 나타나고 사라지는 애니메이션 끄기·켜기
    pub fn transitions(h: isize, enabled: bool) {
        unsafe {
            let v: i32 = if enabled { 0 } else { 1 };
            let _ = DwmSetWindowAttribute(
                HWND(h as *mut _),
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &v as *const _ as *const _,
                4,
            );
        }
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        match msg {
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_ERASEBKGND => LRESULT(1),
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }

    unsafe fn fill(hdc: HDC, r: &RECT, bgr: u32) {
        let b = CreateSolidBrush(COLORREF(bgr));
        FillRect(hdc, r, b);
        let _ = DeleteObject(b.into());
    }

    unsafe fn text(hdc: HDC, s: &str, r: RECT, size: i32, weight: i32, face: PCWSTR, bgr: u32, flags: u32) {
        let font = CreateFontW(
            -size, 0, 0, 0, weight, 0, 0, 0,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, 0, face,
        );
        let old = SelectObject(hdc, font.into());
        SetTextColor(hdc, COLORREF(bgr));
        let mut buf: Vec<u16> = s.encode_utf16().collect();
        let mut rr = r;
        DrawTextW(hdc, &mut buf, &mut rr, windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT(flags));
        SelectObject(hdc, old);
        let _ = DeleteObject(font.into());
    }

    // 앱의 첫 화면 틀을 그린다: 맨 위 줄(#dde3ea)·로고·「팔공PDF」·창 단추 모양, 본문(#f7f9fb)과 안내 글.
    unsafe fn paint(hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        let mut rc = RECT::default();
        let _ = GetClientRect(hwnd, &mut rc);
        let (s, msg) = match PAINT.lock().unwrap().as_ref() {
            Some(p) => (p.scale, String::from_utf16_lossy(&p.text)),
            None => (1.0, String::new()),
        };
        let px = |v: f64| (v * s).round() as i32;
        fill(hdc, &rc, 0x00FB_F9F7);
        let strip = RECT { left: 0, top: 0, right: rc.right, bottom: px(40.0) };
        fill(hdc, &strip, 0x00EA_E3DD);
        if let Ok(hmod) = GetModuleHandleW(None) {
            if let Ok(hicon) = LoadImageW(Some(hmod.into()), PCWSTR(32512usize as *const u16), IMAGE_ICON, px(20.0), px(20.0), LR_DEFAULTCOLOR) {
                let icon = HICON(hicon.0);
                let _ = DrawIconEx(hdc, px(12.0), px(10.0), icon, px(20.0), px(20.0), 0, None, DI_NORMAL);
                let _ = DestroyIcon(icon);
            }
        }
        SetBkMode(hdc, TRANSPARENT);
        let f = DT_SINGLELINE.0 | DT_VCENTER.0 | DT_NOPREFIX.0;
        text(hdc, "팔공PDF", RECT { left: px(40.0), top: 0, right: px(220.0), bottom: px(40.0) }, px(13.0), 600, w!("Malgun Gothic"), 0x001B_1B1B, f | DT_LEFT.0);
        // 창 단추 모양(닫기·최대화·최소화, 오른쪽부터 46px 칸)
        for (i, g) in ["\u{E8BB}", "\u{E922}", "\u{E921}"].iter().enumerate() {
            let right = rc.right - px(46.0) * i as i32;
            text(hdc, g, RECT { left: right - px(46.0), top: 0, right, bottom: px(40.0) }, px(10.0), 400, w!("Segoe MDL2 Assets"), 0x001B_1B1B, f | DT_CENTER.0);
        }
        if !msg.is_empty() {
            text(hdc, &msg, RECT { left: px(40.0), top: px(40.0), right: rc.right - px(40.0), bottom: rc.bottom }, px(13.0), 400, w!("Malgun Gothic"), 0x009C_918A, f | DT_CENTER.0 | DT_END_ELLIPSIS.0);
        }
        let _ = EndPaint(hwnd, &ps);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn target_exe_path_is_blocked() {
        assert!(is_target_exe_path(Path::new(r"D:\Dev\ONpdf\src-tauri\target\debug\PalgongPDF.exe")));
        assert!(is_target_exe_path(Path::new(r"D:/Dev/ONpdf/src-tauri/TARGET/release/PalgongPDF.exe")));
        assert!(!is_target_exe_path(Path::new(r"C:\Users\user\AppData\Local\Programs\PalgongPDF\PalgongPDF.exe")));
    }

    #[test]
    fn dev_autostart_blocked_in_cargo_test() {
        assert!(is_dev_autostart_blocked());
        assert!(app_autostart(true).is_ok());
    }
}
