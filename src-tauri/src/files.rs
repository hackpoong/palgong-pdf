use crate::state::AppState;
use percent_encoding::percent_decode_str;
use serde::Serialize;
use std::collections::HashSet;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use tauri::ipc::{InvokeBody, Request};
use tauri::State;
use tokio::io::AsyncWriteExt;

pub const WRITE_PATH_ERROR: &str = "저장할 수 없는 위치예요. 다시 골라 주세요.";
pub const FILE_TOO_LARGE_MESSAGE: &str = "파일이 너무 커서 열 수 없어요(1GB 넘음).";
pub const MAX_OPEN_FILE_SIZE: u64 = 1024 * 1024 * 1024;

pub fn file_too_large(size: u64) -> bool {
    size > MAX_OPEN_FILE_SIZE
}

pub fn read_open_file(path: &str) -> io::Result<Option<Vec<u8>>> {
    let file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::from(io::ErrorKind::NotFound));
    }
    if file_too_large(meta.len()) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(meta.len() as usize)
        .map_err(io::Error::other)?;
    file.take(MAX_OPEN_FILE_SIZE + 1).read_to_end(&mut bytes)?;
    Ok((!file_too_large(bytes.len() as u64)).then_some(bytes))
}

#[derive(Default)]
pub struct WritePaths {
    files: HashSet<PathBuf>,
    folders: HashSet<PathBuf>,
}

fn normal_path(path: &Path) -> bool {
    path.is_absolute() && path.components().all(|part| {
        match part {
            Component::ParentDir => false,
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                use std::path::Prefix::{Disk, VerbatimDisk, VerbatimUNC, UNC};
                matches!(prefix.kind(), Disk(_) | UNC(..) | VerbatimDisk(_) | VerbatimUNC(..))
            }
            Component::Normal(name) => {
                let name = name.to_string_lossy();
                !name.contains('\0') && (!cfg!(windows) || normal_windows_name(&name))
            }
            _ => true,
        }
    })
}

fn normal_windows_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let port = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"));
    !name.contains(':') && !name.ends_with([' ', '.'])
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !port.is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

fn file_target(path: &Path) -> Option<PathBuf> {
    if !normal_path(path) {
        return None;
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.is_symlink() => std::fs::canonicalize(path).ok(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Some(std::fs::canonicalize(path.parent()?).ok()?.join(path.file_name()?))
        }
        _ => None,
    }
}

impl WritePaths {
    pub fn select_file(&mut self, path: impl AsRef<Path>) {
        if let Some(target) = file_target(path.as_ref()) {
            self.files.insert(target);
        }
    }

    pub fn select_folder(&mut self, path: &Path) {
        if normal_path(path) && path.is_dir() {
            if let Ok(folder) = std::fs::canonicalize(path) {
                self.folders.insert(folder);
            }
        }
    }

    fn selected(&self, target: &Path) -> bool {
        self.files.contains(target)
    }

    fn permits_beside_hwpx(&self, source: &Path, target: &Path) -> bool {
        let Some(resolved) = file_target(source) else {
            return false;
        };
        if !self.selected(&resolved) || resolved.parent() != target.parent() {
            return false;
        }
        let (Some(stem), Some(name)) = (
            source.file_stem().and_then(|s| s.to_str()),
            target.file_stem().and_then(|s| s.to_str()),
        ) else {
            return false;
        };
        let number = name.strip_prefix(stem)
            .and_then(|s| s.strip_prefix(" ("))
            .and_then(|s| s.strip_suffix(')'))
            .and_then(|s| s.parse::<usize>().ok());
        source.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            && target.extension().is_some_and(|e| e.eq_ignore_ascii_case("hwpx"))
            && (name == stem || number.is_some_and(|n| n >= 2))
    }

    fn permits_write(&self, target: &Path, new_beside: Option<&Path>, app_roots: &[PathBuf]) -> bool {
        self.permits_trash(target, app_roots) ||
            target.parent().is_some_and(|p| self.folders.contains(p)) ||
            new_beside.is_some_and(|s| self.permits_beside_hwpx(s, target))
    }

    fn permits_trash(&self, target: &Path, app_roots: &[PathBuf]) -> bool {
        self.selected(target) || app_roots.iter().any(|root| target.starts_with(root))
    }
}

