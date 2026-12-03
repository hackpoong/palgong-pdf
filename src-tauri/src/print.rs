use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintRunResult {
    pub ok: bool,
    pub canceled: bool,
    pub wait_afterprint: bool,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintersListResult {
    pub printers: Vec<String>,
    pub default_printer: Option<String>,
}

fn finish_once(
    completed: &AtomicBool,
    tx_slot: &Mutex<Option<tokio::sync::oneshot::Sender<PrintRunResult>>>,
    res: PrintRunResult,
) {
    if !completed.swap(true, Ordering::SeqCst) {
        if let Ok(mut guard) = tx_slot.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(res);
            }
        }
    }
}

fn env_print_to() -> Option<String> {
    std::env::var("ONPDF_PRINT_TO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(windows)]
unsafe fn print_to_pdf(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    settings: Option<&webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2PrintSettings>,
    dest: &str,
    completed: Arc<AtomicBool>,
    tx_slot: Arc<Mutex<Option<tokio::sync::oneshot::Sender<PrintRunResult>>>>,
) {
    use std::os::windows::ffi::OsStrExt;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_7;
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, PCWSTR};

    let Ok(wv7) = core.cast::<ICoreWebView2_7>() else {
        finish_once(
            &completed,
            &tx_slot,
            PrintRunResult {
                ok: false,
                canceled: false,
                wait_afterprint: false,
                message: "PrintToPdf 인터페이스를 지원하지 않습니다.".to_string(),
            },
        );
        return;
    };

    let wide_dest: Vec<u16> = std::ffi::OsStr::new(dest)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handler_tx = Arc::clone(&tx_slot);
    let handler_completed = Arc::clone(&completed);
    let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
        let is_ok = hr.is_ok() && ok;
        finish_once(
            &handler_completed,
            &handler_tx,
            PrintRunResult {
                ok: is_ok,
                canceled: false,
                wait_afterprint: false,
                message: if is_ok {
                    String::new()
                } else {
                    "PDF로 인쇄하지 못했습니다.".to_string()
                },
            },
        );
        Ok(())
    }));
    let call_res = match settings {
        Some(s) => wv7.PrintToPdf(PCWSTR(wide_dest.as_ptr()), s, &handler),
        None => wv7.PrintToPdf(PCWSTR(wide_dest.as_ptr()), None, &handler),
    };
    if let Err(err) = call_res {
        finish_once(
            &completed,
            &tx_slot,
            PrintRunResult {
                ok: false,
                canceled: false,
                wait_afterprint: false,
                message: err.to_string(),
            },
        );
    }
}

#[cfg(windows)]
unsafe fn apply_common_print_settings(
    s: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2PrintSettings,
    w_in: Option<f64>,
    h_in: Option<f64>,
) -> windows::core::Result<()> {
    s.SetShouldPrintBackgrounds(true)?;
    s.SetShouldPrintHeaderAndFooter(false)?;
    s.SetMarginTop(0.0)?;
    s.SetMarginBottom(0.0)?;
    s.SetMarginLeft(0.0)?;
    s.SetMarginRight(0.0)?;
    if let (Some(w), Some(h)) = (w_in, h_in) {
        if w > 0.0 && h > 0.0 {
            s.SetPageWidth(w)?;
            s.SetPageHeight(h)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn print_ui(
    app: AppHandle,
    first_sheet: Option<[f64; 2]>,
) -> Result<PrintRunResult, String> {
    let Some(main_win) = app.get_webview_window("main") else {
        return Ok(PrintRunResult {
            ok: false,
            canceled: false,
            wait_afterprint: false,
            message: "인쇄할 창을 찾을 수 없습니다.".to_string(),
        });
    };

    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Environment6, ICoreWebView2_16, COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER,
        };
        use windows::core::Interface;

        let print_to = env_print_to();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<PrintRunResult>();
        let done_tx = Arc::new(Mutex::new(Some(done_tx)));
        let completed = Arc::new(AtomicBool::new(false));

        let send_tx = Arc::clone(&done_tx);
        let send_completed = Arc::clone(&completed);
        let res = main_win.with_webview(move |webview| unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: "WebView2를 가져오지 못했습니다.".to_string(),
                    },
                );
                return;
            };

            if let Some(dest) = print_to {
                let settings = webview
                    .environment()
                    .cast::<ICoreWebView2Environment6>()
                    .and_then(|env6| env6.CreatePrintSettings());
                if let Ok(ref s) = settings {
                    let dims = first_sheet.map(|[w_pt, h_pt]| (w_pt / 72.0, h_pt / 72.0));
                    let _ = apply_common_print_settings(s, dims.map(|d| d.0), dims.map(|d| d.1));
                }
                print_to_pdf(
                    &core,
                    settings.as_ref().ok(),
                    &dest,
                    send_completed,
                    send_tx,
                );
            } else if let Ok(wv16) = core.cast::<ICoreWebView2_16>() {
                match wv16.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER) {
                    Ok(()) => finish_once(
                        &send_completed,
                        &send_tx,
                        PrintRunResult {
                            ok: true,
                            canceled: false,
                            wait_afterprint: true,
                            message: String::new(),
                        },
                    ),
                    Err(err) => finish_once(
                        &send_completed,
                        &send_tx,
                        PrintRunResult {
                            ok: false,
                            canceled: false,
                            wait_afterprint: false,
                            message: err.to_string(),
                        },
                    ),
                }
            } else {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: "인쇄 대화상자를 열 수 없습니다.".to_string(),
                    },
                );
            }
        });

        if let Err(err) = res {
            return Ok(PrintRunResult {
                ok: false,
                canceled: false,
                wait_afterprint: false,
                message: err.to_string(),
            });
        }

        return Ok(done_rx.await.unwrap_or(PrintRunResult {
            ok: false,
            canceled: true,
            wait_afterprint: false,
            message: String::new(),
        }));
    }

    #[cfg(not(windows))]
    {
        let _ = (&main_win, first_sheet);
        Ok(PrintRunResult {
            ok: false,
            canceled: false,
            wait_afterprint: false,
            message: "Windows에서만 인쇄할 수 있습니다.".to_string(),
        })
    }
}

