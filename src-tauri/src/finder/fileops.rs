//! 파일 관리 (6-3차): 이동·복사·휴지통·되돌리기·이름 바꾸기.
//! 모두 Windows 파일 작업(IFileOperation)으로 해서 충돌·사용 중 안내를 Windows 창이 맡는다.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedPath {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpResult {
    /// 이동·이름 바꾸기: 옛 경로 → 새 경로 (새 경로를 확실히 모르면 to = "")
    pub moved: Vec<MovedPath>,
    /// 휴지통으로 간(또는 되살린) 경로
    pub done: Vec<String>,
    /// 사용자가 Windows 창에서 취소했거나 일부 실패
    pub aborted: bool,
}

pub fn missing_paths(paths: &[String]) -> Vec<String> {
    paths.iter().filter(|p| !Path::new(p).exists()).cloned().collect()
}

fn name_of(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub fn valid_new_name(name: &str) -> Result<String, String> {
    let n = name.trim().trim_end_matches('.').to_string();
    if n.is_empty() {
        return Err("이름을 입력하세요.".to_string());
    }
    if n.chars().any(|c| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 32) {
        return Err("이름에는 \\ / : * ? \" < > | 를 쓸 수 없습니다.".to_string());
    }
    Ok(n)
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName, FOFX_RECYCLEONDELETE,
        FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOCONFIRMMKDIR, FILEOPERATION_FLAGS,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(&s.replace('/', "\\"))
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn item(path: &str) -> Result<IShellItem, String> {
        let w = wide(path);
        unsafe { SHCreateItemFromParsingName(PCWSTR(w.as_ptr()), None) }
            .map_err(|_| format!("파일을 찾을 수 없습니다: {}", name_of(path)))
    }

    fn new_op(hwnd: isize, flags: u32) -> Result<IFileOperation, String> {
        let op: IFileOperation = unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_ALL) }
            .map_err(|e| format!("파일 작업을 시작하지 못했습니다: {e}"))?;
        unsafe {
            if hwnd != 0 {
                let _ = op.SetOwnerWindow(HWND(hwnd as *mut core::ffi::c_void));
            }
            op.SetOperationFlags(FILEOPERATION_FLAGS(flags))
                .map_err(|e| format!("파일 작업 설정 실패: {e}"))?;
        }
        Ok(op)
    }

    fn run(op: &IFileOperation) -> Result<bool, String> {
        let res = unsafe { op.PerformOperations() };
        let aborted = unsafe { op.GetAnyOperationsAborted() }.map(|b| b.as_bool()).unwrap_or(false);
        match res {
            Ok(()) => Ok(aborted),
            // 사용자가 취소하면 오류가 날 수 있다 → 취소로 본다
            Err(_) if aborted => Ok(true),
            Err(e) => Err(format!("파일 작업 실패: {}", e.message())),
        }
    }

    pub fn with_com<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let _g = ComGuard(hr.is_ok());
        f()
    }

    pub fn move_or_copy(hwnd: isize, paths: &[String], dest: &str, copy: bool) -> Result<OpResult, String> {
        with_com(|| {
            let op = new_op(hwnd, FOF_ALLOWUNDO.0 | FOF_NOCONFIRMMKDIR.0)?;
            let dest_item = item(dest)?;
            for p in paths {
                let it = item(p)?;
                unsafe {
                    if copy {
                        op.CopyItem(&it, &dest_item, PCWSTR::null(), None)
                    } else {
                        op.MoveItem(&it, &dest_item, PCWSTR::null(), None)
                    }
                }
                .map_err(|e| format!("파일 작업 준비 실패: {e}"))?;
            }
            let aborted = run(&op)?;
            let mut out = OpResult { aborted, ..Default::default() };
            for p in paths {
                let target = Path::new(dest).join(name_of(p));
                if copy {
                    if target.exists() {
                        out.done.push(target.to_string_lossy().into_owned());
                    }
                } else if !Path::new(p).exists() {
                    let to = if target.exists() { target.to_string_lossy().into_owned() } else { String::new() };
                    out.moved.push(MovedPath { from: p.clone(), to });
                }
            }
            Ok(out)
        })
    }

    pub fn recycle(hwnd: isize, paths: &[String]) -> Result<OpResult, String> {
        with_com(|| {
            let op = new_op(hwnd, FOF_ALLOWUNDO.0 | FOF_NOCONFIRMATION.0 | FOFX_RECYCLEONDELETE.0)?;
            for p in paths {
                let it = item(p)?;
                unsafe { op.DeleteItem(&it, None) }.map_err(|e| format!("삭제 준비 실패: {e}"))?;
            }
            let aborted = run(&op)?;
            let done = paths.iter().filter(|p| !Path::new(p).exists()).cloned().collect();
            Ok(OpResult { done, aborted, ..Default::default() })
        })
    }

    pub fn rename(hwnd: isize, path: &str, new_name: &str) -> Result<OpResult, String> {
        with_com(|| {
            let op = new_op(hwnd, FOF_ALLOWUNDO.0)?;
            let it = item(path)?;
            let w = wide(new_name);
            unsafe { op.RenameItem(&it, PCWSTR(w.as_ptr()), None) }
                .map_err(|e| format!("이름 바꾸기 준비 실패: {e}"))?;
            let aborted = run(&op)?;
            let mut out = OpResult { aborted, ..Default::default() };
            let target: PathBuf = Path::new(path).with_file_name(new_name);
            if target.exists() && (!Path::new(path).exists() || path.eq_ignore_ascii_case(&target.to_string_lossy())) {
                out.moved.push(MovedPath { from: path.to_string(), to: target.to_string_lossy().into_owned() });
            }
            Ok(out)
        })
    }

    /// 휴지통에서 되살리기: 휴지통 안에서 원래 위치·이름이 같은 가장 최근 항목을 원래 폴더로 옮긴다
    pub fn restore(hwnd: isize, paths: &[String]) -> Result<OpResult, String> {
        use windows::Win32::UI::Shell::{
            BHID_EnumItems, FOLDERID_RecycleBinFolder, IEnumShellItems, IShellItem2,
            SHGetKnownFolderItem, KF_FLAG_DEFAULT, SIGDN_NORMALDISPLAY,
        };
        use windows::Win32::Foundation::PROPERTYKEY;
        // System.Recycle.DeletedFrom / DateDeleted
        const FMTID_DISPLACED: windows::core::GUID =
            windows::core::GUID::from_u128(0x9b174b33_40ff_11d2_a27e_00c04fc30871);
        let key_from = PROPERTYKEY { fmtid: FMTID_DISPLACED, pid: 2 };
        let key_date = PROPERTYKEY { fmtid: FMTID_DISPLACED, pid: 3 };

        with_com(|| {
            let bin: IShellItem = unsafe { SHGetKnownFolderItem(&FOLDERID_RecycleBinFolder, KF_FLAG_DEFAULT, None) }
                .map_err(|e| format!("휴지통을 열지 못했습니다: {e}"))?;
            let en: IEnumShellItems = unsafe { bin.BindToHandler(None, &BHID_EnumItems) }
                .map_err(|e| format!("휴지통을 읽지 못했습니다: {e}"))?;
            // (원래 경로 소문자) → (날짜, 항목)
            let wanted: Vec<String> = paths.iter().map(|p| p.to_lowercase()).collect();
            let mut best: Vec<Option<(u64, IShellItem)>> = vec![None; paths.len()];
            loop {
                let mut slot = [None];
                let mut fetched = 0u32;
                let hr = unsafe { en.Next(&mut slot, Some(&mut fetched)) };
                if hr.is_err() || fetched == 0 {
                    break;
                }
                let Some(it) = slot[0].take() else { break };
                let Ok(it2) = it.cast::<IShellItem2>() else { continue };
                let from = unsafe { it2.GetString(&key_from) }
                    .ok()
                    .map(|p| unsafe { p.to_string().unwrap_or_default() })
                    .unwrap_or_default();
                let name = unsafe { it.GetDisplayName(SIGDN_NORMALDISPLAY) }
                    .ok()
                    .map(|p| unsafe { p.to_string().unwrap_or_default() })
                    .unwrap_or_default();
                if from.is_empty() || name.is_empty() {
                    continue;
                }
                let full = Path::new(&from).join(&name).to_string_lossy().to_lowercase();
                // 확장자 숨김 설정이면 표시 이름에 확장자가 없을 수 있다
                let idx = wanted.iter().position(|w| {
                    *w == full || Path::new(w).file_stem().map(|s| s.to_string_lossy().to_lowercase())
                        == Some(name.to_lowercase()) && Path::new(w).parent().map(|d| d.to_string_lossy().to_lowercase())
                        == Some(from.to_lowercase())
                });
                let Some(idx) = idx else { continue };
                let date = unsafe { it2.GetUInt64(&key_date) }.unwrap_or(0);
                if best[idx].as_ref().map(|(d, _)| date > *d).unwrap_or(true) {
                    best[idx] = Some((date, it));
                }
            }
            let op = new_op(hwnd, FOF_ALLOWUNDO.0 | FOF_NOCONFIRMMKDIR.0)?;
            let mut any = false;
            for (i, b) in best.iter().enumerate() {
                let Some((_, it)) = b else { continue };
                let parent = Path::new(&paths[i]).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
                let Ok(dest) = item(&parent) else { continue };
                let w = wide(&name_of(&paths[i]));
                if unsafe { op.MoveItem(it, &dest, PCWSTR(w.as_ptr()), None) }.is_ok() {
                    any = true;
                }
            }
            if !any {
                return Err("휴지통에서 찾지 못했습니다. 휴지통에서 직접 되살려 주세요.".to_string());
            }
            let aborted = run(&op)?;
            let done = paths.iter().filter(|p| Path::new(p).exists()).cloned().collect();
            Ok(OpResult { done, aborted, ..Default::default() })
        })
    }
}

#[cfg(windows)]
pub use win::{move_or_copy, recycle, rename, restore};

#[cfg(windows)]
pub fn with_com_pub<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    win::with_com(f)
}
