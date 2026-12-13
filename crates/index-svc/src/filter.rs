//! 다른 사용자 프로필 폴더(C:\Users\<다른 사람>) 아래 항목을 걸러내는 모듈.

use std::collections::HashMap;

use crate::protocol::EnumRecord;

const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;

/// 요청한 클라이언트 사용자 기준으로 차단할 프로필 경로 판정기.
#[derive(Debug, Clone, Default)]
pub struct ProfileFilter {
    /// 기본 프로필 루트 (예: "c:\\users")
    profiles_dir: Option<String>,
    /// 요청한 사용자의 프로필 경로 (예: "c:\\users\\alice")
    self_profile: Option<String>,
    /// 요청한 사용자의 프로필 폴더명 (예: "alice")
    self_folder_name: Option<String>,
    /// 다른 사용자의 프로필 경로 목록 (소문자, 끝 역슬래시 없음)
    other_profiles: Vec<String>,
}

fn normalize_no_trailing_slash(p: &str) -> String {
    let mut s = p.trim().replace('/', "\\").to_lowercase();
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s
}

fn is_path_equal_or_under(path_lower: &str, ancestor_lower: &str) -> bool {
    if ancestor_lower.is_empty() || path_lower.is_empty() {
        return false;
    }
    if path_lower == ancestor_lower {
        return true;
    }
    if ancestor_lower.ends_with('\\') {
        path_lower.starts_with(ancestor_lower)
    } else {
        path_lower.starts_with(ancestor_lower)
            && path_lower.as_bytes().get(ancestor_lower.len()) == Some(&b'\\')
    }
}

impl ProfileFilter {
    pub fn from_paths(
        profiles_dir: Option<&str>,
        self_profile: Option<&str>,
        other_profiles: &[String],
    ) -> Self {
        let profiles_dir = profiles_dir
            .map(normalize_no_trailing_slash)
            .filter(|s| !s.is_empty());
        let self_profile = self_profile
            .map(normalize_no_trailing_slash)
            .filter(|s| !s.is_empty());
        let self_folder_name = self_profile
            .as_deref()
            .and_then(|s| s.rsplit('\\').next())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let others = other_profiles
            .iter()
            .map(|p| normalize_no_trailing_slash(p))
            .filter(|s| !s.is_empty() && self_profile.as_deref() != Some(s.as_str()))
            .collect();
        Self {
            profiles_dir,
            self_profile,
            self_folder_name,
            other_profiles: others,
        }
    }

    /// 해당 볼륨에서 차단할 다른 사용자 프로필이 있을 수 있는지 확인.
    pub fn has_blocked_on_volume(&self, volume: char) -> bool {
        let vol_prefix = format!("{}:\\", volume.to_ascii_lowercase());
        if let Some(pd) = &self.profiles_dir {
            if pd.starts_with(&vol_prefix) {
                return true;
            }
        }
        self.other_profiles.iter().any(|p| p.starts_with(&vol_prefix))
    }

