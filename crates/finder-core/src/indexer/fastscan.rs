//! 빠른 색인 서비스(`PalgongIndexSvc`) 연동 및 NTFS MFT·USN 기반 빠른 훑기.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::db::{DbReader, DbWriter, ScannedFile, ScannedFolder};
use crate::indexer::scan::rescan_single_root_list_only;
use crate::indexer::status::StatusTracker;
use crate::paths;

pub const PROTOCOL_VERSION: u32 = 1;
pub const PIPE_NAME: &str = r"\\.\pipe\PalgongIndexSvc-v1";
pub const SERVICE_NAME: &str = "PalgongIndexSvc";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_REQ_FRAME: usize = 1024;
const MAX_RESP_FRAME: usize = 4 * 1024 * 1024;
const BATCH_SIZE: usize = 1000;

const TAG_HELLO: u8 = 0x01;
const TAG_VOLUMES: u8 = 0x02;
const TAG_ENUM: u8 = 0x03;
const TAG_CHANGES: u8 = 0x04;

const TAG_HELLO_RESP: u8 = 0x81;
const TAG_VOLUMES_RESP: u8 = 0x82;
const TAG_ENUM_CHUNK: u8 = 0x83;
const TAG_CHANGES_CHUNK: u8 = 0x84;
const TAG_STREAM_END: u8 = 0x85;
const TAG_ERROR: u8 = 0xFF;

pub const ERR_INVALID_REQUEST: u8 = 1;
pub const ERR_VOLUME_NOT_FOUND: u8 = 2;
pub const ERR_JOURNAL_RESET: u8 = 3;
pub const ERR_ACCESS_DENIED: u8 = 4;
pub const ERR_INTERNAL_ERROR: u8 = 5;

const FILE_ATTR_DIRECTORY: u32 = 0x10;
const FILE_ATTR_HIDDEN: u32 = 0x02;
const FILE_ATTR_SYSTEM: u32 = 0x04;
const BASE_SKIP_ATTRS: u32 = FILE_ATTR_HIDDEN | FILE_ATTR_SYSTEM;

const USN_REASON_DATA_OVERWRITE: u32 = 0x0000_0001;
const USN_REASON_DATA_EXTEND: u32 = 0x0000_0002;
const USN_REASON_DATA_TRUNCATION: u32 = 0x0000_0004;
const USN_REASON_FILE_CREATE: u32 = 0x0000_0100;
const USN_REASON_FILE_DELETE: u32 = 0x0000_0200;
const USN_REASON_RENAME_OLD_NAME: u32 = 0x0000_1000;
const USN_REASON_RENAME_NEW_NAME: u32 = 0x0000_2000;
const USN_REASON_BASIC_INFO_CHANGE: u32 = 0x0000_8000;
const USN_REASON_CLOSE: u32 = 0x8000_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FastIndexState {
    Off = 0,
    On = 1,
    Blocked = 2,
    Outdated = 3,
}

impl FastIndexState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::On => "on",
            Self::Blocked => "blocked",
            Self::Outdated => "outdated",
        }
    }

    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::On,
            2 => Self::Blocked,
            3 => Self::Outdated,
            _ => Self::Off,
        }
    }
}

static FAST_INDEX_STATE: AtomicU8 = AtomicU8::new(FastIndexState::Off as u8);
static STATE_SINK: OnceLock<Mutex<Option<Box<dyn Fn(FastIndexState) + Send + Sync>>>> =
    OnceLock::new();

pub fn current_state() -> FastIndexState {
    FastIndexState::from_u8(FAST_INDEX_STATE.load(Ordering::SeqCst))
}

pub fn set_state(state: FastIndexState) {
    let prev = FAST_INDEX_STATE.swap(state as u8, Ordering::SeqCst);
    if prev != state as u8 {
        if let Some(lock) = STATE_SINK.get() {
            if let Ok(guard) = lock.lock() {
                if let Some(cb) = guard.as_ref() {
                    cb(state);
                }
            }
        }
    }
}

