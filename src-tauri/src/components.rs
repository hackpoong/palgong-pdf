//! 팔공 업무도구: 팔공PDF / 팔공Finder 설정 창에서 구성 요소를 실시간으로 바꾸고 바로 반영한다.
use std::sync::Arc;

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::{flush_state, AppState};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentsState {
    pub pdf_enabled: bool,
    pub automation: bool,
    pub finder_enabled: bool,
    pub is_default_pdf: bool,
    pub can_set_default: bool,
    pub fast_index: String,
    pub is_dev: bool,
}

fn validate_components(pdf: bool, finder: bool) -> Result<(), String> {
    if !pdf && !finder {
        return Err("팔공PDF와 팔공Finder를 모두 끌 수는 없습니다.".to_string());
    }
    Ok(())
}

fn read_components_from_state(state: &AppState) -> (bool, bool, bool) {
    let store = state.data.lock().unwrap();
    let s = &store.state["settings"];
    let pdf = s["pdfEnabled"].as_bool().unwrap_or(true);
    let auto = s["automation"].as_bool().unwrap_or(true);
    let finder = s["finderEnabled"].as_bool().unwrap_or(true);
    (pdf, auto, finder)
}

fn current_fast_index_str(app: &AppHandle) -> String {
    if app.try_state::<crate::finder::commands::AppState>().is_some() {
        finder_core::indexer::fastscan::current_state()
            .as_str()
            .to_string()
    } else {
        finder_core::indexer::fastscan::probe_service()
            .as_str()
            .to_string()
    }
}

async fn build_components_state(app: &AppHandle, state: &AppState) -> ComponentsState {
    let (pdf_enabled, automation, finder_enabled) = read_components_from_state(state);
    let kind = crate::register::kind();
    let is_dev = kind == "dev";
    let can_set_default = !is_dev
        || std::env::var("ONPDF_REG_DRYRUN")
            .ok()
            .is_some_and(|v| !v.trim().is_empty());
    let is_default_pdf = if is_dev {
        false
    } else {
        tauri::async_runtime::spawn_blocking(crate::register::is_default)
            .await
            .unwrap_or(false)
    };
    let app_c = app.clone();
    let fast_index = tauri::async_runtime::spawn_blocking(move || current_fast_index_str(&app_c))
        .await
        .unwrap_or_else(|_| "off".to_string());

    ComponentsState {
        pdf_enabled,
        automation,
        finder_enabled,
        is_default_pdf,
        can_set_default,
        fast_index,
        is_dev,
    }
}

