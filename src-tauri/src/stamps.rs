use crate::state::AppState;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::State;
use uuid::Uuid;

const PNG_SIG: &[u8; 8] = &[137, 80, 78, 71, 13, 10, 26, 10];
const BUILTINS: [&str; 7] = [
    "builtin-daegu-logo",
    "builtin-daegu-logo-text",
    "builtin-daegu-slogan-symbol",
    "builtin-daegu-slogan-text",
    "builtin-original-copy",
    "builtin-confidential",
    "builtin-approval",
];

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StampEntry {
    pub id: String,
    pub name: String,
    pub w: u32,
    pub h: u32,
    pub created: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_settings: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_wmm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveMeta {
    id: Option<String>,
    name: Value,
    text_settings: Option<Value>,
}

fn is_builtin(id: Option<&str>) -> bool {
    matches!(id, Some(s) if BUILTINS.contains(&s))
}

fn is_valid_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9' | b'-'))
}

fn is_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn approval_settings(obj: &Map<String, Value>) -> Result<Value, String> {
    let valid_name = |v: &Value| -> Option<String> {
        let s = v.as_str()?;
        if s.encode_utf16().count() <= 20 && !s.contains(['\r', '\n']) {
            Some(s.to_string())
        } else {
            None
        }
    };

    let titles_arr = obj
        .get("titles")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?;
    if titles_arr.is_empty() || titles_arr.len() > 8 {
        return Err("결재란 설정이 올바르지 않습니다.".to_string());
    }
    let mut titles = Vec::with_capacity(titles_arr.len());
    for t in titles_arr {
        titles.push(valid_name(t).ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?);
    }

    let coop = obj
        .get("coop")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?;
    let coop_label = match obj.get("coopLabel") {
        None | Some(Value::Null) => "협조".to_string(),
        Some(v) => valid_name(v).ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?,
    };
    let font = obj
        .get("font")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?;
    let color = obj
        .get("color")
        .and_then(|v| v.as_str())
        .filter(|s| is_hex_color(s))
        .ok_or_else(|| "결재란 설정이 올바르지 않습니다.".to_string())?;
    let white_bg = obj
        .get("whiteBg")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut out = Map::new();
    out.insert("kind".to_string(), json!("approval"));
    out.insert("titles".to_string(), json!(titles));
    out.insert("coop".to_string(), json!(coop));
    out.insert("coopLabel".to_string(), json!(coop_label));
    out.insert("font".to_string(), json!(font));
    out.insert("color".to_string(), json!(color));
    if white_bg {
        out.insert("whiteBg".to_string(), json!(true));
    }
    Ok(Value::Object(out))
}

fn stamp_settings(value: &Value) -> Result<Value, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    if obj.get("kind").and_then(|v| v.as_str()) == Some("approval") {
        return approval_settings(obj);
    }

    let text = obj
        .get("text")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty() && !s.contains(['\r', '\n']))
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    let shape = obj
        .get("shape")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "rect" | "boxes"))
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    let boxes = obj
        .get("boxes")
        .and_then(|v| v.as_i64())
        .filter(|&n| (1..=3).contains(&n))
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    let font = obj
        .get("font")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    let color = obj
        .get("color")
        .and_then(|v| v.as_str())
        .filter(|s| is_hex_color(s))
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;
    let justify = obj
        .get("justify")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "글자 도장 설정이 올바르지 않습니다.".to_string())?;

    let spacing = match obj.get("spacing").and_then(|v| v.as_f64()) {
        Some(n) if n.is_finite() => n.clamp(-30.0, 160.0),
        _ => 0.0,
    };
    let white_bg = obj
        .get("whiteBg")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut out = Map::new();
    out.insert("text".to_string(), json!(text));
    out.insert("shape".to_string(), json!(shape));
    out.insert("boxes".to_string(), json!(boxes));
    out.insert("font".to_string(), json!(font));
    out.insert("color".to_string(), json!(color));
    out.insert("justify".to_string(), json!(justify));
    if spacing != 0.0 {
        out.insert("spacing".to_string(), json!(spacing));
    }
    if white_bg {
        out.insert("whiteBg".to_string(), json!(true));
    }
    Ok(Value::Object(out))
}

fn name_of(val: &Value) -> Result<String, String> {
    let clean = val.as_str().map(|s| s.trim()).unwrap_or("");
    if clean.is_empty() {
        Err("이름을 입력하세요.".to_string())
    } else {
        Ok(clean.to_string())
    }
}