#[tauri::command]
pub async fn print_direct(
    app: AppHandle,
    printer: Option<String>,
) -> Result<PrintRunResult, String> {
    let Some(main_win) = app.get_webview_window("main") else {
        return Ok(PrintRunResult {
            ok: false,
            canceled: false,
            wait_afterprint: false,
            message: "인쇄할 창을 찾을 수 없습니다.".to_string(),
        });
    };

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Environment6, ICoreWebView2PrintSettings2, ICoreWebView2_16,
            COREWEBVIEW2_PRINT_COLOR_MODE_COLOR, COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED,
            COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
            COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE, COREWEBVIEW2_PRINT_STATUS_SUCCEEDED,
        };
        use webview2_com::PrintCompletedHandler;
        use windows::core::{Interface, PCWSTR};

        let print_to = env_print_to();
        let printer_name = printer.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<PrintRunResult>();
        let done_tx = Arc::new(Mutex::new(Some(done_tx)));
        let completed = Arc::new(AtomicBool::new(false));

        let send_tx = Arc::clone(&done_tx);
        let send_completed = Arc::clone(&completed);
        let res = main_win.with_webview(move |webview| unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: "WebView2를 가져오지 못했습니다.".to_string(),
                    },
                );
                return;
            };

            let settings = webview
                .environment()
                .cast::<ICoreWebView2Environment6>()
                .and_then(|env6| env6.CreatePrintSettings());

            // 실제 크기·컬러·단면·고른 프린터를 보장하지 못하면 인쇄하지 않는다.
            let settings = settings.and_then(|s| {
                apply_common_print_settings(&s, Some(210.0 / 25.4), Some(297.0 / 25.4))?;
                s.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)?;
                s.SetScaleFactor(1.0)?;
                let s2 = s.cast::<ICoreWebView2PrintSettings2>()?;
                if let Some(ref name) = printer_name {
                    let wide: Vec<u16> = std::ffi::OsStr::new(name)
                        .encode_wide()
                        .chain(std::iter::once(0))
                        .collect();
                    s2.SetPrinterName(PCWSTR(wide.as_ptr()))?;
                }
                s2.SetColorMode(COREWEBVIEW2_PRINT_COLOR_MODE_COLOR)?;
                s2.SetDuplex(COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED)?;
                s2.SetCopies(1)?;
                s2.SetMediaSize(COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM)?;
                Ok(s)
            });
            if let Err(ref err) = settings {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: format!("인쇄 설정을 적용하지 못했습니다. {err}"),
                    },
                );
                return;
            }

            if let Some(dest) = print_to {
                print_to_pdf(
                    &core,
                    settings.as_ref().ok(),
                    &dest,
                    send_completed,
                    send_tx,
                );
                return;
            }

            let Ok(wv16) = core.cast::<ICoreWebView2_16>() else {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: "바로 인쇄를 지원하지 않는 WebView2 버전입니다.".to_string(),
                    },
                );
                return;
            };

            let handler_tx = Arc::clone(&send_tx);
            let handler_completed = Arc::clone(&send_completed);
            let handler = PrintCompletedHandler::create(Box::new(move |hr, status| {
                let (ok, message) = if hr.is_ok() && status == COREWEBVIEW2_PRINT_STATUS_SUCCEEDED {
                    (true, String::new())
                } else if status == COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE {
                    (false, "선택한 프린터를 사용할 수 없습니다.".to_string())
                } else {
                    (false, "인쇄하지 못했습니다.".to_string())
                };
                finish_once(
                    &handler_completed,
                    &handler_tx,
                    PrintRunResult {
                        ok,
                        canceled: false,
                        wait_afterprint: false,
                        message,
                    },
                );
                Ok(())
            }));

            let call_res = match settings {
                Ok(ref s) => wv16.Print(s, &handler),
                Err(_) => wv16.Print(None, &handler),
            };
            if let Err(err) = call_res {
                finish_once(
                    &send_completed,
                    &send_tx,
                    PrintRunResult {
                        ok: false,
                        canceled: false,
                        wait_afterprint: false,
                        message: err.to_string(),
                    },
                );
            }
        });

        if let Err(err) = res {
            return Ok(PrintRunResult {
                ok: false,
                canceled: false,
                wait_afterprint: false,
                message: err.to_string(),
            });
        }

        return Ok(done_rx.await.unwrap_or(PrintRunResult {
            ok: false,
            canceled: false,
            wait_afterprint: false,
            message: "인쇄 결과를 받지 못했습니다.".to_string(),
        }));
    }

    #[cfg(not(windows))]
    {
        let _ = (&main_win, printer);
        Ok(PrintRunResult {
            ok: false,
            canceled: false,
            wait_afterprint: false,
            message: "Windows에서만 인쇄할 수 있습니다.".to_string(),
        })
    }
}

