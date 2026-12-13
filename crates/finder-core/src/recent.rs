use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use crate::db::{set_background_thread_mode, DbWriter};
use crate::paths;

const SYNC_INTERVAL: Duration = Duration::from_secs(30 * 60);

fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn read_recent_links_entries() -> Vec<(String, i64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink, SLGP_RAWPATH};

    let Some(dir) = paths::recent_lnk_dir() else {
        return Vec::new();
    };
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    let hr_init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _com = ComGuard(hr_init.is_ok());

    let Ok(link): Result<IShellLinkW, _> =
        (unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) })
    else {
        return Vec::new();
    };
    let Ok(persist) = link.cast::<IPersistFile>() else {
        return Vec::new();
    };

    let mut latest: HashMap<String, i64> = HashMap::new();
    let mut target_buf = [0u16; 1024];

    for entry in rd.flatten() {
        let path = entry.path();
        let is_lnk = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lnk"))
            .unwrap_or(false);
        if !is_lnk {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let lnk_mtime = mtime_millis(&meta);
        if lnk_mtime <= 0 {
            continue;
        }

        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        if unsafe { persist.Load(PCWSTR(wide.as_ptr()), STGM_READ) }.is_err() {
            continue;
        }

        target_buf.fill(0);
        if unsafe { link.GetPath(&mut target_buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32) }
            .is_err()
        {
            continue;
        }
        let nul_pos = target_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(target_buf.len());
        if nul_pos == 0 {
            continue;
        }
        let target_raw = String::from_utf16_lossy(&target_buf[..nul_pos]);
        if target_raw.starts_with(r"\\") {
            continue;
        }
        let target_path = Path::new(&target_raw);
        let Some(name) = target_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if paths::is_target_file(name).is_none() {
            continue;
        }

        let key = paths::normalize_for_compare(target_path);
        latest
            .entry(key)
            .and_modify(|cur| {
                if lnk_mtime > *cur {
                    *cur = lnk_mtime;
                }
            })
            .or_insert(lnk_mtime);
    }

    latest.into_iter().collect()
}

#[cfg(not(windows))]
fn read_recent_links_entries() -> Vec<(String, i64)> {
    Vec::new()
}

/// %APPDATA%\Microsoft\Windows\Recent\*.lnk를 읽어 opened 표와 files.opened_at을 갱신한다
pub fn sync_recent_links(db_writer: &DbWriter) -> usize {
    set_background_thread_mode(true);
    let entries = read_recent_links_entries();
    let count = entries.len();
    if !entries.is_empty() {
        let _ = db_writer.upsert_opened_batch(entries);
    }
    set_background_thread_mode(false);
    count
}

/// 시작 시와 30분마다 최근 열람(.lnk) 동기화 스레드를 실행한다
pub fn start_recent_sync(db_writer: DbWriter) {
    std::thread::Builder::new()
        .name("recent-lnk-sync".to_string())
        .spawn(move || loop {
            let _ = sync_recent_links(&db_writer);
            std::thread::sleep(SYNC_INTERVAL);
        })
        .ok();
}
