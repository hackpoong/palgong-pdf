use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::paths;

fn default_theme() -> String {
    "system".to_string()
}

fn default_true() -> bool {
    true
}

/// 6-8차: 기본 단축키 Alt+Space (실행기 앱들의 사실상 표준). 예전 기본값은 Ctrl+Alt+F
pub const DEFAULT_HOTKEY: &str = "Alt+Space";
const OLD_DEFAULT_HOTKEY: &str = "Ctrl+Alt+F";
const HOTKEY_REV: u32 = 2;

fn default_hotkey_keys() -> String {
    DEFAULT_HOTKEY.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_hotkey_keys")]
    pub keys: String,
}

impl Default for HotkeyConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            keys: default_hotkey_keys(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub hide_recent: bool,
    #[serde(default)]
    pub hotkey: HotkeyConfig,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub extra_roots: Vec<String>,
    #[serde(default = "default_true")]
    pub full_drives: bool,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub autorun_initialized: bool,
    /// 기본 단축키를 바꿀 때 예전 기본값을 한 번만 옮기기 위한 표시 (0 = 6-8차 이전 설정)
    #[serde(default)]
    pub hotkey_rev: u32,
    /// 6-9차: 빈 검색 맨 위에 고정한 파일·폴더 경로 (먼저 고정한 것이 위)
    #[serde(default)]
    pub pinned: Vec<String>,
    /// 즐겨찾기에서 뺀 자동 항목(자주 열어 올라온 문서). 다시 올라오지 않게 한다
    #[serde(default)]
    pub fav_hidden: Vec<String>,
    /// 「찾을 파일 형식」: 처음엔 꺼진 형식 중 켠 것 / 처음엔 켜진 형식 중 끈 것
    #[serde(default)]
    pub exts_on: Vec<String>,
    #[serde(default)]
    pub exts_off: Vec<String>,
    /// 압축 파일 속 파일 이름 검색 (기본 켬)
    #[serde(default = "default_true")]
    pub index_archive_names: bool,
    /// 첫 색인 완료 알림 표시 여부
    #[serde(default)]
    pub first_index_toast_done: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            hide_recent: false,
            hotkey: HotkeyConfig::default(),
            close_to_tray: true,
            extra_roots: Vec::new(),
            full_drives: true,
            excludes: Vec::new(),
            autorun_initialized: false,
            hotkey_rev: HOTKEY_REV,
            pinned: Vec::new(),
            fav_hidden: Vec::new(),
            exts_on: Vec::new(),
            exts_off: Vec::new(),
            index_archive_names: true,
            first_index_toast_done: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocationConfig {
    pub data_dir: String,
}

pub fn settings_path() -> Result<PathBuf, String> {
    Ok(paths::data_dir()?.join("settings.json"))
}

pub fn load_settings() -> AppSettings {
    let Ok(path) = settings_path() else {
        return AppSettings::default();
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return AppSettings::default();
    };
    let mut s: AppSettings = serde_json::from_str(&raw).unwrap_or_default();
    if !matches!(s.theme.as_str(), "light" | "dark" | "system") {
        s.theme = default_theme();
    }
    if s.hotkey.keys.trim().is_empty() {
        s.hotkey.keys = default_hotkey_keys();
    }
    // 예전 기본값(Ctrl+Alt+F)을 그대로 쓰던 설정은 새 기본값으로 한 번만 옮김
    if s.hotkey_rev < HOTKEY_REV {
        if s.hotkey.keys.eq_ignore_ascii_case(OLD_DEFAULT_HOTKEY) {
            s.hotkey.keys = default_hotkey_keys();
        }
        s.hotkey_rev = HOTKEY_REV;
        let _ = save_settings(&s);
    }
    s
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let path = settings_path()?;
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("설정 폴더를 만들지 못했습니다: {e}"))?;
        }
    }
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("설정을 직렬화하지 못했습니다: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &json).map_err(|e| format!("설정을 저장하지 못했습니다: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(&path, &json).map_err(|e2| format!("설정을 저장하지 못했습니다: {e} / {e2}"))?;
    }
    Ok(())
}

pub fn write_location_json(new_dir: &Path) -> Result<(), String> {
    let loc_path = paths::location_json_path()?;
    let cfg = LocationConfig {
        data_dir: paths::normalize_path_str(new_dir),
    };
    let json = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("위치 설정 직렬화 실패: {e}"))?;
    std::fs::write(&loc_path, json).map_err(|e| format!("location.json 저장 실패: {e}"))
}

pub fn remove_location_json() -> Result<(), String> {
    let loc_path = paths::location_json_path()?;
    if loc_path.exists() {
        std::fs::remove_file(&loc_path)
            .map_err(|e| format!("location.json 삭제 실패: {e}"))?;
    }
    Ok(())
}
