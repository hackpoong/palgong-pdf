//! 우클릭 「파일 정보」 창에 보여 줄 값 모으기 (색인 DB + 파일 시스템 + 문서 속성)

use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::paths::normalize_path_str;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InfoCopy {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub kind: String, // "file" | "folder"
    pub path: String,
    pub dir: String,
    pub name: String,
    pub ext: String,
    pub size: Option<i64>,
    pub created: Option<i64>,
    pub modified: Option<i64>,
    pub opened: Option<i64>,
    /// 예: "12쪽", "슬라이드 8장", "시트 3개"
    pub pages: Option<String>,
    pub author: Option<String>,
    /// 색인 상태: ok, pending, pending_large, pending_ocr, no_text, encrypted, drm, error, name_only … / 색인에 없으면 None
    pub status: Option<String>,
    pub error: Option<String>,
    pub chars: Option<i64>,
    pub ocr_pages: Option<i64>,
    pub ocr_partial: bool,
    pub copies: Vec<InfoCopy>,
}

fn sys_ms(t: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

pub fn file_info(conn: &Connection, path: &str) -> Result<FileInfo, String> {
    let norm = normalize_path_str(Path::new(path));
    let p = Path::new(&norm);
    let meta = std::fs::metadata(p).ok();
    let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
    let name = p
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| norm.clone());
    let dir = p
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = if is_dir {
        String::new()
    } else {
        p.extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default()
    };

    let mut info = FileInfo {
        kind: if is_dir { "folder" } else { "file" }.to_string(),
        path: norm.clone(),
        dir,
        name,
        ext: ext.clone(),
        size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len() as i64),
        created: meta.as_ref().and_then(|m| sys_ms(m.created())),
        modified: meta.as_ref().and_then(|m| sys_ms(m.modified())),
        opened: None,
        pages: None,
        author: None,
        status: None,
        error: None,
        chars: None,
        ocr_pages: None,
        ocr_partial: false,
        copies: Vec::new(),
    };
    if is_dir {
        return Ok(info);
    }

    // 색인 DB
    let row: Option<(i64, Option<i64>, Option<i64>, String, Option<String>)> = conn
        .query_row(
            "SELECT id, opened_at, doc_id, status, error FROM files WHERE path = ?1 COLLATE NOCASE",
            params![&norm],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let opened_tbl: Option<i64> = conn
        .query_row(
            "SELECT opened_at FROM opened WHERE path = ?1 COLLATE NOCASE",
            params![&norm],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);

    if let Some((id, opened_at, doc_id, status, error)) = row {
        info.opened = match (opened_at, opened_tbl) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        info.status = Some(status);
        info.error = error.filter(|e| !e.trim().is_empty());
        if let Some(did) = doc_id {
            info.chars = conn
                .query_row("SELECT char_count FROM docs WHERE id = ?1", params![did], |r| r.get(0))
                .optional()
                .unwrap_or(None);
            if let Ok(Some((done, partial))) = conn
                .query_row(
                    "SELECT pages_done, partial FROM ocr_docs WHERE doc_id = ?1",
                    params![did],
                    |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?)),
                )
                .optional()
            {
                info.ocr_pages = done;
                info.ocr_partial = partial.unwrap_or(0) != 0;
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT path, name FROM files WHERE doc_id = ?1 AND id <> ?2 ORDER BY mtime DESC LIMIT 50",
            ) {
                if let Ok(rows) = stmt.query_map(params![did, id], |r| {
                    Ok(InfoCopy { path: r.get(0)?, name: r.get(1)? })
                }) {
                    info.copies = rows.flatten().collect();
                }
            }
            info.pages = pages_from_chunks(conn, did, &ext);
        }
    } else {
        info.opened = opened_tbl;
    }

    // 문서 속성(작성자·PDF 쪽 수)은 파일 내용을 읽어야 해서 통합판에서는 작업 프로세스가 읽는다
    // (doc_props_wanted → 작업 프로세스의 read_doc_props → apply_doc_props). 본 프로세스는 문서를 열지 않는다.
    Ok(info)
}

