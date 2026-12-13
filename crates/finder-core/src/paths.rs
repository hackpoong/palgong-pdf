use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;

use serde::Serialize;

/// 대상 확장자 (소문자)
pub const TARGET_EXTS: &[&str] = &[
    "hwp", "hwpx", "pdf", "docx", "xlsx", "xls", "pptx", "txt", "tif", "tiff", "zip",
    // 6-2차(2026-12-09): 업무에 종종 쓰는 형식. 이름으로만 찾는다(csv는 본문도 읽음)
    "csv", "hwt", "cell", "show", "doc", "ppt", "jpg", "jpeg", "png", "gif", "bmp", "webp",
    "heic", "svg", "ai", "psd", "eps", "7z",
];

/// 더 찾는 형식(이름으로만). 설정 › 색인 › 「찾을 파일 형식」에서 묶음·확장자별로 켜고 끈다.
/// default_on=false 묶음(웹·데이터·설치 파일)은 파일이 많고 업무 문서가 아니라 처음엔 꺼 둔다.
pub struct ExtGroup {
    pub id: &'static str,
    pub label: &'static str,
    pub default_on: bool,
    pub exts: &'static [&'static str],
}

pub const EXTRA_GROUPS: &[ExtGroup] = &[
    // 묶음 안은 자주 쓰는 순서
    ExtGroup { id: "doc", label: "문서", default_on: true, exts: &[
        "xlsm", "rtf", "hml", "ppsx", "docm", "pptm", "xlsb", "odt", "ods", "odp", "gul", "dotx", "xltx", "potx", "dot", "xlt", "pps",
    ] },
    ExtGroup { id: "cad", label: "도면", default_on: true, exts: &["dwg", "dxf", "skp"] },
    ExtGroup { id: "img", label: "그림", default_on: true, exts: &["jfif", "heif", "avif", "dng", "cr2", "nef", "arw"] },
    ExtGroup { id: "zip", label: "압축", default_on: true, exts: &["alz", "egg", "rar", "iso", "tar", "gz", "tgz", "bz2", "xz", "lzh"] },
    ExtGroup { id: "media", label: "미디어", default_on: true, exts: &[
        "mp4", "mp3", "avi", "wav", "mov", "m4a", "wmv", "mkv", "wma", "mpg", "mpeg", "m4v", "aac",
        "flac", "ogg", "3gp", "amr", "mts", "flv", "webm",
    ] },
    ExtGroup { id: "mail", label: "메일·전자책", default_on: true, exts: &["eml", "msg", "epub"] },
    ExtGroup { id: "web", label: "웹 문서", default_on: false, exts: &["html", "htm", "mht", "mhtml"] },
    ExtGroup { id: "data", label: "데이터", default_on: false, exts: &["xml", "json", "log", "md"] },
    ExtGroup { id: "setup", label: "설치 파일", default_on: false, exts: &["exe", "msi"] },
];

/// 첫 화면(빈 검색)·최근 문서에도 보이는 더 찾는 형식: 사람이 고치는 문서·도면
const EXTRA_HUMAN_GROUPS: &[&str] = &["doc", "cad"];

/// 지금 켜진 「더 찾는 형식」. None이면 처음 값(default_on)
static EXTRA_ON: RwLock<Option<Vec<&'static str>>> = RwLock::new(None);
/// 압축 파일 속 파일 이름 검색 켜짐 여부 (기본 켬)
static ARCHIVE_INDEX_ENABLED: AtomicBool = AtomicBool::new(true);

pub fn set_index_archive_names(enabled: bool) {
    ARCHIVE_INDEX_ENABLED.store(enabled, Ordering::SeqCst);
}

pub fn index_archive_names_enabled() -> bool {
    ARCHIVE_INDEX_ENABLED.load(Ordering::SeqCst)
}

fn default_extra() -> Vec<&'static str> {
    EXTRA_GROUPS.iter().filter(|g| g.default_on).flat_map(|g| g.exts.iter().copied()).collect()
}

/// 설정의 켬(on)·끔(off) 목록(처음 값과 다른 것만)으로 켜진 형식을 정한다
pub fn resolve_extra_exts(on: &[String], off: &[String]) -> Vec<&'static str> {
    EXTRA_GROUPS
        .iter()
        .flat_map(|g| g.exts.iter().map(move |e| (g.default_on, *e)))
        .filter(|(def, e)| {
            if *def {
                !off.iter().any(|o| o.eq_ignore_ascii_case(e))
            } else {
                on.iter().any(|o| o.eq_ignore_ascii_case(e))
            }
        })
        .map(|(_, e)| e)
        .collect()
}