    /// 이 경로가 다른 사용자 프로필 폴더(또는 그 하위)면 true를 반환한다.
    /// (자기 자신 프로필 및 `Public`·`Default` 공용·기본 폴더 외 `profiles_dir` 직계 폴더도 차단)
    pub fn is_path_blocked(&self, path: &str) -> bool {
        let norm = normalize_no_trailing_slash(path);
        if norm.is_empty() {
            return false;
        }
        if let Some(self_p) = &self.self_profile {
            if is_path_equal_or_under(&norm, self_p) {
                return false;
            }
        }
        if self
            .other_profiles
            .iter()
            .any(|other| is_path_equal_or_under(&norm, other))
        {
            return true;
        }
        if let Some(pd) = &self.profiles_dir {
            if let Some(rest) = norm.strip_prefix(pd.as_str()) {
                if let Some(after_slash) = rest.strip_prefix('\\') {
                    let first_seg = after_slash.split('\\').next().unwrap_or("");
                    if !first_seg.is_empty() {
                        let is_self = self
                            .self_folder_name
                            .as_deref()
                            .is_some_and(|sf| sf == first_seg);
                        let is_shared = matches!(
                            first_seg,
                            "public" | "default" | "default user" | "all users"
                        );
                        if !is_self && !is_shared {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }
}

/// MFT 열거 결과에서 다른 사용자 프로필 아래 항목의 인덱스를 걸러낸다.
pub fn filter_mft_entries(
    volume: char,
    root_ref: u64,
    entries: &[EnumRecord],
    filter: &ProfileFilter,
) -> Vec<usize> {
    if !filter.has_blocked_on_volume(volume) {
        return (0..entries.len()).collect();
    }

    // MFT 파일 참조 번호는 상위 16비트가 시퀀스 번호, 하위 48비트가 인덱스일 수 있으므로
    // `FSCTL_ENUM_USN_DATA`가 반환한 64비트 값 그대로 매칭하고(동일 볼륨 내 일관),
    // 루트 참조는 64비트와 하위 48비트 모두 비교한다.
    let root_48 = root_ref & 0x0000_FFFF_FFFF_FFFF;
    let mut dir_map: HashMap<u64, (u64, &str)> = HashMap::new();
    for e in entries {
        if (e.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            dir_map.insert(e.file_ref, (e.parent_ref, e.name.as_str()));
        }
    }

    let vol_root = format!("{}:\\", volume.to_ascii_uppercase());
    let mut dir_path_cache: HashMap<u64, Option<String>> = HashMap::new();
    let mut dir_blocked_cache: HashMap<u64, bool> = HashMap::new();

    fn resolve_dir_path(
        dir_ref: u64,
        root_ref: u64,
        root_48: u64,
        vol_root: &str,
        dir_map: &HashMap<u64, (u64, &str)>,
        cache: &mut HashMap<u64, Option<String>>,
        depth: usize,
    ) -> Option<String> {
        if dir_ref == root_ref || (dir_ref & 0x0000_FFFF_FFFF_FFFF) == root_48 {
            return Some(vol_root.to_string());
        }
        if let Some(cached) = cache.get(&dir_ref) {
            return cached.clone();
        }
        if depth > 256 {
            return None;
        }
        let Some(&(parent_ref, name)) = dir_map.get(&dir_ref) else {
            cache.insert(dir_ref, None);
            return None;
        };
        if parent_ref == dir_ref {
            cache.insert(dir_ref, None);
            return None;
        }
        let parent_path = resolve_dir_path(
            parent_ref,
            root_ref,
            root_48,
            vol_root,
            dir_map,
            cache,
            depth + 1,
        )?;
        let full = if parent_path.ends_with('\\') {
            format!("{parent_path}{name}")
        } else {
            format!("{parent_path}\\{name}")
        };
        cache.insert(dir_ref, Some(full.clone()));
        Some(full)
    }

    let mut is_dir_blocked = |dir_ref: u64| -> bool {
        if dir_ref == root_ref || (dir_ref & 0x0000_FFFF_FFFF_FFFF) == root_48 {
            return false;
        }
        if let Some(&b) = dir_blocked_cache.get(&dir_ref) {
            return b;
        }
        let blocked = match resolve_dir_path(
            dir_ref,
            root_ref,
            root_48,
            &vol_root,
            &dir_map,
            &mut dir_path_cache,
            0,
        ) {
            Some(path) => filter.is_path_blocked(&path),
            None => false,
        };
        dir_blocked_cache.insert(dir_ref, blocked);
        blocked
    };

    let mut kept = Vec::with_capacity(entries.len());
    for (idx, e) in entries.iter().enumerate() {
        if (e.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            if !is_dir_blocked(e.file_ref) {
                kept.push(idx);
            }
        } else if !is_dir_blocked(e.parent_ref) {
            kept.push(idx);
        }
    }
    kept
}

#[cfg(windows)]
pub fn resolve_client_profile_filter(
    pipe_handle: windows_sys::Win32::Foundation::HANDLE,
) -> Result<ProfileFilter, ()> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW;
    use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_EXPAND_SZ, REG_SZ,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn wide_to_string(w: &[u16]) -> String {
        let len = w.iter().position(|&c| c == 0).unwrap_or(w.len());
        OsString::from_wide(&w[..len]).to_string_lossy().into_owned()
    }

    fn expand_env(raw: &str) -> String {
        let wide: Vec<u16> = std::ffi::OsStr::new(raw)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut buf = vec![0u16; 512];
        let n = unsafe { ExpandEnvironmentStringsW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
        if n == 0 || n as usize > buf.len() {
            return raw.to_string();
        }
        wide_to_string(&buf)
    }

    fn reg_query_str(hkey: HKEY, name: &str) -> Option<String> {
        let name_w: Vec<u16> = std::ffi::OsStr::new(name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut ty = 0u32;
        let mut buf = [0u8; 2048];
        let mut len = buf.len() as u32;
        let rc = unsafe {
            RegQueryValueExW(
                hkey,
                name_w.as_ptr(),
                std::ptr::null_mut(),
                &mut ty,
                buf.as_mut_ptr(),
                &mut len,
            )
        };
        if rc != 0 || (ty != REG_SZ && ty != REG_EXPAND_SZ) {
            return None;
        }
        let u16s: Vec<u16> = buf[..(len as usize / 2) * 2]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let s = wide_to_string(&u16s);
        Some(if ty == REG_EXPAND_SZ { expand_env(&s) } else { s })
    }

    let mut pid = 0u32;
    if unsafe { GetNamedPipeClientProcessId(pipe_handle, &mut pid) } == 0 || pid == 0 {
        return Err(());
    }
    let proc_h: HANDLE = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if proc_h.is_null() {
        return Err(());
    }
    let mut token_h: HANDLE = std::ptr::null_mut();
    let ok_tok = unsafe { OpenProcessToken(proc_h, TOKEN_QUERY, &mut token_h) };
    unsafe { CloseHandle(proc_h) };
    if ok_tok == 0 || token_h.is_null() {
        return Err(());
    }

    let mut needed = 0u32;
    unsafe { GetTokenInformation(token_h, TokenUser, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
        unsafe { CloseHandle(token_h) };
        return Err(());
    }
    let mut tok_buf = vec![0u8; needed as usize];
    let ok_info = unsafe {
        GetTokenInformation(
            token_h,
            TokenUser,
            tok_buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    unsafe { CloseHandle(token_h) };
    if ok_info == 0 {
        return Err(());
    }

    let token_user = unsafe { &*(tok_buf.as_ptr() as *const TOKEN_USER) };
    let mut sid_ptr: *mut u16 = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_ptr) } == 0 || sid_ptr.is_null()
    {
        return Err(());
    }
    let client_sid = unsafe {
        let mut len = 0usize;
        while *sid_ptr.add(len) != 0 {
            len += 1;
        }
        let s = OsString::from_wide(std::slice::from_raw_parts(sid_ptr, len))
            .to_string_lossy()
            .into_owned();
        LocalFree(sid_ptr.cast());
        s
    };

    let list_key_w: Vec<u16> =
        std::ffi::OsStr::new(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
    let mut h_list: HKEY = std::ptr::null_mut();
    if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, list_key_w.as_ptr(), 0, KEY_READ, &mut h_list) }
        != 0
    {
        return Err(());
    }

    let profiles_dir = reg_query_str(h_list, "ProfilesDirectory");
    let mut self_profile: Option<String> = None;
    let mut other_profiles: Vec<String> = Vec::new();

    let mut idx = 0u32;
    loop {
        let mut sub_buf = [0u16; 256];
        let mut sub_len = sub_buf.len() as u32;
        let rc = unsafe {
            RegEnumKeyExW(
                h_list,
                idx,
                sub_buf.as_mut_ptr(),
                &mut sub_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if rc != 0 {
            break;
        }
        idx += 1;
        let sub_name = wide_to_string(&sub_buf[..sub_len as usize]);
        let mut h_sub: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(h_list, sub_buf.as_ptr(), 0, KEY_READ, &mut h_sub) } == 0 {
            if let Some(p_path) = reg_query_str(h_sub, "ProfileImagePath") {
                if sub_name.eq_ignore_ascii_case(&client_sid) {
                    self_profile = Some(p_path);
                } else if sub_name.starts_with("S-1-5-21-") || sub_name.starts_with("S-1-12-1-") {
                    other_profiles.push(p_path);
                }
            }
            unsafe { RegCloseKey(h_sub) };
        }
    }
    unsafe { RegCloseKey(h_list) };

    if self_profile.is_none() {
        return Err(());
    }

    Ok(ProfileFilter::from_paths(
        profiles_dir.as_deref(),
        self_profile.as_deref(),
        &other_profiles,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_filter() -> ProfileFilter {
        ProfileFilter::from_paths(
            Some(r"C:\Users"),
            Some(r"C:\Users\Alice"),
            &[r"C:\Users\Bob".to_string(), r"C:\Users\Alice2".to_string()],
        )
    }

    #[test]
    fn profile_path_blocking_rules() {
        let f = mk_filter();
        assert!(!f.is_path_blocked(r"C:\Users\Alice"));
        assert!(!f.is_path_blocked(r"C:\Users\Alice\Documents\계획.hwp"));
        assert!(!f.is_path_blocked(r"c:\users\alice\downloads\a.pdf"));
        assert!(!f.is_path_blocked(r"C:\Users\Public\Documents\공용.pdf"));
        assert!(!f.is_path_blocked(r"D:\업무\보고서.hwp"));
        assert!(!f.is_path_blocked(r"C:\업무\공고.pdf"));

        // 다른 사용자 및 접두어 함정('Alice2') 차단
        assert!(f.is_path_blocked(r"C:\Users\Bob"));
        assert!(f.is_path_blocked(r"C:\Users\Bob\Desktop\비공개.docx"));
        assert!(f.is_path_blocked(r"C:\Users\Alice2\Documents\타인.hwp"));
        // ProfileList에 등록되지 않은 C:\Users 하위 임의 사용자 폴더도 차단
        assert!(f.is_path_blocked(r"C:\Users\Charlie\secret.pdf"));
    }

    #[test]
    fn filter_mft_entries_excludes_other_user_subtree_and_handles_cycles() {
        let f = mk_filter();
        let root = 5u64;
        let dir_users = 10u64;
        let dir_alice = 20u64;
        let dir_bob = 30u64;
        let dir_bob_sub = 31u64;
        let dir_work = 40u64;
        let dir_cycle = 99u64;

        let entries = vec![
            EnumRecord {
                file_ref: dir_users,
                parent_ref: root,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "Users".to_string(),
            },
            EnumRecord {
                file_ref: dir_alice,
                parent_ref: dir_users,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "Alice".to_string(),
            },
            EnumRecord {
                file_ref: dir_bob,
                parent_ref: dir_users,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "Bob".to_string(),
            },
            EnumRecord {
                file_ref: dir_bob_sub,
                parent_ref: dir_bob,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "Desktop".to_string(),
            },
            EnumRecord {
                file_ref: dir_work,
                parent_ref: root,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "Work".to_string(),
            },
            EnumRecord {
                file_ref: 101,
                parent_ref: dir_alice,
                attrs: 0x20,
                name: "mine.hwp".to_string(),
            },
            EnumRecord {
                file_ref: 102,
                parent_ref: dir_bob_sub,
                attrs: 0x20,
                name: "other.hwp".to_string(),
            },
            EnumRecord {
                file_ref: 103,
                parent_ref: dir_work,
                attrs: 0x20,
                name: "shared.pdf".to_string(),
            },
            EnumRecord {
                file_ref: dir_cycle,
                parent_ref: dir_cycle,
                attrs: FILE_ATTRIBUTE_DIRECTORY,
                name: "cycle".to_string(),
            },
        ];

        let kept = filter_mft_entries('C', root, &entries, &f);
        let kept_names: Vec<&str> = kept.iter().map(|&i| entries[i].name.as_str()).collect();
        assert_eq!(kept_names, vec!["Users", "Alice", "Work", "mine.hwp", "shared.pdf", "cycle"]);
    }
}
