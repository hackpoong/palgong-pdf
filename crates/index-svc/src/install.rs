//! 서비스 설치(`--install`) 및 제거(`--uninstall`).
//!
//! 종료 코드:
//! - 0: 성공
//! - 1: 잘못된 실행 인자
//! - 2: 관리자 권한 없음
//! - 3: 실행 파일 복사 또는 설치 폴더 생성 실패
//! - 4: SCM 열기 실패
//! - 5: 서비스 등록 또는 설정 실패
//! - 6: 서비스 보안 설명자(DACL) 설정 실패
//! - 7: 기존 서비스 중지 실패
//! - 8: 서비스 삭제 실패
//! - 9: 폴더 삭제 실패

use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
    ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SUCCESS, HANDLE,
};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_DELAY_UNTIL_REBOOT};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE,
    KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
};
use windows_sys::Win32::System::Services::{
    ChangeServiceConfig2W, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
    OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SetServiceObjectSecurity,
    SC_MANAGER_ALL_ACCESS, SC_STATUS_PROCESS_INFO, SERVICE_ALL_ACCESS, SERVICE_CONFIG_DESCRIPTION,
    SERVICE_CONTROL_STOP, SERVICE_DEMAND_START, SERVICE_DESCRIPTIONW, SERVICE_ERROR_NORMAL,
    SERVICE_QUERY_STATUS, SERVICE_START, SERVICE_STATUS, SERVICE_STATUS_PROCESS, SERVICE_STOP,
    SERVICE_STOPPED, SERVICE_WIN32_OWN_PROCESS,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

pub const SERVICE_NAME: &str = "PalgongIndexSvc";
pub const DISPLAY_NAME: &str = "팔공 업무도구 빠른 색인";
pub const DESCRIPTION: &str = "팔공Finder가 파일 목록을 빠르게 읽도록 돕습니다";
pub const REG_SUBKEY: &str = r"SOFTWARE\PalgongIndexSvc";
pub const REG_VAL_VERSION: &str = "Version";

/// 서비스 DACL:
/// - SY (LocalSystem): 전체 권한
/// - BA (Administrators): 전체 권한
/// - AU (Authenticated Users): 조회·열거 권한
/// - IU (대화형 사용자): SERVICE_START(RP) + SERVICE_QUERY_STATUS(LC)
const SERVICE_SDDL: &str = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;CCLCSWLOCRRC;;;AU)(A;;RPLC;;;IU)";
const SDDL_REVISION_1: u32 = 1;

pub const EXIT_OK: i32 = 0;
pub const EXIT_BAD_ARGS: i32 = 1;
pub const EXIT_NOT_ADMIN: i32 = 2;
pub const EXIT_COPY_FAILED: i32 = 3;
pub const EXIT_SCM_FAILED: i32 = 4;
pub const EXIT_CREATE_FAILED: i32 = 5;
pub const EXIT_SECURITY_FAILED: i32 = 6;
pub const EXIT_STOP_FAILED: i32 = 7;
pub const EXIT_DELETE_FAILED: i32 = 8;
pub const EXIT_REMOVE_DIR_FAILED: i32 = 9;

fn to_wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn is_elevated() -> bool {
    let mut tok: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok) } == 0 || tok.is_null() {
        return false;
    }
    let mut elev = TOKEN_ELEVATION::default();
    let mut ret = 0u32;
    let ok = unsafe {
        GetTokenInformation(
            tok,
            TokenElevation,
            (&mut elev as *mut TOKEN_ELEVATION).cast(),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret,
        )
    };
    unsafe { CloseHandle(tok) };
    ok != 0 && elev.TokenIsElevated != 0
}

fn program_files_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("ProgramFiles") {
        if !p.is_empty() {
            return PathBuf::from(p).join("PalgongIndexSvc");
        }
    }
    PathBuf::from(r"C:\Program Files\PalgongIndexSvc")
}

fn program_data_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("ProgramData") {
        if !p.is_empty() {
            return PathBuf::from(p).join("PalgongIndexSvc");
        }
    }
    PathBuf::from(r"C:\ProgramData\PalgongIndexSvc")
}

struct ScHandle(*mut core::ffi::c_void);
impl Drop for ScHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseServiceHandle(self.0);
            }
        }
    }
}