/// 작성자·쪽 수를 읽을 만한 파일인지 (큰 PDF는 통째로 읽어야 해서 건너뜀)
pub fn doc_props_wanted(info: &FileInfo) -> bool {
    info.kind == "file"
        && match info.ext.as_str() {
            "docx" | "xlsx" | "pptx" | "hwpx" | "hwp" => true,
            "pdf" => info.size.unwrap_or(0) <= 40 * 1024 * 1024,
            _ => false,
        }
}

pub fn apply_doc_props(info: &mut FileInfo, props: (Option<String>, Option<usize>)) {
    let (author, pdf_pages) = props;
    info.author = author;
    if let Some(n) = pdf_pages {
        info.pages = Some(format!("{n}쪽"));
    }
}

/// 청크 위치에서 쪽·슬라이드·시트 수 짐작 (PDF는 문서 속성이 우선)
fn pages_from_chunks(conn: &Connection, doc_id: i64, ext: &str) -> Option<String> {
    let mut stmt = conn
        .prepare("SELECT location FROM chunks WHERE doc_id = ?1")
        .ok()?;
    let locs: Vec<String> = stmt
        .query_map(params![doc_id], |r| r.get(0))
        .ok()?
        .flatten()
        .collect();
    match ext {
        "pdf" | "tif" | "tiff" => {
            let n = locs
                .iter()
                .filter_map(|l| l.strip_suffix('쪽').and_then(|n| n.trim().parse::<u32>().ok()))
                .max()?;
            Some(format!("{n}쪽"))
        }
        "pptx" => {
            let n = locs
                .iter()
                .filter_map(|l| l.strip_prefix("슬라이드").and_then(|n| n.trim().parse::<u32>().ok()))
                .max()?;
            Some(format!("슬라이드 {n}장"))
        }
        "xlsx" | "xls" => {
            let mut sheets: Vec<&str> = locs
                .iter()
                .filter_map(|l| l.rsplit_once('·').map(|(s, _)| s))
                .collect();
            sheets.sort_unstable();
            sheets.dedup();
            if sheets.is_empty() {
                None
            } else {
                Some(format!("시트 {}개", sheets.len()))
            }
        }
        _ => None,
    }
}

pub fn read_doc_props(p: &Path, ext: &str, size: i64) -> (Option<String>, Option<usize>) {
    let r = std::panic::catch_unwind(|| match ext {
        "docx" | "xlsx" | "pptx" => (ooxml_author(p), None),
        "hwpx" => (hwpx_author(p), None),
        "hwp" => (hwp_author(p), None),
        // 큰 PDF는 통째로 읽어야 해서 건너뛴다
        "pdf" if size <= 40 * 1024 * 1024 => pdf_props(p),
        _ => (None, None),
    });
    let (a, n) = r.unwrap_or((None, None));
    (a.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()), n)
}

fn read_zip_entry(p: &Path, entry: &str, limit: u64) -> Option<String> {
    let f = std::fs::File::open(p).ok()?;
    let mut z = zip::ZipArchive::new(std::io::BufReader::new(f)).ok()?;
    let e = z.by_name(entry).ok()?;
    let mut s = String::new();
    e.take(limit).read_to_string(&mut s).ok()?;
    Some(s)
}

