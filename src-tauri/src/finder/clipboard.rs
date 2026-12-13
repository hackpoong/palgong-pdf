use std::path::Path;

#[cfg(windows)]
mod win_impl {
    use std::ffi::OsStr;
    use std::mem::{size_of, ManuallyDrop};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{fence, AtomicU32, Ordering};

    use finder_core::paths::normalize_path_str;
    use windows::core::{w, IUnknown, IUnknown_Vtbl, Interface, BOOL, GUID, HRESULT};
    use windows::Win32::Foundation::{
        DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, E_NOINTERFACE,
        E_POINTER, GlobalFree, HANDLE, HGLOBAL, POINT, S_OK,
    };
    use windows::Win32::System::Com::{
        IDataObject, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
    };
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
        SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows::Win32::System::Ole::{
        DoDragDrop, IDropSource, IDropSource_Vtbl, OleInitialize, OleUninitialize, DROPEFFECT,
        DROPEFFECT_COPY, DROPEFFECT_MOVE,
    };
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Shell::{SHCreateDataObject, SHDoDragDrop, DROPFILES};

    const CF_UNICODETEXT: u32 = 13;
    const CF_HDROP: u32 = 15;

    struct ClipGuard;
    impl Drop for ClipGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn open_clipboard() -> Result<ClipGuard, String> {
        for _ in 0..8 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(ClipGuard);
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        Err("클립보드를 열 수 없습니다.".to_string())
    }