pub fn set_extra_exts(on: &[String], off: &[String]) {
    let list = resolve_extra_exts(on, off);
    *EXTRA_ON.write().unwrap_or_else(|e| e.into_inner()) = Some(list);
}

/// 켜진 「더 찾는 형식」
pub fn extra_exts() -> Vec<&'static str> {
    EXTRA_ON.read().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(default_extra)
}

fn extra_find(ext: &str) -> Option<&'static str> {
    let guard = EXTRA_ON.read().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(list) => list.iter().copied().find(|e| *e == ext),
        None => EXTRA_GROUPS.iter().filter(|g| g.default_on).flat_map(|g| g.exts.iter().copied()).find(|e| *e == ext),
    }
}

/// 더 찾는 형식인지(켜짐과 상관없이). 이것들은 본문을 읽지 않고 이름으로만 찾는다
pub fn is_extra_ext(ext: &str) -> bool {
    EXTRA_GROUPS.iter().any(|g| g.exts.iter().any(|e| e.eq_ignore_ascii_case(ext)))
}

/// 첫 화면(빈 검색)에 보이는 형식 = HUMAN_DOC_EXTS + 켜진 문서·도면
pub fn human_doc_exts() -> Vec<&'static str> {
    let on = extra_exts();
    let mut v: Vec<&'static str> = HUMAN_DOC_EXTS.to_vec();
    for g in EXTRA_GROUPS.iter().filter(|g| EXTRA_HUMAN_GROUPS.contains(&g.id)) {
        v.extend(g.exts.iter().copied().filter(|e| on.contains(e)));
    }
    v
}

/// 최근 문서(Windows 최근 항목)에 보이는 형식 = RECENT_DOC_EXTS + 켜진 문서·도면
pub fn recent_doc_exts() -> Vec<&'static str> {
    let on = extra_exts();
    let mut v: Vec<&'static str> = RECENT_DOC_EXTS.to_vec();
    for g in EXTRA_GROUPS.iter().filter(|g| EXTRA_HUMAN_GROUPS.contains(&g.id)) {
        v.extend(g.exts.iter().copied().filter(|e| on.contains(e)));
    }
    v
}

/// 6-9차: txt·csv 한 파일에서 색인하는 최대 글자 수
pub const PLAIN_TEXT_MAX_CHARS: usize = 300_000;

/// 본문을 읽지 않고 이름으로만 찾는 확장자
pub const NAME_ONLY_EXTS: &[&str] = &[
    "zip", "hwt", "cell", "show", "doc", "ppt", "jpg", "jpeg", "png", "gif", "bmp", "webp",
    "heic", "svg", "ai", "psd", "eps", "7z", "mp4",
];

/// 본문을 읽지 않는 형식인지 (NAME_ONLY_EXTS + 더 찾는 형식 전부)
pub fn is_name_only_ext(ext: &str) -> bool {
    NAME_ONLY_EXTS.contains(&ext) || is_extra_ext(ext)
}

/// 최근 문서 표시 확장자 (소문자)
pub const RECENT_DOC_EXTS: &[&str] = &[
    "hwp", "hwpx", "pdf", "docx", "xlsx", "xls", "pptx", "txt", "csv", "hwt", "cell", "show",
    "doc", "ppt", "jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "svg", "ai", "psd", "eps",
];

/// 빈 검색(둘러보기)에 나오는 「사람이 고친 문서」 형식. txt·csv·zip·7z·mp4는 로그·자동 생성이 많아 뺀다
pub const HUMAN_DOC_EXTS: &[&str] = &[
    "hwp", "hwpx", "hwt", "pdf", "docx", "doc", "xlsx", "xls", "cell", "pptx", "ppt", "show",
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "svg", "tif", "tiff", "ai", "psd", "eps",
];

/// 6-9차: 개발 도구·SDK 폴더 이름 (소문자). 이 아래 파일은 이름으로만 찾는다
const DEV_TOOL_DIRS: &[&str] = &[
    "third_party", "android-sdk", "platform-tools", "build-tools", "google-cloud-sdk", "sw-tools",
    "toolchain", "toolchains", "sdk", "transforms",
];

