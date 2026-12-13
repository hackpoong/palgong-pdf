//! 팔공 업무도구: 독립 팔공Finder(%LOCALAPPDATA%\\PalgongFinder)의 색인과 설정을 처음 한 번 복사해 온다.
//! 원본은 건드리지 않는다. 색인은 `VACUUM INTO`로 복사한다(다른 프로그램이 쓰는 중이어도 일관된 사본, 빈 자리도 줄어듦).
use std::path::{Path, PathBuf};

use crate::paths;

const MARKER: &str = ".migrated-from-standalone";

fn resolve_data_dir(base: &Path) -> PathBuf {
    let loc = base.join("location.json");
    if let Ok(raw) = std::fs::read_to_string(&loc) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(t) = v.get("dataDir").and_then(|d| d.as_str()) {
                let p = PathBuf::from(t.trim());
                if !t.trim().is_empty() && p.is_dir() {
                    return p;
                }
            }
        }
    }
    base.to_path_buf()
}

/// 새 기준 폴더(`new_base`)에 색인이 없고 아직 옮겨 온 적이 없으면 독립판 데이터를 복사한다.
/// 돌려주는 값: 복사했으면 true.
pub fn copy_standalone_once(new_base: &Path) -> Result<bool, String> {
    let marker = new_base.join(MARKER);
    if marker.exists() || new_base.join("index.db").exists() {
        return Ok(false);
    }
    let Some(old_base) = paths::standalone_base_dir() else {
        return Ok(false);
    };
    if paths::normalize_for_compare(&old_base) == paths::normalize_for_compare(new_base) {
        return Ok(false);
    }
    let old_dir = resolve_data_dir(&old_base);
    let old_db = old_dir.join("index.db");
    std::fs::create_dir_all(new_base).map_err(|e| format!("데이터 폴더를 만들지 못했습니다: {e}"))?;
    let mut copied = false;
    if old_db.is_file() {
        let tmp = new_base.join("index.db.copying");
        let _ = std::fs::remove_file(&tmp);
        let conn = rusqlite::Connection::open_with_flags(
            &old_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("예전 색인을 열지 못했습니다: {e}"))?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(30));
        conn.execute("VACUUM INTO ?1", [tmp.to_string_lossy().as_ref()])
            .map_err(|e| format!("예전 색인을 복사하지 못했습니다: {e}"))?;
        drop(conn);
        std::fs::rename(&tmp, new_base.join("index.db"))
            .map_err(|e| format!("복사한 색인을 옮기지 못했습니다: {e}"))?;
        copied = true;
    }
    for name in ["settings.json", "window.json"] {
        let src = old_dir.join(name);
        if src.is_file() {
            let _ = std::fs::copy(&src, new_base.join(name));
            copied = true;
        }
    }
    let _ = std::fs::write(&marker, old_dir.to_string_lossy().as_bytes());
    Ok(copied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_standalone_index_once_and_keeps_original() {
        let root = std::env::temp_dir().join(format!("pf-mig-{}", std::process::id()));
        let old = root.join("PalgongFinder");
        std::fs::create_dir_all(&old).unwrap();
        {
            let c = rusqlite::Connection::open(old.join("index.db")).unwrap();
            c.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (42);").unwrap();
        }
        std::fs::write(old.join("settings.json"), "{\"pinned\":[\"a\"]}").unwrap();
        std::env::set_var("LOCALAPPDATA", &root);
        let new_base = root.join("PalgongPDF").join("finder");
        assert!(copy_standalone_once(&new_base).unwrap());
        let c = rusqlite::Connection::open(new_base.join("index.db")).unwrap();
        let x: i64 = c.query_row("SELECT x FROM t", [], |r| r.get(0)).unwrap();
        assert_eq!(x, 42);
        assert!(new_base.join("settings.json").is_file());
        assert!(old.join("index.db").is_file(), "원본은 그대로");
        assert!(!copy_standalone_once(&new_base).unwrap(), "두 번째는 하지 않음");
        drop(c);
        let _ = std::fs::remove_dir_all(&root);
    }
}