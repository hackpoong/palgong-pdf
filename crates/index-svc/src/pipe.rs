//! 이름 있는 파이프 서버 (`\\.\pipe\PalgongIndexSvc-v1`).
//! - 파이프 보안: SYSTEM 전체, 대화형 사용자(IU) 읽기·쓰기만, 원격 클라이언트 거부.
//! - 클라이언트가 5분 동안 없으면 스스로 끝난다.

use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING,
    ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::{
    FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE,
};
use windows_sys::Win32::System::IO::{CancelIo, GetOverlappedResult, OVERLAPPED};

use crate::filter::{resolve_client_profile_filter, ProfileFilter};
use crate::ntfs;
use crate::protocol::{
    decode_request, read_frame, write_response, ErrorCode, Request, Response, MAX_REQ_FRAME,
    PIPE_NAME, PROTOCOL_VERSION, SVC_VERSION,
};

/// 클라이언트 없음 자동 종료 유휴 시간 (5분)
const IDLE_TIMEOUT_SECS: u64 = 300;
const PIPE_SDDL: &str = "D:(A;;GA;;;SY)(A;;GRGW;;;IU)";
const SDDL_REVISION_1: u32 = 1;

struct SecurityDesc(PSECURITY_DESCRIPTOR);
impl Drop for SecurityDesc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

fn pipe_security_descriptor() -> Option<SecurityDesc> {
    let sddl_w: Vec<u16> = std::ffi::OsStr::new(PIPE_SDDL)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        )
    };
    if ok != 0 && !sd.is_null() {
        Some(SecurityDesc(sd))
    } else {
        None
    }
}

struct PipeHandle(HANDLE);
unsafe impl Send for PipeHandle {}

impl Drop for PipeHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                FlushFileBuffers(self.0);
                DisconnectNamedPipe(self.0);
                CloseHandle(self.0);
            }
        }
    }
}

struct PipeStream {
    handle: PipeHandle,
    io_event: HANDLE,
}

impl PipeStream {
    fn new(handle: PipeHandle) -> io::Result<Self> {
        let ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if ev.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            handle,
            io_event: ev,
        })
    }
}

impl Drop for PipeStream {
    fn drop(&mut self) {
        if !self.io_event.is_null() {
            unsafe {
                CloseHandle(self.io_event);
            }
        }
    }
}

impl Read for PipeStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let mut read_bytes = 0u32;
        let _ = unsafe { ResetEvent(self.io_event) };
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = self.io_event;
        let ok = unsafe {
            ReadFile(
                self.handle.0,
                buf.as_mut_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut read_bytes,
                &mut ov,
            )
        };
        if ok != 0 {
            return Ok(read_bytes as usize);
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_IO_PENDING {
            let done = unsafe { GetOverlappedResult(self.handle.0, &ov, &mut read_bytes, 1) };
            if done != 0 {
                return Ok(read_bytes as usize);
            }
            let err2 = unsafe { GetLastError() };
            if err2 == ERROR_BROKEN_PIPE {
                return Ok(0);
            }
            return Err(io::Error::from_raw_os_error(err2 as i32));
        }
        if err == ERROR_BROKEN_PIPE {
            return Ok(0);
        }
        Err(io::Error::from_raw_os_error(err as i32))
    }
}