/// 6-9차: 라이선스·안내문처럼 프로그램에 딸린 글 파일 이름 앞부분 (소문자)
const BUNDLED_TEXT_STEMS: &[&str] = &[
    "notice", "license", "licence", "third_party_licenses", "third-party-notices",
    "thirdpartynotices", "copying", "changelog", "readme",
];

/// 6-9차: 본문은 읽지 않고 이름으로만 찾을 파일 (개발 도구 폴더 아래, 라이선스 같은 txt)
pub fn is_name_only_path(path: &str, ext: &str) -> bool {
    let p = Path::new(path);
    if ext.eq_ignore_ascii_case("txt") {
        if let Some(stem) = p.file_stem() {
            let s = stem.to_string_lossy().to_lowercase();
            if BUNDLED_TEXT_STEMS.iter().any(|b| s.starts_with(b)) {
                return true;
            }
        }
    }
    let Some(parent) = p.parent() else { return false };
    let mut prev_target = false;
    for c in parent.components() {
        let s = c.as_os_str().to_string_lossy().to_lowercase();
        if DEV_TOOL_DIRS.contains(&s.as_str()) {
            return true;
        }
        if prev_target && (s == "debug" || s == "release") {
            return true;
        }
        prev_target = s == "target";
    }
    false
}

/// 프로그램이 자동으로 쓰는 폴더 이름 (소문자)
const MACHINE_DIRS: &[&str] = &["log", "logs", "temp", "tmp", "cache", "backup", "backups", "백업"];

/// 경로의 폴더 중 하나라도 로그·임시·백업 폴더면 참
pub fn in_machine_dir(path: &str) -> bool {
    let p = Path::new(path);
    let Some(parent) = p.parent() else { return false };
    parent.components().any(|c| {
        let s = c.as_os_str().to_string_lossy().to_lowercase();
        MACHINE_DIRS.contains(&s.as_str())
    })
}

/// 종류 묶음 (형식 조건·종류별 보기). 화면의 종류 순서와 같다.
pub const KIND_ORDER: &[&str] = &["hwp", "pdf", "docx", "xlsx", "pptx", "img", "zip", "media", "txt", "etc", "dir"];

pub fn kind_family(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "hwp" | "hwpx" | "hwt" | "hml" => "hwp",
        "pdf" => "pdf",
        "docx" | "doc" | "rtf" | "odt" | "docm" | "dotx" | "dot" => "docx",
        "xlsx" | "xls" | "csv" | "cell" | "ods" | "xlsm" | "xlsb" | "xltx" | "xlt" => "xlsx",
        "pptx" | "ppt" | "show" | "odp" | "pptm" | "ppsx" | "pps" | "potx" => "pptx",
        "jpg" | "jpeg" | "png" | "gif" | "bmp" | "webp" | "heic" | "svg" | "tif" | "tiff" | "ai"
        | "psd" | "eps" | "jfif" | "avif" | "heif" | "cr2" | "nef" | "arw" | "dng" => "img",
        "zip" | "7z" | "alz" | "egg" | "rar" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "lzh" | "iso" => "zip",
        "mp4" | "avi" | "mkv" | "mov" | "wmv" | "m4v" | "mpg" | "mpeg" | "flv" | "webm" | "3gp" | "mts"
        | "mp3" | "wav" | "m4a" | "wma" | "aac" | "flac" | "ogg" | "amr" => "media",
        "txt" => "txt",
        "" => "dir",
        _ => "etc",
    }
}

