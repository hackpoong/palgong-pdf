//! NTFS 볼륨 열거(MFT) 및 변경 기록(USN 저널) 읽기 (읽기 전용).

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_HANDLE_EOF,
    ERROR_JOURNAL_DELETE_IN_PROGRESS, ERROR_JOURNAL_ENTRY_DELETED, ERROR_JOURNAL_NOT_ACTIVE,
    ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileIdType, GetDriveTypeW, GetFileInformationByHandle, GetFinalPathNameByHandleW,
    GetLogicalDrives, GetVolumeInformationW, OpenFileById, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DIRECTORY, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_DESCRIPTOR, FILE_ID_DESCRIPTOR_0,
    FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{
    FSCTL_ENUM_USN_DATA, FSCTL_QUERY_USN_JOURNAL, FSCTL_READ_USN_JOURNAL, MFT_ENUM_DATA_V0,
    READ_USN_JOURNAL_DATA_V0, USN_JOURNAL_DATA_V0, USN_RECORD_V2,
};

use crate::filter::{filter_mft_entries, ProfileFilter};
use crate::protocol::{ChangeRecord, EnumRecord, ErrorCode, VolumeInfo};

const DRIVE_FIXED: u32 = 3;
const GENERIC_READ_ACCESS: u32 = 0x8000_0000;
const CHUNK_RECORDS: usize = 2048;

