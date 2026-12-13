use crate::proxy::{apply_reqwest_proxy, ensure_rustls_provider};
use crate::state::{is_test_mode, AppState};
use crate::update::{env_update_url, updater_endpoint_url};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

pub const REPORT_ENDPOINT: &str = "https://script.google.com/macros/s/AKfycbxYHnFmWKU2m0UT94hd9nO94SopkUo7ksuI5D8JLQGcCDSoqN39YFWrKso0cWcDPxh3/exec";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const FIRST_DELAY: Duration = Duration::from_secs(120);
const PROBE_INTERVAL: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reach {
    #[default]
    Unknown,
    Ok,
    No,
}

impl Reach {
    pub fn as_str(self) -> &'static str {
        match self {
            Reach::Unknown => "unknown",
            Reach::Ok => "ok",
            Reach::No => "no",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct NetStatus {
    pub update: Reach,
    pub report: Reach,
}

#[derive(Default)]
pub struct NetState {
    status: Mutex<NetStatus>,
    probe_gate: tokio::sync::Mutex<()>,
}

impl NetState {
    pub fn get(&self) -> NetStatus {
        *self.status.lock().unwrap()
    }
}

fn emit_net_status(app: &AppHandle, status: NetStatus) {
    for label in ["main", crate::finder::LABEL] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.emit("app:net-status", status);
        }
    }
}

pub fn set_update_reach(app: &AppHandle, state: &AppState, reach: Reach) {
    let changed = {
        let mut guard = state.net.status.lock().unwrap();
        if guard.update == reach {
            false
        } else {
            guard.update = reach;
            true
        }
    };
    if changed {
        emit_net_status(app, state.net.get());
    }
}

fn env_ms(name: &str) -> Option<Duration> {
    if !is_test_mode() {
        return None;
    }
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_millis)
}

fn env_report_url() -> Option<String> {
    std::env::var("ONPDF_REPORT_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn probe_url(raw_url: &str, timeout: Duration, test_local_only: bool) -> Reach {
    let Ok(url) = url::Url::parse(raw_url) else {
        return Reach::No;
    };
    let is_local = url.host_str() == Some("127.0.0.1");
    if test_local_only {
        if !is_local || (url.scheme() != "https" && url.scheme() != "http") {
            return Reach::No;
        }
    } else if url.scheme() != "https" {
        return Reach::No;
    }

    ensure_rustls_provider();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(timeout)
        .timeout(timeout);
    if test_local_only {
        builder = builder.no_proxy().danger_accept_invalid_certs(true);
    } else {
        builder = apply_reqwest_proxy(builder, &url, false);
    }
    let Ok(client) = builder.build() else {
        return Reach::No;
    };
    match tokio::time::timeout(timeout, client.get(url).send()).await {
        Ok(Ok(resp)) if resp.status().is_success() => Reach::Ok,
        _ => Reach::No,
    }
}

pub async fn probe_both(app: &AppHandle, state: &AppState) -> NetStatus {
    let _gate = state.net.probe_gate.lock().await;
    let test = is_test_mode();

    let update_url = env_update_url().or_else(|| {
        if !test && !cfg!(debug_assertions) {
            updater_endpoint_url(app).map(|u| u.to_string())
        } else {
            None
        }
    });
    let report_url = if test {
        env_report_url()
    } else {
        Some(REPORT_ENDPOINT.to_string())
    };

    let u_task = tauri::async_runtime::spawn(async move {
        match update_url {
            Some(ref u) => Some(probe_url(u, PROBE_TIMEOUT, test).await),
            None => None,
        }
    });
    let r_task = tauri::async_runtime::spawn(async move {
        match report_url {
            Some(ref u) => Some(probe_url(u, PROBE_TIMEOUT, test).await),
            None => None,
        }
    });
    let update_res = u_task.await.ok().flatten();
    let report_res = r_task.await.ok().flatten();

    let (changed, snapshot) = {
        let mut guard = state.net.status.lock().unwrap();
        let before = *guard;
        if let Some(u) = update_res {
            guard.update = u;
        }
        if let Some(r) = report_res {
            guard.report = r;
        }
        (*guard != before, *guard)
    };
    if changed {
        emit_net_status(app, snapshot);
    }
    snapshot
}

pub fn init_net(app: &AppHandle, state: &Arc<AppState>) {
    let first_delay = env_ms("ONPDF_NET_FIRST_MS").unwrap_or(FIRST_DELAY);
    let interval = env_ms("ONPDF_NET_INTERVAL_MS").unwrap_or(PROBE_INTERVAL);
    let app_handle = app.clone();
    let state_cloned = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(first_delay).await;
        loop {
            probe_both(&app_handle, &state_cloned).await;
            tokio::time::sleep(interval).await;
        }
    });
}

#[tauri::command]
pub fn app_net_status(state: State<'_, Arc<AppState>>) -> NetStatus {
    state.net.get()
}

#[tauri::command]
pub async fn app_net_probe(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<NetStatus, ()> {
    Ok(probe_both(&app, &state).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn probe_url_handles_ok_error_and_timeout() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let ok_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let ok_port = ok_listener.local_addr().unwrap().port();
        let ok_srv = std::thread::spawn(move || {
            let (mut s, _) = ok_listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        });

        let err_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let err_port = err_listener.local_addr().unwrap().port();
        let err_srv = std::thread::spawn(move || {
            let (mut s, _) = err_listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        });

        let slow_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let slow_port = slow_listener.local_addr().unwrap().port();
        let slow_srv = std::thread::spawn(move || {
            let (_s, _) = slow_listener.accept().unwrap();
            std::thread::sleep(Duration::from_millis(600));
        });

        let closed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        rt.block_on(async {
            assert_eq!(
                probe_url(&format!("http://127.0.0.1:{ok_port}/"), Duration::from_secs(2), true).await,
                Reach::Ok
            );
            assert_eq!(
                probe_url(&format!("http://127.0.0.1:{err_port}/"), Duration::from_secs(2), true).await,
                Reach::No
            );
            assert_eq!(
                probe_url(&format!("http://127.0.0.1:{slow_port}/"), Duration::from_millis(200), true).await,
                Reach::No
            );
            assert_eq!(
                probe_url(&format!("http://127.0.0.1:{closed_port}/"), Duration::from_secs(2), true).await,
                Reach::No
            );
        });

        ok_srv.join().unwrap();
        err_srv.join().unwrap();
        slow_srv.join().unwrap();
    }
}