fn stop_service_and_wait(svc: *mut core::ffi::c_void) -> bool {
    let mut ssp = SERVICE_STATUS_PROCESS::default();
    let mut needed = 0u32;
    let ok = unsafe {
        QueryServiceStatusEx(
            svc,
            SC_STATUS_PROCESS_INFO,
            (&mut ssp as *mut SERVICE_STATUS_PROCESS).cast(),
            std::mem::size_of::<SERVICE_STATUS_PROCESS>() as u32,
            &mut needed,
        )
    };
    if ok != 0 && ssp.dwCurrentState == SERVICE_STOPPED {
        return true;
    }
    let mut status = SERVICE_STATUS::default();
    let _ = unsafe { ControlService(svc, SERVICE_CONTROL_STOP, &mut status) };

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        let mut cur = SERVICE_STATUS_PROCESS::default();
        let ok = unsafe {
            QueryServiceStatusEx(
                svc,
                SC_STATUS_PROCESS_INFO,
                (&mut cur as *mut SERVICE_STATUS_PROCESS).cast(),
                std::mem::size_of::<SERVICE_STATUS_PROCESS>() as u32,
                &mut needed,
            )
        };
        if ok != 0 && cur.dwCurrentState == SERVICE_STOPPED {
            return true;
        }
    }
    false
}

fn apply_service_security(svc: *mut core::ffi::c_void) -> bool {
    let sddl_w = to_wide(SERVICE_SDDL);
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        )
    } == 0
        || sd.is_null()
    {
        return false;
    }
    let ok = unsafe { SetServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, sd) };
    unsafe { LocalFree(sd) };
    ok != 0
}

fn copy_self_to(dst: &Path) -> Result<(), ()> {
    let self_exe = std::env::current_exe().map_err(|_| ())?;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|_| ())?;
    }
    if self_exe
        .to_string_lossy()
        .eq_ignore_ascii_case(&dst.to_string_lossy())
    {
        return Ok(());
    }
    for attempt in 0..10 {
        if std::fs::copy(&self_exe, dst).is_ok() {
            return Ok(());
        }
        if attempt < 9 {
            std::thread::sleep(Duration::from_millis(150));
        }
    }
    Err(())
}

fn write_installed_version(ver: &str) -> bool {
    let subkey_w = to_wide(REG_SUBKEY);
    let val_w = to_wide(REG_VAL_VERSION);
    let data_w = to_wide(ver);
    let mut hkey: HKEY = std::ptr::null_mut();
    let rc = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            subkey_w.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            std::ptr::null(),
            &mut hkey,
            std::ptr::null_mut(),
        )
    };
    if rc != ERROR_SUCCESS || hkey.is_null() {
        return false;
    }
    let byte_len = (data_w.len() * std::mem::size_of::<u16>()) as u32;
    let set_rc = unsafe {
        RegSetValueExW(
            hkey,
            val_w.as_ptr(),
            0,
            REG_SZ,
            data_w.as_ptr().cast(),
            byte_len,
        )
    };
    unsafe { RegCloseKey(hkey) };
    set_rc == ERROR_SUCCESS
}

fn delete_installed_version() {
    let subkey_w = to_wide(REG_SUBKEY);
    let rc = unsafe { RegDeleteKeyW(HKEY_LOCAL_MACHINE, subkey_w.as_ptr()) };
    let _ = rc == ERROR_SUCCESS || rc == ERROR_FILE_NOT_FOUND || rc == ERROR_PATH_NOT_FOUND;
}