fn png_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.len() < 8 || &bytes[..8] != PNG_SIG {
        return Err("PNG 그림을 읽을 수 없습니다.".to_string());
    }
    let decoder = png::Decoder::new(Cursor::new(bytes));
    let mut reader = decoder
        .read_info()
        .map_err(|_| "PNG 그림을 읽을 수 없습니다.".to_string())?;
    let buf_len = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG 그림을 읽을 수 없습니다.".to_string())?;
    let mut buf = vec![0u8; buf_len];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|_| "PNG 그림을 읽을 수 없습니다.".to_string())?;
    if info.width == 0 || info.height == 0 {
        return Err("PNG 그림을 읽을 수 없습니다.".to_string());
    }
    Ok((info.width, info.height))
}

fn stamps_dir(state: &AppState) -> PathBuf {
    state.data_dir.join("stamps")
}

fn index_path(dir: &Path) -> PathBuf {
    dir.join("stamps.json")
}

fn seeded_path(dir: &Path) -> PathBuf {
    dir.join("builtins-seeded.json")
}

fn file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !is_builtin(Some(id)) && !is_valid_id(id) {
        return Err("잘못된 도장입니다.".to_string());
    }
    Ok(dir.join(format!("{id}.png")))
}

async fn read_list(index: &Path) -> Result<Vec<StampEntry>, String> {
    match tokio::fs::read_to_string(index).await {
        Ok(text) => serde_json::from_str::<Vec<StampEntry>>(&text)
            .map_err(|_| "도장 목록을 읽을 수 없습니다.".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("도장 파일을 처리하지 못했습니다.".to_string()),
    }
}

async fn read_seeded(path: &Path) -> Result<Vec<String>, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(text) => serde_json::from_str::<Vec<String>>(&text)
            .map_err(|_| "기본 도장 기록을 읽을 수 없습니다.".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("도장 파일을 처리하지 못했습니다.".to_string()),
    }
}

async fn write_atomic(file: &Path, bytes: &[u8]) -> Result<(), String> {
    // 임시 파일 이름을 겹치지 않게 하고, 백신·색인 프로그램이 잠깐 잡고 있어도 몇 번 다시 바꿔 본다
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let temp = PathBuf::from(format!("{}.{}-{n}.tmp", file.display(), std::process::id()));
    let res: std::io::Result<()> = async {
        tokio::fs::write(&temp, bytes).await?;
        let mut tries = 0;
        loop {
            match tokio::fs::rename(&temp, file).await {
                Ok(()) => return Ok(()),
                Err(e) if tries < 5 => {
                    let _ = e;
                    tries += 1;
                    tokio::time::sleep(std::time::Duration::from_millis(60 * tries)).await;
                }
                Err(e) => return Err(e),
            }
        }
    }
    .await;
    let _ = tokio::fs::remove_file(&temp).await;
    res.map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())
}

// 그림 파일이 없어진 도장은 목록에서 뺀다. 기본 도장이면 「이미 넣음」 표시도 지워 다음에 다시 만들어지게 한다.
async fn drop_missing(dir: &Path, list: &mut Vec<StampEntry>, seeded: &mut Vec<String>) -> Result<(), String> {
    let mut gone = Vec::new();
    for stamp in list.iter() {
        let Ok(file) = file_of(dir, &stamp.id) else { continue };
        if tokio::fs::metadata(&file).await.is_err() {
            gone.push(stamp.id.clone());
        }
    }
    if gone.is_empty() {
        return Ok(());
    }
    list.retain(|s| !gone.contains(&s.id));
    write_list(&index_path(dir), list).await?;
    let before = seeded.len();
    seeded.retain(|id| !gone.contains(id));
    if seeded.len() != before {
        write_seeded(&seeded_path(dir), seeded).await?;
    }
    Ok(())
}

async fn write_list(index: &Path, list: &[StampEntry]) -> Result<(), String> {
    let text = serde_json::to_string_pretty(list)
        .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
    write_atomic(index, text.as_bytes()).await
}

async fn write_seeded(path: &Path, seeded: &[String]) -> Result<(), String> {
    let text = serde_json::to_string_pretty(seeded)
        .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
    write_atomic(path, text.as_bytes()).await
}

