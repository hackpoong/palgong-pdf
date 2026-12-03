//! Imports the legacy disk data before the application creates a WebView.

#[cfg(windows)]
mod windows_migration {
    use crate::state::is_test_mode;
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Write};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD, RRF_RT_REG_DWORD,
    };

    const PROFILE_ENTRIES: &[&str] = &["onpdf-state.json", "stamps", "recovery"];
    const BACKUP: &str = "migrated-from-ONpdf";
    const STAGING: &str = ".onpdf-migration-staging";
    const REPARSE_POINT: u32 = 0x400;

    fn flag_key() -> Option<Vec<u16>> {
        let key = if is_test_mode() {
            let key = std::env::var("ONPDF_MIGRATE_KEY").ok()?;
            if !key.starts_with(r"Software\PalgongPDF-Migration-Test\") || key.contains('\0') {
                return None;
            }
            key
        } else {
            r"Software\PalgongPDF\Migration".to_owned()
        };
        Some(key.encode_utf16().chain([0]).collect())
    }

    fn flag(key: &[u16], name: PCWSTR) -> u32 {
        let mut value = 0u32;
        let mut size = 4;
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER, PCWSTR(key.as_ptr()), name, RRF_RT_REG_DWORD, None,
                Some((&mut value as *mut u32).cast()), Some(&mut size),
            )
        };
        if result == ERROR_SUCCESS { value } else { 0 }
    }

    fn checked(result: windows::Win32::Foundation::WIN32_ERROR) -> io::Result<()> {
        if result == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(result.0 as i32))
        }
    }

    fn set_flag(key: &[u16], name: PCWSTR, value: u32) -> io::Result<()> {
        checked(unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER, PCWSTR(key.as_ptr()), name, REG_DWORD.0,
                Some((&value as *const u32).cast()), 4,
            )
        })
    }

    fn delete_flag(key: &[u16], name: PCWSTR) -> io::Result<()> {
        checked(unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, PCWSTR(key.as_ptr()), name) })
    }

    fn open_log(data_dir: &Path) -> io::Result<File> {
        OpenOptions::new().create(true).append(true).open(data_dir.join("resident.log"))
    }

    fn log(file: &mut File, message: &str) -> io::Result<()> {
        let seconds = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        file.write_all(format!("{seconds} migration {message}\n").as_bytes())
    }

    fn log_message(data_dir: &Path, message: &str) {
        if let Ok(mut file) = open_log(data_dir) {
            let _ = log(&mut file, message);
        }
    }

    fn entry(path: &Path) -> io::Result<Option<fs::Metadata>> {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_attributes() & REPARSE_POINT != 0 => {
                Err(io::Error::new(io::ErrorKind::InvalidData, format!("reparse point: {}", path.display())))
            }
            Ok(meta) => Ok(Some(meta)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn copy(source: &Path, dest: &Path) -> io::Result<()> {
        let Some(meta) = entry(source)? else { return Ok(()) };
        if meta.is_dir() {
            fs::create_dir(dest)?;
            for file in fs::read_dir(source)? {
                let file = file?;
                copy(&file.path(), &dest.join(file.file_name()))?;
            }
        } else {
            fs::copy(source, dest)?;
        }
        Ok(())
    }

    fn import(data_dir: &Path, old: &Path, roaming: Option<&Path>, log_file: &mut File) -> io::Result<()> {
        let backup = data_dir.join(BACKUP);
        let staging = data_dir.join(STAGING);
        if entry(&backup)?.is_none() {
            if entry(&staging)?.is_some() {
                fs::remove_dir_all(&staging)?;
            }
            fs::create_dir(&staging)?;
            for name in PROFILE_ENTRIES {
                let local = old.join(name);
                let selected = if entry(&local)?.is_some() {
                    local
                } else if let Some(roaming) = roaming {
                    roaming.join(name)
                } else {
                    continue;
                };
                copy(&selected, &staging.join(name))?;
            }
            fs::rename(&staging, &backup)?;
            log(log_file, "backup created")?;
        }

        for name in PROFILE_ENTRIES {
            let dest = data_dir.join(name);
            let source = backup.join(name);
            if entry(&dest)?.is_none() && entry(&source)?.is_some() {
                let temp = data_dir.join(format!(".onpdf-import-{name}"));
                if let Some(meta) = entry(&temp)? {
                    if meta.is_dir() { fs::remove_dir_all(&temp)? } else { fs::remove_file(&temp)? }
                }
                copy(&source, &temp)?;
                fs::rename(temp, dest)?;
            }
        }
        log(log_file, "user files imported")?;
        Ok(())
    }

    fn lock(data_dir: &Path) -> io::Result<File> {
        let path = data_dir.join(".onpdf-migration-lock");
        let options = || OpenOptions::new().write(true).create(true).truncate(false).share_mode(0).open(&path);
        for _ in 0..200 {
            match options() {
                Err(err) if err.raw_os_error() == Some(32) => std::thread::sleep(Duration::from_millis(50)),
                result => return result,
            }
        }
        options()
    }

    fn run(data_dir: &Path, old: &Path, roaming: Option<&Path>, key: &[u16]) -> io::Result<()> {
        fs::create_dir_all(data_dir)?;
        let _lock = lock(data_dir)?;
        let mut pending = flag(key, w!("Pending"));
        if pending == 0 {
            return Ok(());
        }
        let mut log_file = open_log(data_dir)?;
        log(&mut log_file, "started")?;
        if pending == 1 {
            let mut existing = false;
            for name in PROFILE_ENTRIES {
                existing |= entry(&data_dir.join(name))?.is_some();
            }
            if existing || entry(&data_dir.join(BACKUP))?.is_some() {
                log(&mut log_file, "skipped: destination already has user files")?;
                delete_flag(key, w!("Pending"))?;
                let _ = delete_flag(key, w!("LegacyTauri"));
                log(&mut log_file, "pending flag cleared")?;
                return Ok(());
            }

            set_flag(key, w!("Pending"), 3)?;
            pending = 3;
        }
        if let Some(meta) = entry(old)? {
            if !meta.is_dir() {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "legacy profile is not a directory"));
            }
            let old_abs = fs::canonicalize(old)?;
            let new_abs = fs::canonicalize(data_dir)?;
            if old_abs.starts_with(&new_abs) || new_abs.starts_with(&old_abs) {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "overlapping profile paths"));
            }
        }
        if pending == 3 {
            if let Some(roaming) = roaming {
                if entry(roaming)?.is_some() {
                    log(&mut log_file, "shared roaming profile retained")?;
                }
            }
            import(data_dir, old, roaming, &mut log_file)?;
            set_flag(key, w!("Pending"), 2)?;
        }

        if !matches!(pending, 2 | 3) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid migration phase"));
        }
        if entry(old)?.is_some() {
            fs::remove_dir_all(old)?;
            log(&mut log_file, "legacy local profile removed")?;
        } else {
            log(&mut log_file, "legacy local profile absent")?;
        }
        delete_flag(key, w!("Pending"))?;
        let _ = delete_flag(key, w!("LegacyTauri"));
        log(&mut log_file, "pending flag cleared")?;
        Ok(())
    }

    pub(super) fn import_pending(data_dir: &Path) {
        let Some(key) = flag_key() else { return };
        if flag(&key, w!("Pending")) == 0 {
            return;
        }
        let old = if is_test_mode() {
            std::env::var_os("ONPDF_MIGRATE_FROM").map(PathBuf::from)
        } else {
            std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("ONpdf"))
        };
        let Some(old) = old.filter(|p| p.is_absolute()) else { return };
        let roaming = if !is_test_mode() && flag(&key, w!("LegacyTauri")) == 1 {
            std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("온PDF"))
        } else {
            None
        };
        if let Err(error) = run(data_dir, &old, roaming.as_deref(), &key) {
            log_message(data_dir, &format!("retry pending: {error}"));
        }
    }

    pub(super) fn default_pdf(data_dir: &Path, shown: bool) -> bool {
        let Some(key) = flag_key() else { return false };
        if flag(&key, w!("WasDefaultPdf")) != 1 {
            return false;
        }
        if shown {
            match delete_flag(&key, w!("WasDefaultPdf")) {
                Ok(()) => log_message(data_dir, "default PDF banner shown; flag cleared"),
                Err(error) => log_message(data_dir, &format!("default PDF flag: {error}")),
            }
        }
        true
    }
}

pub fn import_pending(data_dir: &std::path::Path) {
    #[cfg(windows)]
    windows_migration::import_pending(data_dir);
    #[cfg(not(windows))]
    let _ = data_dir;
}

#[tauri::command]
pub fn migration_default_pdf(
    state: tauri::State<'_, std::sync::Arc<crate::state::AppState>>,
    shown: bool,
) -> bool {
    #[cfg(windows)]
    return windows_migration::default_pdf(&state.data_dir, shown);
    #[cfg(not(windows))]
    {
        let _ = (state, shown);
        false
    }
}
