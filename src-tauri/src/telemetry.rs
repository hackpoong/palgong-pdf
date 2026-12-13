use crate::proxy::{apply_reqwest_proxy, ensure_rustls_provider};
use crate::state::{is_test_mode, save_state_soon, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

#[derive(Default, Clone, Serialize, Deserialize)]
struct NativeCounters {
    #[serde(rename = "use", default)]
    use_counts: HashMap<String, u64>,
    #[serde(default)]
    perf_counts: HashMap<String, u64>,
}

#[derive(Default)]
pub struct NativeTelemetry {
    inner: Mutex<NativeCounters>,
}

fn is_max_perf_key(k: &str) -> bool {
    k.ends_with(".ms_max") || k.ends_with(".secs_max")
}

fn merge_perf(map: &mut HashMap<String, u64>, k: String, v: u64) {
    if v == 0 {
        return;
    }
    if is_max_perf_key(&k) {
        let cur = map.entry(k).or_insert(0);
        if v > *cur {
            *cur = v;
        }
    } else {
        *map.entry(k).or_insert(0) += v;
    }
}

impl NativeTelemetry {
    pub fn record(&self, data_dir: &Path, use_delta: &[(&str, u64)], perf_delta: &[(&str, u64)], persist: bool) {
        let mut guard = self.inner.lock().unwrap();
        for (k, v) in use_delta {
            if *v > 0 {
                *guard.use_counts.entry((*k).to_string()).or_insert(0) += *v;
            }
        }
        for (k, v) in perf_delta {
            merge_perf(&mut guard.perf_counts, (*k).to_string(), *v);
        }
        if persist && (!is_test_mode() || std::env::var_os("ONPDF_USERDATA").is_some_and(|v| !v.is_empty())) {
            let path = data_dir.join("telemetry-native.json");
            let mut disk = load_native_disk(&path);
            for (k, v) in guard.use_counts.drain() {
                *disk.use_counts.entry(k).or_insert(0) += v;
            }
            for (k, v) in guard.perf_counts.drain() {
                merge_perf(&mut disk.perf_counts, k, v);
            }
            save_native_disk(&path, &disk);
        }
    }

    pub fn restore_maps(
        &self,
        data_dir: &Path,
        use_map: &Map<String, Value>,
        perf_map: &Map<String, Value>,
    ) {
        let use_vec: Vec<(String, u64)> = use_map
            .iter()
            .filter_map(|(k, v)| v.as_u64().filter(|n| *n > 0).map(|n| (k.clone(), n)))
            .collect();
        let perf_vec: Vec<(String, u64)> = perf_map
            .iter()
            .filter_map(|(k, v)| v.as_u64().filter(|n| *n > 0).map(|n| (k.clone(), n)))
            .collect();
        if use_vec.is_empty() && perf_vec.is_empty() {
            return;
        }
        let use_refs: Vec<(&str, u64)> = use_vec.iter().map(|(k, v)| (k.as_str(), *v)).collect();
        let perf_refs: Vec<(&str, u64)> = perf_vec.iter().map(|(k, v)| (k.as_str(), *v)).collect();
        self.record(data_dir, &use_refs, &perf_refs, true);
    }

    pub fn drain(&self, data_dir: &Path) -> Value {
        let mut out = {
            let mut guard = self.inner.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        let path = data_dir.join("telemetry-native.json");
        if path.exists() {
            let disk = load_native_disk(&path);
            let _ = std::fs::remove_file(&path);
            for (k, v) in disk.use_counts {
                *out.use_counts.entry(k).or_insert(0) += v;
            }
            for (k, v) in disk.perf_counts {
                merge_perf(&mut out.perf_counts, k, v);
            }
        }
        json!({ "use": out.use_counts, "perf": out.perf_counts })
    }
}

fn load_native_disk(path: &Path) -> NativeCounters {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<NativeCounters>(&s).ok())
        .unwrap_or_default()
}

fn save_native_disk(path: &Path, data: &NativeCounters) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(text) = serde_json::to_string(data) {
        if std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn bucket_ms(ms: u64) -> &'static str {
    const EDGES: [u64; 6] = [250, 1000, 3000, 10000, 30000, 120000];
    const LABELS: [&str; 6] = ["250", "1000", "3000", "10000", "30000", "120000"];
    for (edge, label) in EDGES.iter().zip(LABELS.iter()) {
        if ms < *edge {
            return label;
        }
    }
    "120000+"
}

pub fn bucket_mem_mb(bytes: u64) -> &'static str {
    let mib = bytes / (1024 * 1024);
    if mib < 150 {
        "150"
    } else if mib < 300 {
        "300"
    } else if mib < 600 {
        "600"
    } else {
        "600+"
    }
}