// 예전 목록(builtin/hidden)을 보통 도장으로 정리하고, 이미 제공된 기본 도장 id를 기록한다.
async fn migrate_legacy(
    dir: &Path,
    list: &mut Vec<StampEntry>,
    seeded: &mut Vec<String>,
) -> Result<(), String> {
    let mut list_changed = false;
    let mut seeded_changed = false;
    let mut remove_ids = Vec::new();
    for stamp in list.iter_mut() {
        if is_builtin(Some(&stamp.id)) && !seeded.contains(&stamp.id) {
            seeded.push(stamp.id.clone());
            seeded_changed = true;
        }
        if stamp.hidden == Some(true) {
            remove_ids.push(stamp.id.clone());
            list_changed = true;
        } else if stamp.builtin.is_some() {
            stamp.builtin = None;
            list_changed = true;
        }
    }
    if !remove_ids.is_empty() {
        list.retain(|s| !remove_ids.contains(&s.id));
    }
    if list_changed {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
        write_list(&index_path(dir), list).await?;
        for id in remove_ids {
            if let Ok(file) = file_of(dir, &id) {
                let _ = tokio::fs::remove_file(&file).await;
            }
        }
    }
    if seeded_changed {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
        write_seeded(&seeded_path(dir), seeded).await?;
    }
    Ok(())
}

fn find_entry_index(list: &[StampEntry], id: &str) -> Result<usize, String> {
    list.iter()
        .position(|s| s.id == id)
        .ok_or_else(|| "도장을 찾을 수 없습니다.".to_string())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sort_list(mut list: Vec<StampEntry>) -> Vec<StampEntry> {
    let order = |id: &str| {
        BUILTINS
            .iter()
            .position(|&b| b == id)
            .unwrap_or(BUILTINS.len())
    };
    list.sort_by_key(|s| {
        let rank = order(&s.id);
        (rank, if rank < BUILTINS.len() { 0 } else { s.created })
    });
    list
}

#[tauri::command]
pub async fn stamps_list(state: State<'_, Arc<AppState>>) -> Result<Vec<StampEntry>, String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let mut list = read_list(&index_path(&dir)).await?;
    let mut seeded = read_seeded(&seeded_path(&dir)).await?;
    migrate_legacy(&dir, &mut list, &mut seeded).await?;
    drop_missing(&dir, &mut list, &mut seeded).await?;
    Ok(sort_list(list))
}

#[tauri::command]
pub async fn stamps_seeded(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let mut list = read_list(&index_path(&dir)).await?;
    let mut seeded = read_seeded(&seeded_path(&dir)).await?;
    migrate_legacy(&dir, &mut list, &mut seeded).await?;
    drop_missing(&dir, &mut list, &mut seeded).await?;
    Ok(seeded)
}

#[tauri::command]
pub async fn stamps_read(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<Response, String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let list = read_list(&index_path(&dir)).await?;
    let idx = find_entry_index(&list, &id)?;
    let file = file_of(&dir, &list[idx].id)?;
    let bytes = tokio::fs::read(&file)
        .await
        .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
    Ok(Response::new(bytes))
}

async fn save_inner(
    state: &AppState,
    request: Request<'_>,
    builtin: bool,
) -> Result<StampEntry, String> {
    let raw_meta = request
        .headers()
        .get("x-meta")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "도장 정보가 없습니다.".to_string())?;
    let meta_json = percent_decode_str(raw_meta)
        .decode_utf8()
        .map_err(|_| "도장 정보가 올바르지 않습니다.".to_string())?;
    let meta: SaveMeta =
        serde_json::from_str(&meta_json).map_err(|_| "도장 정보가 올바르지 않습니다.".to_string())?;

    let png_bytes = match request.body() {
        InvokeBody::Raw(b) => b.as_slice(),
        InvokeBody::Json(_) => return Err("PNG 그림을 읽을 수 없습니다.".to_string()),
    };

    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(state);
    let idx_path = index_path(&dir);
    let seed_path = seeded_path(&dir);
    let mut list = read_list(&idx_path).await?;
    let mut seeded = read_seeded(&seed_path).await?;
    migrate_legacy(&dir, &mut list, &mut seeded).await?;

    let prev_idx = match meta.id.as_deref() {
        None => None,
        Some(id) if builtin => {
            if !is_builtin(Some(id)) {
                return Err("기본 도장 정보가 올바르지 않습니다.".to_string());
            }
            list.iter().position(|s| s.id == id)
        }
        Some(id) => Some(find_entry_index(&list, id)?),
    };
    if builtin {
        if let Some(i) = prev_idx {
            return Ok(list[i].clone());
        }
        if let Some(id) = meta.id.as_deref() {
            if seeded.iter().any(|s| s == id) {
                return Err("이미 기본 제공된 도장입니다.".to_string());
            }
        }
    }

    let name = name_of(&meta.name)?;
    let (w, h) = png_dimensions(png_bytes)?;
    let prev = prev_idx.map(|i| list[i].clone());

    let stamp_id = meta.id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let file = file_of(&dir, &stamp_id)?;

    let text_settings = match meta.text_settings {
        Some(v) if !v.is_null() => Some(stamp_settings(&v)?),
        _ => prev.as_ref().and_then(|p| p.text_settings.clone()),
    };

    let stamp = StampEntry {
        id: stamp_id.clone(),
        name,
        w,
        h,
        created: prev.as_ref().map(|p| p.created).unwrap_or_else(now_ms),
        builtin: None,
        hidden: None,
        text_settings,
        last_wmm: match (prev.as_ref(), builtin, stamp_id.as_str()) {
            (Some(entry), _, _) => entry.last_wmm,
            (None, true, "builtin-daegu-logo") => Some(30.0),
            (None, true, "builtin-daegu-logo-text" | "builtin-daegu-slogan-symbol" | "builtin-daegu-slogan-text") => Some(60.0),
            _ => None,
        },
        last_used: prev.as_ref().and_then(|entry| entry.last_used),
    };

    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|_| "도장 파일을 처리하지 못했습니다.".to_string())?;
    let old_bytes = if prev_idx.is_some() {
        match tokio::fs::read(&file).await {
            Ok(b) => Some(b),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("도장 파일을 처리하지 못했습니다.".to_string()),
        }
    } else {
        None
    };

    write_atomic(&file, png_bytes).await?;
    if let Some(i) = prev_idx {
        list[i] = stamp.clone();
    } else {
        list.push(stamp.clone());
    }

    if let Err(err) = write_list(&idx_path, &list).await {
        if let Some(old) = old_bytes {
            let _ = write_atomic(&file, &old).await;
        } else {
            let _ = tokio::fs::remove_file(&file).await;
        }
        return Err(err);
    }

    if builtin && !seeded.contains(&stamp_id) {
        seeded.push(stamp_id);
        let _ = write_seeded(&seed_path, &seeded).await;
    }

    Ok(stamp)
}

