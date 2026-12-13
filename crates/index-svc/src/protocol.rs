//! 통신 규약 v1 코덱 (길이 앞붙임 바이너리 프레이밍).

use std::io::{self, Read, Write};

pub const PROTOCOL_VERSION: u32 = 1;
pub const SVC_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PIPE_NAME: &str = r"\\.\pipe\PalgongIndexSvc-v1";

pub const MAX_REQ_FRAME: usize = 1024;
pub const MAX_RESP_FRAME: usize = 4 * 1024 * 1024;

pub const TAG_HELLO: u8 = 0x01;
pub const TAG_VOLUMES: u8 = 0x02;
pub const TAG_ENUM: u8 = 0x03;
pub const TAG_CHANGES: u8 = 0x04;

pub const TAG_HELLO_RESP: u8 = 0x81;
pub const TAG_VOLUMES_RESP: u8 = 0x82;
pub const TAG_ENUM_CHUNK: u8 = 0x83;
pub const TAG_CHANGES_CHUNK: u8 = 0x84;
pub const TAG_STREAM_END: u8 = 0x85;
pub const TAG_ERROR: u8 = 0xFF;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ErrorCode {
    InvalidRequest = 1,
    VolumeNotFound = 2,
    JournalReset = 3,
    AccessDenied = 4,
    InternalError = 5,
}

#[cfg(test)]
impl ErrorCode {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::InvalidRequest),
            2 => Some(Self::VolumeNotFound),
            3 => Some(Self::JournalReset),
            4 => Some(Self::AccessDenied),
            5 => Some(Self::InternalError),
            _ => None,
        }
    }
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
        code: ErrorCode,
        message: String,
    },
}

/// ASCII 대문자 드라이브 문자('A'..='Z')만 허용한다.
pub fn validate_volume_letter(b: u8) -> Result<char, ErrorCode> {
    if b.is_ascii_uppercase() {
        Ok(b as char)
    } else {
        Err(ErrorCode::InvalidRequest)
    }
}

#[cfg(test)]
pub fn encode_request(req: &Request) -> Result<Vec<u8>, ErrorCode> {
    let mut body = Vec::with_capacity(20);
    match req {
        Request::Hello => body.push(TAG_HELLO),
        Request::Volumes => body.push(TAG_VOLUMES),
        Request::Enum { volume } => {
            let b = u8::try_from(*volume).map_err(|_| ErrorCode::InvalidRequest)?;
            validate_volume_letter(b)?;
            body.push(TAG_ENUM);
            body.push(b);
        }
        Request::Changes {
            volume,
            journal_id,
            from_usn,
        } => {
            let b = u8::try_from(*volume).map_err(|_| ErrorCode::InvalidRequest)?;
            validate_volume_letter(b)?;
            if *from_usn < 0 {
                return Err(ErrorCode::InvalidRequest);
            }
            body.push(TAG_CHANGES);
            body.push(b);
            body.extend_from_slice(&journal_id.to_le_bytes());
            body.extend_from_slice(&from_usn.to_le_bytes());
        }
    }
    Ok(body)
}

pub fn decode_request(frame: &[u8]) -> Result<Request, ErrorCode> {
    if frame.is_empty() || frame.len() > MAX_REQ_FRAME {
        return Err(ErrorCode::InvalidRequest);
    }
    match frame[0] {
        TAG_HELLO => {
            if frame.len() != 1 {
                return Err(ErrorCode::InvalidRequest);
            }
            Ok(Request::Hello)
        }
        TAG_VOLUMES => {
            if frame.len() != 1 {
                return Err(ErrorCode::InvalidRequest);
            }
            Ok(Request::Volumes)
        }
        TAG_ENUM => {
            if frame.len() != 2 {
                return Err(ErrorCode::InvalidRequest);
            }
            let volume = validate_volume_letter(frame[1])?;
            Ok(Request::Enum { volume })
        }
        TAG_CHANGES => {
            if frame.len() != 18 {
                return Err(ErrorCode::InvalidRequest);
            }
            let volume = validate_volume_letter(frame[1])?;
            let journal_id = u64::from_le_bytes(frame[2..10].try_into().unwrap());
            let from_usn = i64::from_le_bytes(frame[10..18].try_into().unwrap());
            if from_usn < 0 {
                return Err(ErrorCode::InvalidRequest);
            }
            Ok(Request::Changes {
                volume,
                journal_id,
                from_usn,
            })
        }
        _ => Err(ErrorCode::InvalidRequest),
    }
}

fn push_str(out: &mut Vec<u8>, s: &str) -> io::Result<()> {
    let bytes = s.as_bytes();
    let len = u16::try_from(bytes.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "string too long"))?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(bytes);
    Ok(())
}

#[cfg(test)]
fn read_u8(buf: &[u8], pos: &mut usize) -> Option<u8> {
    let v = *buf.get(*pos)?;
    *pos += 1;
    Some(v)
}