#[cfg(windows)]
mod win_comp {
    use std::path::{Path, PathBuf};
    use windows::core::{w, Interface, PCWSTR};
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE, REG_DWORD,
    };
    use windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID;
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use windows::Win32::UI::Shell::{
        FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_PublicDesktop,
        IShellLinkW, SHChangeNotify, SHGetKnownFolderPath, ShellLink, KF_FLAG_DEFAULT,
        SHCNE_ASSOCCHANGED, SHCNF_IDLIST,
    };

    const UNINST_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\팔공PDF";

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn known_folder(id: &windows::core::GUID) -> Option<PathBuf> {
        unsafe {
            let pwstr = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
            let s = pwstr.to_string().ok();
            CoTaskMemFree(Some(pwstr.0 as _));
            s.map(PathBuf::from)
        }
    }

    fn find_uninstall_root(exe: &Path) -> (HKEY, bool) {
        let key_w = to_wide(UNINST_SUBKEY);
        let mut hkey = HKEY::default();
        let in_progfiles = exe
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("program files");
        if in_progfiles
            && unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(key_w.as_ptr()), Some(0), KEY_READ, &mut hkey) }
                .is_ok()
        {
            let _ = unsafe { RegCloseKey(hkey) };
            return (HKEY_LOCAL_MACHINE, true);
        }
        (HKEY_CURRENT_USER, false)
    }

    pub fn update_uninstall_registry(exe: &Path, pdf: bool, auto: bool, finder: bool) -> bool {
        let (root, is_machine) = find_uninstall_root(exe);
        let key_w = to_wide(UNINST_SUBKEY);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(root, PCWSTR(key_w.as_ptr()), Some(0), KEY_READ | KEY_WRITE, &mut hkey)
        };
        if status.is_ok() {
            for (name, val) in [
                ("CompPdf", u32::from(pdf)),
                ("CompAuto", u32::from(auto)),
                ("CompFinder", u32::from(finder)),
            ] {
                let name_w = to_wide(name);
                let bytes = val.to_le_bytes();
                let _ = unsafe {
                    RegSetValueExW(hkey, PCWSTR(name_w.as_ptr()), Some(0), REG_DWORD, Some(&bytes))
                };
            }
            let desktop_w = to_wide("CompDesktop");
            let mut buf = [0u8; 4];
            let mut len = 4u32;
            let desktop_on = if unsafe {
                RegQueryValueExW(
                    hkey,
                    PCWSTR(desktop_w.as_ptr()),
                    None,
                    None,
                    Some(buf.as_mut_ptr()),
                    Some(&mut len),
                )
            }
            .is_ok()
                && len == 4
            {
                u32::from_le_bytes(buf) != 0
            } else {
                true
            };
            let _ = unsafe { RegCloseKey(hkey) };
            let _ = is_machine;
            desktop_on
        } else {
            true
        }
    }

    fn create_shortcut(
        lnk_path: &Path,
        target: &Path,
        args: &str,
        icon: &Path,
        aumid: &str,
    ) -> bool {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let res = (|| -> windows::core::Result<()> {
                let sl: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                let target_w = to_wide(&target.to_string_lossy());
                let args_w = to_wide(args);
                let dir_w = to_wide(&target.parent().unwrap_or_else(|| Path::new("")).to_string_lossy());
                let icon_w = to_wide(&icon.to_string_lossy());
                sl.SetPath(PCWSTR(target_w.as_ptr()))?;
                if !args.is_empty() {
                    sl.SetArguments(PCWSTR(args_w.as_ptr()))?;
                }
                sl.SetWorkingDirectory(PCWSTR(dir_w.as_ptr()))?;
                sl.SetIconLocation(PCWSTR(icon_w.as_ptr()), 0)?;
                if let Ok(ps) = sl.cast::<IPropertyStore>() {
                    let pv = PROPVARIANT::from(aumid);
                    let _ = ps.SetValue(&PKEY_AppUserModel_ID, &pv);
                    let _ = ps.Commit();
                }
                let pf: IPersistFile = sl.cast()?;
                if let Some(parent) = lnk_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let lnk_w = to_wide(&lnk_path.to_string_lossy());
                pf.Save(PCWSTR(lnk_w.as_ptr()), true)?;
                Ok(())
            })();
            if hr.is_ok() {
                CoUninitialize();
            }
            res.is_ok()
        }
    }

    pub fn sync_shortcuts_and_reg(exe: &Path, pdf: bool, auto: bool, finder: bool) {
        let desktop_on = update_uninstall_registry(exe, pdf, auto, finder);
        let (_, is_machine) = find_uninstall_root(exe);
        let sm_dir = if is_machine {
            known_folder(&FOLDERID_CommonPrograms)
        } else {
            known_folder(&FOLDERID_Programs)
        };
        let dt_dir = if is_machine {
            known_folder(&FOLDERID_PublicDesktop)
        } else {
            known_folder(&FOLDERID_Desktop)
        };

        if let Some(sm) = sm_dir {
            let pdf_lnk = sm.join("팔공PDF.lnk");
            if pdf {
                let _ = create_shortcut(&pdf_lnk, exe, "", exe, "kr.palgongpdf.app");
            } else {
                let _ = std::fs::remove_file(&pdf_lnk);
            }
            let finder_lnk = sm.join("팔공Finder.lnk");
            if finder {
                let finder_ico = exe.with_file_name("finder.ico");
                let icon_src = if finder_ico.is_file() { finder_ico } else { exe.to_path_buf() };
                let _ = create_shortcut(&finder_lnk, exe, "--app finder", &icon_src, crate::finder::AUMID);
            } else {
                let _ = std::fs::remove_file(&finder_lnk);
            }
        }

        if let Some(dt) = dt_dir {
            let pdf_lnk = dt.join("팔공PDF.lnk");
            if pdf && desktop_on {
                let _ = create_shortcut(&pdf_lnk, exe, "", exe, "kr.palgongpdf.app");
            } else {
                let _ = std::fs::remove_file(&pdf_lnk);
            }
            let finder_lnk = dt.join("팔공Finder.lnk");
            if finder && desktop_on {
                let finder_ico = exe.with_file_name("finder.ico");
                let icon_src = if finder_ico.is_file() { finder_ico } else { exe.to_path_buf() };
                let _ = create_shortcut(&finder_lnk, exe, "--app finder", &icon_src, crate::finder::AUMID);
            } else {
                let _ = std::fs::remove_file(&finder_lnk);
            }
        }

        let exe_str = exe.to_string_lossy().into_owned();
        if pdf {
            let _ = crate::register::register(&exe_str);
        } else {
            let _ = crate::register::unregister();
        }
        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
        }
        let _ = w!("unused");
    }
}

#[cfg(not(windows))]
mod win_comp {
    use std::path::Path;
    pub fn sync_shortcuts_and_reg(_exe: &Path, _pdf: bool, _auto: bool, _finder: bool) {}
}