pub fn select_files<'a>(state: &AppState, paths: impl IntoIterator<Item = &'a str>) {
    let mut grants = state.write_paths.lock().unwrap();
    for path in paths {
        grants.select_file(path);
    }
}

pub fn selected_file(state: &AppState, path: &Path) -> bool {
    selected_target(state, path).is_some()
}

pub fn selected_target(state: &AppState, path: &Path) -> Option<PathBuf> {
    file_target(path).filter(|target| state.write_paths.lock().unwrap().selected(target))
}

fn app_write_roots(state: &AppState) -> Vec<PathBuf> {
    [&state.data_dir, &crate::scratch::root(state)].into_iter()
        .filter_map(|root| {
            let resolved = std::fs::canonicalize(root).ok()?;
            let expected = std::fs::canonicalize(root.parent()?).ok()?.join(root.file_name()?);
            (resolved == expected).then_some(resolved)
        })
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatResult {
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_file: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_dir: Option<bool>,
}

#[derive(Serialize)]
pub struct OkResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize)]
pub struct PathInfo {
    pub dir: String,
    pub base: String,
    pub ext: String,
    pub name: String,
}

pub fn mtime_ms(meta: &std::fs::Metadata) -> Option<f64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
}

pub fn is_busy_error(err: &std::io::Error) -> Option<&'static str> {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return Some("EACCES");
    }
    match err.raw_os_error() {
        Some(5) => Some("EACCES"),
        Some(19) => Some("EPERM"),
        Some(32) | Some(33) => Some("EBUSY"),
        _ => None,
    }
}

pub fn is_disk_full_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::StorageFull {
        return true;
    }
    matches!(err.raw_os_error(), Some(39) | Some(112))
}

/// Node.js `path.win32`와 같은 규칙으로 경로 정보를 분해한다.
pub fn split_path_win32(file: &str) -> PathInfo {
    let s = file.replace('/', "\\");
    // 루트 판별 (C:\ 또는 \\server\share\ 등)
    let root_len = if s.len() >= 2 && s.as_bytes()[1] == b':' {
        if s.as_bytes().get(2) == Some(&b'\\') {
            3
        } else {
            2
        }
    } else if s.starts_with("\\\\") {
        let rest = &s[2..];
        if let Some(p1) = rest.find('\\') {
            let after1 = &rest[p1 + 1..];
            if let Some(p2) = after1.find('\\') {
                2 + p1 + 1 + p2 + 1
            } else {
                s.len()
            }
        } else {
            s.len()
        }
    } else if s.starts_with('\\') {
        1
    } else {
        0
    };

    let mut end = s.len();
    while end > root_len && s.as_bytes()[end - 1] == b'\\' {
        end -= 1;
    }
    let trimmed = &s[..end];
    let (dir, base) = if end <= root_len {
        (s[..root_len].to_string(), String::new())
    } else if let Some(sep) = trimmed[root_len..].rfind('\\') {
        let split = root_len + sep;
        let d = if split == root_len && root_len > 0 && s.as_bytes()[root_len - 1] == b'\\' {
            s[..root_len].to_string()
        } else if split == 0 {
            "\\".to_string()
        } else {
            trimmed[..split].to_string()
        };
        (d, trimmed[split + 1..].to_string())
    } else if root_len > 0 {
        (s[..root_len].to_string(), trimmed[root_len..].to_string())
    } else {
        (".".to_string(), trimmed.to_string())
    };

    let ext = if let Some(dot) = base.rfind('.') {
        if dot == 0 {
            String::new()
        } else {
            base[dot..].to_string()
        }
    } else {
        String::new()
    };
    let name = base[..base.len() - ext.len()].to_string();

    PathInfo {
        dir,
        base,
        ext,
        name,
    }
}

pub fn join_win32(parts: &[String]) -> String {
    let mut joined = PathBuf::new();
    for p in parts {
        if p.is_empty() {
            continue;
        }
        joined.push(p.replace('/', "\\"));
    }
    if joined.as_os_str().is_empty() {
        return ".".to_string();
    }
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push("\\"),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    if out.as_os_str().is_empty() {
        ".".to_string()
    } else {
        out.to_string_lossy().into_owned()
    }
}