pub fn sanitize_ident(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

#[tauri::command]
pub fn telemetry_drain_native(state: State<'_, Arc<AppState>>) -> Value {
    state.native_telemetry.drain(&state.data_dir)
}

#[tauri::command]
pub async fn telemetry_environment(app: AppHandle) -> Value {
    let state = app.state::<Arc<AppState>>();
    let net = state.net.get();
    let net_json = json!({
        "update": net.update.as_str(),
        "report": net.report.as_str(),
    });
    if crate::state::is_test_mode() {
        return json!({ "net": net_json });
    }
    #[cfg(windows)]
    {
        let webview2 = if let Some(win) = app
            .get_webview_window("main")
            .or_else(|| app.get_webview_window(crate::finder::LABEL))
        {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let _ = win.with_webview(move |webview| unsafe {
                let mut text = windows::core::PWSTR::null();
                let version = webview
                    .environment()
                    .BrowserVersionString(&mut text)
                    .ok()
                    .map(|_| webview2_com::take_pwstr(text))
                    .and_then(|s| s.split_whitespace().next().map(str::to_owned));
                let _ = tx.send(version);
            });
            rx.await.ok().flatten()
        } else {
            None
        };
        let info = tauri::async_runtime::spawn_blocking(system_info)
            .await
            .unwrap_or_default();
        json!({
            "windows": info.windows,
            "webview2": webview2,
            "hwp": info.hwp,
            "hwpStage": info.hwp_stage,
            "memory": info.memory,
            "join": info.join,
            "domain": info.domain,
            "pc": info.pc,
            "locale": info.locale,
            "proxy": info.proxy,
            "net": net_json,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        json!({ "net": net_json })
    }
}

#[cfg(windows)]
#[derive(Default)]
struct SysInfo {
    windows: Option<String>,
    hwp: Option<String>,
    hwp_stage: &'static str,
    memory: Option<&'static str>,
    join: &'static str,
    domain: Option<String>,
    pc: Option<String>,
    locale: &'static str,
    proxy: &'static str,
}

#[cfg(windows)]
fn system_info() -> SysInfo {
    use windows::core::w;
    use windows::Win32::System::Registry::HKEY_LOCAL_MACHINE;
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let build = reg_string_view(
        HKEY_LOCAL_MACHINE,
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        w!("CurrentBuildNumber"),
        0,
    );
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let memory = unsafe { GlobalMemoryStatusEx(&mut status) }.ok().map(|_| {
        match (status.ullTotalPhys + (1 << 29)) >> 30 {
            0..=3 => "<4",
            4..=7 => "4-8",
            8..=15 => "8-16",
            16..=31 => "16-32",
            _ => "32+",
        }
    });
    let (hwp, hwp_stage) = hwp_version_and_stage();
    let (join, domain) = join_and_domain();
    let pc = computer_name();
    let locale = user_locale();
    let proxy = crate::proxy::classify_system_proxy();
    SysInfo {
        windows: build,
        hwp,
        hwp_stage,
        memory,
        join,
        domain,
        pc,
        locale,
        proxy,
    }
}

#[cfg(windows)]
fn reg_string_view(
    root: windows::Win32::System::Registry::HKEY,
    key: &str,
    name: windows::core::PCWSTR,
    wow_flags: u32,
) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, REG_EXPAND_SZ, REG_SZ,
        REG_VALUE_TYPE,
    };

    let key_w: Vec<u16> = key.encode_utf16().chain([0]).collect();
    let mut hkey = HKEY::default();
    let status = unsafe {
        RegOpenKeyExW(
            root,
            PCWSTR(key_w.as_ptr()),
            Some(0),
            KEY_READ | windows::Win32::System::Registry::REG_SAM_FLAGS(wow_flags),
            &mut hkey,
        )
    };
    if status.is_err() {
        return None;
    }
    let mut buf = [0u8; 4096];
    let mut len = buf.len() as u32;
    let mut ty = REG_VALUE_TYPE::default();
    let q = unsafe {
        RegQueryValueExW(
            hkey,
            name,
            None,
            Some(&mut ty),
            Some(buf.as_mut_ptr()),
            Some(&mut len),
        )
    };
    let _ = unsafe { RegCloseKey(hkey) };
    if q.is_err() || (ty != REG_SZ && ty != REG_EXPAND_SZ) {
        return None;
    }
    let u16_len = (len as usize) / 2;
    let units: Vec<u16> = buf[..u16_len * 2]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let end = units.iter().position(|u| *u == 0).unwrap_or(units.len());
    let s = String::from_utf16(&units[..end]).ok()?;
    let trimmed = s.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn extract_exe_from_command(command: &str) -> Option<String> {
    let command = command.trim();
    let lower = command.to_ascii_lowercase();
    let exe_idx = lower.find(".exe")?;
    let file = if let Some(rest) = command.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        &command[..exe_idx + 4]
    };
    if !file
        .as_bytes()
        .get(1..3)
        .is_some_and(|prefix| prefix == b":\\")
    {
        return None;
    }
    Some(file.to_string())
}

#[cfg(windows)]
fn file_version(file: &str) -> Option<String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
    };

    let file_w: Vec<u16> = file.encode_utf16().chain([0]).collect();
    let name = PCWSTR(file_w.as_ptr());
    let size = unsafe { GetFileVersionInfoSizeW(name, None) };
    if size == 0 || size > 1024 * 1024 {
        return None;
    }
    let mut bytes = vec![0u8; size as usize];
    let mut info = std::ptr::null_mut();
    let mut len = 0;
    unsafe {
        GetFileVersionInfoW(name, None, size, bytes.as_mut_ptr().cast()).ok()?;
        if !VerQueryValueW(bytes.as_ptr().cast(), w!("\\"), &mut info, &mut len).as_bool()
            || info.is_null()
            || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let version = std::ptr::read_unaligned(info.cast::<VS_FIXEDFILEINFO>());
        Some(format!(
            "{}.{}.{}.{}",
            version.dwFileVersionMS >> 16,
            version.dwFileVersionMS & 0xffff,
            version.dwFileVersionLS >> 16,
            version.dwFileVersionLS & 0xffff
        ))
    }
}