/// 검색 조건 `kinds`가 가리키는 소문자 확장자 집합을 SQL `ext IN (...)` 용으로 펼친다.
/// `etc` 등 열거할 수 없는 항목이 섞여 있으면 `None`을 돌려준다.
pub fn exts_for_kinds(kinds: &std::collections::HashSet<String>) -> Option<Vec<String>> {
    if kinds.is_empty() {
        return None;
    }
    let mut out: Vec<String> = Vec::new();
    let mut push_ext = |e: &str| {
        if !out.iter().any(|x| x == e) {
            out.push(e.to_string());
        }
    };
    for k in kinds {
        match k.as_str() {
            "dir" => {}
            "hwp" => for e in ["hwp", "hwpx", "hwt", "hml"] { push_ext(e); },
            "pdf" => push_ext("pdf"),
            "docx" => for e in ["docx", "doc", "rtf", "odt", "docm", "dotx", "dot"] { push_ext(e); },
            "xlsx" => for e in ["xlsx", "xls", "csv", "cell", "ods", "xlsm", "xlsb", "xltx", "xlt"] { push_ext(e); },
            "pptx" => for e in ["pptx", "ppt", "show", "odp", "pptm", "ppsx", "pps", "potx"] { push_ext(e); },
            "img" => for e in [
                "jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "svg", "tif", "tiff", "ai",
                "psd", "eps", "jfif", "avif", "heif", "cr2", "nef", "arw", "dng",
            ] { push_ext(e); },
            "zip" => for e in [
                "zip", "7z", "alz", "egg", "rar", "tar", "gz", "tgz", "bz2", "xz", "lzh", "iso",
            ] { push_ext(e); },
            "media" => for e in [
                "mp4", "avi", "mkv", "mov", "wmv", "m4v", "mpg", "mpeg", "flv", "webm", "3gp",
                "mts", "mp3", "wav", "m4a", "wma", "aac", "flac", "ogg", "amr",
            ] { push_ext(e); },
            "txt" => push_ext("txt"),
            _ => {
                if let Some(ext) = k.strip_prefix("ext:") {
                    let e = ext.trim().to_ascii_lowercase();
                    if !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                        push_ext(&e);
                    } else {
                        return None;
                    }
                } else {
                    return None;
                }
            }
        }
    }
    Some(out)
}

pub const FILE_ATTR_HIDDEN: u32 = 0x0000_0002;
pub const FILE_ATTR_SYSTEM: u32 = 0x0000_0004;
pub const FILE_ATTR_REPARSE_POINT: u32 = 0x0000_0400;
pub const FILE_ATTR_OFFLINE: u32 = 0x0000_1000;
pub const FILE_ATTR_RECALL_ON_OPEN: u32 = 0x0004_0000;
pub const FILE_ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
pub const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
pub const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
pub const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0x0000_F000;

/// 파일 속성이 클라우드 전용(OneDrive Files On-Demand: 미다운로드)인지 판정한다.
pub fn is_cloud_only_attrs(attrs: u32) -> bool {
    (attrs & (FILE_ATTR_OFFLINE | FILE_ATTR_RECALL_ON_OPEN | FILE_ATTR_RECALL_ON_DATA_ACCESS)) != 0
}

/// Windows Cloud Files 필터 재분석 지점 태그(`IO_REPARSE_TAG_CLOUD*`)인지 판정한다.
pub fn is_cloud_reparse_tag(tag: u32) -> bool {
    (tag & !IO_REPARSE_TAG_CLOUD_MASK) == 0x9000_001A
}

/// OneDrive 루트 폴더 목록(환경변수 OneDrive / OneDriveCommercial / OneDriveConsumer).
pub fn onedrive_roots() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for var in ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"] {
        if let Some(v) = std::env::var_os(var) {
            let s = v.to_string_lossy().trim().to_string();
            if !s.is_empty() {
                let p = PathBuf::from(s);
                if !out.iter().any(|x| normalize_for_compare(x.as_path()) == normalize_for_compare(&p)) {
                    out.push(p);
                }
            }
        }
    }
    out
}

/// 경로가 OneDrive 동기화 폴더 아래인지 확인한다(%USERPROFILE%\OneDrive* 포함).
pub fn is_under_onedrive(path: &Path) -> bool {
    if onedrive_roots().iter().any(|r| is_path_under(path, r)) {
        return true;
    }
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let home_str = normalize_for_compare(Path::new(&home));
        if !home_str.is_empty() {
            let norm = normalize_for_compare(path);
            let prefix = format!("{home_str}\\onedrive");
            if norm.starts_with(&prefix) {
                return true;
            }
        }
    }
    false
}

/// 재분석 태그(`dwReserved0`)와 경로로 색인 허용 여부를 판정한다(심볼릭 링크·마운트 지점은 항상 제외).
pub fn is_allowed_reparse_entry(path: &Path, reparse_tag: u32) -> bool {
    if reparse_tag == IO_REPARSE_TAG_SYMLINK || reparse_tag == IO_REPARSE_TAG_MOUNT_POINT {
        return false;
    }
    is_cloud_reparse_tag(reparse_tag) || is_under_onedrive(path)
}