#[tauri::command]
pub async fn fs_write(
    state: State<'_, Arc<AppState>>,
    request: Request<'_>,
) -> Result<WriteResult, String> {
    let raw_file = request
        .headers()
        .get("x-file")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "파일 경로가 없습니다.".to_string())?;
    let file = percent_decode_str(raw_file)
        .decode_utf8()
        .map_err(|_| "파일 경로가 올바르지 않습니다.".to_string())?
        .into_owned();

    let bytes = match request.body() {
        InvokeBody::Raw(b) => b.as_slice(),
        InvokeBody::Json(_) => return Err("원시 바이트가 필요합니다.".to_string()),
    };

    let new_only = request.headers().contains_key("x-new-only");
    let beside = request
        .headers()
        .get("x-beside-source")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| percent_decode_str(s).decode_utf8().ok());
    Ok(write_file(
        &state.write_paths,
        &app_write_roots(&state),
        Path::new(&file),
        bytes,
        new_only,
        beside.as_deref().map(Path::new),
    ).await)
}

async fn write_file(
    grants: &Mutex<WritePaths>,
    roots: &[PathBuf],
    file: &Path,
    bytes: &[u8],
    new_only: bool,
    beside: Option<&Path>,
) -> WriteResult {
    let Some(target) = file_target(file).filter(|target| {
        grants.lock().unwrap().permits_write(target, beside.filter(|_| new_only), roots)
    }) else {
        return WriteResult {
            ok: false,
            size: None,
            code: Some("WRITE_PATH".into()),
            message: Some(WRITE_PATH_ERROR.into()),
        };
    };
    let tmp = target.with_file_name(format!(".onpdf-{}.tmp", uuid::Uuid::new_v4()));
    let mut created = false;
    let write_res: std::io::Result<()> = async {
        let mut handle = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).await?;
        created = true;
        handle.write_all(bytes).await?;
        handle.flush().await?;
        drop(handle);
        if new_only {
            rename_new(&tmp, &target).await?;
        } else {
            tokio::fs::rename(&tmp, &target).await?;
        }
        Ok(())
    }
    .await;

    match write_res {
        Ok(()) => {
            grants.lock().unwrap().files.insert(target);
            WriteResult {
                ok: true,
                size: Some(bytes.len()),
                code: None,
                message: None,
            }
        }
        Err(err) => {
            if created {
                let _ = tokio::fs::remove_file(&tmp).await;
            }
            let (code, message) = if new_only && err.kind() == std::io::ErrorKind::AlreadyExists {
                (Some("EEXIST".to_string()), "같은 이름의 파일이 있습니다.".to_string())
            } else if let Some(busy_code) = is_busy_error(&err) {
                (
                    Some(busy_code.to_string()),
                    "파일을 쓸 수 없습니다. 다른 프로그램에서 열려 있거나 쓰기 권한이 없습니다."
                        .to_string(),
                )
            } else if is_disk_full_error(&err) {
                (
                    Some("ENOSPC".to_string()),
                    "디스크 공간이 부족합니다.".to_string(),
                )
            } else {
                (
                    err.raw_os_error().map(|c| format!("OS_{c}")),
                    err.to_string(),
                )
            };
            WriteResult {
                ok: false,
                size: None,
                code,
                message: Some(message),
            }
        }
    }
}

#[cfg(windows)]
async fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

    let wide = |path: &Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (from, to) = (wide(from), wide(to));
    tokio::task::spawn_blocking(move || unsafe {
        MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVE_FILE_FLAGS(0))
            .map_err(|err| std::io::Error::from_raw_os_error(err.code().0 & 0xffff))
    })
    .await
    .map_err(std::io::Error::other)?
}

