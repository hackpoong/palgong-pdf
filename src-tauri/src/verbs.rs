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

/// 팔공Finder 관련 Windows 알림을 띄운다(누르면 Finder 창 열기, 시험 모드에서는 표시 안 함)
#[cfg(windows)]
pub fn show_finder_toast(app: &tauri::AppHandle, title: &str, body: &str) {
    if crate::state::is_test_mode() {
        return;
    }
    let app = app.clone();
    let title = title.to_string();
    let body = body.to_string();
    let _ = std::thread::Builder::new()
        .name("finder-toast".to_string())
        .spawn(move || {
            use windows::core::HSTRING;
            use windows::Data::Xml::Dom::XmlDocument;
            use windows::Foundation::TypedEventHandler;
            use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
            use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let xml_str = format!(
                "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
                xml_escape(&title),
                xml_escape(&body)
            );
            let _ = (|| -> windows::core::Result<()> {
                let doc = XmlDocument::new()?;
                doc.LoadXml(&HSTRING::from(xml_str))?;
                let toast = ToastNotification::CreateToastNotification(&doc)?;
                let app_click = app.clone();
                let handler = TypedEventHandler::<ToastNotification, windows::core::IInspectable>::new(
                    move |_, _| {
                        crate::finder::show(&app_click);
                        Ok(())
                    },
                );
                let _ = toast.Activated(&handler);
                let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
                    crate::finder::AUMID,
                ))
                .or_else(|_| {
                    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
                        "kr.palgongpdf.app",
                    ))
                })?;
                notifier.Show(&toast)?;
                Ok(())
            })();
            if hr.is_ok() {
                unsafe { CoUninitialize() };
            }
        });
}

#[cfg(not(windows))]
pub fn show_finder_toast(_app: &tauri::AppHandle, _title: &str, _body: &str) {}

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

/// 한글 파일을 같은 폴더의 PDF로 바꾼다(탐색기 메뉴·팔공Finder 메뉴). (알림 문구, 실패 수)
pub async fn convert_files(app: &AppHandle, state: &Arc<AppState>, files: &[String]) -> (String, usize) {
    convert_files_via(app, state, files, "finder").await
}

pub async fn convert_files_via(
    app: &AppHandle,
    state: &Arc<AppState>,
    files: &[String],
    via: &str,
) -> (String, usize) {
    state.converting.fetch_add(1, Ordering::SeqCst);
    let total = files.len();
    let mut done = 0usize;
    let mut notice = None;
    let persist = app.get_webview_window("main").is_none();
    let via_key = if via == "finder" { "hwp.via.finder" } else { "hwp.via.verb" };

    for file in files {
        let ext_key = if file.to_ascii_lowercase().ends_with(".hwpx") {
            "hwp.ext.hwpx"
        } else {
            "hwp.ext.hwp"
        };
        state.native_telemetry.record(
            &state.data_dir,
            &[("hwp2pdf.start", 1), (via_key, 1), (ext_key, 1)],
            &[],
            persist,
        );
        let t0 = std::time::Instant::now();
        let result = hwp::to_pdf(app, state, file).await;
        if !result.ok {
            let err_key = match result.error.as_deref() {
                Some("nohwp") => Some("err.HWP_MISSING"),
                Some("canceled") => Some("err.HWP_CANCELED"),
                Some("timeout" | "timeout-init" | "timeout-open" | "timeout-save") => Some("err.TIMEOUT"),
                _ => None,
            };
            let mut perf = Vec::with_capacity(2);
            perf.push(("fail.hwp2pdf", 1));
            if let Some(ek) = err_key {
                perf.push((ek, 1));
            }
            state.native_telemetry.record(&state.data_dir, &[], &perf, persist);
            notice = notice.or(match result.error.as_deref() {
                Some("helper-changed") => Some(hwp::HWP_HELPER_CHANGED),
                Some("file-too-large") => Some(crate::files::FILE_TOO_LARGE_MESSAGE),
                Some("nohwp") => Some(NO_HWP_MESSAGE),
                _ => None,
            });
            continue;
        }
        if let Some(pdf_str) = result.pdf_path {
            let pdf_path = PathBuf::from(pdf_str);
            if hwp::save_converted(state, file, &pdf_path).await.is_ok() {
                done += 1;
                let ms_key = format!("hwp2pdfMs.{}", crate::telemetry::bucket_ms(t0.elapsed().as_millis() as u64));
                state.native_telemetry.record(
                    &state.data_dir,
                    &[("hwp2pdf.done", 1), ("hwp.beside.done", 1)],
                    &[(&ms_key, 1)],
                    persist,
                );
            } else {
                state.native_telemetry.record(
                    &state.data_dir,
                    &[("hwp.beside.fail", 1)],
                    &[("fail.hwp2pdf", 1)],
                    persist,
                );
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
    state.converting.fetch_sub(1, Ordering::SeqCst);
    (message, failed)
}

const NO_HWP_MESSAGE: &str = "한글 프로그램이 필요합니다. 이 PC에 한글(한컴오피스)을 설치하면 쓸 수 있습니다.";

async fn convert_verb(app: &AppHandle, state: &Arc<AppState>, files: Vec<String>) {
    let total = files.len();
    state.converting.fetch_add(1, Ordering::SeqCst);
    let (message, failed) = convert_files_via(app, state, &files, "verb").await;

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
