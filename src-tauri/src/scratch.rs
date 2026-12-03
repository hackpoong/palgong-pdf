use crate::{state::is_test_mode, state::AppState};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub fn root(state: &AppState) -> PathBuf {
    if is_test_mode() {
        state.data_dir.join("temp")
    } else {
        std::env::temp_dir().join("PalgongPDF-temp")
    }
}

fn clean_old(dir: &Path) {
    if !std::fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir() && !meta.is_symlink()) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.is_symlink()
            || !meta
                .modified()
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age >= Duration::from_secs(24 * 60 * 60))
        {
            continue;
        }
        if meta.is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        } else if meta.is_file() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub fn cleanup(root: &Path) {
    if std::fs::symlink_metadata(root).is_ok_and(|meta| meta.is_dir() && !meta.is_symlink()) {
        for kind in ["hwp", "drag"] {
            clean_old(&root.join(kind));
        }
    }
    if !is_test_mode() {
        for legacy in ["onpdf-hwp", "PalgongPDF-images"] {
            clean_old(&std::env::temp_dir().join(legacy));
        }
    }
}