pub fn install() -> i32 {
    if !is_elevated() {
        return EXIT_NOT_ADMIN;
    }

    let install_dir = program_files_dir();
    let target_exe = install_dir.join("PalgongIndexSvc.exe");

    let scm_raw = unsafe { OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_ALL_ACCESS) };
    if scm_raw.is_null() {
        return EXIT_SCM_FAILED;
    }
    let scm = ScHandle(scm_raw);

    let svc_name_w = to_wide(SERVICE_NAME);
    let existing_raw = unsafe {
        OpenServiceW(
            scm.0,
            svc_name_w.as_ptr(),
            SERVICE_STOP | SERVICE_QUERY_STATUS | SERVICE_START,
        )
    };

    if !existing_raw.is_null() {
        // 이미 등록돼 있으면 서비스가 돌고 있을 때만 멈추고 exe 파일만 새것으로 교체(재등록 안 함)
        let existing = ScHandle(existing_raw);
        if !stop_service_and_wait(existing.0) {
            return EXIT_STOP_FAILED;
        }
        if copy_self_to(&target_exe).is_err() {
            return EXIT_COPY_FAILED;
        }
        let _ = write_installed_version(crate::protocol::SVC_VERSION);
        return EXIT_OK;
    }

    let open_err = unsafe { GetLastError() };
    if open_err != ERROR_SERVICE_DOES_NOT_EXIST {
        return EXIT_SCM_FAILED;
    }

    if copy_self_to(&target_exe).is_err() {
        return EXIT_COPY_FAILED;
    }

    let display_w = to_wide(DISPLAY_NAME);
    let bin_path = format!("\"{}\" --service", target_exe.display());
    let bin_w = to_wide(&bin_path);
    let svc_raw = unsafe {
        CreateServiceW(
            scm.0,
            svc_name_w.as_ptr(),
            display_w.as_ptr(),
            SERVICE_ALL_ACCESS,
            SERVICE_WIN32_OWN_PROCESS,
            SERVICE_DEMAND_START,
            SERVICE_ERROR_NORMAL,
            bin_w.as_ptr(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(), // LocalSystem
            std::ptr::null(),
        )
    };
    if svc_raw.is_null() {
        return EXIT_CREATE_FAILED;
    }
    let svc = ScHandle(svc_raw);

    let mut desc_w = to_wide(DESCRIPTION);
    let sd_info = SERVICE_DESCRIPTIONW {
        lpDescription: desc_w.as_mut_ptr(),
    };
    if unsafe {
        ChangeServiceConfig2W(
            svc.0,
            SERVICE_CONFIG_DESCRIPTION,
            (&sd_info as *const SERVICE_DESCRIPTIONW).cast(),
        )
    } == 0
    {
        return EXIT_CREATE_FAILED;
    }

    if !apply_service_security(svc.0) {
        return EXIT_SECURITY_FAILED;
    }

    let _ = write_installed_version(crate::protocol::SVC_VERSION);
    EXIT_OK
}

fn schedule_delete_on_reboot(path: &Path) {
    let w = to_wide(&path.to_string_lossy());
    unsafe {
        MoveFileExW(w.as_ptr(), std::ptr::null(), MOVEFILE_DELAY_UNTIL_REBOOT);
    }
}

pub fn uninstall() -> i32 {
    if !is_elevated() {
        return EXIT_NOT_ADMIN;
    }

    let scm_raw = unsafe { OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_ALL_ACCESS) };
    if scm_raw.is_null() {
        return EXIT_SCM_FAILED;
    }
    let scm = ScHandle(scm_raw);

    let svc_name_w = to_wide(SERVICE_NAME);
    let svc_raw = unsafe { OpenServiceW(scm.0, svc_name_w.as_ptr(), SERVICE_ALL_ACCESS) };
    if !svc_raw.is_null() {
        let svc = ScHandle(svc_raw);
        if !stop_service_and_wait(svc.0) {
            return EXIT_STOP_FAILED;
        }
        if unsafe { DeleteService(svc.0) } == 0 {
            return EXIT_DELETE_FAILED;
        }
    } else if unsafe { GetLastError() } != ERROR_SERVICE_DOES_NOT_EXIST {
        return EXIT_SCM_FAILED;
    }

    let pf_dir = program_files_dir();
    if pf_dir.exists() && std::fs::remove_dir_all(&pf_dir).is_err() {
        // 실행 중인 파일이면 재부팅 시 삭제 예약
        let exe = pf_dir.join("PalgongIndexSvc.exe");
        if exe.exists() {
            schedule_delete_on_reboot(&exe);
        }
        schedule_delete_on_reboot(&pf_dir);
    }

    let pd_dir = program_data_dir();
    if pd_dir.exists() && std::fs::remove_dir_all(&pd_dir).is_err() {
        return EXIT_REMOVE_DIR_FAILED;
    }

    delete_installed_version();
    EXIT_OK
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_registry_constants_valid() {
        assert_eq!(REG_SUBKEY, r"SOFTWARE\PalgongIndexSvc");
        assert_eq!(REG_VAL_VERSION, "Version");
        assert!(!crate::protocol::SVC_VERSION.is_empty());
        assert!(!to_wide(crate::protocol::SVC_VERSION).is_empty());
    }
}
