use std::io::{Read, Seek};

use aes::cipher::{BlockCipherDecrypt, KeyInit};
use aes::Aes128;
use cfb::CompoundFile;
use flate2::read::DeflateDecoder;

use crate::parsers::hwp::{collect_section_paths, parse_section_records};
use crate::parsers::{chunk_paragraphs, ParseOutput};

const HWPTAG_DISTRIBUTE_DOC_DATA: u32 = 28;

/// 배포용 HWP 문서(ViewText/SectionN) 복호화 및 본문 추출
pub fn parse_distribute<R: Read + Seek>(
    comp: &mut CompoundFile<R>,
    is_compressed: bool,
) -> ParseOutput {
    let section_paths = collect_section_paths(comp, "ViewText");
    if section_paths.is_empty() {
        return ParseOutput::no_text();
    }

    let mut paragraphs = Vec::new();
    for sp in section_paths {
        let mut raw = Vec::new();
        let Ok(mut stream) = comp.open_stream(&sp) else {
            continue;
        };
        if stream.read_to_end(&mut raw).is_err() || raw.len() < 260 {
            continue;
        }

        let header = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        let tag_id = header & 0x3FF;
        let size = ((header >> 20) & 0xFFF) as usize;
        if tag_id != HWPTAG_DISTRIBUTE_DOC_DATA || size != 256 {
            continue;
        }

        let mut doc_data = [0u8; 256];
        doc_data.copy_from_slice(&raw[4..260]);
        let key = derive_aes_key(&mut doc_data);

        let encrypted = &raw[260..];
        let mut decrypted = Vec::with_capacity(encrypted.len());
        let cipher = Aes128::new_from_slice(&key).expect("16-byte AES-128 key");
        for block in encrypted.chunks_exact(16) {
            let mut blk = aes::Block::default();
            blk.copy_from_slice(block);
            cipher.decrypt_block(&mut blk);
            decrypted.extend_from_slice(&blk);
        }

        let data = if is_compressed {
            let mut dec = DeflateDecoder::new(&decrypted[..]);
            let mut out = Vec::new();
            if dec.read_to_end(&mut out).is_err() && out.is_empty() {
                continue;
            }
            out
        } else {
            decrypted
        };

        parse_section_records(&data, &mut paragraphs);
    }

    ParseOutput::ok(chunk_paragraphs(&paragraphs))
}

fn derive_aes_key(data: &mut [u8; 256]) -> [u8; 16] {
    let seed = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    let mut state = seed;
    let mut next_rand = || -> u32 {
        state = state.wrapping_mul(214013).wrapping_add(2531011);
        (state >> 16) & 0x7FFF
    };

    let mut hash = [0u8; 256];
    let mut i = 0usize;
    while i < 256 {
        let val = (next_rand() & 0xFF) as u8;
        let cnt = ((next_rand() & 0x0F) + 1) as usize;
        for _ in 0..cnt {
            if i < 256 {
                hash[i] = val;
                i += 1;
            }
        }
    }

    for k in 4..256 {
        data[k] ^= hash[k];
    }

    let offset = 4 + (seed & 0x0F) as usize;
    let mut key = [0u8; 16];
    key.copy_from_slice(&data[offset..offset + 16]);
    key
}