pub fn set_state_sink<F>(cb: F)
where
    F: Fn(FastIndexState) + Send + Sync + 'static,
{
    let lock = STATE_SINK.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(Box::new(cb));
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeInfo {
    pub volume: char,
    pub journal_id: u64,
    pub next_usn: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnumRecord {
    pub file_ref: u64,
    pub parent_ref: u64,
    pub attrs: u32,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeRecord {
    pub file_ref: u64,
    pub parent_ref: u64,
    pub usn: i64,
    pub reason: u32,
    pub attrs: u32,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtoError {
    Service(u8, String),
    Io(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    Hello,
    Volumes,
    Enum {
        volume: char,
    },
    Changes {
        volume: char,
        journal_id: u64,
        from_usn: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Response {
    Hello {
        proto_version: u32,
        svc_version: String,
    },
    Volumes(Vec<VolumeInfo>),
    EnumChunk(Vec<EnumRecord>),
    ChangesChunk(Vec<ChangeRecord>),
    StreamEnd {
        journal_id: u64,
        next_usn: i64,
    },
    Error {
        code: u8,
        message: String,
    },
}

fn read_u8(buf: &[u8], pos: &mut usize) -> Option<u8> {
    let v = *buf.get(*pos)?;
    *pos += 1;
    Some(v)
}

fn read_u16(buf: &[u8], pos: &mut usize) -> Option<u16> {
    let s = buf.get(*pos..*pos + 2)?;
    *pos += 2;
    Some(u16::from_le_bytes(s.try_into().unwrap()))
}

fn read_u32(buf: &[u8], pos: &mut usize) -> Option<u32> {
    let s = buf.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(u32::from_le_bytes(s.try_into().unwrap()))
}

fn read_u64(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let s = buf.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(u64::from_le_bytes(s.try_into().unwrap()))
}

fn read_i64(buf: &[u8], pos: &mut usize) -> Option<i64> {
    let s = buf.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(i64::from_le_bytes(s.try_into().unwrap()))
}

fn read_str(buf: &[u8], pos: &mut usize) -> Option<String> {
    let len = read_u16(buf, pos)? as usize;
    let s = buf.get(*pos..*pos + len)?;
    *pos += len;
    String::from_utf8(s.to_vec()).ok()
}

pub fn encode_request(req: &Request) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(20);
    match req {
        Request::Hello => out.push(TAG_HELLO),
        Request::Volumes => out.push(TAG_VOLUMES),
        Request::Enum { volume } => {
            if !volume.is_ascii_uppercase() {
                return Err("잘못된 볼륨 문자입니다".to_string());
            }
            out.push(TAG_ENUM);
            out.push(*volume as u8);
        }
        Request::Changes {
            volume,
            journal_id,
            from_usn,
        } => {
            if !volume.is_ascii_uppercase() || *from_usn < 0 {
                return Err("잘못된 Changes 요청입니다".to_string());
            }
            out.push(TAG_CHANGES);
            out.push(*volume as u8);
            out.extend_from_slice(&journal_id.to_le_bytes());
            out.extend_from_slice(&from_usn.to_le_bytes());
        }
    }
    if out.len() > MAX_REQ_FRAME {
        return Err("요청 프레임이 너무 큽니다".to_string());
    }
    Ok(out)
}

pub fn decode_response(frame: &[u8]) -> Result<Response, String> {
    if frame.is_empty() || frame.len() > MAX_RESP_FRAME {
        return Err("응답 프레임 길이가 잘못되었습니다".to_string());
    }
    let mut pos = 1usize;
    let resp = match frame[0] {
        TAG_HELLO_RESP => {
            let proto_version = read_u32(frame, &mut pos).ok_or("Hello 응답 파싱 실패")?;
            let svc_version = read_str(frame, &mut pos).ok_or("Hello 버전 파싱 실패")?;
            Response::Hello {
                proto_version,
                svc_version,
            }
        }
        TAG_VOLUMES_RESP => {
            let cnt = read_u16(frame, &mut pos).ok_or("Volumes 응답 파싱 실패")? as usize;
            let mut vols = Vec::with_capacity(cnt.min(64));
            for _ in 0..cnt {
                let b = read_u8(frame, &mut pos).ok_or("볼륨 문자 읽기 실패")?;
                if !b.is_ascii_uppercase() {
                    return Err("잘못된 볼륨 문자".to_string());
                }
                let journal_id = read_u64(frame, &mut pos).ok_or("저널 ID 읽기 실패")?;
                let next_usn = read_i64(frame, &mut pos).ok_or("USN 읽기 실패")?;
                vols.push(VolumeInfo {
                    volume: b as char,
                    journal_id,
                    next_usn,
                });
            }
            Response::Volumes(vols)
        }
        TAG_ENUM_CHUNK => {
            let cnt = read_u32(frame, &mut pos).ok_or("EnumChunk 파싱 실패")? as usize;
            let mut items = Vec::with_capacity(cnt.min(4096));
            for _ in 0..cnt {
                let file_ref = read_u64(frame, &mut pos).ok_or("file_ref 파싱 실패")?;
                let parent_ref = read_u64(frame, &mut pos).ok_or("parent_ref 파싱 실패")?;
                let attrs = read_u32(frame, &mut pos).ok_or("attrs 파싱 실패")?;
                let name = read_str(frame, &mut pos).ok_or("name 파싱 실패")?;
                items.push(EnumRecord {
                    file_ref,
                    parent_ref,
                    attrs,
                    name,
                });
            }
            Response::EnumChunk(items)
        }
        TAG_CHANGES_CHUNK => {
            let cnt = read_u32(frame, &mut pos).ok_or("ChangesChunk 파싱 실패")? as usize;
            let mut items = Vec::with_capacity(cnt.min(4096));
            for _ in 0..cnt {
                let file_ref = read_u64(frame, &mut pos).ok_or("file_ref 파싱 실패")?;
                let parent_ref = read_u64(frame, &mut pos).ok_or("parent_ref 파싱 실패")?;
                let usn = read_i64(frame, &mut pos).ok_or("usn 파싱 실패")?;
                let reason = read_u32(frame, &mut pos).ok_or("reason 파싱 실패")?;
                let attrs = read_u32(frame, &mut pos).ok_or("attrs 파싱 실패")?;
                let name = read_str(frame, &mut pos).ok_or("name 파싱 실패")?;
                items.push(ChangeRecord {
                    file_ref,
                    parent_ref,
                    usn,
                    reason,
                    attrs,
                    name,
                });
            }
            Response::ChangesChunk(items)
        }
        TAG_STREAM_END => {
            let journal_id = read_u64(frame, &mut pos).ok_or("StreamEnd 파싱 실패")?;
            let next_usn = read_i64(frame, &mut pos).ok_or("StreamEnd USN 파싱 실패")?;
            Response::StreamEnd {
                journal_id,
                next_usn,
            }
        }
        TAG_ERROR => {
            let code = read_u8(frame, &mut pos).ok_or("Error 코드 파싱 실패")?;
            let message = read_str(frame, &mut pos).ok_or("Error 메시지 파싱 실패")?;
            Response::Error { code, message }
        }
        _ => return Err("알 수 없는 응답 태그".to_string()),
    };
    if pos != frame.len() {
        return Err("응답 프레임 끝 불일치".to_string());
    }
    Ok(resp)
}

fn write_request_frame<W: Write>(w: &mut W, req: &Request) -> io::Result<()> {
    let body = encode_request(req)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    let len = body.len() as u32;
    w.write_all(&len.to_le_bytes())?;
    w.write_all(&body)?;
    w.flush()
}

fn read_response_frame<R: Read>(r: &mut R) -> io::Result<Response> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf)?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_RESP_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "response frame length out of bounds",
        ));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    decode_response(&buf).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub trait FastClient {
    fn hello(&mut self) -> Result<(u32, String), ProtoError>;
    fn volumes(&mut self) -> Result<Vec<VolumeInfo>, ProtoError>;
    fn enum_volume(&mut self, volume: char) -> Result<(Vec<EnumRecord>, u64, i64), ProtoError>;
    fn changes(
        &mut self,
        volume: char,
        journal_id: u64,
        from_usn: i64,
    ) -> Result<(Vec<ChangeRecord>, u64, i64), ProtoError>;
}

pub struct StreamClient<S: Read + Write> {
    stream: S,
}

impl<S: Read + Write> StreamClient<S> {
    pub fn new(stream: S) -> Self {
        Self { stream }
    }

    fn send(&mut self, req: &Request) -> Result<(), ProtoError> {
        write_request_frame(&mut self.stream, req).map_err(|e| ProtoError::Io(e.to_string()))
    }

    fn recv(&mut self) -> Result<Response, ProtoError> {
        read_response_frame(&mut self.stream).map_err(|e| ProtoError::Io(e.to_string()))
    }
}

impl<S: Read + Write> FastClient for StreamClient<S> {
    fn hello(&mut self) -> Result<(u32, String), ProtoError> {
        self.send(&Request::Hello)?;
        match self.recv()? {
            Response::Hello {
                proto_version,
                svc_version,
            } => Ok((proto_version, svc_version)),
            Response::Error { code, message } => Err(ProtoError::Service(code, message)),
            _ => Err(ProtoError::Io("예상치 못한 Hello 응답".to_string())),
        }
    }

    fn volumes(&mut self) -> Result<Vec<VolumeInfo>, ProtoError> {
        self.send(&Request::Volumes)?;
        match self.recv()? {
            Response::Volumes(v) => Ok(v),
            Response::Error { code, message } => Err(ProtoError::Service(code, message)),
            _ => Err(ProtoError::Io("예상치 못한 Volumes 응답".to_string())),
        }
    }

    fn enum_volume(&mut self, volume: char) -> Result<(Vec<EnumRecord>, u64, i64), ProtoError> {
        self.send(&Request::Enum { volume })?;
        let mut records = Vec::new();
        loop {
            match self.recv()? {
                Response::EnumChunk(chunk) => records.extend(chunk),
                Response::StreamEnd {
                    journal_id,
                    next_usn,
                } => return Ok((records, journal_id, next_usn)),
                Response::Error { code, message } => return Err(ProtoError::Service(code, message)),
                _ => return Err(ProtoError::Io("예상치 못한 Enum 응답".to_string())),
            }
        }
    }

    fn changes(
        &mut self,
        volume: char,
        journal_id: u64,
        from_usn: i64,
    ) -> Result<(Vec<ChangeRecord>, u64, i64), ProtoError> {
        self.send(&Request::Changes {
            volume,
            journal_id,
            from_usn,
        })?;
        let mut records = Vec::new();
        loop {
            match self.recv()? {
                Response::ChangesChunk(chunk) => records.extend(chunk),
                Response::StreamEnd {
                    journal_id,
                    next_usn,
                } => return Ok((records, journal_id, next_usn)),
                Response::Error { code, message } => return Err(ProtoError::Service(code, message)),
                _ => return Err(ProtoError::Io("예상치 못한 Changes 응답".to_string())),
            }
        }
    }
}

#[cfg(windows)]
mod win_pipe {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_PIPE_BUSY, ERROR_SERVICE_ALREADY_RUNNING,
        ERROR_SERVICE_DISABLED, ERROR_SERVICE_DOES_NOT_EXIST, GENERIC_READ, GENERIC_WRITE,
        HANDLE,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, GetFileAttributesExW, GetFinalPathNameByHandleW, OpenFileById,
        FILE_ATTRIBUTE_NORMAL, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_DESCRIPTOR,
        FILE_ID_DESCRIPTOR_0, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_NONE, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileExInfoStandard, OPEN_EXISTING,
        WIN32_FILE_ATTRIBUTE_DATA,
    };
    use windows::Win32::System::Pipes::WaitNamedPipeW;
    use windows::Win32::System::Services::{
        CloseServiceHandle, OpenSCManagerW, OpenServiceW, StartServiceW, SC_HANDLE,
        SC_MANAGER_CONNECT, SERVICE_QUERY_STATUS, SERVICE_START,
    };

    struct ScGuard(SC_HANDLE);
    impl Drop for ScGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseServiceHandle(self.0);
            }
        }
    }

    pub struct HandleWrap(pub HANDLE);
    unsafe impl Send for HandleWrap {}
    impl Drop for HandleWrap {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    impl Read for HandleWrap {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            use windows::Win32::Storage::FileSystem::ReadFile;
            let mut n = 0u32;
            let to_read = buf.len().min(u32::MAX as usize) as u32;
            let res = unsafe { ReadFile(self.0, Some(&mut buf[..to_read as usize]), Some(&mut n), None) };
            match res {
                Ok(()) => Ok(n as usize),
                Err(e) => {
                    if e.code().0 as u32 == 0x8007_006D {
                        // ERROR_BROKEN_PIPE
                        Ok(0)
                    } else {
                        Err(io::Error::new(io::ErrorKind::Other, e.message()))
                    }
                }
            }
        }
    }

    impl Write for HandleWrap {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            use windows::Win32::Storage::FileSystem::WriteFile;
            let mut n = 0u32;
            let to_write = buf.len().min(u32::MAX as usize) as u32;
            unsafe { WriteFile(self.0, Some(&buf[..to_write as usize]), Some(&mut n), None) }
                .map_err(|e| io::Error::new(io::ErrorKind::Other, e.message()))?;
            Ok(n as usize)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn win32_err_code(err: &windows::core::Error) -> u32 {
        (err.code().0 as u32) & 0xFFFF
    }

    pub fn connect_service_pipe() -> Result<StreamClient<HandleWrap>, FastIndexState> {
        let scm_raw = unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT) }
            .map_err(|e| {
                if win32_err_code(&e) == ERROR_ACCESS_DENIED.0 {
                    FastIndexState::Blocked
                } else {
                    FastIndexState::Off
                }
            })?;
        let scm = ScGuard(scm_raw);

        let svc_w = to_wide(SERVICE_NAME);
        let svc_raw = unsafe {
            OpenServiceW(scm.0, PCWSTR(svc_w.as_ptr()), SERVICE_START | SERVICE_QUERY_STATUS)
        }
        .map_err(|e| {
            let code = win32_err_code(&e);
            if code == ERROR_SERVICE_DOES_NOT_EXIST.0 {
                FastIndexState::Off
            } else {
                FastIndexState::Blocked
            }
        })?;
        let svc = ScGuard(svc_raw);

        if let Err(e) = unsafe { StartServiceW(svc.0, None) } {
            let code = win32_err_code(&e);
            if code != ERROR_SERVICE_ALREADY_RUNNING.0 {
                if code == ERROR_SERVICE_DISABLED.0 || code == ERROR_ACCESS_DENIED.0 {
                    return Err(FastIndexState::Blocked);
                }
                return Err(FastIndexState::Blocked);
            }
        }

        let pipe_w = to_wide(PIPE_NAME);
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let handle = loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(FastIndexState::Blocked);
            }
            let wait_ms = (rem.as_millis() as u32).clamp(20, 250);
            let _ = unsafe { WaitNamedPipeW(PCWSTR(pipe_w.as_ptr()), wait_ms) };
            match unsafe {
                CreateFileW(
                    PCWSTR(pipe_w.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            } {
                Ok(h) => break HandleWrap(h),
                Err(e) => {
                    let code = win32_err_code(&e);
                    if code == ERROR_ACCESS_DENIED.0 {
                        return Err(FastIndexState::Blocked);
                    }
                    if code != ERROR_PIPE_BUSY.0 && Instant::now() >= deadline {
                        return Err(FastIndexState::Blocked);
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        };

        let mut client = StreamClient::new(handle);
        match client.hello() {
            Ok((proto, _ver)) => {
                if proto < PROTOCOL_VERSION {
                    Err(FastIndexState::Outdated)
                } else {
                    Ok(client)
                }
            }
            Err(_) => Err(FastIndexState::Blocked),
        }
    }

    pub fn stat_file_attrs(path: &Path) -> Option<(i64, i64)> {
        let norm = paths::normalize_path_str(path);
        let query = if norm.len() >= 2 && norm.as_bytes()[1] == b':' {
            format!(r"\\?\{norm}")
        } else {
            norm
        };
        let wide = to_wide(&query);
        let mut info = WIN32_FILE_ATTRIBUTE_DATA::default();
        let ok = unsafe {
            GetFileAttributesExW(
                PCWSTR(wide.as_ptr()),
                GetFileExInfoStandard,
                (&mut info as *mut WIN32_FILE_ATTRIBUTE_DATA).cast(),
            )
        };
        if ok.is_err() {
            return None;
        }
        if (info.dwFileAttributes & (FILE_ATTR_DIRECTORY | BASE_SKIP_ATTRS)) != 0
            || paths::is_skippable_reparse(path, info.dwFileAttributes)
        {
            return None;
        }
        let size = (((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64)) as i64;
        const MS_TO_UNIX_EPOCH: u64 = 11_644_473_600_000;
        let ticks =
            ((info.ftLastWriteTime.dwHighDateTime as u64) << 32) | (info.ftLastWriteTime.dwLowDateTime as u64);
        let mtime = (ticks / 10_000).saturating_sub(MS_TO_UNIX_EPOCH) as i64;
        Some((size, mtime))
    }

    pub struct WinParentResolver {
        root_handle: Option<HandleWrap>,
        cache: HashMap<u64, Option<String>>,
    }

    impl WinParentResolver {
        pub fn new(volume: char) -> Self {
            let root = format!("{}:\\", volume.to_ascii_uppercase());
            let wide = to_wide(&root);
            let root_handle = unsafe {
                CreateFileW(
                    PCWSTR(wide.as_ptr()),
                    FILE_READ_ATTRIBUTES.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS,
                    None,
                )
            }
            .ok()
            .map(HandleWrap);
            Self {
                root_handle,
                cache: HashMap::new(),
            }
        }
    }

    impl super::ParentPathResolver for WinParentResolver {
        fn resolve_dir(&mut self, parent_ref: u64) -> Option<String> {
            if let Some(cached) = self.cache.get(&parent_ref) {
                return cached.clone();
            }
            let Some(rh) = self.root_handle.as_ref() else {
                return None;
            };
            let desc = FILE_ID_DESCRIPTOR {
                dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
                Type: windows::Win32::Storage::FileSystem::FileIdType,
                Anonymous: FILE_ID_DESCRIPTOR_0 {
                    FileId: parent_ref as i64,
                },
            };
            let h = unsafe {
                OpenFileById(
                    rh.0,
                    &desc,
                    FILE_READ_ATTRIBUTES.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    None,
                    FILE_FLAG_BACKUP_SEMANTICS,
                )
            }
            .ok()
            .map(HandleWrap);
            let path = h.and_then(|hw| {
                let mut buf = vec![0u16; 1024];
                let n = unsafe {
                    GetFinalPathNameByHandleW(hw.0, &mut buf, FILE_NAME_NORMALIZED)
                };
                if n == 0 || n as usize >= buf.len() {
                    return None;
                }
                let raw = String::from_utf16_lossy(&buf[..n as usize]);
                Some(paths::normalize_path_str(Path::new(&raw)))
            });
            self.cache.insert(parent_ref, path.clone());
            path
        }
    }
}

#[cfg(not(windows))]
fn stat_file_attrs(path: &Path) -> Option<(i64, i64)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((meta.len() as i64, mtime))
}

#[cfg(windows)]
fn stat_file_attrs(path: &Path) -> Option<(i64, i64)> {
    win_pipe::stat_file_attrs(path)
}

/// 서비스 연결 및 버전 확인만 수행해 현재 상태를 갱신한다 (UI 상태 표시·재시도용).
pub fn probe_service() -> FastIndexState {
    #[cfg(windows)]
    {
        let st = match win_pipe::connect_service_pipe() {
            Ok(_) => FastIndexState::On,
            Err(e) => e,
        };
        set_state(st);
        st
    }
    #[cfg(not(windows))]
    {
        set_state(FastIndexState::Off);
        FastIndexState::Off
    }
}

pub trait ParentPathResolver {
    fn resolve_dir(&mut self, parent_ref: u64) -> Option<String>;
}

pub struct EnumAssemblyResult {
    pub files: Vec<ScannedFile>,
    pub folders: Vec<ScannedFolder>,
}

fn is_under_any(path: &Path, list: &[PathBuf]) -> bool {
    list.iter().any(|p| paths::is_path_under(path, p))
}

fn volume_letter_of(path: &Path) -> Option<char> {
    let s = paths::normalize_path_str(path);
    let b = s.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        Some((b[0] as char).to_ascii_uppercase())
    } else {
        None
    }
}

fn root_priority_for(path: &Path, priority_roots: &[PathBuf]) -> i64 {
    if is_under_any(path, priority_roots) {
        0
    } else {
        1
    }
}

/// MFT 열거 레코드를 경로로 조립하고 기존 제외 규칙·확장자 규칙을 적용한 뒤,
/// 대상 파일만 `stat_fn`으로 크기·수정시각을 읽는다.
pub fn assemble_enum_volume<F>(
    volume: char,
    records: &[EnumRecord],
    priority_roots: &[PathBuf],
    full_drives: bool,
    excludes: &[PathBuf],
    stat_fn: F,
) -> EnumAssemblyResult
where
    F: Fn(&Path) -> Option<(i64, i64)>,
{
    let vol = volume.to_ascii_uppercase();
    let vol_root = format!("{vol}:\\");
    let vol_priority_roots: Vec<PathBuf> = priority_roots
        .iter()
        .filter(|p| volume_letter_of(p) == Some(vol))
        .cloned()
        .collect();

    let mut dir_map: HashMap<u64, (u64, &str, u32)> = HashMap::new();
    let mut dirs_with_cargo_toml: HashSet<u64> = HashSet::new();
    let mut dirs_with_csproj: HashSet<u64> = HashSet::new();

    for rec in records {
        if (rec.attrs & FILE_ATTR_DIRECTORY) != 0 {
            dir_map.insert(rec.file_ref, (rec.parent_ref, rec.name.as_str(), rec.attrs));
        } else if (rec.attrs & BASE_SKIP_ATTRS) == 0 {
            if rec.name.eq_ignore_ascii_case("cargo.toml") {
                dirs_with_cargo_toml.insert(rec.parent_ref);
            } else if rec.name.len() >= 7
                && rec.name.as_bytes()[rec.name.len() - 7..].eq_ignore_ascii_case(b".csproj")
            {
                dirs_with_csproj.insert(rec.parent_ref);
            }
        }
    }

    // 각 디렉터리의 유효 경로를 메모이제이션으로 조립 (제외·숨김·시스템·재분석 지점은 None)
    let mut dir_cache: HashMap<u64, Option<String>> = HashMap::new();

    fn resolve_dir(
        frn: u64,
        vol_root: &str,
        dir_map: &HashMap<u64, (u64, &str, u32)>,
        dirs_with_cargo_toml: &HashSet<u64>,
        dirs_with_csproj: &HashSet<u64>,
        excludes: &[PathBuf],
        cache: &mut HashMap<u64, Option<String>>,
        depth: usize,
    ) -> Option<String> {
        if (frn & 0x0000_FFFF_FFFF_FFFF) == 5 {
            return Some(vol_root.to_string());
        }
        if let Some(cached) = cache.get(&frn) {
            return cached.clone();
        }
        if depth > 256 {
            return None;
        }
        let &(parent_ref, name, attrs) = dir_map.get(&frn)?;
        if parent_ref == frn || (attrs & BASE_SKIP_ATTRS) != 0 || paths::is_excluded_dir_name(name) {
            cache.insert(frn, None);
            return None;
        }
        if dirs_with_cargo_toml.contains(&parent_ref) && name.eq_ignore_ascii_case("target") {
            cache.insert(frn, None);
            return None;
        }
        if dirs_with_csproj.contains(&parent_ref)
            && (name.eq_ignore_ascii_case("obj") || name.eq_ignore_ascii_case("bin"))
        {
            cache.insert(frn, None);
            return None;
        }
        let parent_path = resolve_dir(
            parent_ref,
            vol_root,
            dir_map,
            dirs_with_cargo_toml,
            dirs_with_csproj,
            excludes,
            cache,
            depth + 1,
        )?;
        let full = if parent_path.ends_with('\\') {
            format!("{parent_path}{name}")
        } else {
            format!("{parent_path}\\{name}")
        };
        let full_p = Path::new(&full);
        if paths::is_skippable_reparse(full_p, attrs) || is_under_any(full_p, excludes) {
            cache.insert(frn, None);
            return None;
        }
        cache.insert(frn, Some(full.clone()));
        Some(full)
    }

    let mut files = Vec::new();
    let mut hit_dirs: Vec<String> = Vec::new();
    let mut candidate_folders: HashMap<String, (String, i64)> = HashMap::new();

    // 유효 폴더 메타 수집
    for (&frn, &(_, _name, _)) in &dir_map {
        if (frn & 0x0000_FFFF_FFFF_FFFF) == 5 {
            continue;
        }
        let Some(full) = resolve_dir(
            frn,
            &vol_root,
            &dir_map,
            &dirs_with_cargo_toml,
            &dirs_with_csproj,
            excludes,
            &mut dir_cache,
            0,
        ) else {
            continue;
        };
        let p = Path::new(&full);
        if !full_drives && !is_under_any(p, &vol_priority_roots) {
            continue;
        }
        let prio = root_priority_for(p, &vol_priority_roots);
        candidate_folders.insert(paths::normalize_for_compare(p), (full, prio));
    }

    // 파일 필터링 및 대상 확장자 파일만 GetFileAttributesExW(stat_fn) 호출
    for rec in records {
        if (rec.attrs & FILE_ATTR_DIRECTORY) != 0 || (rec.attrs & BASE_SKIP_ATTRS) != 0 {
            continue;
        }
        let Some(ext) = paths::is_target_file(&rec.name) else {
            continue;
        };
        let Some(parent_path) = resolve_dir(
            rec.parent_ref,
            &vol_root,
            &dir_map,
            &dirs_with_cargo_toml,
            &dirs_with_csproj,
            excludes,
            &mut dir_cache,
            0,
        ) else {
            continue;
        };
        let full_path_str = if parent_path.ends_with('\\') {
            format!("{parent_path}{}", rec.name)
        } else {
            format!("{parent_path}\\{}", rec.name)
        };
        let full_path = Path::new(&full_path_str);
        if paths::is_skippable_reparse(full_path, rec.attrs) || is_under_any(full_path, excludes) {
            continue;
        }
        if !full_drives && !is_under_any(full_path, &vol_priority_roots) {
            continue;
        }
        let Some((size, mtime)) = stat_fn(full_path) else {
            continue;
        };
        let prio = root_priority_for(full_path, &vol_priority_roots);
        hit_dirs.push(parent_path);
        files.push(ScannedFile {
            path: full_path_str,
            name: rec.name.clone(),
            ext: ext.to_string(),
            size,
            mtime,
            root_priority: prio,
        });
    }

    // 대상 문서가 직접 또는 하위에 들어 있는 폴더만 추려 저장한다
    let mut active_dirs = HashSet::new();
    for hit_dir in &hit_dirs {
        let mut cur = Some(Path::new(hit_dir.as_str()));
        while let Some(p) = cur {
            if paths::is_drive_root(p) {
                break;
            }
            let key = paths::normalize_for_compare(p);
            if !active_dirs.insert(key) {
                break;
            }
            cur = p.parent();
        }
    }

    let mut folders = Vec::with_capacity(active_dirs.len());
    for key in active_dirs {
        if let Some((path_str, prio)) = candidate_folders.remove(&key) {
            let p = Path::new(&path_str);
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path_str.clone());
            folders.push(ScannedFolder {
                path: path_str,
                name,
                mtime: 0,
                root_priority: prio,
            });
        }
    }

    EnumAssemblyResult { files, folders }
}