#[cfg(windows)]
fn hwp_command_in_view(wow_flags: u32) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{HKEY_CLASSES_ROOT, HKEY_LOCAL_MACHINE};

    let mut prog_ids = vec!["HWPFrame.HwpObject".to_string()];
    for root in [HKEY_CLASSES_ROOT, HKEY_LOCAL_MACHINE] {
        let cur_key = if root == HKEY_CLASSES_ROOT {
            r"HWPFrame.HwpObject\CurVer"
        } else {
            r"SOFTWARE\Classes\HWPFrame.HwpObject\CurVer"
        };
        if let Some(cv) = reg_string_view(root, cur_key, PCWSTR::null(), wow_flags) {
            if !prog_ids.contains(&cv) {
                prog_ids.push(cv);
            }
        }
    }
    for n in (1..=14).rev() {
        let p = format!("HWPFrame.HwpObject.{n}");
        if !prog_ids.contains(&p) {
            prog_ids.push(p);
        }
    }

    for prog in &prog_ids {
        for (root, prefix) in [
            (HKEY_CLASSES_ROOT, ""),
            (HKEY_LOCAL_MACHINE, r"SOFTWARE\Classes\"),
        ] {
            let clsid_key = format!(r"{prefix}{prog}\CLSID");
            let Some(clsid) = reg_string_view(root, &clsid_key, PCWSTR::null(), wow_flags) else {
                continue;
            };
            let ls_key = format!(r"{prefix}CLSID\{clsid}\LocalServer32");
            if let Some(cmd) = reg_string_view(root, &ls_key, PCWSTR::null(), wow_flags) {
                return Some(cmd);
            }
        }
    }
    None
}

#[cfg(windows)]
fn hwp_version_and_stage() -> (Option<String>, &'static str) {
    use windows::Win32::System::Registry::{KEY_WOW64_32KEY, KEY_WOW64_64KEY};

    let views = [
        (0u32, false),
        (KEY_WOW64_64KEY.0, true),
        (KEY_WOW64_32KEY.0, true),
    ];
    let mut saw_otherview = false;
    let mut saw_cmd_err = false;
    let mut saw_nores = false;

    for (flags, is_alt) in views {
        let Some(cmd) = hwp_command_in_view(flags) else {
            continue;
        };
        let Some(exe) = extract_exe_from_command(&cmd) else {
            if is_alt {
                saw_otherview = true;
            }
            saw_cmd_err = true;
            continue;
        };
        if let Some(ver) = file_version(&exe) {
            return (Some(ver), "ok");
        }
        if is_alt {
            saw_otherview = true;
        }
        saw_nores = true;
    }

    let stage = if saw_otherview {
        "otherview"
    } else if saw_cmd_err {
        "cmd"
    } else if saw_nores {
        "nores"
    } else {
        "noreg"
    };
    (None, stage)
}

