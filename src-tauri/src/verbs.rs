use crate::hwp::{self, is_hwp_path};
use crate::state::AppState;
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Debug)]
pub struct VerbBatchInput {
    pub verb: String,
    pub files: Vec<String>,
}

pub struct VerbBuffer {
    pub files: Vec<String>,
    pub seen: HashMap<String, usize>,
    pub gen: u64,
}

#[derive(Default)]
pub struct VerbManager {
    pub buffers: std::sync::Mutex<HashMap<String, VerbBuffer>>,
    pub seq: std::sync::atomic::AtomicU64,
}

#[derive(Clone, Serialize)]
struct VerbPayload {
    verb: String,
    files: Vec<String>,
}

fn is_pdf_path(file: &str) -> bool {
    file.to_ascii_lowercase().ends_with(".pdf")
}

pub fn verb_from_argv(argv: &[String], cwd: &Path) -> Option<VerbBatchInput> {
    for flag in ["--merge", "--compress", "--to-pdf"] {
        let Some(idx) = argv.iter().position(|a| a == flag) else {
            continue;
        };
        let verb = flag.trim_start_matches("--").to_string();
        let files: Vec<String> = argv
            .iter()
            .skip(idx + 1)
            .filter(|a| {
                !a.is_empty()
                    && !a.starts_with('-')
                    && ((verb != "to-pdf" && is_pdf_path(a))
                        || (verb != "compress" && is_hwp_path(a)))
            })
            .map(|a| {
                let joined = cwd.join(a);
                std::path::absolute(&joined)
                    .unwrap_or(joined)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        return Some(VerbBatchInput { verb, files });
    }
    None
}

pub fn queue_verb(app: &AppHandle, state: &Arc<AppState>, input: VerbBatchInput) {
    let verb = input.verb;
    let gen_val = state.verbs.seq.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut buffers = state.verbs.buffers.lock().unwrap();
        let entry = buffers.entry(verb.clone()).or_insert_with(|| VerbBuffer {
            files: Vec::new(),
            seen: HashMap::new(),
            gen: gen_val,
        });
        entry.gen = gen_val;
        for file in input.files {
            let key = file.to_lowercase();
            if let Some(&pos) = entry.seen.get(&key) {
                entry.files[pos] = file;
            } else {
                let pos = entry.files.len();
                entry.seen.insert(key, pos);
                entry.files.push(file);
            }
        }
    }

    let delay_ms = if verb == "compress" { 700 } else { 500 };
    let app_cloned = app.clone();
    let state_cloned = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        let files_opt = {
            let mut buffers = state_cloned.verbs.buffers.lock().unwrap();
            if buffers.get(&verb).map(|b| b.gen) == Some(gen_val) {
                buffers.remove(&verb).map(|b| b.files)
            } else {
                None
            }
        };
        if let Some(files) = files_opt {
            flush_verb(&app_cloned, &state_cloned, verb, files).await;
        }
    });
}

async fn flush_verb(app: &AppHandle, state: &Arc<AppState>, verb: String, files: Vec<String>) {
    crate::files::select_files(state, files.iter().filter(|f| Path::new(f).is_file()).map(String::as_str));
    if verb == "to-pdf" {
        convert_verb(app, state, files).await;
        return;
    }
    let existing: Vec<String> = files
        .into_iter()
        .filter(|f| std::fs::metadata(f).map(|m| m.is_file()).unwrap_or(false))
        .collect();
    if state.renderer_ready.load(Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit(
                "app:verb",
                VerbPayload {
                    verb,
                    files: existing,
                },
            );
            return;
        }
    }
    let mut pending = state.pending_verbs.lock().unwrap();
    pending.push(json!({ "verb": verb, "files": existing }));
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(windows)]
fn show_windows_toast(title: &str, body: &str) {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let xml_str = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        xml_escape(title),
        xml_escape(body)
    );
    let _ = (|| -> windows::core::Result<()> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml_str))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        let notifier =
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from("kr.palgongpdf.app"))?;
        notifier.Show(&toast)?;
        Ok(())
    })();
    if hr.is_ok() {
        unsafe { CoUninitialize() };
    }
}

pub fn has_pending_work(state: &AppState) -> bool {
    if state.converting.load(Ordering::SeqCst) > 0 {
        return true;
    }
    let buffers = state.verbs.buffers.lock().unwrap();
    buffers.contains_key("to-pdf")
}

pub fn quit_without_window(app: &AppHandle, state: &AppState) {
    if app.get_webview_window("main").is_none() && !has_pending_work(state) {
        app.exit(0);
    }
}

async fn convert_verb(app: &AppHandle, state: &Arc<AppState>, files: Vec<String>) {
    state.converting.fetch_add(1, Ordering::SeqCst);
    let total = files.len();
    let mut done = 0usize;
    let mut notice = None;

    for file in &files {
        let result = hwp::to_pdf(app, state, file).await;
        if !result.ok {
            notice = notice.or(match result.error.as_deref() {
                Some("helper-changed") => Some(hwp::HWP_HELPER_CHANGED),
                Some("file-too-large") => Some(crate::files::FILE_TOO_LARGE_MESSAGE),
                _ => None,
            });
            continue;
        }
        if let Some(pdf_str) = result.pdf_path {
            let pdf_path = PathBuf::from(pdf_str);
            if hwp::save_converted(state, file, &pdf_path).await.is_ok() {
                done += 1;
            }
            hwp::remove_output(state, &pdf_path).await;
        }
    }

    let failed = total - done;
    let message = if let Some(notice) = notice {
        if done > 0 { format!("{done}개 변환, {failed}개 실패\n{notice}") } else { notice.to_string() }
    } else if failed > 0 {
        format!("{done}개 변환, {failed}개 실패")
    } else {
        format!("PDF로 변환했습니다 ({done}개)")
    };

    if state.renderer_ready.load(Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit(
                "app:verb",
                json!({ "verb": "to-pdf", "message": message, "failed": failed }),
            );
        }
    }

    if total > 0 {
        #[cfg(windows)]
        {
            let msg = message.clone();
            let _ = tokio::time::timeout(
                Duration::from_millis(1000),
                tokio::task::spawn_blocking(move || show_windows_toast("팔공PDF", &msg)),
            )
            .await;
        }
    }

    state.converting.fetch_sub(1, Ordering::SeqCst);
    quit_without_window(app, state);
}
