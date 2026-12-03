use crate::files::split_path_win32;
use crate::state::AppState;
use serde::Deserialize;
use std::path::Path;
use std::sync::Arc;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State};

const STAMP_EXTS: &[&str] = &["png", "jpg", "jpeg", "bmp", "gif", "webp"];

#[derive(Deserialize)]
pub struct DialogFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenDialogOpts {
    pub title: Option<String>,
    pub default_path: Option<String>,
    pub multi: Option<bool>,
    pub filters: Option<Vec<DialogFilter>>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SaveDialogOpts {
    pub title: Option<String>,
    pub default_path: Option<String>,
    pub filters: Option<Vec<DialogFilter>>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FolderDialogOpts {
    pub title: Option<String>,
    pub default_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum StubOpenEntry {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize, Default)]
pub struct StubDialogsOpts {
    pub reset: Option<bool>,
    pub open: Option<Vec<StubOpenEntry>>,
    pub save: Option<Vec<String>>,
}

fn is_test_mode() -> bool {
    std::env::var_os("ONPDF_TEST")
        .map(|v| !v.is_empty())
        .unwrap_or(false)
}

#[tauri::command]
pub fn test_stub_dialogs(state: State<'_, Arc<AppState>>, opts: StubDialogsOpts) -> Result<bool, String> {
    if !is_test_mode() {
        return Err("ONPDF_TEST 환경에서만 사용할 수 있습니다.".to_string());
    }
    let mut q = state.dialog_stubs.lock().unwrap();
    q.stubbed = true;
    if opts.reset.unwrap_or(false) {
        q.open.clear();
        q.save.clear();
    }
    if let Some(open) = opts.open {
        for item in open {
            match item {
                StubOpenEntry::One(s) => q.open.push_back(vec![s]),
                StubOpenEntry::Many(v) => q.open.push_back(v),
            }
        }
    }
    if let Some(save) = opts.save {
        for item in save {
            q.save.push_back(item);
        }
    }
    Ok(true)
}

fn take_stub_open(state: &AppState) -> Option<Vec<String>> {
    if !is_test_mode() {
        return None;
    }
    let mut q = state.dialog_stubs.lock().unwrap();
    if !q.stubbed {
        return None;
    }
    Some(q.open.pop_front().unwrap_or_default())
}

fn take_stub_save(state: &AppState) -> Option<Option<String>> {
    if !is_test_mode() {
        return None;
    }
    let mut q = state.dialog_stubs.lock().unwrap();
    if !q.stubbed {
        return None;
    }
    Some(q.save.pop_front())
}

fn apply_filters(
    mut dlg: rfd::AsyncFileDialog,
    filters: Option<Vec<DialogFilter>>,
) -> rfd::AsyncFileDialog {
    let list = filters.unwrap_or_else(|| {
        vec![DialogFilter {
            name: "PDF 문서".to_string(),
            extensions: vec!["pdf".to_string()],
        }]
    });
    for f in list {
        let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        dlg = dlg.add_filter(&f.name, &exts);
    }
    dlg
}

#[tauri::command]
pub async fn dialog_open(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    o: Option<OpenDialogOpts>,
) -> Result<Vec<String>, String> {
    if let Some(stub) = take_stub_open(&state) {
        crate::files::select_files(&state, stub.iter().map(String::as_str));
        return Ok(stub);
    }
    let o = o.unwrap_or_default();
    let mut dlg = rfd::AsyncFileDialog::new().set_title(o.title.as_deref().unwrap_or("열기"));
    if let Some(win) = app.get_webview_window("main") {
        dlg = dlg.set_parent(&win);
    }
    if let Some(def) = o.default_path.as_deref().filter(|s| !s.is_empty()) {
        let p = Path::new(def);
        if p.is_dir() {
            dlg = dlg.set_directory(p);
        } else if let Some(parent) = p.parent().filter(|x| !x.as_os_str().is_empty()) {
            dlg = dlg.set_directory(parent);
        }
    }
    dlg = apply_filters(dlg, o.filters);
    let paths: Vec<String> = if o.multi.unwrap_or(false) {
        dlg
            .pick_files()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|h| h.path().to_string_lossy().into_owned())
            .collect()
    } else {
        dlg
            .pick_file()
            .await
            .map(|h| vec![h.path().to_string_lossy().into_owned()])
            .unwrap_or_default()
    };
    crate::files::select_files(&state, paths.iter().map(String::as_str));
    Ok(paths)
}

#[tauri::command]
pub async fn dialog_save(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    o: Option<SaveDialogOpts>,
) -> Result<Option<String>, String> {
    let o = o.unwrap_or_default();
    let hwpx = o.filters.as_ref().is_some_and(|f| f.len() == 1 && f[0].extensions == ["hwpx"]);
    let selected = |file: Option<String>| {
        if let Some(path) = file.as_deref() {
            let mut grants = state.write_paths.lock().unwrap();
            grants.select_file(path);
            if hwpx && !Path::new(path).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("hwpx")) {
                grants.select_file(format!("{path}.hwpx"));
            }
        }
        file
    };
    if let Some(stub) = take_stub_save(&state) {
        return Ok(selected(stub));
    }
    let mut dlg =
        rfd::AsyncFileDialog::new().set_title(o.title.as_deref().unwrap_or("다른 이름으로 저장"));
    if let Some(win) = app.get_webview_window("main") {
        dlg = dlg.set_parent(&win);
    }
    if let Some(def) = o.default_path.as_deref().filter(|s| !s.is_empty()) {
        let p = Path::new(def);
        if p.is_dir() {
            dlg = dlg.set_directory(p);
        } else {
            if let Some(parent) = p.parent().filter(|x| !x.as_os_str().is_empty()) {
                dlg = dlg.set_directory(parent);
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                dlg = dlg.set_file_name(name);
            }
        }
    }
    dlg = apply_filters(dlg, o.filters);
    Ok(selected(dlg
        .save_file()
        .await
        .map(|h| h.path().to_string_lossy().into_owned())))
}

