use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const PROG: &str = "PalgongPDF.Document";
const CLS: &str = r"HKCU\Software\Classes";
const CAPS: &str = r"HKCU\Software\PalgongPDF\Capabilities";

const VERBS: &[(&str, &str, &str, &[&str])] = &[
    ("PalgongPDFMerge", "팔공PDF로 병합", "--merge", &[".hwp", ".hwpx", ".pdf"]),
    ("PalgongPDFToPdf", "PDF로 변환", "--to-pdf", &[".hwp", ".hwpx"]),
    ("PalgongPDFCompress", "PDF 압축하기", "--compress", &[".pdf"]),
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultInfo {
    pub kind: &'static str,
    pub is_default: bool,
    pub can_set: bool,
}

#[derive(Serialize)]
pub struct SetDefaultResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn verb_key(ext: &str, key: &str) -> String {
    format!(r"{CLS}\SystemFileAssociations\{ext}\shell\{key}")
}

fn dryrun_path() -> Option<String> {
    std::env::var("ONPDF_REG_DRYRUN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn reg_batch(cmds: &[Vec<String>]) -> bool {
    if let Some(dry) = dryrun_path() {
        let mut buf = String::new();
        for c in cmds {
            if let Ok(line) = serde_json::to_string(c) {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        for _ in 0..10 {
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&dry)
            {
                if f.write_all(buf.as_bytes()).is_ok() {
                    let _ = f.flush();
                    return true;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        return false;
    }

    let mut ok = true;
    for c in cmds {
        let refs: Vec<&str> = c.iter().map(|s| s.as_str()).collect();
        ok = reg(&refs).0 && ok;
    }
    ok
}

fn reg(args: &[&str]) -> (bool, String) {
    if let Some(dry) = dryrun_path() {
        if let Ok(line) = serde_json::to_string(args) {
            for _ in 0..10 {
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&dry)
                {
                    if writeln!(f, "{line}").is_ok() {
                        let _ = f.flush();
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        return (true, String::new());
    }

    let mut cmd = Command::new("reg.exe");
    cmd.args(args);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(out) => (
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        ),
        Err(_) => (false, String::new()),
    }
}

pub fn register(exe: &str) -> bool {
    let q = format!("\"{exe}\"");
    let icon = format!("{q},0");
    let document_icon = Path::new(exe).with_file_name("pdf-doc.ico");
    let document_icon = format!("\"{}\",0", document_icon.display());
    let open_cmd = format!("{q} \"%1\"");

    let mut cmds: Vec<Vec<String>> = vec![
        vec!["add", &format!(r"{CLS}\{PROG}"), "/ve", "/d", "PDF 문서", "/f"],
        vec!["add", &format!(r"{CLS}\{PROG}"), "/v", "FriendlyTypeName", "/d", "PDF 문서", "/f"],
        vec!["add", &format!(r"{CLS}\{PROG}\DefaultIcon"), "/ve", "/d", &document_icon, "/f"],
        vec!["add", &format!(r"{CLS}\{PROG}\shell\open\command"), "/ve", "/d", &open_cmd, "/f"],
        vec!["add", &format!(r"{CLS}\.pdf\OpenWithProgids"), "/v", PROG, "/t", "REG_NONE", "/f"],
        vec!["add", &format!(r"{CLS}\Applications\PalgongPDF.exe"), "/v", "FriendlyAppName", "/d", "팔공PDF", "/f"],
        vec!["add", &format!(r"{CLS}\Applications\PalgongPDF.exe\SupportedTypes"), "/v", ".pdf", "/d", "", "/f"],
        vec!["add", &format!(r"{CLS}\Applications\PalgongPDF.exe\shell\open\command"), "/ve", "/d", &open_cmd, "/f"],
        vec!["add", CAPS, "/v", "ApplicationName", "/d", "팔공PDF", "/f"],
        vec!["add", CAPS, "/v", "ApplicationDescription", "/d", "PDF 보기·페이지 편집·마스킹 도구", "/f"],
        vec!["add", CAPS, "/v", "ApplicationIcon", "/d", &icon, "/f"],
        vec!["add", &format!(r"{CAPS}\FileAssociations"), "/v", ".pdf", "/d", PROG, "/f"],
        vec!["add", r"HKCU\Software\RegisteredApplications", "/v", "PalgongPDF", "/d", r"Software\PalgongPDF\Capabilities", "/f"],
    ]
    .into_iter()
    .map(|v| v.into_iter().map(|s| s.to_string()).collect())
    .collect();

    for &(key, label, flag, exts) in VERBS {
        for &ext in exts {
            let k = verb_key(ext, key);
            let k_cmd = format!(r"{k}\command");
            let v_cmd = format!("{q} {flag} \"%1\"");
            cmds.push(
                ["add", &k, "/v", "MUIVerb", "/d", label, "/f"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
            );
            cmds.push(
                ["add", &k, "/v", "Icon", "/d", &icon, "/f"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
            );
            cmds.push(
                ["add", &k, "/v", "MultiSelectModel", "/d", "Player", "/f"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
            );
            cmds.push(
                ["add", &k_cmd, "/ve", "/d", &v_cmd, "/f"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
            );
        }
    }

    let registered = reg_batch(&cmds);
    refresh_associations();
    registered
}

pub fn unregister() -> bool {
    let mut cmds: Vec<Vec<String>> = vec![
        vec!["delete", &format!(r"{CLS}\{PROG}"), "/f"],
        vec!["delete", &format!(r"{CLS}\.pdf\OpenWithProgids"), "/v", PROG, "/f"],
        vec!["delete", &format!(r"{CLS}\Applications\PalgongPDF.exe"), "/f"],
        vec!["delete", CAPS, "/f"],
        vec!["delete", r"HKCU\Software\RegisteredApplications", "/v", "PalgongPDF", "/f"],
    ]
    .into_iter()
    .map(|v| v.into_iter().map(|s| s.to_string()).collect())
    .collect();

    for &(key, _, _, exts) in VERBS {
        for &ext in exts {
            cmds.push(vec!["delete".to_string(), verb_key(ext, key), "/f".to_string()]);
        }
    }

    reg_batch(&cmds);
    refresh_associations();
    true
}

fn refresh_associations() {
    #[cfg(windows)]
    if dryrun_path().is_none() {
        use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
}

pub fn is_default() -> bool {
    if dryrun_path().is_some() {
        return false;
    }
    let (ok, out) = reg(&[
        "query",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.pdf\UserChoice",
        "/v",
        "ProgId",
    ]);
    ok && out.split_whitespace().any(|field| field.eq_ignore_ascii_case(PROG))
}

#[cfg(windows)]
fn open_uri(uri: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = std::ffi::OsStr::new(uri)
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
    (res.0 as isize) > 32
}

pub fn open_defaults_page() -> bool {
    if dryrun_path().is_some() {
        return true;
    }
    #[cfg(windows)]
    {
        if open_uri("ms-settings:defaultapps?registeredAppUser=PalgongPDF") {
            return true;
        }
        return open_uri("ms-settings:defaultapps");
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn find_uninstaller(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if lower == "uninstall.exe" || (lower.starts_with("uninstall ") && lower.ends_with(".exe")) {
            return Some(p);
        }
    }
    None
}

pub fn kind() -> &'static str {
    let Ok(exe) = std::env::current_exe() else {
        return "dev";
    };
    let name_ok = exe
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().contains("palgongpdf"))
        .unwrap_or(false);
    if name_ok && exe.parent().and_then(find_uninstaller).is_some() {
        "installed"
    } else {
        "dev"
    }
}

pub fn self_uninstall() -> Result<&'static str, String> {
    let exe = std::env::current_exe().map_err(|_| "설치된 팔공PDF가 아닙니다.".to_string())?;
    let name_ok = exe
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().contains("palgongpdf"))
        .unwrap_or(false);
    let Some(dir) = exe.parent() else {
        return Err("설치된 팔공PDF가 아닙니다.".to_string());
    };
    let Some(uninstaller) = find_uninstaller(dir) else {
        return Err("설치된 팔공PDF가 아닙니다.".to_string());
    };
    if !name_ok {
        return Err("설치된 팔공PDF가 아닙니다.".to_string());
    }
    Command::new(uninstaller)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok("nsis")
}

pub fn handle_setup_flag(argv: &[String]) -> bool {
    if let Some(i) = argv.iter().position(|a| a == "--components") {
        crate::state::write_components(argv.get(i + 1).map(String::as_str).unwrap_or(""));
        return true;
    }
    let Some(flag) = argv.iter().find(|a| {
        matches!(
            a.as_str(),
            "--register"
                | "--unregister"
                | "--set-default"
                | "--uninstall"
                | "--cleanup-finder-data"
        )
    }) else {
        return false;
    };

    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    match flag.as_str() {
        "--register" => {
            if !exe.is_empty() {
                let _ = register(&exe);
            }
        }
        "--unregister" => {
            let _ = unregister();
        }
        "--cleanup-finder-data" => {
            cleanup_moved_finder_data(&crate::state::user_data_dir());
        }
        "--set-default" => {
            if !exe.is_empty() {
                let _ = register(&exe);
                let _ = open_defaults_page();
            }
        }
        "--uninstall" => {
            let assume_yes = std::env::var_os("ONPDF_ASSUME_YES")
                .map(|v| !v.is_empty())
                .unwrap_or(false);
            let confirmed = if assume_yes {
                true
            } else {
                let res = rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Info)
                    .set_title("팔공PDF 제거")
                    .set_description("팔공PDF를 이 컴퓨터에서 제거할까요?\n\n설정과 최근 문서 목록은 남습니다.")
                    .set_buttons(rfd::MessageButtons::OkCancelCustom(
                        "제거".to_string(),
                        "취소".to_string(),
                    ))
                    .show();
                matches!(
                    res,
                    rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes
                ) || matches!(res, rfd::MessageDialogResult::Custom(ref s) if s == "제거")
            };
            if confirmed {
                let _ = self_uninstall();
            }
        }
        _ => {}
    }
    true
}

#[tauri::command]
pub async fn app_default_info() -> DefaultInfo {
    let k = kind();
    let dry = dryrun_path().is_some();
    let is_def = if k == "dev" {
        false
    } else {
        tokio::task::spawn_blocking(is_default)
            .await
            .unwrap_or(false)
    };
    DefaultInfo {
        kind: k,
        is_default: is_def,
        can_set: k != "dev" || dry,
    }
}

#[tauri::command]
pub async fn app_set_default() -> SetDefaultResult {
    let res = tokio::task::spawn_blocking(|| {
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| e.to_string())?;
        register(&exe);
        let opened = open_defaults_page();
        Ok::<_, String>((exe, opened))
    })
    .await;

    match res {
        Ok(Ok((exe, opened))) => SetDefaultResult {
            ok: true,
            exe: Some(exe),
            opened: Some(opened),
            message: None,
        },
        Ok(Err(msg)) => SetDefaultResult {
            ok: false,
            exe: None,
            opened: None,
            message: Some(msg),
        },
        Err(e) => SetDefaultResult {
            ok: false,
            exe: None,
            opened: None,
            message: Some(e.to_string()),
        },
    }
}

/// 제거 시 「앱 데이터도 지우기」가 켜져 있으면 location.json이 가리키는 옮긴 색인 폴더의 Finder 파일만 정리한다.
pub fn cleanup_moved_finder_data(app_data_dir: &std::path::Path) {
    let finder_base = app_data_dir.join("finder");
    let loc_path = finder_base.join("location.json");
    let Ok(raw) = std::fs::read_to_string(&loc_path) else {
        return;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return;
    };
    let Some(target) = v
        .get("dataDir")
        .and_then(|d| d.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let moved_dir = std::path::PathBuf::from(target);
    if !moved_dir.is_dir() {
        return;
    }
    if finder_core::paths::normalize_for_compare(&moved_dir)
        == finder_core::paths::normalize_for_compare(&finder_base)
    {
        return;
    }

    const FINDER_FILES: &[&str] = &[
        "index.db",
        "index.db-wal",
        "index.db-shm",
        "index.db-journal",
        "index.db.copying",
        "settings.json",
        "settings.json.tmp",
        "window.json",
        "location.json",
        ".migrated-from-standalone",
        ".cleanup_old",
        "fast_index.log",
    ];
    for name in FINDER_FILES {
        let p = moved_dir.join(name);
        if p.is_file() {
            let _ = std::fs::remove_file(&p);
        }
    }
    let cache_dir = moved_dir.join("preview_cache");
    if cache_dir.is_dir() {
        let _ = std::fs::remove_dir_all(&cache_dir);
    }
    let _ = std::fs::remove_dir(&moved_dir);
}

#[cfg(test)]
mod tests {
    use super::cleanup_moved_finder_data;

    #[test]
    fn cleanup_removes_clean_moved_finder_dir() {
        let root = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\cleanup-finder-clean");
        let _ = std::fs::remove_dir_all(&root);
        let app_data = root.join("app_data");
        let moved = root.join("moved_idx");
        std::fs::create_dir_all(app_data.join("finder")).unwrap();
        std::fs::create_dir_all(moved.join("preview_cache")).unwrap();
        std::fs::write(moved.join("preview_cache").join("p.png"), b"png").unwrap();
        for f in ["index.db", "index.db-wal", "settings.json", "window.json"] {
            std::fs::write(moved.join(f), b"x").unwrap();
        }
        std::fs::write(
            app_data.join("finder").join("location.json"),
            serde_json::json!({ "dataDir": moved.to_string_lossy() }).to_string(),
        )
        .unwrap();

        cleanup_moved_finder_data(&app_data);
        assert!(!moved.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_preserves_unrelated_files_in_mixed_moved_dir() {
        let root = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\cleanup-finder-mixed");
        let _ = std::fs::remove_dir_all(&root);
        let app_data = root.join("app_data");
        let moved = root.join("mixed_idx");
        std::fs::create_dir_all(app_data.join("finder")).unwrap();
        std::fs::create_dir_all(&moved).unwrap();
        std::fs::write(moved.join("index.db"), b"db").unwrap();
        std::fs::write(moved.join("settings.json"), b"{}").unwrap();
        std::fs::write(moved.join("keep.txt"), b"user file").unwrap();
        std::fs::write(
            app_data.join("finder").join("location.json"),
            serde_json::json!({ "dataDir": moved.to_string_lossy() }).to_string(),
        )
        .unwrap();

        cleanup_moved_finder_data(&app_data);
        assert!(moved.is_dir());
        assert!(!moved.join("index.db").exists());
        assert!(!moved.join("settings.json").exists());
        assert!(moved.join("keep.txt").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_ignores_missing_or_invalid_location_json() {
        let root = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\cleanup-finder-noop");
        let _ = std::fs::remove_dir_all(&root);
        let app_data = root.join("app_data");
        std::fs::create_dir_all(app_data.join("finder")).unwrap();
        cleanup_moved_finder_data(&app_data);
        std::fs::write(app_data.join("finder").join("location.json"), "not json").unwrap();
        cleanup_moved_finder_data(&app_data);
        let _ = std::fs::remove_dir_all(&root);
    }
}