#[cfg(test)]
fn read_u16(buf: &[u8], pos: &mut usize) -> Option<u16> {
    let slice = buf.get(*pos..*pos + 2)?;
    *pos += 2;
    Some(u16::from_le_bytes(slice.try_into().unwrap()))
}

#[cfg(test)]
fn read_u32(buf: &[u8], pos: &mut usize) -> Option<u32> {
    let slice = buf.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(u32::from_le_bytes(slice.try_into().unwrap()))
}

#[cfg(test)]
fn read_u64(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let slice = buf.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(u64::from_le_bytes(slice.try_into().unwrap()))
}

#[cfg(test)]
fn read_i64(buf: &[u8], pos: &mut usize) -> Option<i64> {
    let slice = buf.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(i64::from_le_bytes(slice.try_into().unwrap()))
}

#[cfg(test)]
fn read_str(buf: &[u8], pos: &mut usize) -> Option<String> {
    let len = read_u16(buf, pos)? as usize;
    let slice = buf.get(*pos..*pos + len)?;
    *pos += len;
    String::from_utf8(slice.to_vec()).ok()
}

pub fn encode_response(resp: &Response) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(256);
    match resp {
        Response::Hello {
            proto_version,
            svc_version,
        } => {
            out.push(TAG_HELLO_RESP);
            out.extend_from_slice(&proto_version.to_le_bytes());
            push_str(&mut out, svc_version)?;
        }
        Response::Volumes(vols) => {
            out.push(TAG_VOLUMES_RESP);
            let cnt = u16::try_from(vols.len())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "too many volumes"))?;
            out.extend_from_slice(&cnt.to_le_bytes());
            for v in vols {
                let b = u8::try_from(v.volume)
                    .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bad volume"))?;
                out.push(b);
                out.extend_from_slice(&v.journal_id.to_le_bytes());
                out.extend_from_slice(&v.next_usn.to_le_bytes());
            }
        }
        Response::EnumChunk(items) => {
            out.push(TAG_ENUM_CHUNK);
            let cnt = u32::try_from(items.len())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "chunk too large"))?;
            out.extend_from_slice(&cnt.to_le_bytes());
            for item in items {
                out.extend_from_slice(&item.file_ref.to_le_bytes());
                out.extend_from_slice(&item.parent_ref.to_le_bytes());
                out.extend_from_slice(&item.attrs.to_le_bytes());
                push_str(&mut out, &item.name)?;
            }
        }
        Response::ChangesChunk(items) => {
            out.push(TAG_CHANGES_CHUNK);
            let cnt = u32::try_from(items.len())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "chunk too large"))?;
            out.extend_from_slice(&cnt.to_le_bytes());
            for item in items {
                out.extend_from_slice(&item.file_ref.to_le_bytes());
                out.extend_from_slice(&item.parent_ref.to_le_bytes());
                out.extend_from_slice(&item.usn.to_le_bytes());
                out.extend_from_slice(&item.reason.to_le_bytes());
                out.extend_from_slice(&item.attrs.to_le_bytes());
                push_str(&mut out, &item.name)?;
            }
        }
        Response::StreamEnd {
            journal_id,
            next_usn,
        } => {
            out.push(TAG_STREAM_END);
            out.extend_from_slice(&journal_id.to_le_bytes());
            out.extend_from_slice(&next_usn.to_le_bytes());
        }
        Response::Error { code, message } => {
            out.push(TAG_ERROR);
            out.push(*code as u8);
            push_str(&mut out, message)?;
        }
    }
    if out.len() > MAX_RESP_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "response frame exceeds limit",
        ));
    }
    Ok(out)
}

#[cfg(test)]
pub fn decode_response(frame: &[u8]) -> io::Result<Response> {
    if frame.is_empty() || frame.len() > MAX_RESP_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid response frame length",
        ));
    }
    let mut pos = 1usize;
    let resp = match frame[0] {
        TAG_HELLO_RESP => {
            let proto_version =
                read_u32(frame, &mut pos).ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            let svc_version =
                read_str(frame, &mut pos).ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            Response::Hello {
                proto_version,
                svc_version,
            }
        }
        TAG_VOLUMES_RESP => {
            let cnt = read_u16(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))? as usize;
            let mut vols = Vec::with_capacity(cnt.min(64));
            for _ in 0..cnt {
                let b = read_u8(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let volume = validate_volume_letter(b)
                    .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
                let journal_id = read_u64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let next_usn = read_i64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                vols.push(VolumeInfo {
                    volume,
                    journal_id,
                    next_usn,
                });
            }
            Response::Volumes(vols)
        }
        TAG_ENUM_CHUNK => {
            let cnt = read_u32(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))? as usize;
            let mut items = Vec::with_capacity(cnt.min(4096));
            for _ in 0..cnt {
                let file_ref = read_u64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let parent_ref = read_u64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let attrs = read_u32(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let name = read_str(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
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
            let cnt = read_u32(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))? as usize;
            let mut items = Vec::with_capacity(cnt.min(4096));
            for _ in 0..cnt {
                let file_ref = read_u64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let parent_ref = read_u64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let usn = read_i64(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let reason = read_u32(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let attrs = read_u32(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let name = read_str(frame, &mut pos)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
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
            let journal_id = read_u64(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            let next_usn = read_i64(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            Response::StreamEnd {
                journal_id,
                next_usn,
            }
        }
        TAG_ERROR => {
            let code_u8 = read_u8(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            let code = ErrorCode::from_u8(code_u8)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            let message = read_str(frame, &mut pos)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            Response::Error { code, message }
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unknown response tag",
            ))
        }
    };
    if pos != frame.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "trailing bytes in response frame",
        ));
    }
    Ok(resp)
}

pub fn write_frame<W: Write>(w: &mut W, body: &[u8]) -> io::Result<()> {
    let len = u32::try_from(body.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame too large"))?;
    w.write_all(&len.to_le_bytes())?;
    w.write_all(body)?;
    w.flush()
}

pub fn read_frame<R: Read>(r: &mut R, max_len: usize) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match r.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > max_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame length out of bounds",
        ));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(buf))
}