impl Write for PipeStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut written = 0u32;
        let _ = unsafe { ResetEvent(self.io_event) };
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = self.io_event;
        let ok = unsafe {
            WriteFile(
                self.handle.0,
                buf.as_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut written,
                &mut ov,
            )
        };
        if ok != 0 {
            return Ok(written as usize);
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_IO_PENDING {
            let done = unsafe { GetOverlappedResult(self.handle.0, &ov, &mut written, 1) };
            if done != 0 {
                return Ok(written as usize);
            }
            return Err(io::Error::last_os_error());
        }
        Err(io::Error::from_raw_os_error(err as i32))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn send_err(stream: &mut PipeStream, code: ErrorCode, msg: &str) {
    let _ = write_response(
        stream,
        &Response::Error {
            code,
            message: msg.to_string(),
        },
    );
}

fn handle_client(pipe: PipeHandle, active: Arc<AtomicUsize>) {
    struct ActiveGuard(Arc<AtomicUsize>);
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let _guard = ActiveGuard(active);

    let filter: ProfileFilter = match resolve_client_profile_filter(pipe.0) {
        Ok(f) => f,
        Err(()) => {
            if let Ok(mut stream) = PipeStream::new(pipe) {
                send_err(
                    &mut stream,
                    ErrorCode::AccessDenied,
                    "failed to verify client user token",
                );
            }
            return;
        }
    };

    let Ok(mut stream) = PipeStream::new(pipe) else {
        return;
    };

    loop {
        let frame = match read_frame(&mut stream, MAX_REQ_FRAME) {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => {
                send_err(&mut stream, ErrorCode::InvalidRequest, "invalid request frame");
                break;
            }
        };

        let req = match decode_request(&frame) {
            Ok(r) => r,
            Err(code) => {
                send_err(&mut stream, code, "invalid request");
                continue;
            }
        };

        match req {
            Request::Hello => {
                if write_response(
                    &mut stream,
                    &Response::Hello {
                        proto_version: PROTOCOL_VERSION,
                        svc_version: SVC_VERSION.to_string(),
                    },
                )
                .is_err()
                {
                    break;
                }
            }
            Request::Volumes => {
                let vols = ntfs::list_ntfs_volumes();
                if write_response(&mut stream, &Response::Volumes(vols)).is_err() {
                    break;
                }
            }
            Request::Enum { volume } => {
                let res = ntfs::enum_volume(volume, &filter, |chunk| {
                    write_response(&mut stream, &Response::EnumChunk(chunk))
                        .map_err(|_| ErrorCode::InternalError)
                });
                match res {
                    Ok((journal_id, next_usn)) => {
                        if write_response(
                            &mut stream,
                            &Response::StreamEnd {
                                journal_id,
                                next_usn,
                            },
                        )
                        .is_err()
                        {
                            break;
                        }
                    }
                    Err(code) => {
                        send_err(&mut stream, code, "enum failed");
                    }
                }
            }
            Request::Changes {
                volume,
                journal_id,
                from_usn,
            } => {
                let res = ntfs::read_changes(volume, journal_id, from_usn, &filter, |chunk| {
                    write_response(&mut stream, &Response::ChangesChunk(chunk))
                        .map_err(|_| ErrorCode::InternalError)
                });
                match res {
                    Ok((jid, next_usn)) => {
                        if write_response(
                            &mut stream,
                            &Response::StreamEnd {
                                journal_id: jid,
                                next_usn,
                            },
                        )
                        .is_err()
                        {
                            break;
                        }
                    }
                    Err(code) => {
                        send_err(&mut stream, code, "changes failed");
                    }
                }
            }
        }
    }
}

pub fn run_server(stop_event: HANDLE) {
    let Some(sd) = pipe_security_descriptor() else {
        return;
    };
    let pipe_w: Vec<u16> = std::ffi::OsStr::new(PIPE_NAME)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let active = Arc::new(AtomicUsize::new(0));
    let mut idle_since: Option<Instant> = Some(Instant::now());

    let connect_event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
    if connect_event.is_null() {
        return;
    }

    loop {
        if active.load(Ordering::SeqCst) > 0 {
            idle_since = None;
        } else if idle_since.is_none() {
            idle_since = Some(Instant::now());
        }

        if let Some(since) = idle_since {
            if since.elapsed().as_secs() >= IDLE_TIMEOUT_SECS {
                break;
            }
        }

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: 0,
        };
        let pipe_h = unsafe {
            CreateNamedPipeW(
                pipe_w.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                64 * 1024,
                4096,
                0,
                &sa,
            )
        };
        if pipe_h == INVALID_HANDLE_VALUE || pipe_h.is_null() {
            break;
        }

        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = connect_event;
        let conn_ok = unsafe { ConnectNamedPipe(pipe_h, &mut ov) };
        let connected = if conn_ok != 0 {
            true
        } else {
            let err = unsafe { GetLastError() };
            if err == ERROR_PIPE_CONNECTED {
                let _ = unsafe { SetEvent(connect_event) };
                true
            } else if err == ERROR_IO_PENDING {
                loop {
                    let wait_ms = if active.load(Ordering::SeqCst) == 0 {
                        let elapsed = idle_since.map(|t| t.elapsed().as_secs()).unwrap_or(0);
                        let rem = IDLE_TIMEOUT_SECS.saturating_sub(elapsed);
                        if rem == 0 {
                            0
                        } else {
                            (rem.min(5) * 1000) as u32
                        }
                    } else {
                        5000
                    };
                    let handles = [stop_event, connect_event];
                    let w = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, wait_ms) };
                    if w == WAIT_OBJECT_0 {
                        unsafe {
                            CancelIo(pipe_h);
                            CloseHandle(pipe_h);
                            CloseHandle(connect_event);
                        }
                        return;
                    } else if w == WAIT_OBJECT_0 + 1 {
                        let mut dummy = 0u32;
                        if unsafe { GetOverlappedResult(pipe_h, &ov, &mut dummy, 0) } != 0 {
                            break true;
                        } else {
                            break false;
                        }
                    } else if w == WAIT_TIMEOUT {
                        if active.load(Ordering::SeqCst) == 0 {
                            if let Some(since) = idle_since {
                                if since.elapsed().as_secs() >= IDLE_TIMEOUT_SECS {
                                    unsafe {
                                        CancelIo(pipe_h);
                                        CloseHandle(pipe_h);
                                        CloseHandle(connect_event);
                                    }
                                    return;
                                }
                            } else {
                                idle_since = Some(Instant::now());
                            }
                        } else {
                            idle_since = None;
                        }
                    } else {
                        unsafe { CancelIo(pipe_h) };
                        break false;
                    }
                }
            } else {
                false
            }
        };

        if !connected {
            unsafe { CloseHandle(pipe_h) };
            continue;
        }

        // 클라이언트 스레드가 동기 ReadFile/WriteFile을 쓰므로 새 파이프 인스턴스로 넘긴다.
        idle_since = None;
        active.fetch_add(1, Ordering::SeqCst);
        let active_clone = active.clone();
        let handle_wrap = PipeHandle(pipe_h);
        if std::thread::Builder::new()
            .name("pipe-client".to_string())
            .spawn(move || handle_client(handle_wrap, active_clone))
            .is_err()
        {
            active.fetch_sub(1, Ordering::SeqCst);
        }
        let _ = unsafe { windows_sys::Win32::System::Threading::ResetEvent(connect_event) };
    }

    unsafe { CloseHandle(connect_event) };
}

#[allow(dead_code)]
fn _keep_infinite_ref() -> u32 {
    INFINITE
}