/// `<tag ...>값</tag>`의 값 (이름공간 접두사 무시)
fn xml_text_of(xml: &str, local: &str) -> Option<String> {
    let mut rest = xml;
    while let Some(i) = rest.find('<') {
        rest = &rest[i + 1..];
        let end = rest.find('>')?;
        let tag = &rest[..end];
        let tname = tag.split_whitespace().next().unwrap_or("");
        let lname = tname.rsplit(':').next().unwrap_or(tname);
        if lname == local && !tag.ends_with('/') && !tname.starts_with('/') {
            let body = &rest[end + 1..];
            let close = body.find("</")?;
            return Some(xml_unescape(&body[..close]));
        }
        rest = &rest[end + 1..];
    }
    None
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn ooxml_author(p: &Path) -> Option<String> {
    let xml = read_zip_entry(p, "docProps/core.xml", 256 * 1024)?;
    xml_text_of(&xml, "creator")
}

fn hwpx_author(p: &Path) -> Option<String> {
    let xml = read_zip_entry(p, "Contents/content.hpf", 512 * 1024)?;
    // <opf:meta name="creator" content="text">이름</opf:meta>
    let i = xml.find("name=\"creator\"")?;
    let rest = &xml[i..];
    let gt = rest.find('>')?;
    let body = &rest[gt + 1..];
    let lt = body.find('<')?;
    Some(xml_unescape(&body[..lt]))
}

/// HWP 5.0 `\u{5}HwpSummaryInformation`(OLE 속성 집합)의 작성자(PIDSI_AUTHOR = 4)
fn hwp_author(p: &Path) -> Option<String> {
    let f = std::fs::File::open(p).ok()?;
    let mut comp = cfb::CompoundFile::open(std::io::BufReader::new(f)).ok()?;
    let mut buf = Vec::new();
    comp.open_stream("/\u{5}HwpSummaryInformation")
        .ok()?
        .take(256 * 1024)
        .read_to_end(&mut buf)
        .ok()?;
    let u32_at = |o: usize| -> Option<u32> {
        buf.get(o..o + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    // 머리(28바이트) 뒤 첫 구역: FMTID(16) + 구역 위치(4)
    let sec = u32_at(28 + 16)? as usize;
    let count = u32_at(sec + 4)? as usize;
    for k in 0..count.min(64) {
        let pid = u32_at(sec + 8 + k * 8)?;
        let off = u32_at(sec + 12 + k * 8)? as usize;
        if pid != 4 {
            continue;
        }
        let at = sec + off;
        let vt = u32_at(at)? & 0xffff;
        let len = u32_at(at + 4)? as usize;
        let data = buf.get(at + 8..)?;
        return match vt {
            0x1f => {
                // VT_LPWSTR: 글자 수(끝 0 포함), UTF-16LE
                let n = len.min(data.len() / 2);
                let w: Vec<u16> = (0..n).map(|i| u16::from_le_bytes([data[i * 2], data[i * 2 + 1]])).collect();
                Some(String::from_utf16_lossy(&w).trim_end_matches('\0').to_string())
            }
            0x1e => {
                // VT_LPSTR: 바이트 수, 코드 페이지(대개 949)
                let b = data.get(..len.min(data.len()))?;
                let (s, _, _) = encoding_rs::EUC_KR.decode(b);
                Some(s.trim_end_matches('\0').to_string())
            }
            _ => None,
        };
    }
    None
}

fn pdf_props(p: &Path) -> (Option<String>, Option<usize>) {
    use pdf_extract::{Document, Object};
    let Ok(doc) = Document::load(p) else {
        return (None, None);
    };
    let pages = doc.get_pages().len();
    let author = doc
        .trailer
        .get(b"Info")
        .ok()
        .and_then(|o| match o {
            Object::Reference(id) => doc.get_object(*id).ok(),
            other => Some(other),
        })
        .and_then(|o| o.as_dict().ok())
        .and_then(|d| d.get(b"Author").ok())
        .and_then(|a| match a {
            Object::String(bytes, _) => Some(decode_pdf_string(bytes)),
            _ => None,
        });
    (author, if pages > 0 { Some(pages) } else { None })
}

fn decode_pdf_string(b: &[u8]) -> String {
    if b.len() >= 2 && b[0] == 0xfe && b[1] == 0xff {
        let w: Vec<u16> = b[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&w)
    } else {
        b.iter().map(|&c| c as char).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_xml_text_of() {
        let xml = r#"<cp:coreProperties><dc:title>제목</dc:title><dc:creator>홍길동 &amp; 팀</dc:creator></cp:coreProperties>"#;
        assert_eq!(xml_text_of(xml, "creator").as_deref(), Some("홍길동 & 팀"));
        assert_eq!(xml_text_of(xml, "subject"), None);
    }

    #[test]
    fn test_archive_index_listing_and_limit() {
        use std::io::Write;
        let temp_dir = std::env::temp_dir().join(format!(
            "palgongfinder_zip_idx_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let zp = temp_dir.join("자료.zip");
        {
            let f = std::fs::File::create(&zp).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.add_directory("폴더/", opts).unwrap();
            zw.start_file("폴더/예산.hwp", opts).unwrap();
            zw.write_all(b"hello").unwrap();
            zw.start_file("~$임시.hwp", opts).unwrap();
            zw.write_all(b"tmp").unwrap();
            zw.start_file("보고서.pdf", opts).unwrap();
            zw.write_all(b"pdfdata").unwrap();
            zw.finish().unwrap();
        }

        let zp_s = zp.to_string_lossy().into_owned();
        match archive_index_listing(&zp_s, 5000).unwrap() {
            ArchiveIndexResult::Entries(entries) => {
                assert_eq!(entries.len(), 2);
                assert_eq!(entries[0].index, 1);
                assert_eq!(entries[0].name, "예산.hwp");
                assert_eq!(entries[0].ext, "hwp");
                assert_eq!(entries[1].index, 3);
                assert_eq!(entries[1].name, "보고서.pdf");
            }
            ArchiveIndexResult::TooMany => panic!("unexpected TooMany"),
        }
        assert!(matches!(
            archive_index_listing(&zp_s, 2).unwrap(),
            ArchiveIndexResult::TooMany
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}

/// zip 미리보기(6-2차): 안에 든 파일 목록. 압축은 풀지 않고 목차만 읽는다.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipListing {
    pub total: usize,
    pub entries: Vec<ZipEntryInfo>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntryInfo {
    /// zip 안 순번 (풀 때 씀)
    #[serde(default)]
    pub index: usize,
    pub name: String,
    pub size: u64,
    pub dir: bool,
}

const ZIP_LIST_MAX: usize = 1000;

/// zip 말고 Windows 기본 압축 도구(tar.exe, libarchive)로 속 목록을 읽는 형식.
/// alz·egg는 이 도구가 못 읽는다.
pub const TAR_ARCHIVE_EXTS: &[&str] = &["7z", "rar", "iso", "tar", "gz", "tgz", "bz2", "xz", "lzh"];

fn ext_of(path: &str) -> String {
    Path::new(path)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// 미리보기에서 속 목록을 보여 줄 수 있는 압축 파일
pub fn is_listable_archive(path: &str) -> bool {
    let ext = ext_of(path);
    ext == "zip" || TAR_ARCHIVE_EXTS.contains(&ext.as_str())
}

fn tar_exe() -> std::path::PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    Path::new(&root).join("System32").join("tar.exe")
}

fn tar_command() -> std::process::Command {
    let mut cmd = std::process::Command::new(tar_exe());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.stdin(std::process::Stdio::null());
    cmd
}

/// tar.exe는 이름을 시스템 코드 페이지(한국어 Windows는 CP949)로 내보낸다
fn decode_ansi(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::EUC_KR.decode(raw).0.into_owned(),
    }
}

/// `tar -tvf` 한 줄: 권한 링크수 소유자 그룹 크기 날짜(3칸) 이름
fn parse_tar_line(line: &str) -> Option<(String, u64, bool)> {
    let mut rest = line.trim_end_matches(['\r', '\n']);
    let mut fields = Vec::with_capacity(8);
    for _ in 0..8 {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace)?;
        fields.push(&rest[..end]);
        rest = &rest[end..];
    }
    let name = rest.strip_prefix(' ').unwrap_or(rest);
    if name.is_empty() {
        return None;
    }
    let mode = fields[0];
    // 링크는 「이름 -> 대상」으로 나온다
    let name = if mode.starts_with('l') || mode.starts_with('h') {
        name.split(" -> ").next().unwrap_or(name).split(" link to ").next().unwrap_or(name)
    } else {
        name
    };
    let dir = mode.starts_with('d') || name.ends_with('/');
    let size = fields[4].parse::<u64>().unwrap_or(0);
    Some((name.trim_end_matches('/').to_string(), size, dir))
}

fn tar_entries(path: &str) -> Result<Vec<ZipEntryInfo>, String> {
    const CANT: &str = "이 PC에서는 이 압축 파일의 목록을 읽지 못했습니다. 압축 프로그램으로 열어 주세요.";
    let out = tar_command().arg("-tvf").arg(path).output().map_err(|_| CANT.to_string())?;
    if !out.status.success() && out.stdout.is_empty() {
        return Err(CANT.to_string());
    }
    let text = decode_ansi(&out.stdout);
    Ok(text
        .lines()
        .filter_map(parse_tar_line)
        .enumerate()
        .map(|(index, (name, size, dir))| ZipEntryInfo { index, name, size, dir })
        .collect())
}

fn tar_listing(path: &str) -> Result<ZipListing, String> {
    let mut entries = tar_entries(path)?;
    let total = entries.len();
    entries.truncate(ZIP_LIST_MAX);
    Ok(ZipListing { total, entries })
}

/// 압축(7z·rar 등) 안 index번 파일 하나만 dest_dir에 꺼낸다
fn tar_extract(path: &str, index: usize, dest_dir: &str) -> Result<String, String> {
    const CANT: &str = "압축을 바로 풀 수 없습니다.";
    let entries = tar_entries(path)?;
    let e = entries.get(index).ok_or_else(|| CANT.to_string())?;
    if e.dir || e.name.starts_with('-') || e.name.contains(['*', '?', '[']) {
        return Err(CANT.to_string());
    }
    if e.size > ZIP_EXTRACT_MAX {
        return Err("파일이 너무 커서 바로 열 수 없습니다.".to_string());
    }
    if !zip_entry_openable(&e.name) {
        return Err(CANT.to_string());
    }
    let work = Path::new(dest_dir).join(".x");
    std::fs::create_dir_all(&work).map_err(|_| CANT.to_string())?;
    let st = tar_command()
        .arg("-xf")
        .arg(path)
        .arg("-C")
        .arg(&work)
        .arg(&e.name)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| CANT.to_string())?;
    let got = work.join(e.name.replace('/', "\\"));
    let dest = Path::new(dest_dir).join(safe_file_name(&e.name));
    let ok = st.success()
        && std::fs::metadata(&got).map(|m| m.is_file() && m.len() <= ZIP_EXTRACT_MAX).unwrap_or(false)
        && std::fs::rename(&got, &dest).is_ok();
    let _ = std::fs::remove_dir_all(&work);
    if !ok {
        return Err(CANT.to_string());
    }
    Ok(dest.to_string_lossy().into_owned())
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveIndexEntry {
    pub index: usize,
    pub entry_path: String,
    pub name: String,
    pub ext: String,
    pub size: i64,
}

pub enum ArchiveIndexResult {
    Entries(Vec<ArchiveIndexEntry>),
    TooMany,
}

fn archive_entry_leaf(entry_path: &str) -> (String, String) {
    let trimmed = entry_path.trim_end_matches(['/', '\\']);
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    let ext = Path::new(leaf)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    (leaf.to_string(), ext)
}

fn tar_index_listing(path: &str, max_entries: usize) -> Result<ArchiveIndexResult, String> {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;
    let mut child = tar_command()
        .arg("-tvf")
        .arg(path)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "tar 실행 실패".to_string())?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("tar 출력 없음".to_string());
    };
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::with_capacity(512);
    let mut entries = Vec::new();
    let mut total = 0usize;
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).unwrap_or(0);
        if n == 0 {
            break;
        }
        let line = decode_ansi(&buf);
        if let Some((entry_path, size, dir)) = parse_tar_line(&line) {
            let idx = total;
            total += 1;
            if total > max_entries {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(ArchiveIndexResult::TooMany);
            }
            if !dir {
                let (name, ext) = archive_entry_leaf(&entry_path);
                if !name.is_empty() && !name.starts_with("~$") {
                    entries.push(ArchiveIndexEntry {
                        index: idx,
                        entry_path,
                        name,
                        ext,
                        size: size.min(i64::MAX as u64) as i64,
                    });
                }
            }
        }
    }
    let st = child.wait().map_err(|_| "tar 대기 실패".to_string())?;
    if !st.success() && total == 0 {
        return Err("압축 목록을 읽지 못했습니다.".to_string());
    }
    Ok(ArchiveIndexResult::Entries(entries))
}

/// 색인용 압축 파일 속 파일 목록 읽기 (작업 프로세스 전용, max_entries 초과 시 TooMany)
pub fn archive_index_listing(path: &str, max_entries: usize) -> Result<ArchiveIndexResult, String> {
    if ext_of(path) != "zip" {
        return tar_index_listing(path, max_entries);
    }
    let res = std::panic::catch_unwind(|| -> Result<ArchiveIndexResult, String> {
        let f = std::fs::File::open(path).map_err(|_| "파일을 열 수 없습니다.".to_string())?;
        let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f))
            .map_err(|_| "압축 파일 목차를 읽지 못했습니다.".to_string())?;
        let total = ar.len();
        if total > max_entries {
            return Ok(ArchiveIndexResult::TooMany);
        }
        let mut entries = Vec::with_capacity(total);
        for i in 0..total {
            let Ok(e) = ar.by_index_raw(i) else { continue };
            if e.is_dir() {
                continue;
            }
            let raw = e.name_raw();
            let entry_path = match std::str::from_utf8(raw) {
                Ok(s) => s.to_string(),
                Err(_) => encoding_rs::EUC_KR.decode(raw).0.into_owned(),
            };
            let (name, ext) = archive_entry_leaf(&entry_path);
            if name.is_empty() || name.starts_with("~$") {
                continue;
            }
            entries.push(ArchiveIndexEntry {
                index: i,
                entry_path,
                name,
                ext,
                size: e.size().min(i64::MAX as u64) as i64,
            });
        }
        Ok(ArchiveIndexResult::Entries(entries))
    });
    res.unwrap_or_else(|_| Err("압축 파일 목차를 읽지 못했습니다.".to_string()))
}

pub fn zip_listing(path: &str) -> Result<ZipListing, String> {
    if ext_of(path) != "zip" {
        return tar_listing(path);
    }
    let res = std::panic::catch_unwind(|| -> Result<ZipListing, String> {
        let f = std::fs::File::open(path).map_err(|_| "파일을 열 수 없습니다.".to_string())?;
        let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f))
            .map_err(|_| "압축 파일 목차를 읽지 못했습니다.".to_string())?;
        let total = ar.len();
        let mut entries = Vec::new();
        for i in 0..total.min(ZIP_LIST_MAX) {
            let Ok(e) = ar.by_index_raw(i) else { continue };
            let raw = e.name_raw();
            // 한국어 zip은 대개 CP949 이름(UTF-8 표시 없음)
            let name = match std::str::from_utf8(raw) {
                Ok(s) => s.to_string(),
                Err(_) => encoding_rs::EUC_KR.decode(raw).0.into_owned(),
            };
            entries.push(ZipEntryInfo { index: i, name, size: e.size(), dir: e.is_dir() });
        }
        Ok(ZipListing { total, entries })
    });
    res.unwrap_or_else(|_| Err("압축 파일 목차를 읽지 못했습니다.".to_string()))
}