    unsafe fn alloc_global_bytes(data: &[u8]) -> Result<HGLOBAL, String> {
        let hglobal = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, data.len())
            .map_err(|e| format!("메모리 할당 실패: {e}"))?;
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            let _ = GlobalFree(Some(hglobal));
            return Err("메모리 잠금 실패".to_string());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
        let _ = GlobalUnlock(hglobal);
        Ok(hglobal)
    }

    fn build_dropfiles_hglobal(paths: &[String]) -> Result<HGLOBAL, String> {
        let mut valid_paths: Vec<String> = Vec::new();
        for raw in paths {
            let norm = normalize_path_str(Path::new(raw));
            if !norm.is_empty() && Path::new(&norm).exists() {
                valid_paths.push(norm);
            }
        }
        if valid_paths.is_empty() {
            return Err("복사할 유효한 파일이 없습니다.".to_string());
        }

        let mut wide_paths: Vec<u16> = Vec::new();
        for p in &valid_paths {
            wide_paths.extend(OsStr::new(p).encode_wide());
            wide_paths.push(0);
        }
        wide_paths.push(0);

        let header_size = size_of::<DROPFILES>();
        let total_size = header_size + wide_paths.len() * 2;
        let hglobal = unsafe {
            GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_size)
                .map_err(|e| format!("클립보드 메모리 할당 실패: {e}"))?
        };
        unsafe {
            let ptr = GlobalLock(hglobal);
            if ptr.is_null() {
                let _ = GlobalFree(Some(hglobal));
                return Err("클립보드 메모리 잠금 실패".to_string());
            }
            let df = DROPFILES {
                pFiles: header_size as u32,
                pt: POINT { x: 0, y: 0 },
                fNC: BOOL(0),
                fWide: BOOL(1),
            };
            std::ptr::write(ptr as *mut DROPFILES, df);
            let dst = (ptr as *mut u8).add(header_size) as *mut u16;
            std::ptr::copy_nonoverlapping(wide_paths.as_ptr(), dst, wide_paths.len());
            let _ = GlobalUnlock(hglobal);
        }
        Ok(hglobal)
    }

    pub fn copy_files(paths: &[String], cut: bool) -> Result<(), String> {
        let h_drop = build_dropfiles_hglobal(paths)?;
        // 잘라내기(6-3차): 탐색기에 붙여넣으면 이동
        let copy_effect = if cut { DROPEFFECT_MOVE.0 } else { DROPEFFECT_COPY.0 }.to_le_bytes();
        let h_effect = match unsafe { alloc_global_bytes(&copy_effect) } {
            Ok(h) => h,
            Err(e) => {
                unsafe {
                    let _ = GlobalFree(Some(h_drop));
                }
                return Err(e);
            }
        };

        let _guard = match open_clipboard() {
            Ok(g) => g,
            Err(e) => {
                unsafe {
                    let _ = GlobalFree(Some(h_drop));
                    let _ = GlobalFree(Some(h_effect));
                }
                return Err(e);
            }
        };

        unsafe {
            if EmptyClipboard().is_err() {
                let _ = GlobalFree(Some(h_drop));
                let _ = GlobalFree(Some(h_effect));
                return Err("클립보드를 비우지 못했습니다.".to_string());
            }
            if SetClipboardData(CF_HDROP, Some(HANDLE(h_drop.0))).is_err() {
                let _ = GlobalFree(Some(h_drop));
                let _ = GlobalFree(Some(h_effect));
                return Err("클립보드에 파일을 넣지 못했습니다.".to_string());
            }
            let pref_fmt = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            if pref_fmt == 0
                || SetClipboardData(pref_fmt, Some(HANDLE(h_effect.0))).is_err()
            {
                // h_drop 소유권은 이미 OS에 넘어갔으므로 h_effect만 해제
                let _ = GlobalFree(Some(h_effect));
            }
        }
        Ok(())
    }

    pub fn copy_text(text: &str) -> Result<(), String> {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        let bytes =
            unsafe { std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2) };
        let h_text = unsafe { alloc_global_bytes(bytes)? };

        let _guard = match open_clipboard() {
            Ok(g) => g,
            Err(e) => {
                unsafe {
                    let _ = GlobalFree(Some(h_text));
                }
                return Err(e);
            }
        };

        unsafe {
            if EmptyClipboard().is_err() {
                let _ = GlobalFree(Some(h_text));
                return Err("클립보드를 비우지 못했습니다.".to_string());
            }
            if SetClipboardData(CF_UNICODETEXT, Some(HANDLE(h_text.0))).is_err() {
                let _ = GlobalFree(Some(h_text));
                return Err("클립보드에 텍스트를 넣지 못했습니다.".to_string());
            }
        }
        Ok(())
    }

    /// 클립보드 글자 읽기 (검색창 우클릭 「붙여넣기」)
    pub fn read_text() -> Result<String, String> {
        let _guard = open_clipboard()?;
        unsafe {
            let Ok(h) = GetClipboardData(CF_UNICODETEXT) else {
                return Ok(String::new());
            };
            let hg = HGLOBAL(h.0);
            let p = GlobalLock(hg) as *const u16;
            if p.is_null() {
                return Ok(String::new());
            }
            let mut len = 0usize;
            while len < 1_000_000 && *p.add(len) != 0 {
                len += 1;
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
            let _ = GlobalUnlock(hg);
            Ok(text)
        }
    }

    #[repr(C)]
    struct FileDropSource {
        vtable: *const IDropSource_Vtbl,
        ref_count: AtomicU32,
    }

    unsafe extern "system" fn drop_source_qi(
        this: *mut core::ffi::c_void,
        iid: *const GUID,
        interface: *mut *mut core::ffi::c_void,
    ) -> HRESULT {
        if interface.is_null() {
            return E_POINTER;
        }
        if iid.is_null() {
            *interface = std::ptr::null_mut();
            return E_NOINTERFACE;
        }
        let g = &*iid;
        if *g == IUnknown::IID || *g == IDropSource::IID {
            let obj = &*(this as *const FileDropSource);
            obj.ref_count.fetch_add(1, Ordering::Relaxed);
            *interface = this;
            S_OK
        } else {
            *interface = std::ptr::null_mut();
            E_NOINTERFACE
        }
    }

    unsafe extern "system" fn drop_source_add_ref(this: *mut core::ffi::c_void) -> u32 {
        let obj = &*(this as *const FileDropSource);
        obj.ref_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    unsafe extern "system" fn drop_source_release(this: *mut core::ffi::c_void) -> u32 {
        let obj = &*(this as *const FileDropSource);
        let prev = obj.ref_count.fetch_sub(1, Ordering::Release);
        if prev == 1 {
            fence(Ordering::Acquire);
            drop(Box::from_raw(this as *mut FileDropSource));
        }
        prev - 1
    }

    unsafe extern "system" fn drop_source_query_continue(
        _this: *mut core::ffi::c_void,
        fescapepressed: BOOL,
        grfkeystate: MODIFIERKEYS_FLAGS,
    ) -> HRESULT {
        if fescapepressed.as_bool() {
            return DRAGDROP_S_CANCEL;
        }
        if (grfkeystate & MK_LBUTTON) == MODIFIERKEYS_FLAGS(0) {
            return DRAGDROP_S_DROP;
        }
        S_OK
    }

    unsafe extern "system" fn drop_source_give_feedback(
        _this: *mut core::ffi::c_void,
        _dweffect: DROPEFFECT,
    ) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }

    static FILE_DROP_SOURCE_VTBL: IDropSource_Vtbl = IDropSource_Vtbl {
        base__: IUnknown_Vtbl {
            QueryInterface: drop_source_qi,
            AddRef: drop_source_add_ref,
            Release: drop_source_release,
        },
        QueryContinueDrag: drop_source_query_continue,
        GiveFeedback: drop_source_give_feedback,
    };

    fn new_drop_source() -> IDropSource {
        let raw = Box::into_raw(Box::new(FileDropSource {
            vtable: &FILE_DROP_SOURCE_VTBL,
            ref_count: AtomicU32::new(1),
        }));
        unsafe { IDropSource::from_raw(raw as *mut core::ffi::c_void) }
    }

    fn set_hglobal_on_data_object(
        data_obj: &IDataObject,
        cf_format: u16,
        hglobal: HGLOBAL,
    ) -> Result<(), String> {
        let fmt = FORMATETC {
            cfFormat: cf_format,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let medium = STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: hglobal },
            pUnkForRelease: ManuallyDrop::new(None),
        };
        let res = unsafe { data_obj.SetData(&fmt, &medium, true) };
        if let Err(e) = res {
            unsafe {
                let _ = GlobalFree(Some(hglobal));
            }
            return Err(format!("끌기 데이터 설정 실패: {e}"));
        }
        Ok(())
    }

    fn create_drag_data_object(paths: &[String]) -> Result<IDataObject, String> {
        let h_drop = build_dropfiles_hglobal(paths)?;
        let data_obj: IDataObject = unsafe { SHCreateDataObject(None, None, None) }
            .map_err(|e| {
                unsafe {
                    let _ = GlobalFree(Some(h_drop));
                }
                format!("SHCreateDataObject 실패: {e}")
            })?;

        set_hglobal_on_data_object(&data_obj, CF_HDROP as u16, h_drop)?;
        // 6-3차: 끌어 놓기는 탐색기와 같게(같은 드라이브 이동, 다른 드라이브 복사, Ctrl 복사, Shift 이동).
        // 그래서 「Preferred DropEffect」를 넣지 않고 받는 쪽 규칙에 맡긴다.
        Ok(data_obj)
    }

    /// 셸(탐색기)이 쓰는 것과 같은 데이터 개체. 폴더가 달라도 된다
    fn shell_data_object(paths: &[String]) -> Result<IDataObject, String> {
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::Common::ITEMIDLIST;
        use windows::Win32::UI::Shell::{
            ILFree, IShellItemArray, SHCreateShellItemArrayFromIDLists, SHParseDisplayName, BHID_DataObject,
        };
        struct Pidls(Vec<*mut ITEMIDLIST>);
        impl Drop for Pidls {
            fn drop(&mut self) {
                for p in &self.0 {
                    unsafe { ILFree(Some(*p as *const ITEMIDLIST)) };
                }
            }
        }
        let mut pidls = Pidls(Vec::with_capacity(paths.len()));
        for p in paths {
            let w: Vec<u16> = OsStr::new(&p.replace('/', "\\")).encode_wide().chain(std::iter::once(0)).collect();
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            unsafe { SHParseDisplayName(PCWSTR(w.as_ptr()), None, &mut pidl, 0, None) }
                .map_err(|e| format!("셸 항목을 만들지 못했습니다: {e}"))?;
            pidls.0.push(pidl);
        }
        let list: Vec<*const ITEMIDLIST> = pidls.0.iter().map(|p| *p as *const ITEMIDLIST).collect();
        let arr: IShellItemArray = unsafe { SHCreateShellItemArrayFromIDLists(&list) }
            .map_err(|e| format!("셸 항목 묶음 실패: {e}"))?;
        unsafe { arr.BindToHandler(None, &BHID_DataObject) }.map_err(|e| format!("셸 데이터 개체 실패: {e}"))
    }

    /// 반드시 메인 UI(STA) 스레드에서 호출해야 한다
    pub fn start_drag_on_main_thread(paths: &[String]) -> Result<bool, String> {
        struct OleGuard(bool);
        impl Drop for OleGuard {
            fn drop(&mut self) {
                if self.0 {
                    unsafe { OleUninitialize() };
                }
            }
        }

        let hr_ole = unsafe { OleInitialize(None) };
        let _ole = OleGuard(hr_ole.is_ok());

        // 6-3차: 탐색기와 같은 끌기(파일 아이콘·그림 미리보기·개수·이동/복사 안내가 포인터를 따라감).
        // 셸 데이터 개체를 못 만들면 예전 방식으로
        if let Ok(shell_obj) = shell_data_object(paths) {
            // 그림 파일도 미리보기 대신 Windows 아이콘 + 개수 (실패하면 Windows 기본 그림)
            let _ = crate::finder::dragimage::set_icon_drag_image(&shell_obj, paths);
            let res = unsafe {
                SHDoDragDrop(None, &shell_obj, None, DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_MOVE.0))
            };
            return match res {
                // 탐색기가 직접 옮기면 결과가 「없음」으로 오기도 해서, 원본이 사라졌는지도 본다
                Ok(eff) => Ok(eff.0 != 0 || paths.iter().any(|p| !Path::new(p).exists())),
                Err(e) => Err(format!("끌기 실패: {e}")),
            };
        }

        let data_obj = create_drag_data_object(paths)?;
        let drop_source = new_drop_source();
        let mut effect = DROPEFFECT(0);

        let hr = unsafe {
            DoDragDrop(&data_obj, &drop_source, DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_MOVE.0), &mut effect)
        };
        if hr == DRAGDROP_S_DROP {
            Ok(true)
        } else if hr == DRAGDROP_S_CANCEL {
            Ok(false)
        } else {
            Err(format!("DoDragDrop 실패: 0x{:08X}", hr.0 as u32))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::Win32::System::Ole::ReleaseStgMedium;

        #[test]
        fn test_sh_create_data_object_hdrop_roundtrip() {
            let tmp = std::env::temp_dir().join(format!("pf_drag_test_{}.txt", std::process::id()));
            std::fs::write(&tmp, b"test").unwrap();
            let path_str = tmp.to_string_lossy().into_owned();

            let hr_ole = unsafe { OleInitialize(None) };
            let data_obj = create_drag_data_object(&[path_str]).unwrap();
            let fmt = FORMATETC {
                cfFormat: CF_HDROP as u16,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            };
            let mut med = unsafe { data_obj.GetData(&fmt) }.unwrap();
            assert_eq!(med.tymed, TYMED_HGLOBAL.0 as u32);
            unsafe { ReleaseStgMedium(&mut med) };
            if hr_ole.is_ok() {
                unsafe { OleUninitialize() };
            }
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn copy_files(paths: &[String], cut: bool) -> Result<(), String> {
    if paths.is_empty() {
        return Err("복사할 파일이 없습니다.".to_string());
    }
    #[cfg(windows)]
    {
        win_impl::copy_files(paths, cut)
    }
    #[cfg(not(windows))]
    {
        let _ = (paths, cut);
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}

pub fn copy_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Err("복사할 내용이 없습니다.".to_string());
    }
    #[cfg(windows)]
    {
        win_impl::copy_text(text)
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}

pub fn read_text() -> Result<String, String> {
    #[cfg(windows)]
    {
        win_impl::read_text()
    }
    #[cfg(not(windows))]
    {
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}

pub fn validate_existing_paths(paths: &[String]) -> Result<Vec<String>, String> {
    let valid: Vec<String> = paths
        .iter()
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .cloned()
        .collect();
    if valid.is_empty() {
        Err("끌 수 있는 유효한 파일이 없습니다.".to_string())
    } else {
        Ok(valid)
    }
}

pub fn start_drag_on_main_thread(paths: &[String]) -> Result<bool, String> {
    #[cfg(windows)]
    {
        win_impl::start_drag_on_main_thread(paths)
    }
    #[cfg(not(windows))]
    {
        let _ = paths;
        Err("지원하지 않는 운영체제입니다.".to_string())
    }
}
