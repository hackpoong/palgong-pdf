// 순수 ES 모듈 zip/xlsx 도우미 (브라우저 WebView2 · Node 24 공용)

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function readStreamBytes(readable) {
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const readPromise = readStreamBytes(cs.readable);
  await writer.write(bytes);
  await writer.close();
  return readPromise;
}

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const readPromise = readStreamBytes(ds.readable);
  await writer.write(bytes);
  await writer.close();
  return readPromise;
}

function toUint8Array(data) {
  if (typeof data === 'string') return utf8(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('지원하지 않는 바이트 형식입니다.');
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosDate, dosTime };
}

/** 문자열을 UTF-8 Uint8Array로 변환한다. */
export function utf8(s) {
  return textEncoder.encode(String(s ?? ''));
}

/** UTF-8 바이트 배열을 문자열로 디코딩한다. */
export function text(bytes) {
  return textDecoder.decode(toUint8Array(bytes));
}

/** XML 본문/속성용 특수문자를 이스케이프한다. */
export function xmlEscape(s) {
  return String(s ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 1 기반 열 번호를 엑셀 열 문자(1→A, 27→AA)로 바꾼다. */
export function colName(n) {
  let col = Number(n);
  if (!Number.isInteger(col) || col < 1) throw new RangeError(`잘못된 열 번호: ${n}`);
  let out = '';
  while (col > 0) {
    const rem = (col - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    col = Math.floor((col - 1) / 26);
  }
  return out;
}

/** (col, row)를 셀 주소(예: A1)로 만든다. */
export function cellRef(col, row) {
  const c = typeof col === 'string' ? col : colName(col);
  return `${c}${row}`;
}

/**
 * [{ name, data, store? }] 항목 목록을 ZIP 바이트로 만든다.
 * @param {Array<{ name: string, data: Uint8Array | string, store?: boolean }>} entries
 * @returns {Promise<Uint8Array>}
 */
export async function zipWrite(entries, activity) {
  const { dosDate, dosTime } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    activity?.();
    const nameBytes = utf8(entry.name);
    const raw = toUint8Array(entry.data);
    const crc = crc32(raw);
    const method = entry.store ? 0 : 8;
    const compressed = entry.store ? raw : await deflateRaw(raw);

    // Local File Header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Central Directory Header (46 bytes + name)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    centralParts.push(cdh);
    offset += lfh.length + compressed.length;
  }

  let cdSize = 0;
  for (const part of centralParts) cdSize += part.length;

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

/**
 * ZIP 바이트를 읽어 Map<name, Uint8Array>를 반환한다 (stored·deflate 지원).
 * @param {Uint8Array | ArrayBuffer} bytes
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function zipRead(bytes) {
  const buf = toUint8Array(bytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // EOCD 시그니처 역방향 탐색
  const minOff = Math.max(0, buf.length - 22 - 65535);
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error('유효한 ZIP 파일이 아닙니다(EOCD 누락).');

  const totalEntries = view.getUint16(eocdOff + 10, true);
  let cdOff = view.getUint32(eocdOff + 16, true);
  const entries = new Map();

  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(cdOff, true) !== 0x02014b50) {
      throw new Error('ZIP 중앙 디렉터리 손상');
    }
    const method = view.getUint16(cdOff + 10, true);
    const compSize = view.getUint32(cdOff + 20, true);
    const nameLen = view.getUint16(cdOff + 28, true);
    const extraLen = view.getUint16(cdOff + 30, true);
    const commentLen = view.getUint16(cdOff + 32, true);
    const lfhOff = view.getUint32(cdOff + 42, true);

    const name = text(buf.subarray(cdOff + 46, cdOff + 46 + nameLen));
    if (view.getUint32(lfhOff, true) !== 0x04034b50) {
      throw new Error(`ZIP 로컬 헤더 손상: ${name}`);
    }
    const lNameLen = view.getUint16(lfhOff + 26, true);
    const lExtraLen = view.getUint16(lfhOff + 28, true);
    const dataOff = lfhOff + 30 + lNameLen + lExtraLen;
    const rawComp = buf.subarray(dataOff, dataOff + compSize);

    let data;
    if (method === 0) {
      data = rawComp.slice();
    } else if (method === 8) {
      data = await inflateRaw(rawComp);
    } else {
      throw new Error(`지원하지 않는 ZIP 압축 방식(${method}): ${name}`);
    }
    entries.set(name, data);
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