struct HandleGuard(HANDLE);
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn is_fixed_ntfs_volume(volume: char) -> bool {
    let root = format!("{}:\\", volume.to_ascii_uppercase());
    let root_w = to_wide(&root);
    if unsafe { GetDriveTypeW(root_w.as_ptr()) } != DRIVE_FIXED {
        return false;
    }
    let mut fs_name = [0u16; 32];
    let ok = unsafe {
        GetVolumeInformationW(
            root_w.as_ptr(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_name.as_mut_ptr(),
            fs_name.len() as u32,
        )
    };
    if ok == 0 {
        return false;
    }
    let len = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
    let name = OsString::from_wide(&fs_name[..len])
        .to_string_lossy()
        .into_owned();
    name.eq_ignore_ascii_case("NTFS")
}

fn open_volume_handle(volume: char) -> Result<HandleGuard, ErrorCode> {
    let dev = format!(r"\\.\{}:", volume.to_ascii_uppercase());
    let dev_w = to_wide(&dev);
    let h = unsafe {
        CreateFileW(
            dev_w.as_ptr(),
            GENERIC_READ_ACCESS,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_null() {
        let err = unsafe { GetLastError() };
        if err == ERROR_ACCESS_DENIED {
            return Err(ErrorCode::AccessDenied);
        }
        return Err(ErrorCode::VolumeNotFound);
    }
    Ok(HandleGuard(h))
}

fn open_root_dir_handle(volume: char) -> Option<HandleGuard> {
    let root = format!("{}:\\", volume.to_ascii_uppercase());
    let root_w = to_wide(&root);
    let h = unsafe {
        CreateFileW(
            root_w.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_null() {
        None
    } else {
        Some(HandleGuard(h))
    }
}

fn query_usn_journal(vol_handle: HANDLE) -> Result<USN_JOURNAL_DATA_V0, u32> {
    let mut data = USN_JOURNAL_DATA_V0::default();
    let mut bytes = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            vol_handle,
            FSCTL_QUERY_USN_JOURNAL,
            std::ptr::null(),
            0,
            (&mut data as *mut USN_JOURNAL_DATA_V0).cast(),
            std::mem::size_of::<USN_JOURNAL_DATA_V0>() as u32,
            &mut bytes,
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Ok(data)
    } else {
        Err(unsafe { GetLastError() })
    }
}

fn query_root_frn(volume: char) -> u64 {
    let Some(root_h) = open_root_dir_handle(volume) else {
        return 5;
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(root_h.0, &mut info) };
    if ok != 0 {
        ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64)
    } else {
        5
    }
}

pub fn list_ntfs_volumes() -> Vec<VolumeInfo> {
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u8 {
        if (mask & (1 << i)) == 0 {
            continue;
        }
        let vol = (b'A' + i) as char;
        if !is_fixed_ntfs_volume(vol) {
            continue;
        }
        let (journal_id, next_usn) = match open_volume_handle(vol) {
            Ok(h) => match query_usn_journal(h.0) {
                Ok(j) => (j.UsnJournalID, j.NextUsn),
                Err(_) => (0, 0),
            },
            Err(_) => (0, 0),
        };
        out.push(VolumeInfo {
            volume: vol,
            journal_id,
            next_usn,
        });
    }
    out
}

const USN_V2_HEADER_SIZE: usize = core::mem::offset_of!(USN_RECORD_V2, FileName);

fn parse_usn_name(rec_ptr: *const u8, rec: &USN_RECORD_V2, rec_len: usize) -> String {
    let name_off = rec.FileNameOffset as usize;
    let name_bytes = rec.FileNameLength as usize;
    if name_off < USN_V2_HEADER_SIZE || name_off + name_bytes > rec_len {
        return String::new();
    }
    let count = name_bytes / 2;
    let u16_ptr = unsafe { rec_ptr.add(name_off) as *const u16 };
    let mut u16s = Vec::with_capacity(count);
    for i in 0..count {
        u16s.push(unsafe { std::ptr::read_unaligned(u16_ptr.add(i)) });
    }
    String::from_utf16_lossy(&u16s)
}

pub fn enum_volume<F>(
    volume: char,
    filter: &ProfileFilter,
    mut send_chunk: F,
) -> Result<(u64, i64), ErrorCode>
where
    F: FnMut(Vec<EnumRecord>) -> Result<(), ErrorCode>,
{
    if !is_fixed_ntfs_volume(volume) {
        return Err(ErrorCode::VolumeNotFound);
    }
    let vol_h = open_volume_handle(volume)?;
    let (journal_id, next_usn) = match query_usn_journal(vol_h.0) {
        Ok(j) => (j.UsnJournalID, j.NextUsn),
        Err(_) => (0, 0),
    };
    let root_ref = query_root_frn(volume);

    let mut med = MFT_ENUM_DATA_V0 {
        StartFileReferenceNumber: 0,
        LowUsn: 0,
        HighUsn: i64::MAX,
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut records = Vec::new();

    loop {
        let mut bytes_ret = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                vol_h.0,
                FSCTL_ENUM_USN_DATA,
                (&med as *const MFT_ENUM_DATA_V0).cast(),
                std::mem::size_of::<MFT_ENUM_DATA_V0>() as u32,
                buf.as_mut_ptr().cast(),
                buf.len() as u32,
                &mut bytes_ret,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_HANDLE_EOF || err == ERROR_NO_MORE_FILES {
                break;
            }
            if err == ERROR_ACCESS_DENIED {
                return Err(ErrorCode::AccessDenied);
            }
            return Err(ErrorCode::InternalError);
        }
        let total = bytes_ret as usize;
        if total < 8 {
            break;
        }
        med.StartFileReferenceNumber = u64::from_le_bytes(buf[..8].try_into().unwrap());
        let mut offset = 8usize;
        while offset + 4 <= total {
            let rec_len = u32::from_le_bytes(buf[offset..offset + 4].try_into().unwrap()) as usize;
            if rec_len < USN_V2_HEADER_SIZE || offset + rec_len > total {
                break;
            }
            let rec_ptr = unsafe { buf.as_ptr().add(offset) };
            let rec: USN_RECORD_V2 = unsafe { std::ptr::read_unaligned(rec_ptr.cast()) };
            if rec.MajorVersion == 2 {
                let name = parse_usn_name(rec_ptr, &rec, rec_len);
                if !name.is_empty() {
                    records.push(EnumRecord {
                        file_ref: rec.FileReferenceNumber,
                        parent_ref: rec.ParentFileReferenceNumber,
                        attrs: rec.FileAttributes,
                        name,
                    });
                }
            }
            offset += rec_len;
        }
    }

    let kept = filter_mft_entries(volume, root_ref, &records, filter);
    let mut batch = Vec::with_capacity(CHUNK_RECORDS);
    for idx in kept {
        let rec = std::mem::replace(
            &mut records[idx],
            EnumRecord {
                file_ref: 0,
                parent_ref: 0,
                attrs: 0,
                name: String::new(),
            },
        );
        batch.push(rec);
        if batch.len() >= CHUNK_RECORDS {
            send_chunk(std::mem::replace(&mut batch, Vec::with_capacity(CHUNK_RECORDS)))?;
        }
    }
    if !batch.is_empty() {
        send_chunk(batch)?;
    }

    Ok((journal_id, next_usn))
}

fn resolve_dir_path_by_id(root_h: HANDLE, file_ref: u64) -> Option<String> {
    let desc = FILE_ID_DESCRIPTOR {
        dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
        Type: FileIdType,
        Anonymous: FILE_ID_DESCRIPTOR_0 {
            FileId: file_ref as i64,
        },
    };
    let h = unsafe {
        OpenFileById(
            root_h,
            &desc,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            FILE_FLAG_BACKUP_SEMANTICS,
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_null() {
        return None;
    }
    let _guard = HandleGuard(h);
    let mut buf = vec![0u16; 1024];
    let n = unsafe {
        GetFinalPathNameByHandleW(h, buf.as_mut_ptr(), buf.len() as u32, FILE_NAME_NORMALIZED)
    };
    if n == 0 || n as usize >= buf.len() {
        return None;
    }
    let mut s = OsString::from_wide(&buf[..n as usize])
        .to_string_lossy()
        .into_owned();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped.to_string();
    }
    Some(s)
}

pub fn read_changes<F>(
    volume: char,
    journal_id: u64,
    from_usn: i64,
    filter: &ProfileFilter,
    mut send_chunk: F,
) -> Result<(u64, i64), ErrorCode>
where
    F: FnMut(Vec<ChangeRecord>) -> Result<(), ErrorCode>,
{
    if !is_fixed_ntfs_volume(volume) {
        return Err(ErrorCode::VolumeNotFound);
    }
    let vol_h = open_volume_handle(volume)?;
    let jinfo = match query_usn_journal(vol_h.0) {
        Ok(j) => j,
        Err(
            ERROR_JOURNAL_NOT_ACTIVE
            | ERROR_JOURNAL_DELETE_IN_PROGRESS
            | ERROR_JOURNAL_ENTRY_DELETED,
        ) => {
            return Err(ErrorCode::JournalReset);
        }
        Err(ERROR_ACCESS_DENIED) => return Err(ErrorCode::AccessDenied),
        Err(_) => return Err(ErrorCode::JournalReset),
    };

    if journal_id == 0 || jinfo.UsnJournalID != journal_id || from_usn < jinfo.FirstUsn {
        return Err(ErrorCode::JournalReset);
    }

    let mut req = READ_USN_JOURNAL_DATA_V0 {
        StartUsn: from_usn,
        ReasonMask: 0xFFFF_FFFF,
        ReturnOnlyOnClose: 0,
        Timeout: 0,
        BytesToWaitFor: 0,
        UsnJournalID: journal_id,
    };

    let need_profile_filter = filter.has_blocked_on_volume(volume);
    let root_h = if need_profile_filter {
        open_root_dir_handle(volume)
    } else {
        None
    };
    let mut parent_blocked_cache: HashMap<u64, bool> = HashMap::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut next_usn = from_usn;
    let mut batch = Vec::with_capacity(CHUNK_RECORDS);

    loop {
        let mut bytes_ret = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                vol_h.0,
                FSCTL_READ_USN_JOURNAL,
                (&req as *const READ_USN_JOURNAL_DATA_V0).cast(),
                std::mem::size_of::<READ_USN_JOURNAL_DATA_V0>() as u32,
                buf.as_mut_ptr().cast(),
                buf.len() as u32,
                &mut bytes_ret,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_HANDLE_EOF || err == ERROR_NO_MORE_FILES {
                break;
            }
            if matches!(
                err,
                ERROR_JOURNAL_NOT_ACTIVE
                    | ERROR_JOURNAL_DELETE_IN_PROGRESS
                    | ERROR_JOURNAL_ENTRY_DELETED
            ) {
                return Err(ErrorCode::JournalReset);
            }
            if err == ERROR_ACCESS_DENIED {
                return Err(ErrorCode::AccessDenied);
            }
            return Err(ErrorCode::InternalError);
        }

        let total = bytes_ret as usize;
        if total < 8 {
            break;
        }
        let returned_next_usn = i64::from_le_bytes(buf[..8].try_into().unwrap());
        let mut offset = 8usize;
        let mut any_rec = false;
        while offset + 4 <= total {
            let rec_len = u32::from_le_bytes(buf[offset..offset + 4].try_into().unwrap()) as usize;
            if rec_len < USN_V2_HEADER_SIZE || offset + rec_len > total {
                break;
            }
            any_rec = true;
            let rec_ptr = unsafe { buf.as_ptr().add(offset) };
            let rec: USN_RECORD_V2 = unsafe { std::ptr::read_unaligned(rec_ptr.cast()) };
            if rec.MajorVersion == 2 {
                let name = parse_usn_name(rec_ptr, &rec, rec_len);
                if !name.is_empty() {
                    let blocked = if need_profile_filter {
                        if let Some(&b) = parent_blocked_cache.get(&rec.ParentFileReferenceNumber) {
                            b
                        } else {
                            let b = match root_h.as_ref().and_then(|rh| {
                                resolve_dir_path_by_id(rh.0, rec.ParentFileReferenceNumber)
                            }) {
                                Some(dir_path) => {
                                    let is_dir = (rec.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                                    if is_dir {
                                        let child_path = if dir_path.ends_with('\\') {
                                            format!("{dir_path}{name}")
                                        } else {
                                            format!("{dir_path}\\{name}")
                                        };
                                        filter.is_path_blocked(&dir_path)
                                            || filter.is_path_blocked(&child_path)
                                    } else {
                                        filter.is_path_blocked(&dir_path)
                                    }
                                }
                                // 부모 경로를 해석할 수 없으면(이미 삭제된 다른 사용자 폴더 등) 보안 우선으로 제외
                                None => true,
                            };
                            if (rec.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
                                parent_blocked_cache.insert(rec.ParentFileReferenceNumber, b);
                            }
                            b
                        }
                    } else {
                        false
                    };

                    if !blocked {
                        batch.push(ChangeRecord {
                            file_ref: rec.FileReferenceNumber,
                            parent_ref: rec.ParentFileReferenceNumber,
                            usn: rec.Usn,
                            reason: rec.Reason,
                            attrs: rec.FileAttributes,
                            name,
                        });
                        if batch.len() >= CHUNK_RECORDS {
                            send_chunk(std::mem::replace(
                                &mut batch,
                                Vec::with_capacity(CHUNK_RECORDS),
                            ))?;
                        }
                    }
                }
            }
            offset += rec_len;
        }

        next_usn = returned_next_usn;
        if !any_rec || returned_next_usn <= req.StartUsn || returned_next_usn >= jinfo.NextUsn {
            break;
        }
        req.StartUsn = returned_next_usn;
    }

    if !batch.is_empty() {
        send_chunk(batch)?;
    }
    Ok((journal_id, next_usn.max(jinfo.NextUsn)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_usn_record_v2_with_offset_60() {
        assert_eq!(USN_V2_HEADER_SIZE, 60);
        let name = "보고서.hwp";
        let utf16: Vec<u16> = name.encode_utf16().collect();
        let name_bytes = utf16.len() * 2;
        let rec_len = ((60 + name_bytes) + 7) & !7;
        let mut buf = vec![0u8; rec_len];
        let mut rec = USN_RECORD_V2::default();
        rec.RecordLength = rec_len as u32;
        rec.MajorVersion = 2;
        rec.MinorVersion = 0;
        rec.FileReferenceNumber = 12345;
        rec.ParentFileReferenceNumber = 5;
        rec.FileNameLength = name_bytes as u16;
        rec.FileNameOffset = 60;
        unsafe {
            std::ptr::copy_nonoverlapping(
                (&rec as *const USN_RECORD_V2).cast::<u8>(),
                buf.as_mut_ptr(),
                USN_V2_HEADER_SIZE,
            );
            for (i, ch) in utf16.iter().enumerate() {
                let b = ch.to_le_bytes();
                buf[60 + i * 2] = b[0];
                buf[60 + i * 2 + 1] = b[1];
            }
        }
        let parsed_rec: USN_RECORD_V2 = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast()) };
        let parsed = parse_usn_name(buf.as_ptr(), &parsed_rec, rec_len);
        assert_eq!(parsed, name);
    }
}