pub fn write_response<W: Write>(w: &mut W, resp: &Response) -> io::Result<()> {
    let body = encode_response(resp)?;
    write_frame(w, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn request_roundtrip_and_validation() {
        for req in [
            Request::Hello,
            Request::Volumes,
            Request::Enum { volume: 'C' },
            Request::Changes {
                volume: 'D',
                journal_id: 0x1122_3344_5566_7788,
                from_usn: 42_000,
            },
        ] {
            let encoded = encode_request(&req).unwrap();
            let decoded = decode_request(&encoded).unwrap();
            assert_eq!(decoded, req);
        }

        // 잘못된 입력 차단 검증
        assert_eq!(validate_volume_letter(b'c'), Err(ErrorCode::InvalidRequest));
        assert_eq!(validate_volume_letter(b'1'), Err(ErrorCode::InvalidRequest));
        assert_eq!(validate_volume_letter(0), Err(ErrorCode::InvalidRequest));
        assert_eq!(
            encode_request(&Request::Enum { volume: 'c' }),
            Err(ErrorCode::InvalidRequest)
        );
        assert_eq!(
            encode_request(&Request::Changes {
                volume: 'C',
                journal_id: 1,
                from_usn: -1,
            }),
            Err(ErrorCode::InvalidRequest)
        );
        assert_eq!(decode_request(&[]), Err(ErrorCode::InvalidRequest));
        assert_eq!(decode_request(&[0x99]), Err(ErrorCode::InvalidRequest));
        assert_eq!(
            decode_request(&[TAG_HELLO, 0x00]),
            Err(ErrorCode::InvalidRequest)
        );
        assert_eq!(
            decode_request(&[TAG_ENUM, b'c']),
            Err(ErrorCode::InvalidRequest)
        );
        assert_eq!(
            decode_request(&[TAG_ENUM, b'C', 0x00]),
            Err(ErrorCode::InvalidRequest)
        );
        assert_eq!(
            decode_request(&vec![TAG_HELLO; MAX_REQ_FRAME + 1]),
            Err(ErrorCode::InvalidRequest)
        );
    }

    #[test]
    fn response_framing_roundtrip() {
        let samples = vec![
            Response::Hello {
                proto_version: PROTOCOL_VERSION,
                svc_version: "1.1.0".to_string(),
            },
            Response::Volumes(vec![
                VolumeInfo {
                    volume: 'C',
                    journal_id: 123,
                    next_usn: 456,
                },
                VolumeInfo {
                    volume: 'D',
                    journal_id: 0,
                    next_usn: 0,
                },
            ]),
            Response::EnumChunk(vec![EnumRecord {
                file_ref: 100,
                parent_ref: 5,
                attrs: 0x20,
                name: "예산계획.hwp".to_string(),
            }]),
            Response::ChangesChunk(vec![ChangeRecord {
                file_ref: 101,
                parent_ref: 100,
                usn: 789,
                reason: 0x100,
                attrs: 0x20,
                name: "회의록.pdf".to_string(),
            }]),
            Response::StreamEnd {
                journal_id: 123,
                next_usn: 999,
            },
            Response::Error {
                code: ErrorCode::JournalReset,
                message: "journal reset".to_string(),
            },
        ];

        let mut wire = Vec::new();
        for r in &samples {
            write_response(&mut wire, r).unwrap();
        }
        let mut cursor = Cursor::new(wire);
        let mut decoded = Vec::new();
        while let Some(frame) = read_frame(&mut cursor, MAX_RESP_FRAME).unwrap() {
            decoded.push(decode_response(&frame).unwrap());
        }
        assert_eq!(decoded, samples);
    }
}