#[cfg(windows)]
fn query_reparse_tag(path: &Path) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};

    let s = normalize_path_str(path);
    let trimmed = s.trim_end_matches('\\');
    if trimmed.len() <= 2 {
        return None;
    }
    let wide: Vec<u16> = std::ffi::OsStr::new(trimmed)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut data = WIN32_FIND_DATAW::default();
    let handle = unsafe { FindFirstFileW(PCWSTR(wide.as_ptr()), &mut data) }.ok()?;
    let tag = data.dwReserved0;
    let _ = unsafe { FindClose(handle) };
    Some(tag)
}

/// 재분석 지점 속성이 있을 때 건너뛰어야 하는 항목인지 판정한다(OneDrive 클라우드 지점은 허용, symlink·junction은 제외).
pub fn is_skippable_reparse(path: &Path, attrs: u32) -> bool {
    if (attrs & FILE_ATTR_REPARSE_POINT) == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        match query_reparse_tag(path) {
            Some(tag) => !is_allowed_reparse_entry(path, tag),
            None => !is_under_onedrive(path),
        }
    }
    #[cfg(not(windows))]
    {
        !is_under_onedrive(path)
    }
}

/// 파일을 열지 않고 메타데이터만으로 클라우드 전용(미다운로드) 파일인지 확인한다.
pub fn is_cloud_only_file(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        match std::fs::symlink_metadata(path) {
            Ok(meta) => is_cloud_only_attrs(meta.file_attributes()),
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// 제외 폴더 이름 (소문자 비교용)
const EXCLUDED_DIRS: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "appdata",
    "$recycle.bin",
    "system volume information",
    "$winreagent",
    "recovery",
    "perflogs",
    "msocache",
    "node_modules",
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    "site-packages",
    ".gradle",
    ".m2",
    ".nuget",
    ".cargo",
    ".rustup",
    ".idea",
    ".vs",
    ".cache",
    "bower_components",
];

pub struct ScanPlan {
    pub priority_roots: Vec<PathBuf>,
    pub drive_roots: Vec<PathBuf>,
}

static BASE_DIR_OVERRIDE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 팔공 업무도구: 기준 데이터 폴더를 팔공PDF 데이터 폴더 아래로 정한다(PALGONGFINDER_DATA가 있으면 그것이 먼저).
pub fn set_base_data_dir(dir: PathBuf) {
    let _ = BASE_DIR_OVERRIDE.set(dir);
}

/// 독립 팔공Finder가 쓰던 기준 폴더(%LOCALAPPDATA%\PalgongFinder)
pub fn standalone_base_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|b| PathBuf::from(b).join("PalgongFinder"))
}

/// 기준 데이터 폴더 경로 (PALGONGFINDER_DATA, 팔공 업무도구가 정한 폴더, 또는 %LOCALAPPDATA%\PalgongFinder)
pub fn base_data_dir() -> Result<PathBuf, String> {
    let dir = match std::env::var_os("PALGONGFINDER_DATA") {
        Some(v) if !v.is_empty() => PathBuf::from(v),
        _ if BASE_DIR_OVERRIDE.get().is_some() => BASE_DIR_OVERRIDE.get().unwrap().clone(),
        _ => {
            let base = std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .ok_or_else(|| "LOCALAPPDATA 환경변수를 찾을 수 없습니다.".to_string())?;
            base.join("PalgongFinder")
        }
    };
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("데이터 폴더를 만들지 못했습니다: {e}"))?;
    }
    Ok(dir)
}

pub fn location_json_path() -> Result<PathBuf, String> {
    Ok(base_data_dir()?.join("location.json"))
}

/// 실제 앱 데이터 폴더 경로 (기준 폴더의 location.json이 있고 그 폴더가 존재하면 그곳 사용)
pub fn data_dir() -> Result<PathBuf, String> {
    let base = base_data_dir()?;
    let loc_file = base.join("location.json");
    if loc_file.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&loc_file) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(target) = v.get("dataDir").and_then(|d| d.as_str()) {
                    let trimmed = target.trim();
                    if !trimmed.is_empty() {
                        let p = PathBuf::from(trimmed);
                        if p.is_dir() {
                            return Ok(p);
                        }
                    }
                }
            }
        }
    }
    Ok(base)
}