#[tauri::command]
pub async fn stamps_save(
    state: State<'_, Arc<AppState>>,
    request: Request<'_>,
) -> Result<StampEntry, String> {
    save_inner(&state, request, false).await
}

#[tauri::command]
pub async fn stamps_init_builtin(
    state: State<'_, Arc<AppState>>,
    request: Request<'_>,
) -> Result<StampEntry, String> {
    save_inner(&state, request, true).await
}

#[tauri::command]
pub async fn stamps_rename(
    state: State<'_, Arc<AppState>>,
    id: String,
    name: Value,
) -> Result<StampEntry, String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let idx_path = index_path(&dir);
    let mut list = read_list(&idx_path).await?;
    let idx = find_entry_index(&list, &id)?;
    list[idx].name = name_of(&name)?;
    let updated = list[idx].clone();
    write_list(&idx_path, &list).await?;
    Ok(updated)
}

#[tauri::command]
pub async fn stamps_remove(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let idx_path = index_path(&dir);
    let list = read_list(&idx_path).await?;
    let _ = find_entry_index(&list, &id)?;
    let next: Vec<StampEntry> = list.iter().filter(|s| s.id != id).cloned().collect();
    write_list(&idx_path, &next).await?;
    let file = file_of(&dir, &id)?;
    if let Err(_) = tokio::fs::remove_file(&file).await {
        // NotFound가 아닌 경우에만 목록 복구
        if tokio::fs::metadata(&file).await.is_ok() {
            let _ = write_list(&idx_path, &list).await;
            return Err("도장 파일을 처리하지 못했습니다.".to_string());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn stamps_set_last_size(
    state: State<'_, Arc<AppState>>,
    id: String,
    wmm: Option<f64>,
) -> Result<(), String> {
    let _guard = state.stamps_lock.lock().await;
    let dir = stamps_dir(&state);
    let idx_path = index_path(&dir);
    let mut list = read_list(&idx_path).await?;
    let idx = find_entry_index(&list, &id)?;
    if let Some(wmm) = wmm {
        if !wmm.is_finite() || wmm <= 0.0 {
            return Err("도장 크기가 올바르지 않습니다.".to_string());
        }
        list[idx].last_wmm = Some(wmm);
    }
    let previous = list.iter().filter_map(|entry| entry.last_used).max();
    list[idx].last_used = Some(previous.map_or_else(now_ms, |last| now_ms().max(last.saturating_add(1))));
    write_list(&idx_path, &list).await
}