#[cfg(test)]
pub(crate) fn fixture_dir() -> PathBuf {
    let profile = std::env::var_os("ONPDF_USERDATA")
        .filter(|p| crate::state::is_test_mode() && !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("PalgongPDF-tests"));
    let dir = profile.join(format!("stage3-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_sizes_over_one_gib() {
        assert!(!file_too_large(0));
        assert!(!file_too_large(1_073_741_824));
        assert!(file_too_large(1_073_741_825));
    }

    #[test]
    fn writes_selected_paths_and_denies_unselected_paths() {
        let dir = fixture_dir();
        let grants = Mutex::new(WritePaths::default());
        let selected = dir.join("selected.pdf");
        let unselected = dir.join("unselected.pdf");
        let export = dir.join("export");
        std::fs::create_dir(&export).unwrap();
        let exported = export.join("export-1.png");
        let derived = dir.join("selected.hwpx");
        let derived_next = dir.join("selected (2).hwpx");
        let app_dir = dir.join("own");
        std::fs::create_dir(&app_dir).unwrap();
        let app_roots = [app_dir.canonicalize().unwrap()];
        let own = app_dir.join("scratch.pdf");
        let write = |file: &Path, bytes, new_only, source: Option<&Path>| {
            tauri::async_runtime::block_on(write_file(&grants, &app_roots, file, bytes, new_only, source))
        };
        grants.lock().unwrap().select_file(&selected);
        grants.lock().unwrap().select_folder(&export);
        assert!(write(&selected, b"saved", false, None).ok);
        assert!(write(&selected, b"overwrite", false, None).ok);
        assert_eq!(std::fs::read(&selected).unwrap(), b"overwrite");
        assert!(write(&exported, b"export", false, None).ok);
        assert!(write(&own, b"app data", false, None).ok);
        assert!(write(&derived, b"derived", true, Some(&selected)).ok);
        assert_eq!(write(&derived, b"exists", true, Some(&selected)).code.as_deref(), Some("EEXIST"));
        assert!(write(&derived_next, b"second", true, Some(&selected)).ok);
        for target in [&unselected, &export.join("..").join("other.pdf"), &dir.join("selected (1).hwpx")] {
            let denied = write(target, b"deny", true, Some(&selected));
            assert_eq!(denied.code.as_deref(), Some("WRITE_PATH"));
            assert_eq!(denied.message.as_deref(), Some(WRITE_PATH_ERROR));
            assert!(!target.exists());
        }
        assert!(!write(&dir.join("selected (3).hwpx"), b"deny", false, Some(&selected)).ok);
        let unused = file_target(&unselected).unwrap();
        assert!(!grants.lock().unwrap().permits_trash(&unused, &app_roots));
        assert!(grants.lock().unwrap().permits_trash(&file_target(&exported).unwrap(), &app_roots));
    }
}

#[cfg(not(windows))]
async fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    tokio::fs::hard_link(from, to).await?;
    let _ = tokio::fs::remove_file(from).await;
    Ok(())
}

#[tauri::command]
pub async fn fs_stat(file: String) -> StatResult {
    match tokio::fs::metadata(&file).await {
        Ok(meta) => StatResult {
            exists: true,
            size: Some(meta.len()),
            mtime: mtime_ms(&meta),
            is_file: Some(meta.is_file()),
            is_dir: Some(meta.is_dir()),
        },
        Err(_) => StatResult {
            exists: false,
            size: None,
            mtime: None,
            is_file: None,
            is_dir: None,
        },
    }
}

#[tauri::command]
pub fn fs_unique(file: String) -> String {
    let info = split_path_win32(&file);
    let mut cand = file;
    let mut n = 2usize;
    while Path::new(&cand).exists() {
        let next_name = format!("{} ({n}){}", info.name, info.ext);
        cand = join_win32(&[info.dir.clone(), next_name]);
        n += 1;
    }
    cand
}

#[tauri::command]
pub async fn fs_trash(state: State<'_, Arc<AppState>>, file: String) -> Result<OkResult, String> {
    let path = Path::new(&file);
    let roots = app_write_roots(&state);
    let Some(target) = file_target(path).filter(|target| {
        state.write_paths.lock().unwrap().permits_trash(target, &roots)
    }) else {
        return Ok(OkResult { ok: false, message: Some(WRITE_PATH_ERROR.into()) });
    };
    // The Windows Recycle Bin API takes a normal DOS/UNC path.
    let res = tokio::task::spawn_blocking(move || trash::delete(crate::hwp::strip_verbatim(target))).await;
    Ok(match res {
        Ok(Ok(())) => OkResult {
            ok: true,
            message: None,
        },
        Ok(Err(err)) => OkResult {
            ok: false,
            message: Some(err.to_string()),
        },
        Err(err) => OkResult {
            ok: false,
            message: Some(err.to_string()),
        },
    })
}