pub fn index_db_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("index.db"))
}

/// 저장용 경로 정규화 ('/' -> '\', '\\?\' 제거, 루트 외 끝 '\' 제거)
pub fn normalize_path_str(p: &Path) -> String {
    let mut s = p.to_string_lossy().replace('/', "\\");
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped.to_string();
    }
    // 드라이브 루트(C:\)는 유지하고 그 외 끝 역슬래시만 제거
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s
}

/// 비교용 소문자 경로 정규화
pub fn normalize_for_compare(p: &Path) -> String {
    normalize_path_str(p).to_lowercase()
}

/// 드라이브 루트 여부 (예: C:\)
pub fn is_drive_root(p: &Path) -> bool {
    let s = normalize_path_str(p);
    let b = s.as_bytes();
    b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\'
}

pub fn is_excluded_dir_name(name: &str) -> bool {
    // 점으로 시작하는 폴더(.gemini, .vscode 등)는 프로그램 설정·기록 폴더라 뺀다.
    if name.starts_with('.') {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    EXCLUDED_DIRS.iter().any(|&ex| ex == lower)
}

pub fn is_target_file(name: &str) -> Option<&'static str> {
    if name.starts_with("~$") {
        return None;
    }
    let ext = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    TARGET_EXTS.iter().copied().find(|&e| e == ext).or_else(|| extra_find(&ext))
}

/// path가 ancestor와 같거나 그 아래인지 검사 (대소문자 무시)
pub fn is_path_under(path: &Path, ancestor: &Path) -> bool {
    let p_norm = normalize_for_compare(path);
    let a_norm = normalize_for_compare(ancestor);
    if a_norm.is_empty() || p_norm.is_empty() {
        return false;
    }
    if p_norm == a_norm {
        return true;
    }
    if a_norm.ends_with('\\') {
        p_norm.starts_with(&a_norm)
    } else {
        p_norm.starts_with(&format!("{a_norm}\\"))
    }
}

fn split_win_segments(norm: &str) -> (bool, Vec<&str>) {
    let unc = norm.starts_with(r"\\");
    let segs = norm
        .trim_end_matches('\\')
        .split('\\')
        .filter(|s| !s.is_empty())
        .collect();
    (unc, segs)
}

/// UTF-8/한글 안전한 경로 앞부분 치환 (`\` 세그먼트 단위, 대소문자 무시)
pub fn replace_path_prefix(path: &str, old_prefix: &str, new_prefix: &str) -> Option<String> {
    let p_norm = normalize_path_str(Path::new(path));
    let old_norm = normalize_path_str(Path::new(old_prefix));
    let new_norm = normalize_path_str(Path::new(new_prefix));
    if p_norm.is_empty()
        || old_norm.is_empty()
        || new_norm.is_empty()
        || old_norm.to_lowercase() == new_norm.to_lowercase()
    {
        return None;
    }
    let (p_unc, p_segs) = split_win_segments(&p_norm);
    let (old_unc, old_segs) = split_win_segments(&old_norm);
    if p_unc != old_unc || old_segs.is_empty() || p_segs.len() < old_segs.len() {
        return None;
    }
    for (a, b) in p_segs.iter().zip(old_segs.iter()) {
        if a.to_lowercase() != b.to_lowercase() {
            return None;
        }
    }
    let rest = &p_segs[old_segs.len()..];
    if rest.is_empty() {
        return Some(new_norm);
    }
    let mut out = new_norm.trim_end_matches('\\').to_string();
    for seg in rest {
        out.push('\\');
        out.push_str(seg);
    }
    Some(out)
}

/// 같은 드라이브 아래에 겹치는 폴더를 제거해 상위 폴더만 남긴다
pub fn dedup_watch_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut normalized: Vec<(String, PathBuf)> = Vec::new();
    for r in roots {
        let s = normalize_path_str(r);
        let p = PathBuf::from(&s);
        if p.is_dir() {
            let key = normalize_for_compare(&p);
            if !normalized.iter().any(|(k, _)| k == &key) {
                normalized.push((key, p));
            }
        }
    }
    // 짧은 경로(상위 폴더)를 먼저 두고 하위 폴더를 거른다
    normalized.sort_by_key(|(k, _)| k.len());
    let mut out: Vec<PathBuf> = Vec::new();
    for (_, p) in normalized {
        if !out.iter().any(|existing| is_path_under(&p, existing)) {
            out.push(p);
        }
    }
    out
}

