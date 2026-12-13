//! 파일·폴더 열기 (팔공 업무도구: PDF를 팔공PDF로 여는 일은 같은 프로그램 안에서 한다 — finder::open_pdf_in_suite)
use std::path::Path;

/// 기본 프로그램으로 파일·폴더 열기
pub fn open_path(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("파일을 찾을 수 없습니다.".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide: Vec<u16> = std::ffi::OsStr::new(path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let res = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if (res.0 as isize) > 32 {
            Ok(())
        } else {
            Err(format!("파일을 열 수 없습니다 (오류 코드 {}).", res.0 as isize))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}

/// 탐색기에서 파일을 선택한 상태로 폴더 열기
pub fn reveal_path(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("파일을 찾을 수 없습니다.".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::process::CommandExt;
        use windows::core::PCWSTR;
        use windows::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::Shell::{ILFree, SHOpenFolderAndSelectItems, SHParseDisplayName};

        let norm = path.replace('/', "\\");
        let wide: Vec<u16> = std::ffi::OsStr::new(&norm)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let shell_ok = unsafe {
            let hr_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let mut pidl = std::ptr::null_mut();
            let parsed = SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None);
            let ok = if parsed.is_ok() && !pidl.is_null() {
                let r = SHOpenFolderAndSelectItems(pidl, None, 0);
                ILFree(Some(pidl));
                r.is_ok()
            } else {
                false
            };
            if hr_init.is_ok() {
                CoUninitialize();
            }
            ok
        };
        if shell_ok {
            return Ok(());
        }
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{norm}\""))
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("폴더를 열 수 없습니다: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}