#[cfg(windows)]
fn join_and_domain() -> (&'static str, Option<String>) {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::NetworkManagement::NetManagement::{
        NetApiBufferFree, NetGetJoinInformation, NetSetupDomainName, NetSetupWorkgroupName,
        NETSETUP_JOIN_STATUS,
    };

    let mut buf = PWSTR::null();
    let mut status = NETSETUP_JOIN_STATUS(0);
    let rc = unsafe { NetGetJoinInformation(PCWSTR::null(), &mut buf, &mut status) };
    let name = if !buf.is_null() {
        let s = unsafe { buf.to_string() }.ok();
        let _ = unsafe { NetApiBufferFree(Some(buf.0.cast())) };
        s.and_then(|v| sanitize_ident(&v))
    } else {
        None
    };
    if rc != 0 {
        return ("unknown", None);
    }
    if status == NetSetupDomainName {
        ("domain", name)
    } else if status == NetSetupWorkgroupName {
        ("workgroup", name)
    } else {
        ("unknown", None)
    }
}

#[cfg(windows)]
fn computer_name() -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::System::SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW};

    let mut buf = [0u16; 260];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        GetComputerNameExW(
            ComputerNameDnsHostname,
            Some(PWSTR(buf.as_mut_ptr())),
            &mut len,
        )
    };
    if ok.is_err() || len == 0 {
        return None;
    }
    let s = String::from_utf16(&buf[..len as usize]).ok()?;
    sanitize_ident(&s)
}