// ───────────── 폴더 안 목록 (미리보기 칸) ─────────────
// 이름·크기·날짜만 읽고 파일 속은 열지 않는다 → 본 프로세스에서 해도 된다.

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub ext: String,
    pub size: Option<i64>,
    pub mtime: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderListing {
    pub path: String,
    /// 보이는 항목 전체 수 (entries는 앞 FOLDER_LIST_MAX개까지)
    pub total: usize,
    pub entries: Vec<FolderEntry>,
}

pub const FOLDER_LIST_MAX: usize = 1000;
const FOLDER_READ_MAX: usize = 20_000;

/// 숫자는 수 크기로 견주는 이름 순서 (2 < 10). 대소문자는 가리지 않는다.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (mut ai, mut bi) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(c) = ai.peek().copied().filter(|c| c.is_ascii_digit()) {
                    na.push(c);
                    ai.next();
                }
                let mut nb = String::new();
                while let Some(c) = bi.peek().copied().filter(|c| c.is_ascii_digit()) {
                    nb.push(c);
                    bi.next();
                }
                let (ta, tb) = (na.trim_start_matches('0'), nb.trim_start_matches('0'));
                let o = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb));
                if o != Ordering::Equal {
                    return o;
                }
            }
            (Some(x), Some(y)) => {
                let o = x.to_lowercase().cmp(y.to_lowercase());
                if o != Ordering::Equal {
                    return o;
                }
                ai.next();
                bi.next();
            }
        }
    }
}