/// 훑을 폴더 계획 생성 (PALGONGFINDER_ROOTS 우선, 없으면 주요 폴더 + 설정 추가 폴더 + 고정 드라이브)
pub fn scan_plan_with_settings(extra_roots: &[String], full_drives: bool) -> ScanPlan {
    if let Some(raw) = std::env::var_os("PALGONGFINDER_ROOTS") {
        let raw_str = raw.to_string_lossy();
        if !raw_str.trim().is_empty() {
            let mut roots = Vec::new();
            let mut seen = Vec::new();
            for part in raw_str.split(';') {
                let trimmed = part.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let norm = normalize_path_str(Path::new(trimmed));
                let p = PathBuf::from(&norm);
                if p.is_dir() {
                    let key = norm.to_lowercase();
                    if !seen.contains(&key) {
                        seen.push(key);
                        roots.push(p);
                    }
                }
            }
            return ScanPlan {
                priority_roots: roots,
                drive_roots: Vec::new(),
            };
        }
    }

    let mut priority_roots = Vec::new();
    let mut seen = Vec::new();
    for p in known_priority_folders()
        .into_iter()
        .chain(extra_roots.iter().map(PathBuf::from))
    {
        let norm = normalize_path_str(&p);
        let p = PathBuf::from(&norm);
        if p.is_dir() {
            let key = norm.to_lowercase();
            if !seen.contains(&key) {
                seen.push(key);
                priority_roots.push(p);
            }
        }
    }

    let drive_roots = if full_drives {
        fixed_drives()
    } else {
        Vec::new()
    };
    ScanPlan {
        priority_roots,
        drive_roots,
    }
}

/// 훑을 폴더 계획 생성 (기본값: 추가 폴더 없음, 전체 드라이브 켬)
pub fn scan_plan() -> ScanPlan {
    scan_plan_with_settings(&[], true)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecialFolder {
    pub label: String,
    pub path: String,
}

/// 설정 > 색인 탭 표시용 기본 주요 폴더 (바탕화면·다운로드·문서)
#[cfg(windows)]
pub fn default_priority_folders_info() -> Vec<SpecialFolder> {
    use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads};
    let defs = [
        ("바탕화면", &FOLDERID_Desktop),
        ("다운로드", &FOLDERID_Downloads),
        ("문서", &FOLDERID_Documents),
    ];
    let mut out = Vec::new();
    for (label, id) in defs {
        if let Some(p) = known_folder(id) {
            let norm = normalize_path_str(&p);
            out.push(SpecialFolder {
                label: label.to_string(),
                path: norm,
            });
        }
    }
    out
}

#[cfg(not(windows))]
pub fn default_priority_folders_info() -> Vec<SpecialFolder> {
    Vec::new()
}

/// 조건 낱말 칩용 기본 특수 폴더 (다운로드·바탕화면·문서)
#[cfg(windows)]
pub fn special_folders() -> Vec<SpecialFolder> {
    use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads};
    let defs = [
        ("다운로드", &FOLDERID_Downloads),
        ("바탕화면", &FOLDERID_Desktop),
        ("문서", &FOLDERID_Documents),
    ];
    let mut out = Vec::new();
    for (label, id) in defs {
        if let Some(p) = known_folder(id) {
            let norm = normalize_path_str(&p);
            if Path::new(&norm).is_dir() {
                out.push(SpecialFolder {
                    label: label.to_string(),
                    path: norm,
                });
            }
        }
    }
    out
}

#[cfg(not(windows))]
pub fn special_folders() -> Vec<SpecialFolder> {
    Vec::new()
}

/// Windows 최근 항목 폴더 (%APPDATA%\Microsoft\Windows\Recent)
pub fn recent_lnk_dir() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    let dir = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Recent");
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

#[cfg(windows)]
fn known_folder(id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let pwstr = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let s = pwstr.to_string().ok();
        CoTaskMemFree(Some(pwstr.0 as _));
        s.map(PathBuf::from)
    }
}

#[cfg(windows)]
fn known_priority_folders() -> Vec<PathBuf> {
    use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads};
    // 주요 폴더 순서: 바탕화면 → 다운로드 → 문서
    [FOLDERID_Desktop, FOLDERID_Downloads, FOLDERID_Documents]
        .iter()
        .filter_map(known_folder)
        .collect()
}

