//! 팔공 업무도구: 「Windows 시작 시 실행」은 팔공PDF의 빠른 시작(상주)과 같은 공통 설정이다.
use std::sync::Arc;

use tauri::{AppHandle, Manager};

pub fn is_autostart_enabled(app: &AppHandle) -> bool {
    app.try_state::<Arc<crate::state::AppState>>()
        .map(|s| crate::resident::enabled(&s))
        .unwrap_or(false)
}

pub fn set_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let st = app.state::<Arc<crate::state::AppState>>();
    crate::boot::set_resident(&st, enabled)
}