#[cfg(windows)]
fn user_locale() -> &'static str {
    use windows::Win32::Globalization::GetUserDefaultLocaleName;

    let mut buf = [0u16; 85];
    let n = unsafe { GetUserDefaultLocaleName(&mut buf) };
    if n <= 1 {
        return "other";
    }
    let s = String::from_utf16(&buf[..(n as usize).saturating_sub(1)]).unwrap_or_default();
    if s.to_ascii_lowercase().starts_with("ko") {
        "ko"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_ident_keeps_safe_chars_only() {
        assert_eq!(sanitize_ident("  DAEGU-PC_01.local  ").as_deref(), Some("DAEGU-PC_01.local"));
        assert_eq!(sanitize_ident("a/b\\c@d!").as_deref(), Some("abcd"));
        assert_eq!(sanitize_ident("   "), None);
        let long = "x".repeat(80);
        assert_eq!(sanitize_ident(&long).unwrap().len(), 64);
    }

    #[test]
    fn command_exe_extraction_and_buckets() {
        assert_eq!(
            extract_exe_from_command(r#""C:\Program Files (x86)\Hnc\Hwp.exe" -Automation"#).as_deref(),
            Some(r"C:\Program Files (x86)\Hnc\Hwp.exe")
        );
        assert_eq!(extract_exe_from_command(r"relative\Hwp.exe"), None);
        assert_eq!(bucket_ms(120), "250");
        assert_eq!(bucket_ms(2000), "3000");
        assert_eq!(bucket_ms(150_000), "120000+");
        assert_eq!(bucket_mem_mb(100 * 1024 * 1024), "150");
        assert_eq!(bucket_mem_mb(450 * 1024 * 1024), "600");
        assert_eq!(bucket_mem_mb(700 * 1024 * 1024), "600+");
    }

    #[test]
    fn native_telemetry_records_persists_and_drains() {
        let dir = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\nat-tel-test");
        let _ = std::fs::remove_dir_all(&dir);
        let nt = NativeTelemetry::default();
        nt.record(
            &dir,
            &[("hwp2pdf.done", 1), ("hwp.via.verb", 1)],
            &[("hwp2pdfMs.1000", 1), ("finder.large.ms_max", 250)],
            true,
        );
        nt.record(
            &dir,
            &[],
            &[("finder.large.ms_max", 120), ("finder.ocr.ms_max", 500)],
            true,
        );
        nt.record(&dir, &[], &[("finder.large.ms_max", 400)], true);
        let drained = nt.drain(&dir);
        assert_eq!(drained["use"]["hwp2pdf.done"], 1);
        assert_eq!(drained["perf"]["hwp2pdfMs.1000"], 1);
        assert_eq!(drained["perf"]["finder.large.ms_max"], 400);
        assert_eq!(drained["perf"]["finder.ocr.ms_max"], 500);
        assert!(!dir.join("telemetry-native.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn send_telemetry_payloads_to_fake_server_drains_on_200_and_keeps_on_500() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let dir = std::path::PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\nat-tel-http-test");
        let _ = std::fs::remove_dir_all(&dir);
        let nt = NativeTelemetry::default();
        nt.record(&dir, &[("finder.search", 3)], &[("finder.large.ms_max", 700)], true);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        // 1) HTTP 500: 실패 시 telemetry-native.json 유지
        let listener_fail = TcpListener::bind("127.0.0.1:0").unwrap();
        let port_fail = listener_fail.local_addr().unwrap().port();
        let h_fail = std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener_fail.accept() {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n");
            }
        });
        let ep_fail = format!("http://127.0.0.1:{port_fail}/exec");
        let (mut u1, mut p1) = drain_to_maps(&nt, &dir);
        let ok_fail = rt.block_on(send_maps_to_endpoint(
            &ep_fail,
            true,
            "11111111-1111-4111-8111-111111111111",
            "1.1.0",
            "2026-12-14",
            Map::new(),
            &mut u1,
            &mut p1,
        ));
        if !u1.is_empty() || !p1.is_empty() {
            nt.restore_maps(&dir, &u1, &p1);
        }
        let _ = h_fail.join();
        assert!(!ok_fail);
        assert!(dir.join("telemetry-native.json").exists());

        // 2) HTTP 200 {"ok":true}: 성공 시 형식 확인 + 비워짐
        let listener_ok = TcpListener::bind("127.0.0.1:0").unwrap();
        let port_ok = listener_ok.local_addr().unwrap().port();
        let h_ok = std::thread::spawn(move || {
            let (mut s, _) = listener_ok.accept().unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if req.windows(4).any(|w| w == b"\r\n\r\n") {
                    let head_end = req.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                    let head = String::from_utf8_lossy(&req[..head_end]);
                    let clen: usize = head
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                v.trim().parse().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    if req.len() >= head_end + clen {
                        let body_str = String::from_utf8_lossy(&req[head_end..head_end + clen]).to_string();
                        let _ = s.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                        );
                        return body_str;
                    }
                }
            }
            String::new()
        });
        let ep_ok = format!("http://127.0.0.1:{port_ok}/exec");
        let (mut u2, mut p2) = drain_to_maps(&nt, &dir);
        let ok_pass = rt.block_on(send_maps_to_endpoint(
            &ep_ok,
            true,
            "11111111-1111-4111-8111-111111111111",
            "1.1.0",
            "2026-12-14",
            Map::new(),
            &mut u2,
            &mut p2,
        ));
        if !u2.is_empty() || !p2.is_empty() {
            nt.restore_maps(&dir, &u2, &p2);
        }
        let body = h_ok.join().unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert!(ok_pass);
        assert_eq!(parsed["key"], "palgong-1");
        assert_eq!(parsed["type"], "stat");
        assert_eq!(parsed["use"]["finder.search"], 3);
        assert_eq!(parsed["perf"]["finder.large.ms_max"], 700);
        assert!(!dir.join("telemetry-native.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

const CELL_LIMIT: usize = 45_000;

/// Finder의 실시간 지표를 native_telemetry 파일에 영속화한다.
pub fn persist_finder_metrics(state: &AppState) {
    let m = finder_core::indexer::status::metrics::take_all();
    let mut uses: Vec<(String, u64)> = Vec::new();
    let mut perfs: Vec<(String, u64)> = Vec::new();

    if m.search_count > 0 {
        uses.push(("finder.search".to_string(), m.search_count));
    }
    if m.index_runs > 0 {
        uses.push(("finder.index.run".to_string(), m.index_runs));
        perfs.push((format!("finderIndexMs.{}", bucket_ms(m.index_ms_sum / m.index_runs)), 1));
    }
    if m.large_files > 0 {
        perfs.push(("finder.large.files".to_string(), m.large_files));
        if m.large_ms_sum > 0 {
            perfs.push(("finder.large.ms_sum".to_string(), m.large_ms_sum));
        }
        if m.large_ms_max > 0 {
            perfs.push(("finder.large.ms_max".to_string(), m.large_ms_max));
        }
        perfs.push((format!("finderLargeMs.{}", bucket_ms(m.large_ms_sum / m.large_files)), 1));
    }
    if m.ocr_files > 0 {
        perfs.push(("finder.ocr.files".to_string(), m.ocr_files));
        if m.ocr_ms_sum > 0 {
            perfs.push(("finder.ocr.ms_sum".to_string(), m.ocr_ms_sum));
        }
        if m.ocr_ms_max > 0 {
            perfs.push(("finder.ocr.ms_max".to_string(), m.ocr_ms_max));
        }
        perfs.push((format!("finderOcrMs.{}", bucket_ms(m.ocr_ms_sum / m.ocr_files)), 1));
    }
    if m.fast_scan_runs > 0 {
        uses.push(("finder.fast_scan.run".to_string(), m.fast_scan_runs));
        let secs_sum = ((m.fast_scan_ms_sum as f64 / 1000.0).round().max(1.0)) as u64;
        let secs_max = ((m.fast_scan_ms_max as f64 / 1000.0).round().max(1.0)) as u64;
        perfs.push(("finder.fast_scan.secs_sum".to_string(), secs_sum));
        perfs.push(("finder.fast_scan.secs_max".to_string(), secs_max));
        perfs.push((
            format!("finderFastScanMs.{}", bucket_ms(m.fast_scan_ms_sum / m.fast_scan_runs)),
            1,
        ));
    }
    if uses.is_empty() && perfs.is_empty() {
        return;
    }
    let use_refs: Vec<(&str, u64)> = uses.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let perf_refs: Vec<(&str, u64)> = perfs.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    state.native_telemetry.record(&state.data_dir, &use_refs, &perf_refs, true);
}

fn local_day_string() -> String {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::GetLocalTime;
        let st = unsafe { GetLocalTime() };
        format!("{:04}-{:02}-{:02}", st.wYear, st.wMonth, st.wDay)
    }
    #[cfg(not(windows))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let days = (secs / 86_400) as i64 + 719_468;
        let era = days.div_euclid(146_097);
        let doe = days.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = mp + if mp < 10 { 3 } else { -9 };
        let y = y + if m <= 2 { 1 } else { 0 };
        format!("{y:04}-{m:02}-{d:02}")
    }
}

