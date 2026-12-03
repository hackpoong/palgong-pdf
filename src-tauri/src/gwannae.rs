use crate::state::AppState;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

fn docs_dir(state: &AppState) -> PathBuf {
    state.data_dir.join("gwannae").join("docs")
}

#[tauri::command]
pub async fn gwannae_docs_list(state: State<'_, Arc<AppState>>) -> Result<Vec<Value>, String> {
    let mut entries = match tokio::fs::read_dir(docs_dir(&state)).await {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    let mut records = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(|err| err.to_string())? {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(meta) = entry.metadata().await else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(&path).await else { continue };
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else { continue };
        records.push((meta.modified().ok(), path, record));
    }
    records.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(records.into_iter().map(|(_, _, record)| record).collect())
}

#[tauri::command]
pub async fn gwannae_docs_write(
    state: State<'_, Arc<AppState>>,
    record: Value,
) -> Result<(), String> {
    let mut keys = record.get("tripKeys").and_then(Value::as_array)
        .filter(|keys| !keys.is_empty())
        .and_then(|keys| keys.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
        .ok_or_else(|| "출장 건 키가 올바르지 않습니다.".to_string())?;
    keys.sort_unstable();
    keys.dedup();
    let key = serde_json::to_vec(&keys).map_err(|err| err.to_string())?;
    let id = format!("{:x}", Sha256::digest(key));
    let bytes = serde_json::to_vec(&record).map_err(|err| err.to_string())?;
    let dir = docs_dir(&state);
    tokio::fs::create_dir_all(&dir).await.map_err(|err| err.to_string())?;
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let result: std::io::Result<()> = async {
        tokio::fs::write(&tmp, bytes).await?;
        tokio::fs::rename(&tmp, dir.join(format!("{id}.json"))).await
    }.await;
    if let Err(err) = result {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err.to_string());
    }
    Ok(())
}