fn has_excluded_component(path: &Path) -> bool {
    for c in path.components() {
        if let std::path::Component::Normal(s) = c {
            let name = s.to_string_lossy();
            if paths::is_excluded_dir_name(&name) {
                return true;
            }
        }
    }
    false
}

/// USN 변경 레코드를 DB에 반영한다.
/// 디렉터리 이름 변경·생성이 있으면 재훑기할 폴더 경로를 반환한다.
pub fn apply_changes_volume<R, F>(
    volume: char,
    changes: &[ChangeRecord],
    resolver: &mut R,
    priority_roots: &[PathBuf],
    full_drives: bool,
    excludes: &[PathBuf],
    stat_fn: F,
    db_writer: &DbWriter,
    scan_gen: u64,
) -> Vec<(PathBuf, i64)>
where
    R: ParentPathResolver,
    F: Fn(&Path) -> Option<(i64, i64)>,
{
    let vol = volume.to_ascii_uppercase();
    let vol_priority_roots: Vec<PathBuf> = priority_roots
        .iter()
        .filter(|p| volume_letter_of(p) == Some(vol))
        .cloned()
        .collect();

    // 같은 경로에 여러 레코드가 있을 수 있으므로 순차적으로 최종 상태(삭제 vs 업서트)를 모은다
    enum Action {
        Delete,
        UpsertFile(String, String, &'static str, i64),
        RescanDir(PathBuf, i64),
    }
    let mut actions: Vec<(String, Action)> = Vec::new();
    let mut seen_idx: HashMap<String, usize> = HashMap::new();

    for rec in changes {
        let Some(parent_dir) = resolver.resolve_dir(rec.parent_ref) else {
            continue;
        };
        let full_str = if parent_dir.ends_with('\\') {
            format!("{parent_dir}{}", rec.name)
        } else {
            format!("{parent_dir}\\{}", rec.name)
        };
        let full_path = Path::new(&full_str);
        let key = paths::normalize_for_compare(full_path);

        let is_dir = (rec.attrs & FILE_ATTR_DIRECTORY) != 0;
        let is_remove = (rec.reason & (USN_REASON_FILE_DELETE | USN_REASON_RENAME_OLD_NAME)) != 0;
        let is_upsert = (rec.reason
            & (USN_REASON_FILE_CREATE
                | USN_REASON_DATA_OVERWRITE
                | USN_REASON_DATA_EXTEND
                | USN_REASON_DATA_TRUNCATION
                | USN_REASON_RENAME_NEW_NAME
                | USN_REASON_BASIC_INFO_CHANGE
                | USN_REASON_CLOSE))
            != 0;

        let next_action = if is_remove {
            Some(Action::Delete)
        } else if is_upsert {
            if (rec.attrs & BASE_SKIP_ATTRS) != 0
                || paths::is_skippable_reparse(full_path, rec.attrs)
                || has_excluded_component(full_path)
                || is_under_any(full_path, excludes)
                || (!full_drives && !is_under_any(full_path, &vol_priority_roots))
            {
                Some(Action::Delete)
            } else if is_dir {
                if (rec.reason & USN_REASON_RENAME_NEW_NAME) != 0 {
                    let prio = root_priority_for(full_path, &vol_priority_roots);
                    Some(Action::RescanDir(full_path.to_path_buf(), prio))
                } else {
                    None
                }
            } else if let Some(ext) = paths::is_target_file(&rec.name) {
                let prio = root_priority_for(full_path, &vol_priority_roots);
                Some(Action::UpsertFile(full_str.clone(), rec.name.clone(), ext, prio))
            } else {
                None
            }
        } else {
            None
        };

        if let Some(act) = next_action {
            if let Some(&idx) = seen_idx.get(&key) {
                actions[idx].1 = act;
            } else {
                seen_idx.insert(key, actions.len());
                actions.push((full_str, act));
            }
        }
    }

    let mut upsert_files = Vec::new();
    let mut upsert_folders = Vec::new();
    let mut rescan_dirs = Vec::new();

    for (raw_path, act) in actions {
        match act {
            Action::Delete => {
                let _ = db_writer.delete_under_path(raw_path);
            }
            Action::RescanDir(dir, prio) => {
                let _ = db_writer.delete_under_path(raw_path);
                rescan_dirs.push((dir, prio));
            }
            Action::UpsertFile(full_str, name, ext, prio) => {
                let p = Path::new(&full_str);
                if let Some((size, mtime)) = stat_fn(p) {
                    if let Some(parent) = p.parent() {
                        if !paths::is_drive_root(parent) {
                            let p_str = paths::normalize_path_str(parent);
                            let p_name = parent
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_else(|| p_str.clone());
                            upsert_folders.push(ScannedFolder {
                                path: p_str,
                                name: p_name,
                                mtime: 0,
                                root_priority: prio,
                            });
                        }
                    }
                    upsert_files.push(ScannedFile {
                        path: full_str,
                        name,
                        ext: ext.to_string(),
                        size,
                        mtime,
                        root_priority: prio,
                    });
                    if upsert_files.len() >= BATCH_SIZE {
                        let _ = db_writer.upsert_batch(
                            std::mem::take(&mut upsert_files),
                            std::mem::take(&mut upsert_folders),
                            scan_gen,
                        );
                    }
                } else {
                    let _ = db_writer.delete_under_path(full_str);
                }
            }
        }
    }

    if !upsert_files.is_empty() || !upsert_folders.is_empty() {
        let _ = db_writer.upsert_batch(upsert_files, upsert_folders, scan_gen);
    }

    rescan_dirs
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolumeSyncMode {
    FullEnum,
    IncrementalChanges,
}

#[allow(clippy::too_many_arguments)]
pub fn sync_volume_with_client<C, R, F>(
    client: &mut C,
    volume: char,
    resolver: &mut R,
    priority_roots: &[PathBuf],
    full_drives: bool,
    excludes: &[PathBuf],
    stat_fn: F,
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    scan_gen: u64,
    is_rescan: bool,
    found_counter: &std::sync::atomic::AtomicUsize,
) -> Result<VolumeSyncMode, ProtoError>
where
    C: FastClient,
    R: ParentPathResolver,
    F: Fn(&Path) -> Option<(i64, i64)> + Copy,
{
    let vol_key = volume.to_ascii_uppercase().to_string();
    let vol_root = format!("{vol_key}:\\");

    if let Ok(Some((saved_jid, saved_usn))) = db_reader.get_usn_state(&vol_key) {
        if saved_jid != 0 && saved_usn >= 0 {
            match client.changes(volume, saved_jid, saved_usn) {
                Ok((changes, next_jid, next_usn)) => {
                    let rescan_dirs = apply_changes_volume(
                        volume,
                        &changes,
                        resolver,
                        priority_roots,
                        full_drives,
                        excludes,
                        stat_fn,
                        db_writer,
                        scan_gen,
                    );
                    for (dir, prio) in rescan_dirs {
                        if status.is_cancelled() {
                            break;
                        }
                        let _ = rescan_single_root_list_only(
                            &dir, prio, excludes, db_writer, db_reader, status,
                        );
                    }
                    if next_jid != 0 {
                        let _ = db_writer.set_usn_state(vol_key, next_jid, next_usn);
                    }
                    return Ok(VolumeSyncMode::IncrementalChanges);
                }
                Err(ProtoError::Service(ERR_JOURNAL_RESET, _)) => {
                    // 저널 리셋 시 이 볼륨만 전체 Enum으로 복구한다
                    let _ = db_writer.delete_usn_state(vol_key.clone());
                }
                Err(e) => return Err(e),
            }
        }
    }

    let (records, journal_id, next_usn) = client.enum_volume(volume)?;
    let assembled = assemble_enum_volume(
        volume,
        &records,
        priority_roots,
        full_drives,
        excludes,
        stat_fn,
    );

    let added_files = assembled.files.len();
    for chunk in assembled.files.chunks(BATCH_SIZE) {
        if status.is_cancelled() {
            return Ok(VolumeSyncMode::FullEnum);
        }
        let _ = db_writer.upsert_batch(chunk.to_vec(), Vec::new(), scan_gen);
    }
    for chunk in assembled.folders.chunks(BATCH_SIZE) {
        if status.is_cancelled() {
            return Ok(VolumeSyncMode::FullEnum);
        }
        let _ = db_writer.upsert_batch(Vec::new(), chunk.to_vec(), scan_gen);
    }
    let _ = db_writer.prune_stale_under(vol_root.clone(), scan_gen);

    if added_files > 0 {
        let total_found = found_counter.fetch_add(added_files, Ordering::Relaxed) + added_files;
        if !is_rescan {
            status.mutate(false, |st| {
                st.stage = "drives".to_string();
                st.current = vol_root;
                st.found = total_found;
            });
        }
    }

    if journal_id != 0 {
        let _ = db_writer.set_usn_state(vol_key, journal_id, next_usn);
    }
    Ok(VolumeSyncMode::FullEnum)
}

pub struct FastScanOutcome {
    pub handled_volumes: HashSet<char>,
    pub used_incremental: bool,
    pub elapsed_ms: u64,
}

/// 빠른 색인 서비스로 처리할 수 있는 NTFS 볼륨들을 훑는다.
/// 서비스가 없거나 막혔거나 구버전이면 `None`을 반환해 기존 방식으로 대체한다.
#[allow(clippy::too_many_arguments)]
pub fn try_fast_scan_volumes(
    priority_roots: &[PathBuf],
    drive_roots: &[PathBuf],
    full_drives: bool,
    excludes: &[PathBuf],
    db_writer: &DbWriter,
    db_reader: &DbReader,
    status: &StatusTracker,
    scan_gen: u64,
    is_rescan: bool,
    found_counter: &std::sync::atomic::AtomicUsize,
) -> Option<FastScanOutcome> {
    #[cfg(windows)]
    {
        let started = Instant::now();
        let mut client = match win_pipe::connect_service_pipe() {
            Ok(c) => {
                set_state(FastIndexState::On);
                c
            }
            Err(st) => {
                set_state(st);
                return None;
            }
        };

        let vols = match client.volumes() {
            Ok(v) => v,
            Err(_) => return None,
        };
        let available: HashSet<char> = vols.iter().map(|v| v.volume.to_ascii_uppercase()).collect();

        let mut target_vols: Vec<char> = Vec::new();
        for p in priority_roots {
            if let Some(v) = volume_letter_of(p) {
                if available.contains(&v) && !target_vols.contains(&v) {
                    target_vols.push(v);
                }
            }
        }
        if full_drives {
            for d in drive_roots {
                if let Some(v) = volume_letter_of(d) {
                    if available.contains(&v) && !target_vols.contains(&v) {
                        target_vols.push(v);
                    }
                }
            }
            for v in vols.iter().map(|vi| vi.volume.to_ascii_uppercase()) {
                if !target_vols.contains(&v) {
                    target_vols.push(v);
                }
            }
        }

        let mut handled = HashSet::new();
        let mut used_incremental = false;
        for vol in target_vols {
            status.wait_if_paused();
            if status.is_cancelled() {
                break;
            }
            let mut resolver = win_pipe::WinParentResolver::new(vol);
            match sync_volume_with_client(
                &mut client,
                vol,
                &mut resolver,
                priority_roots,
                full_drives,
                excludes,
                stat_file_attrs,
                db_writer,
                db_reader,
                status,
                scan_gen,
                is_rescan,
                found_counter,
            ) {
                Ok(mode) => {
                    handled.insert(vol);
                    if mode == VolumeSyncMode::IncrementalChanges {
                        used_incremental = true;
                    }
                }
                Err(_) => {
                    // 이 볼륨만 실패하면 기존 방식으로 넘긴다
                }
            }
        }

        if handled.is_empty() {
            return None;
        }
        Some(FastScanOutcome {
            handled_volumes: handled,
            used_incremental,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (
            priority_roots,
            drive_roots,
            full_drives,
            excludes,
            db_writer,
            db_reader,
            status,
            scan_gen,
            is_rescan,
            found_counter,
        );
        set_state(FastIndexState::Off);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_db;
    use std::cell::RefCell;

    struct MockClient {
        enum_data: Vec<EnumRecord>,
        enum_jid: u64,
        enum_next_usn: i64,
        changes_result: Result<(Vec<ChangeRecord>, u64, i64), ProtoError>,
        enum_calls: usize,
        changes_calls: usize,
    }

    impl FastClient for MockClient {
        fn hello(&mut self) -> Result<(u32, String), ProtoError> {
            Ok((PROTOCOL_VERSION, "1.1.0".to_string()))
        }

        fn volumes(&mut self) -> Result<Vec<VolumeInfo>, ProtoError> {
            Ok(vec![VolumeInfo {
                volume: 'D',
                journal_id: self.enum_jid,
                next_usn: self.enum_next_usn,
            }])
        }

        fn enum_volume(&mut self, _volume: char) -> Result<(Vec<EnumRecord>, u64, i64), ProtoError> {
            self.enum_calls += 1;
            Ok((self.enum_data.clone(), self.enum_jid, self.enum_next_usn))
        }

        fn changes(
            &mut self,
            _volume: char,
            _journal_id: u64,
            _from_usn: i64,
        ) -> Result<(Vec<ChangeRecord>, u64, i64), ProtoError> {
            self.changes_calls += 1;
            self.changes_result.clone()
        }
    }

    struct MapResolver(HashMap<u64, String>);
    impl ParentPathResolver for MapResolver {
        fn resolve_dir(&mut self, parent_ref: u64) -> Option<String> {
            self.0.get(&parent_ref).cloned()
        }
    }

    #[test]
    fn assemble_enum_builds_paths_applies_excludes_and_stats_only_targets() {
        let root = 5u64;
        let records = vec![
            EnumRecord { file_ref: 10, parent_ref: root, attrs: FILE_ATTR_DIRECTORY, name: "Work".into() },
            EnumRecord { file_ref: 11, parent_ref: 10, attrs: FILE_ATTR_DIRECTORY, name: "Sub".into() },
            EnumRecord { file_ref: 12, parent_ref: root, attrs: FILE_ATTR_DIRECTORY, name: "Windows".into() },
            EnumRecord { file_ref: 13, parent_ref: 10, attrs: FILE_ATTR_DIRECTORY, name: ".git".into() },
            EnumRecord { file_ref: 14, parent_ref: root, attrs: FILE_ATTR_DIRECTORY, name: "RustProj".into() },
            EnumRecord { file_ref: 15, parent_ref: 14, attrs: FILE_ATTR_DIRECTORY, name: "target".into() },
            EnumRecord { file_ref: 16, parent_ref: root, attrs: FILE_ATTR_DIRECTORY | FILE_ATTR_HIDDEN, name: "Secret".into() },
            EnumRecord { file_ref: 100, parent_ref: 11, attrs: 0x20, name: "보고서.hwp".into() },
            EnumRecord { file_ref: 101, parent_ref: 11, attrs: 0x20, name: "temp.tmp".into() },
            EnumRecord { file_ref: 102, parent_ref: 12, attrs: 0x20, name: "sys.txt".into() },
            EnumRecord { file_ref: 103, parent_ref: 13, attrs: 0x20, name: "gitnote.txt".into() },
            EnumRecord { file_ref: 104, parent_ref: 14, attrs: 0x20, name: "Cargo.toml".into() },
            EnumRecord { file_ref: 105, parent_ref: 15, attrs: 0x20, name: "build.txt".into() },
            EnumRecord { file_ref: 106, parent_ref: 16, attrs: 0x20, name: "hidden.pdf".into() },
            EnumRecord { file_ref: 107, parent_ref: 10, attrs: 0x20, name: "~$draft.docx".into() },
        ];

        let stated: RefCell<Vec<String>> = RefCell::new(Vec::new());
        let res = assemble_enum_volume(
            'D',
            &records,
            &[PathBuf::from(r"D:\Work\Sub")],
            true,
            &[],
            |p| {
                stated.borrow_mut().push(paths::normalize_path_str(p));
                Some((1234, 999_000))
            },
        );

        // 대상 파일(보고서.hwp) 1개만 stat_fn이 호출되어야 한다
        assert_eq!(*stated.borrow(), vec![r"D:\Work\Sub\보고서.hwp".to_string()]);
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.files[0].path, r"D:\Work\Sub\보고서.hwp");
        assert_eq!(res.files[0].root_priority, 0);
        assert_eq!(res.files[0].size, 1234);

        let folder_paths: HashSet<String> = res.folders.into_iter().map(|f| f.path).collect();
        assert!(folder_paths.contains(r"D:\Work"));
        assert!(folder_paths.contains(r"D:\Work\Sub"));
        assert!(!folder_paths.contains(r"D:\RustProj"));
    }

    #[test]
    fn journal_reset_triggers_single_volume_enum_and_persists_cursor() {
        let dir = PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\fastscan-reset-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let (writer, reader) = open_db(&dir.join("index.db")).unwrap();
        let gen1 = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![ScannedFile {
                    path: r"D:\Work\낡은문서.pdf".into(),
                    name: "낡은문서.pdf".into(),
                    ext: "pdf".into(),
                    size: 10,
                    mtime: 10,
                    root_priority: 0,
                }],
                vec![],
                gen1,
            )
            .unwrap();
        writer.set_usn_state("D".into(), 111, 500).unwrap();

        let mut client = MockClient {
            enum_data: vec![
                EnumRecord { file_ref: 10, parent_ref: 5, attrs: FILE_ATTR_DIRECTORY, name: "Work".into() },
                EnumRecord { file_ref: 20, parent_ref: 10, attrs: 0x20, name: "새문서.hwp".into() },
            ],
            enum_jid: 222,
            enum_next_usn: 900,
            changes_result: Err(ProtoError::Service(ERR_JOURNAL_RESET, "truncated".into())),
            enum_calls: 0,
            changes_calls: 0,
        };
        let mut resolver = MapResolver(HashMap::from([(5u64, r"D:\".into()), (10u64, r"D:\Work".into())]));
        let status = StatusTracker::new(
            std::sync::Arc::new(|_| {}),
            crate::indexer::status::IndexStatus::default(),
        );
        let gen2 = writer.begin_scan().unwrap();
        let found = std::sync::atomic::AtomicUsize::new(0);

        let mode = sync_volume_with_client(
            &mut client,
            'D',
            &mut resolver,
            &[],
            true,
            &[],
            |_| Some((2048, 5000)),
            &writer,
            &reader,
            &status,
            gen2,
            true,
            &found,
        )
        .unwrap();

        assert_eq!(mode, VolumeSyncMode::FullEnum);
        assert_eq!(client.changes_calls, 1);
        assert_eq!(client.enum_calls, 1);
        assert_eq!(reader.get_usn_state("D").unwrap(), Some((222, 900)));

        let items = reader
            .with_conn(|c| crate::search::query::search(c, "새문서", None, None, None))
            .unwrap()
            .items;
        assert_eq!(items.len(), 1);
        let stale = reader
            .with_conn(|c| crate::search::query::search(c, "낡은문서", None, None, None))
            .unwrap()
            .items;
        assert!(stale.is_empty());

        writer.shutdown_sync();
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incremental_changes_applies_create_and_delete() {
        let dir = PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\fastscan-inc-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let (writer, reader) = open_db(&dir.join("index.db")).unwrap();
        let gen1 = writer.begin_scan().unwrap();
        writer
            .upsert_batch(
                vec![ScannedFile {
                    path: r"D:\Work\삭제될파일.pdf".into(),
                    name: "삭제될파일.pdf".into(),
                    ext: "pdf".into(),
                    size: 10,
                    mtime: 10,
                    root_priority: 0,
                }],
                vec![],
                gen1,
            )
            .unwrap();
        writer.set_usn_state("D".into(), 111, 500).unwrap();

        let mut client = MockClient {
            enum_data: vec![],
            enum_jid: 111,
            enum_next_usn: 700,
            changes_result: Ok((
                vec![
                    ChangeRecord {
                        file_ref: 20,
                        parent_ref: 10,
                        usn: 550,
                        reason: USN_REASON_FILE_DELETE | USN_REASON_CLOSE,
                        attrs: 0x20,
                        name: "삭제될파일.pdf".into(),
                    },
                    ChangeRecord {
                        file_ref: 21,
                        parent_ref: 10,
                        usn: 600,
                        reason: USN_REASON_FILE_CREATE | USN_REASON_CLOSE,
                        attrs: 0x20,
                        name: "추가된파일.docx".into(),
                    },
                ],
                111,
                700,
            )),
            enum_calls: 0,
            changes_calls: 0,
        };
        let mut resolver = MapResolver(HashMap::from([(10u64, r"D:\Work".into())]));
        let status = StatusTracker::new(
            std::sync::Arc::new(|_| {}),
            crate::indexer::status::IndexStatus::default(),
        );
        let found = std::sync::atomic::AtomicUsize::new(0);

        let mode = sync_volume_with_client(
            &mut client,
            'D',
            &mut resolver,
            &[],
            true,
            &[],
            |_| Some((4096, 8000)),
            &writer,
            &reader,
            &status,
            gen1,
            true,
            &found,
        )
        .unwrap();

        assert_eq!(mode, VolumeSyncMode::IncrementalChanges);
        assert_eq!(client.enum_calls, 0);
        assert_eq!(reader.get_usn_state("D").unwrap(), Some((111, 700)));

        let del_res = reader
            .with_conn(|c| crate::search::query::search(c, "삭제될파일", None, None, None))
            .unwrap()
            .items;
        assert!(del_res.is_empty());
        let add_res = reader
            .with_conn(|c| crate::search::query::search(c, "추가된파일", None, None, None))
            .unwrap()
            .items;
        assert_eq!(add_res.len(), 1);

        writer.shutdown_sync();
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fallback_scan_runs_normally_when_service_missing() {
        let dir = PathBuf::from(r"D:\Dev\ONpdf-work\v110\tmp\fastscan-fallback-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("대체경로문서.txt"), "대체 경로 시험 본문").unwrap();

        let (writer, reader) = open_db(&dir.join("index.db")).unwrap();
        let status = StatusTracker::new(
            std::sync::Arc::new(|_| {}),
            crate::indexer::status::IndexStatus::default(),
        );
        let gen1 = writer.begin_scan().unwrap();
        let found = std::sync::atomic::AtomicUsize::new(0);

        // 서비스가 없는 환경에서는 None을 반환하고 기존 scan_root_parallel이 동작한다
        let fast = try_fast_scan_volumes(
            &[dir.clone()],
            &[],
            false,
            &[],
            &writer,
            &reader,
            &status,
            gen1,
            false,
            &found,
        );
        assert!(fast.is_none());

        let pending = crate::indexer::scan::rescan_single_root_list_only(
            &dir,
            0,
            &[],
            &writer,
            &reader,
            &status,
        );
        assert_eq!(pending.len(), 1);
        assert!(pending[0].path.ends_with("대체경로문서.txt"));

        writer.shutdown_sync();
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