/// 폴더 안 항목: 하위 폴더 먼저, 그다음 파일, 각각 이름순. 숨김·시스템 파일과 `~$` 임시 파일은 뺀다.
pub fn folder_listing(path: &str) -> Result<FolderListing, String> {
    let norm = normalize_path_str(Path::new(path));
    let dir = Path::new(&norm);
    if !dir.is_dir() {
        return Err("폴더를 찾을 수 없습니다.".to_string());
    }
    let rd = std::fs::read_dir(dir).map_err(|_| "폴더를 열 수 없습니다.".to_string())?;
    let mut entries = Vec::new();
    for de in rd.flatten().take(FOLDER_READ_MAX) {
        let name = de.file_name().to_string_lossy().into_owned();
        if name.starts_with("~$") {
            continue;
        }
        let Ok(meta) = de.metadata() else { continue };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const HIDDEN: u32 = 0x2;
            const SYSTEM: u32 = 0x4;
            if meta.file_attributes() & (HIDDEN | SYSTEM) != 0 {
                continue;
            }
        }
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            Path::new(&name)
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default()
        };
        entries.push(FolderEntry {
            path: dir.join(&name).to_string_lossy().into_owned(),
            name,
            dir: is_dir,
            ext,
            size: if is_dir { None } else { Some(meta.len() as i64) },
            mtime: sys_ms(meta.modified()),
        });
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| natural_cmp(&a.name, &b.name)));
    let total = entries.len();
    entries.truncate(FOLDER_LIST_MAX);
    Ok(FolderListing { path: norm, total, entries })
}