#[tauri::command]
pub async fn suite_get_components(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<ComponentsState, String> {
    Ok(build_components_state(&app, &state).await)
}

#[tauri::command]
pub async fn suite_apply_component(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    key: String,
    value: bool,
) -> Result<ComponentsState, String> {
    let (prev_pdf, _prev_auto, prev_finder) = read_components_from_state(&state);
    if key == "defaultPdf" {
        if value {
            let exe = std::env::current_exe()
                .map(|p| p.to_string_lossy().into_owned())
                .map_err(|e| e.to_string())?;
            tauri::async_runtime::spawn_blocking(move || {
                crate::register::register(&exe);
                crate::register::open_defaults_page();
            })
            .await
            .map_err(|e| e.to_string())?;
        }
        return Ok(build_components_state(&app, &state).await);
    }

    let (pdf, auto, finder) = {
        let mut store = state.data.lock().unwrap();
        let mut pdf = store.state["settings"]["pdfEnabled"].as_bool().unwrap_or(true);
        let mut auto = store.state["settings"]["automation"].as_bool().unwrap_or(true);
        let mut finder = store.state["settings"]["finderEnabled"].as_bool().unwrap_or(true);

        match key.as_str() {
            "pdf" => pdf = value,
            "automation" => auto = value,
            "finder" => finder = value,
            _ => return Err("알 수 없는 구성 요소입니다.".to_string()),
        }
        validate_components(pdf, finder)?;
        store.state["settings"]["pdfEnabled"] = json!(pdf);
        store.state["settings"]["automation"] = json!(auto);
        store.state["settings"]["finderEnabled"] = json!(finder);
        store.dirty = true;
        (pdf, auto, finder)
    };
    flush_state(&state);

    if finder != prev_finder {
        if finder {
            crate::finder::enable_runtime(&app, &state.data_dir);
        } else {
            crate::finder::disable_runtime(&app);
        }
    }

    if !crate::state::is_test_mode() && crate::register::kind() == "installed" {
        if let Ok(exe) = std::env::current_exe() {
            tauri::async_runtime::spawn_blocking(move || {
                win_comp::sync_shortcuts_and_reg(&exe, pdf, auto, finder);
            })
            .await
            .map_err(|e| e.to_string())?;
        }
    } else if pdf != prev_pdf && std::env::var_os("ONPDF_REG_DRYRUN").is_some() {
        if let Ok(exe) = std::env::current_exe() {
            let exe_s = exe.to_string_lossy().into_owned();
            if pdf {
                let _ = crate::register::register(&exe_s);
            } else {
                let _ = crate::register::unregister();
            }
        }
    }

    crate::boot::refresh_tray(&app);

    let next_state = build_components_state(&app, &state).await;
    let _ = app.emit("suite:components-changed", next_state.clone());
    if !pdf {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.destroy();
        }
    }
    Ok(next_state)
}

#[tauri::command]
pub async fn suite_enable_fast_index(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<ComponentsState, String> {
    let exe = std::env::current_exe().map_err(|e| format!("실행 파일 확인 실패: {e}"))?;
    let svc_exe = exe.with_file_name("PalgongIndexSvc.exe");
    if !svc_exe.is_file() {
        return Err("빠른 색인 서비스 파일(PalgongIndexSvc.exe)을 찾을 수 없습니다.".to_string());
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let _ = crate::finder::commands::runas_install_index_svc(&svc_exe);
    })
    .await;

    let fast_st = tauri::async_runtime::spawn_blocking(finder_core::indexer::fastscan::probe_service)
        .await
        .unwrap_or(finder_core::indexer::fastscan::FastIndexState::Off);
    if fast_st == finder_core::indexer::fastscan::FastIndexState::On {
        if let Some(fst) = app.try_state::<crate::finder::commands::AppState>() {
            let cfg_snap = fst.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if fst.status.snapshot().stage == "done" {
                fst.runtime.stop_scan();
                fst.runtime.start_scan_only(&cfg_snap, 0);
            }
        }
    }
    let next_state = build_components_state(&app, &state).await;
    let _ = app.emit("suite:components-changed", next_state.clone());
    Ok(next_state)
}

#[tauri::command]
pub async fn suite_retry_fast_index(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<ComponentsState, String> {
    let fast_st = tauri::async_runtime::spawn_blocking(finder_core::indexer::fastscan::probe_service)
        .await
        .unwrap_or(finder_core::indexer::fastscan::FastIndexState::Off);
    if fast_st == finder_core::indexer::fastscan::FastIndexState::On {
        if let Some(fst) = app.try_state::<crate::finder::commands::AppState>() {
            let cfg_snap = fst.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if fst.status.snapshot().stage == "done" {
                fst.runtime.stop_scan();
                fst.runtime.start_scan_only(&cfg_snap, 0);
            }
        }
    }
    let next_state = build_components_state(&app, &state).await;
    let _ = app.emit("suite:components-changed", next_state.clone());
    Ok(next_state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cannot_disable_both_pdf_and_finder() {
        assert!(validate_components(true, true).is_ok());
        assert!(validate_components(true, false).is_ok());
        assert!(validate_components(false, true).is_ok());
        assert!(validate_components(false, false).is_err());
    }
}