#[cfg(not(windows))]
fn known_priority_folders() -> Vec<PathBuf> {
    Vec::new()
}

#[cfg(windows)]
fn fixed_drives() -> Vec<PathBuf> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

    const DRIVE_FIXED_VAL: u32 = 3;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u8 {
        if (mask & (1 << i)) == 0 {
            continue;
        }
        let letter = (b'A' + i) as char;
        let root_str = format!("{letter}:\\");
        let wide: Vec<u16> = std::ffi::OsStr::new(&root_str)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dtype = unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) };
        if dtype == DRIVE_FIXED_VAL {
            out.push(PathBuf::from(root_str));
        }
    }
    out
}

#[cfg(not(windows))]
fn fixed_drives() -> Vec<PathBuf> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replace_path_prefix_handles_korean_root_and_boundary() {
        assert_eq!(
            replace_path_prefix(r"D:\공문서\2026\예산.hwp", r"D:\공문서", r"E:\보관함\공문서").as_deref(),
            Some(r"E:\보관함\공문서\2026\예산.hwp")
        );
        // 접두어 경계 함정: D:\공문서_백업 은 일치하지 않아야 한다
        assert_eq!(
            replace_path_prefix(r"D:\공문서_백업\a.hwp", r"D:\공문서", r"E:\이동"),
            None
        );
        // 드라이브 루트 -> 하위 폴더 및 그 반대
        assert_eq!(
            replace_path_prefix(r"D:\자료\a.pdf", r"D:\", r"E:\드라이브D").as_deref(),
            Some(r"E:\드라이브D\자료\a.pdf")
        );
        assert_eq!(
            replace_path_prefix(r"E:\드라이브D\자료\a.pdf", r"E:\드라이브D", r"D:\").as_deref(),
            Some(r"D:\자료\a.pdf")
        );
        // 동일 폴더 자체 일치
        assert_eq!(
            replace_path_prefix(r"d:\OldDir", r"D:\olddir", r"E:\NewDir").as_deref(),
            Some(r"E:\NewDir")
        );
    }

    #[test]
    fn onedrive_cloud_attrs_and_reparse_tags_behave_safely() {
        assert!(!is_cloud_only_attrs(0x20));
        assert!(is_cloud_only_attrs(FILE_ATTR_OFFLINE));
        assert!(is_cloud_only_attrs(FILE_ATTR_RECALL_ON_OPEN));
        assert!(is_cloud_only_attrs(FILE_ATTR_RECALL_ON_DATA_ACCESS));

        assert!(is_cloud_reparse_tag(0x9000_001A));
        assert!(is_cloud_reparse_tag(0x9000_101A));
        assert!(is_cloud_reparse_tag(0x9000_F01A));
        assert!(!is_cloud_reparse_tag(IO_REPARSE_TAG_SYMLINK));
        assert!(!is_cloud_reparse_tag(IO_REPARSE_TAG_MOUNT_POINT));
        assert!(!is_cloud_reparse_tag(0));

        if let Some(home) = std::env::var_os("USERPROFILE") {
            let od_doc = PathBuf::from(&home).join("OneDrive - TestOrg").join("문서").join("보고서.hwp");
            assert!(is_under_onedrive(&od_doc));
            assert!(is_allowed_reparse_entry(&od_doc, 0x9000_101A));
            assert!(is_allowed_reparse_entry(&od_doc, 0));
            // 심볼릭 링크·마운트 지점은 OneDrive 안이라도 항상 거부한다
            assert!(!is_allowed_reparse_entry(&od_doc, IO_REPARSE_TAG_SYMLINK));
            assert!(!is_allowed_reparse_entry(&od_doc, IO_REPARSE_TAG_MOUNT_POINT));
            assert!(!is_skippable_reparse(&od_doc, FILE_ATTR_REPARSE_POINT));
        }

        let random_junction = Path::new(r"C:\SomeJunction\Dir");
        assert!(!is_allowed_reparse_entry(random_junction, IO_REPARSE_TAG_MOUNT_POINT));
        assert!(!is_allowed_reparse_entry(random_junction, 0));
        assert!(is_skippable_reparse(random_junction, FILE_ATTR_REPARSE_POINT));
    }
}