// ───────────── zip 안 파일 하나 풀어서 열기 ─────────────
// 작업 프로세스에서만 부른다(zip 속을 읽는 일).

/// zip 안에서 바로 열어 주는 형식 = 팔공Finder가 다루는 형식(압축 파일 자체는 뺌).
/// 그 밖의 형식(실행 파일·스크립트 등)은 zip을 압축 프로그램으로 연다.
pub fn zip_entry_openable(name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    ext != "zip" && ext != "7z" && crate::paths::TARGET_EXTS.contains(&ext.as_str())
}

/// 풀어 줄 수 있는 한 파일의 최대 크기
pub const ZIP_EXTRACT_MAX: u64 = 200 * 1024 * 1024;

fn safe_file_name(entry_name: &str) -> String {
    let base = entry_name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = base
        .chars()
        .map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    if s.is_empty() {
        s = "파일".to_string();
    }
    s
}

/// zip 안 index번 파일을 dest_dir에 풀고 경로를 돌려준다. 읽기 전용으로 만들고,
/// zip에 인터넷에서 받은 표시(Zone.Identifier)가 있으면 풀린 파일에도 붙인다.
pub fn zip_extract(zip_path: &str, index: usize, dest_dir: &str) -> Result<String, String> {
    const CANT: &str = "압축을 바로 풀 수 없습니다.";
    if ext_of(zip_path) != "zip" {
        std::fs::create_dir_all(dest_dir).map_err(|_| CANT.to_string())?;
        let dest = tar_extract(zip_path, index, dest_dir)?;
        mark_extracted(zip_path, Path::new(&dest));
        return Ok(dest);
    }
    let f = std::fs::File::open(zip_path).map_err(|_| "파일을 열 수 없습니다.".to_string())?;
    let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|_| CANT.to_string())?;
    let name = {
        let e = ar.by_index_raw(index).map_err(|_| CANT.to_string())?;
        if e.is_dir() {
            return Err(CANT.to_string());
        }
        if e.size() > ZIP_EXTRACT_MAX {
            return Err("파일이 너무 커서 바로 열 수 없습니다.".to_string());
        }
        let raw = e.name_raw();
        match std::str::from_utf8(raw) {
            Ok(s) => s.to_string(),
            Err(_) => encoding_rs::EUC_KR.decode(raw).0.into_owned(),
        }
    };
    if !zip_entry_openable(&name) {
        return Err(CANT.to_string());
    }
    let mut entry = ar.by_index(index).map_err(|_| CANT.to_string())?;
    std::fs::create_dir_all(dest_dir).map_err(|_| CANT.to_string())?;
    let dest = Path::new(dest_dir).join(safe_file_name(&name));
    let mut out = std::fs::File::create(&dest).map_err(|_| CANT.to_string())?;
    let copied = std::io::copy(&mut (&mut entry).take(ZIP_EXTRACT_MAX + 1), &mut out);
    drop(out);
    match copied {
        Ok(n) if n <= ZIP_EXTRACT_MAX => {}
        _ => {
            let _ = std::fs::remove_file(&dest);
            return Err(CANT.to_string());
        }
    }
    mark_extracted(zip_path, &dest);
    Ok(dest.to_string_lossy().into_owned())
}

