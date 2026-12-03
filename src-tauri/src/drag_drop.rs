use crate::{scratch, state::AppState};
use percent_encoding::percent_decode_str;
use std::path::Path;
use std::sync::Arc;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

#[tauri::command]
pub async fn drag_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: Request<'_>,
) -> Result<(), String> {
    const ERROR: &str = "이미지를 끌어내지 못했습니다.";
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .ok_or(ERROR)?;
    let name = percent_decode_str(name).decode_utf8().map_err(|_| ERROR)?;
    let path = Path::new(name.as_ref());
    if path.file_name().and_then(|s| s.to_str()) != Some(name.as_ref())
        || !matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("png" | "jpg")
        )
        || name.contains([':', '/', '\\'])
    {
        return Err(ERROR.into());
    }
    let thumbnail_len = request
        .headers()
        .get("x-thumbnail-len")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .ok_or(ERROR)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(ERROR.into());
    };
    if thumbnail_len == 0 || thumbnail_len >= bytes.len() {
        return Err(ERROR.into());
    }
    let (thumbnail, image) = bytes.split_at(thumbnail_len);
    let dir = scratch::root(&state)
        .join("drag")
        .join(Uuid::new_v4().to_string());
    let file = dir.join(path);
    tokio::fs::create_dir_all(&dir).await.map_err(|_| ERROR)?;
    if tokio::fs::write(&file, image).await.is_err() {
        let _ = tokio::fs::remove_dir_all(&dir).await;
        return Err(ERROR.into());
    }
    let thumbnail = thumbnail.to_vec();
    let (send, recv) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    let started = app.run_on_main_thread(move || {
        let result = handle
            .get_webview_window("main")
            .ok_or(ERROR)
            .and_then(|win| {
                drag::start_drag(
                    &win,
                    drag::DragItem::Files(vec![file]),
                    drag::Image::Raw(thumbnail),
                    |_, _| {},
                    drag::Options::default(),
                )
                .map_err(|_| ERROR)
            });
        let _ = send.send(result);
    });
    let result = if started.is_ok() {
        recv.await.unwrap_or(Err(ERROR))
    } else {
        Err(ERROR)
    };
    let _ = tokio::fs::remove_dir_all(dir).await;
    result.map_err(String::from)
}
