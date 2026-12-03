use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn telemetry_environment(app: AppHandle) -> Value {
    if crate::state::is_test_mode() {
        return json!({});
    }
    #[cfg(windows)]
    {
        let Some(win) = app.get_webview_window("main") else {
            return json!({});
        };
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
        let webview2 = rx.await.ok().flatten();
        let (windows, hwp, memory) = tauri::async_runtime::spawn_blocking(system_info)
            .await
            .unwrap_or_default();
        json!({ "windows": windows, "webview2": webview2, "hwp": hwp, "memory": memory })
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        json!({})
    }
}

#[cfg(windows)]
fn system_info() -> (Option<String>, Option<String>, Option<&'static str>) {
    use windows::core::w;
    use windows::Win32::System::Registry::HKEY_LOCAL_MACHINE;
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let build = reg_string(
        HKEY_LOCAL_MACHINE,
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        w!("CurrentBuildNumber"),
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
    (build, hwp_version(), memory)
}

#[cfg(windows)]
fn reg_string(
    root: windows::Win32::System::Registry::HKEY,
    key: &str,
    name: windows::core::PCWSTR,
) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};
    let key: Vec<u16> = key.encode_utf16().chain([0]).collect();
    let mut data = [0u16; 2048];
    let mut len = std::mem::size_of_val(&data) as u32;
    unsafe {
        RegGetValueW(
            root,
            PCWSTR(key.as_ptr()),
            name,
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
            None,
            Some(data.as_mut_ptr().cast()),
            Some(&mut len),
        )
    }
    .ok()
    .ok()?;
    let end = data.iter().position(|unit| *unit == 0)?;
    String::from_utf16(&data[..end]).ok()
}

#[cfg(windows)]
fn hwp_version() -> Option<String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
    };
    use windows::Win32::System::Registry::HKEY_CLASSES_ROOT;

    let clsid = reg_string(
        HKEY_CLASSES_ROOT,
        r"HWPFrame.HwpObject\CLSID",
        PCWSTR::null(),
    )?;
    let command = reg_string(
        HKEY_CLASSES_ROOT,
        &format!(r"CLSID\{clsid}\LocalServer32"),
        PCWSTR::null(),
    )?;
    let command = command.trim();
    let end = command.to_ascii_lowercase().find(".exe")? + 4;
    let file = command
        .strip_prefix('"')
        .and_then(|s| s.split('"').next())
        .unwrap_or(&command[..end]);
    if !file
        .as_bytes()
        .get(1..3)
        .is_some_and(|prefix| prefix == b":\\")
    {
        return None;
    }
    let file: Vec<u16> = file.encode_utf16().chain([0]).collect();
    let name = PCWSTR(file.as_ptr());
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