#[tauri::command]
pub fn path_info(file: String) -> PathInfo {
    split_path_win32(&file)
}

#[tauri::command]
pub fn path_join(parts: Vec<String>) -> String {
    join_win32(&parts)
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

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::FOLDERID_Profile;
        if let Some(p) = known_folder(&FOLDERID_Profile) {
            return p;
        }
    }
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn clean_dir_string(p: PathBuf) -> String {
    let mut s = p.to_string_lossy().into_owned();
    if s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s
}

#[tauri::command]
pub fn path_special(name: String, state: State<'_, Arc<AppState>>) -> String {
    let p = match name.as_str() {
        "temp" => std::env::temp_dir(),
        "userData" => state.data_dir.clone(),
        "appData" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_RoamingAppData;
                known_folder(&FOLDERID_RoamingAppData).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "home" => home_dir(),
        "documents" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Documents;
                known_folder(&FOLDERID_Documents).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "desktop" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Desktop;
                known_folder(&FOLDERID_Desktop).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "downloads" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Downloads;
                known_folder(&FOLDERID_Downloads).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "pictures" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Pictures;
                known_folder(&FOLDERID_Pictures).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "music" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Music;
                known_folder(&FOLDERID_Music).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "videos" => {
            #[cfg(windows)]
            {
                use windows::Win32::UI::Shell::FOLDERID_Videos;
                known_folder(&FOLDERID_Videos).unwrap_or_else(home_dir)
            }
            #[cfg(not(windows))]
            home_dir()
        }
        "exe" => std::env::current_exe().unwrap_or_else(|_| home_dir()),
        _ => home_dir(),
    };
    clean_dir_string(p)
}

#[cfg(windows)]
fn shell_execute_open(target: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = std::ffi::OsStr::new(target)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let res = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err(format!("실행 실패 (code={})", res.0 as isize))
    }
}

#[tauri::command]
pub async fn shell_open(file: String) -> OkResult {
    #[cfg(windows)]
    {
        let res = tokio::task::spawn_blocking(move || shell_execute_open(&file)).await;
        match res {
            Ok(Ok(())) => OkResult {
                ok: true,
                message: Some(String::new()),
            },
            Ok(Err(msg)) => OkResult {
                ok: false,
                message: Some(msg),
            },
            Err(err) => OkResult {
                ok: false,
                message: Some(err.to_string()),
            },
        }
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        OkResult {
            ok: false,
            message: Some("지원하지 않는 환경입니다.".to_string()),
        }
    }
}

#[tauri::command]
pub async fn shell_reveal(file: String) -> bool {
    #[cfg(windows)]
    {
        let _ = tokio::task::spawn_blocking(move || {
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::process::CommandExt;
            use windows::core::PCWSTR;
            use windows::Win32::System::Com::{
                CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
            };
            use windows::Win32::UI::Shell::{
                ILFree, SHOpenFolderAndSelectItems, SHParseDisplayName,
            };

            let norm = file.replace('/', "\\");
            let wide: Vec<u16> = std::ffi::OsStr::new(&norm)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                let hr_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let mut pidl = std::ptr::null_mut();
                let parsed =
                    SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None).is_ok();
                if parsed && !pidl.is_null() {
                    let _ = SHOpenFolderAndSelectItems(pidl, None, 0);
                    ILFree(Some(pidl));
                    if hr_init.is_ok() {
                        CoUninitialize();
                    }
                    return;
                }
                if hr_init.is_ok() {
                    CoUninitialize();
                }
            }
            let _ = std::process::Command::new("explorer.exe")
                .raw_arg(format!("/select,\"{norm}\""))
                .spawn();
        })
        .await;
        true
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        false
    }
}

#[tauri::command]
pub async fn shell_external(url: String) -> bool {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://")
        && !lower.starts_with("https://")
        && !lower.starts_with("mailto:")
    {
        return false;
    }
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || shell_execute_open(&url).is_ok())
            .await
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        false
    }
}