#[cfg(windows)]
fn query_printers_win32() -> PrintersListResult {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Graphics::Printing::{
        EnumPrintersW, GetDefaultPrinterW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL,
        PRINTER_INFO_4W,
    };

    unsafe {
        let mut def_len: u32 = 0;
        let _ = GetDefaultPrinterW(None, &mut def_len);
        let default_printer = if def_len > 0 {
            let mut buf = vec![0u16; def_len as usize];
            if GetDefaultPrinterW(Some(PWSTR(buf.as_mut_ptr())), &mut def_len).as_bool() {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
                if s.is_empty() { None } else { Some(s) }
            } else {
                None
            }
        } else {
            None
        };

        let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
        let mut needed: u32 = 0;
        let mut returned: u32 = 0;
        let _ = EnumPrintersW(flags, PCWSTR::null(), 4, None, &mut needed, &mut returned);
        let mut printers = Vec::new();
        if needed > 0 {
            let mut buf = vec![0u8; needed as usize];
            if EnumPrintersW(
                flags,
                PCWSTR::null(),
                4,
                Some(&mut buf),
                &mut needed,
                &mut returned,
            )
            .is_ok()
            {
                let count = (returned as usize).min(
                    buf.len() / std::mem::size_of::<PRINTER_INFO_4W>(),
                );
                let infos =
                    std::slice::from_raw_parts(buf.as_ptr() as *const PRINTER_INFO_4W, count);
                for info in infos {
                    if !info.pPrinterName.is_null() {
                        if let Ok(name) = info.pPrinterName.to_string() {
                            let trimmed = name.trim().to_string();
                            if !trimmed.is_empty() && !printers.contains(&trimmed) {
                                printers.push(trimmed);
                            }
                        }
                    }
                }
            }
        }

        if let Some(ref def) = default_printer {
            if !printers.contains(def) {
                printers.insert(0, def.clone());
            }
        }

        PrintersListResult {
            printers,
            default_printer,
        }
    }
}

#[tauri::command]
pub async fn printers_list() -> Result<PrintersListResult, String> {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(query_printers_win32)
            .await
            .map_err(|err| err.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(PrintersListResult {
            printers: Vec::new(),
            default_printer: None,
        })
    }
}