fn ensure_telemetry_id(state: &Arc<AppState>) -> String {
    let mut store = state.data.lock().unwrap();
    if let Some(raw) = store.state["settings"]["telemetryId"].as_str() {
        if uuid::Uuid::parse_str(raw).is_ok() {
            return raw.to_string();
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    if store.state.get("settings").and_then(|v| v.as_object()).is_none() {
        if let Some(root) = store.state.as_object_mut() {
            root.insert("settings".to_string(), json!({}));
        }
    }
    let mut dirtied = false;
    if let Some(s) = store.state.get_mut("settings").and_then(|v| v.as_object_mut()) {
        s.insert("telemetryId".to_string(), json!(id));
        dirtied = true;
    }
    if dirtied {
        store.dirty = true;
    }
    drop(store);
    save_state_soon(state);
    id
}

fn resolve_finder_telemetry_endpoint() -> Option<(String, bool)> {
    if is_test_mode() || cfg!(test) {
        let raw = std::env::var("ONPDF_TELEMETRY_URL").ok()?;
        let parsed = url::Url::parse(raw.trim()).ok()?;
        if matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"))
            && matches!(parsed.scheme(), "http" | "https")
        {
            return Some((parsed.to_string(), true));
        }
        return None;
    }
    Some((crate::net::REPORT_ENDPOINT.to_string(), false))
}

fn drain_to_maps(nt: &NativeTelemetry, data_dir: &Path) -> (Map<String, Value>, Map<String, Value>) {
    let drained = nt.drain(data_dir);
    let u = drained
        .get("use")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let p = drained
        .get("perf")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    (u, p)
}

fn add_u64(map: &mut Map<String, Value>, key: &str, val: u64) {
    if val == 0 {
        return;
    }
    if is_max_perf_key(key) {
        let prev = map.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
        if val > prev {
            map.insert(key.to_string(), json!(val));
        }
    } else {
        let prev = map.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
        map.insert(key.to_string(), json!(prev + val));
    }
}

fn chunk_map(map: &Map<String, Value>, limit: usize) -> Vec<Map<String, Value>> {
    if map.is_empty() {
        return vec![Map::new()];
    }
    if serde_json::to_string(map).map(|s| s.len()).unwrap_or(0) <= limit {
        return vec![map.clone()];
    }
    let mut chunks = Vec::new();
    let mut cur = Map::new();
    for (k, v) in map {
        let mut next = cur.clone();
        next.insert(k.clone(), v.clone());
        let over = serde_json::to_string(&next).map(|s| s.len()).unwrap_or(0) > limit;
        if !cur.is_empty() && over {
            chunks.push(std::mem::take(&mut cur));
            cur.insert(k.clone(), v.clone());
        } else {
            cur = next;
        }
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    chunks
}

fn build_stat_payloads(
    id: &str,
    version: &str,
    day: &str,
    env: Map<String, Value>,
    use_map: &Map<String, Value>,
    perf_map: &Map<String, Value>,
) -> Vec<Value> {
    let env_chunks = chunk_map(&env, CELL_LIMIT);
    let use_chunks = chunk_map(use_map, CELL_LIMIT);
    let perf_chunks = chunk_map(perf_map, CELL_LIMIT);
    let total = env_chunks.len().max(use_chunks.len()).max(perf_chunks.len());
    let mut out = Vec::with_capacity(total);
    for i in 0..total {
        let mut obj = Map::new();
        obj.insert("key".to_string(), json!("palgong-1"));
        obj.insert("type".to_string(), json!("stat"));
        obj.insert("id".to_string(), json!(id));
        obj.insert("day".to_string(), json!(day));
        obj.insert("v".to_string(), json!(version));
        if let Some(e) = env_chunks.get(i) {
            obj.insert("env".to_string(), Value::Object(e.clone()));
        } else if i == 0 {
            obj.insert("env".to_string(), json!({}));
        }
        obj.insert(
            "use".to_string(),
            Value::Object(use_chunks.get(i).cloned().unwrap_or_default()),
        );
        obj.insert(
            "perf".to_string(),
            Value::Object(perf_chunks.get(i).cloned().unwrap_or_default()),
        );
        out.push(Value::Object(obj));
    }
    out
}

fn subtract_sent(target: &mut Map<String, Value>, sent: &Value) {
    let Some(obj) = sent.as_object() else {
        return;
    };
    for (k, v) in obj {
        let Some(sv) = v.as_u64() else {
            continue;
        };
        if sv == 0 {
            continue;
        }
        let cur = target.get(k).and_then(|c| c.as_u64()).unwrap_or(0);
        if cur > sv {
            target.insert(k.clone(), json!(cur - sv));
        } else {
            target.remove(k);
        }
    }
}

async fn post_stat_payload(endpoint: &str, payload: &Value, allow_local_http: bool) -> bool {
    let Ok(url) = url::Url::parse(endpoint) else {
        return false;
    };
    if allow_local_http {
        if !matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
            || !matches!(url.scheme(), "http" | "https")
        {
            return false;
        }
    } else if url.scheme() != "https" {
        return false;
    }
    let Ok(body_str) = serde_json::to_string(payload) else {
        return false;
    };
    ensure_rustls_provider();
    let timeout = Duration::from_secs(8);
    let mut builder = reqwest::Client::builder().connect_timeout(timeout).timeout(timeout);
    if allow_local_http {
        builder = builder.no_proxy().danger_accept_invalid_certs(true);
    } else {
        builder = apply_reqwest_proxy(builder, &url, false);
    }
    let Ok(client) = builder.build() else {
        return false;
    };
    let req = client
        .post(url)
        .header("Content-Type", "text/plain")
        .body(body_str)
        .send();
    let Ok(Ok(resp)) = tokio::time::timeout(timeout, req).await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(text) = resp.text().await else {
        return false;
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("ok").and_then(|b| b.as_bool()))
        .unwrap_or(false)
}

async fn send_maps_to_endpoint(
    endpoint: &str,
    allow_local_http: bool,
    id: &str,
    version: &str,
    day: &str,
    env: Map<String, Value>,
    use_map: &mut Map<String, Value>,
    perf_map: &mut Map<String, Value>,
) -> bool {
    let chunks = build_stat_payloads(id, version, day, env, use_map, perf_map);
    for chunk in chunks {
        if !post_stat_payload(endpoint, &chunk, allow_local_http).await {
            return false;
        }
        subtract_sent(use_map, &chunk["use"]);
        subtract_sent(perf_map, &chunk["perf"]);
    }
    true
}

/// 팔공PDF 본창이 열리지 않는 날·팔공PDF를 끈 PC에서도 Finder 지표를 전송한다.
pub async fn send_finder_telemetry_if_needed(app: &AppHandle, state: &Arc<AppState>) {
    {
        let store = state.data.lock().unwrap();
        if store.state["settings"]["telemetryStats"].as_bool() == Some(false) {
            return;
        }
    }
    if state.window_shown.load(Ordering::SeqCst) {
        return;
    }
    let Some((endpoint, allow_local_http)) = resolve_finder_telemetry_endpoint() else {
        return;
    };
    persist_finder_metrics(state);

    let (mut use_map, mut perf_map) = drain_to_maps(&state.native_telemetry, &state.data_dir);
    let today = local_day_string();
    let (snap_done_today, active_done_today) = {
        let store = state.data.lock().unwrap();
        (
            store.state["settings"]["finderTelemetrySnapDay"].as_str() == Some(today.as_str()),
            store.state["settings"]["finderTelemetryActiveDay"].as_str() == Some(today.as_str()),
        )
    };
    let mut need_snap_mark = false;
    if !snap_done_today {
        if let Some(fst) = app.try_state::<crate::finder::commands::AppState>() {
            let fi_state = finder_core::indexer::fastscan::current_state().as_str();
            if matches!(fi_state, "on" | "off" | "blocked" | "outdated") {
                add_u64(&mut use_map, &format!("finder.fast_index.{fi_state}"), 1);
            }
            if let Ok(snap) = fst.db_reader.telemetry_snapshot() {
                add_u64(&mut use_map, "finder.docs.total", snap.total_files as u64);
                add_u64(&mut use_map, "finder.docs.ok", snap.ok_docs as u64);
                add_u64(&mut use_map, "finder.docs.drm", snap.drm_files as u64);
                for (ext, cnt) in snap.ext_counts {
                    let clean: String = ext
                        .to_ascii_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .take(16)
                        .collect();
                    if !clean.is_empty() && cnt > 0 {
                        add_u64(&mut use_map, &format!("finder.ext.{clean}"), cnt as u64);
                    }
                }
                add_u64(&mut use_map, "finder.large.50_100", snap.large_50_100 as u64);
                add_u64(&mut use_map, "finder.large.100_200", snap.large_100_200 as u64);
                add_u64(&mut use_map, "finder.large.200+", snap.large_over_200 as u64);
                add_u64(&mut use_map, "finder.scan.files", snap.scan_files as u64);
                add_u64(&mut use_map, "finder.scan.ocr_pages_sum", snap.ocr_pages_sum as u64);
                for (reason, cnt) in snap.errors {
                    if matches!(
                        reason.as_str(),
                        "drm" | "encrypted" | "corrupt" | "too_large" | "timeout" | "crashed" | "no_text"
                    ) {
                        add_u64(&mut perf_map, &format!("finder.err.{reason}"), cnt as u64);
                    }
                }
                need_snap_mark = true;
            }
        }
    }

    let need_active_mark = !active_done_today
        && crate::finder::is_enabled(app);
    if use_map.is_empty() && perf_map.is_empty() && !need_active_mark {
        return;
    }

    let id = ensure_telemetry_id(state);
    let version = app.package_info().version.to_string();
    let env_map = telemetry_environment(app.clone())
        .await
        .as_object()
        .cloned()
        .unwrap_or_default();

    let all_ok = send_maps_to_endpoint(
        &endpoint,
        allow_local_http,
        &id,
        &version,
        &today,
        env_map,
        &mut use_map,
        &mut perf_map,
    )
    .await;

    if !use_map.is_empty() || !perf_map.is_empty() {
        state
            .native_telemetry
            .restore_maps(&state.data_dir, &use_map, &perf_map);
    }

    if all_ok {
        let mut store = state.data.lock().unwrap();
        if store.state.get("settings").and_then(|v| v.as_object()).is_none() {
            if let Some(root) = store.state.as_object_mut() {
                root.insert("settings".to_string(), json!({}));
            }
        }
        let mut dirtied = false;
        if let Some(s) = store.state.get_mut("settings").and_then(|v| v.as_object_mut()) {
            if need_active_mark {
                s.insert("finderTelemetryActiveDay".to_string(), json!(today));
                dirtied = true;
            }
            if need_snap_mark {
                s.insert("finderTelemetrySnapDay".to_string(), json!(today));
                dirtied = true;
            }
        }
        if dirtied {
            store.dirty = true;
        }
        drop(store);
        save_state_soon(state);
    }
}

/// 30분마다 Finder 통계를 영속화하고, 본창이 안 열린 날엔 직접 전송한다.
pub fn start_finder_telemetry_loop(app: &AppHandle, state: &Arc<AppState>) {
    let app = app.clone();
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        let interval = Duration::from_secs(30 * 60);
        loop {
            tokio::time::sleep(interval).await;
            persist_finder_metrics(&state);
            send_finder_telemetry_if_needed(&app, &state).await;
        }
    });
}