/// 꺼낸 파일: 압축 파일의 인터넷 표시(Zone.Identifier)를 옮겨 붙이고 읽기 전용으로
fn mark_extracted(zip_path: &str, dest: &Path) {
    #[cfg(windows)]
    {
        if let Ok(zone) = std::fs::read(format!("{zip_path}:Zone.Identifier")) {
            let _ = std::fs::write(format!("{}:Zone.Identifier", dest.display()), zone);
        }
    }
    if let Ok(meta) = std::fs::metadata(dest) {
        let mut perm = meta.permissions();
        perm.set_readonly(true);
        let _ = std::fs::set_permissions(dest, perm);
    }
}

/// zip에서 풀어 연 파일을 두는 곳 (Finder 데이터 폴더\tmp\zip)
pub fn zip_tmp_root() -> Result<std::path::PathBuf, String> {
    Ok(crate::paths::data_dir()?.join("tmp").join("zip"))
}

/// 지난번에 풀어 둔 파일을 지운다 (읽기 전용 표시를 먼저 풂). 열려 있는 파일은 남는다.
pub fn clear_zip_tmp() {
    fn walk(p: &Path) {
        let Ok(rd) = std::fs::read_dir(p) else { return };
        for de in rd.flatten() {
            let path = de.path();
            match de.file_type() {
                Ok(ft) if ft.is_dir() => {
                    walk(&path);
                    let _ = std::fs::remove_dir(&path);
                }
                Ok(_) => {
                    if let Ok(meta) = std::fs::metadata(&path) {
                        let mut perm = meta.permissions();
                        #[allow(clippy::permissions_set_readonly_false)]
                        perm.set_readonly(false);
                        let _ = std::fs::set_permissions(&path, perm);
                    }
                    let _ = std::fs::remove_file(&path);
                }
                Err(_) => {}
            }
        }
    }
    if let Ok(root) = zip_tmp_root() {
        walk(&root);
    }
}