#[tauri::command]
pub async fn dialog_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    o: Option<FolderDialogOpts>,
) -> Result<Option<String>, String> {
    let selected = |folder: Option<String>| {
        if let Some(path) = folder.as_deref() {
            state.write_paths.lock().unwrap().select_folder(Path::new(path));
        }
        folder
    };
    if let Some(stub) = take_stub_open(&state) {
        return Ok(selected(stub.into_iter().next()));
    }
    let o = o.unwrap_or_default();
    let mut dlg =
        rfd::AsyncFileDialog::new().set_title(o.title.as_deref().unwrap_or("폴더 선택"));
    if let Some(win) = app.get_webview_window("main") {
        dlg = dlg.set_parent(&win);
    }
    if let Some(def) = o.default_path.as_deref().filter(|s| !s.is_empty()) {
        dlg = dlg.set_directory(Path::new(def));
    }
    Ok(selected(dlg
        .pick_folder()
        .await
        .map(|h| h.path().to_string_lossy().into_owned())))
}

#[tauri::command]
pub async fn stamps_pick(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Response, String> {
    let picked = if let Some(stub) = take_stub_open(&state) {
        stub.into_iter().next()
    } else {
        let mut dlg = rfd::AsyncFileDialog::new()
            .set_title("새 도장")
            .add_filter("이미지", STAMP_EXTS);
        if let Some(win) = app.get_webview_window("main") {
            dlg = dlg.set_parent(&win);
        }
        dlg.pick_file()
            .await
            .map(|h| h.path().to_string_lossy().into_owned())
    };

    let Some(file) = picked else {
        return Ok(Response::new(Vec::new()));
    };
    let info = split_path_win32(&file);
    let ext = info.ext.trim_start_matches('.').to_ascii_lowercase();
    if !STAMP_EXTS.contains(&ext.as_str()) {
        return Err("지원하는 이미지 파일을 선택하세요.".to_string());
    }
    let bytes = tokio::task::spawn_blocking(move || crate::files::read_open_file(&file)).await
        .ok().and_then(Result::ok)
        .ok_or_else(|| "선택한 이미지 파일을 읽을 수 없습니다.".to_string())?
        .ok_or_else(|| crate::files::FILE_TOO_LARGE_MESSAGE.to_string())?;
    let name_bytes = info.base.as_bytes();
    let mut out = Vec::with_capacity(4 + name_bytes.len() + bytes.len());
    out.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(name_bytes);
    out.extend_from_slice(&bytes);
    Ok(Response::new(out))
}
