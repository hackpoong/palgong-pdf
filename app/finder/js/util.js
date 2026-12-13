import * as api from './api.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function formatSize(bytes) {
  if (bytes == null || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

// ===== 진짜 Windows 파일 아이콘 (6-5차): 확장자·크기마다 한 번만 불러 기억 =====
const sysIconCache = new Map();

function iconBufToUrl(buf) {
  const dv = new DataView(buf);
  const w = dv.getUint32(0, true);
  const h = dv.getUint32(4, true);
  const src = new Uint8Array(buf, 8);
  const img = new ImageData(w, h);
  const d = img.data;
  for (let i = 0; i < w * h; i++) {
    const a = src[i * 4 + 3];
    if (!a) continue;
    // 미리 곱한 BGRA → 그냥 RGBA
    d[i * 4] = Math.min(255, Math.round((src[i * 4 + 2] * 255) / a));
    d[i * 4 + 1] = Math.min(255, Math.round((src[i * 4 + 1] * 255) / a));
    d[i * 4 + 2] = Math.min(255, Math.round((src[i * 4] * 255) / a));
    d[i * 4 + 3] = a;
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').putImageData(img, 0, 0);
  return c.toDataURL();
}

/** el 안을 Windows 아이콘 그림으로 바꾼다. 못 불러오면 지금 모양(색 표시) 그대로 */
export function applySysIcon(el, kind, ext, path, cssPx) {
  if (!el || !path) return;
  const px = Math.round(cssPx * (window.devicePixelRatio || 1));
  // 폴더는 특수 폴더(문서·바탕 화면) 아이콘이 달라 경로마다
  const key = `${kind === 'folder' ? `dir:${path}` : (ext || '').toLowerCase() || 'file'}@${px}`;
  let p = sysIconCache.get(key);
  if (!p) {
    p = api
      .fileIcon(path, px)
      .then(iconBufToUrl)
      .catch(() => {
        sysIconCache.delete(key); // 다음 파일로 다시 시도
        return null;
      });
    sysIconCache.set(key, p);
  }
  p.then((url) => {
    if (!url) return;
    const im = document.createElement('img');
    im.src = url;
    im.width = cssPx;
    im.height = cssPx;
    im.draggable = false;
    im.alt = '';
    el.replaceChildren(im);
    el.classList.add('sys');
  });
}

// 종류 묶음 (Rust paths::kind_family와 같아야 한다)
export const KIND_ORDER = ['hwp', 'pdf', 'docx', 'xlsx', 'pptx', 'img', 'zip', 'media', 'txt', 'etc', 'dir'];
export const KIND_LABELS = {
  hwp: '한글',
  pdf: 'PDF',
  docx: '워드',
  xlsx: '엑셀',
  pptx: '피피티',
  img: '그림',
  zip: '압축',
  media: '미디어',
  txt: '텍스트',
  etc: '기타',
  dir: '폴더',
};
const FAMILY_OF = {};
// 묶음 안은 자주 쓰는 순서
const FAMILY_EXTS = {
  hwp: ['hwp', 'hwpx', 'hwt', 'hml'],
  pdf: ['pdf'],
  docx: ['docx', 'doc', 'rtf', 'docm', 'odt', 'dotx', 'dot'],
  xlsx: ['xlsx', 'xls', 'csv', 'xlsm', 'cell', 'xlsb', 'ods', 'xltx', 'xlt'],
  pptx: ['pptx', 'ppt', 'show', 'ppsx', 'pptm', 'odp', 'potx', 'pps'],
  img: ['jpg', 'png', 'jpeg', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'webp', 'svg', 'psd', 'ai', 'eps',
    'jfif', 'heif', 'avif', 'dng', 'cr2', 'nef', 'arw'],
  zip: ['zip', 'alz', 'egg', '7z', 'rar', 'iso', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'lzh'],
  media: ['mp4', 'mp3', 'avi', 'wav', 'mov', 'm4a', 'wmv', 'mkv', 'wma', 'mpg', 'mpeg', 'm4v', 'aac',
    'flac', 'ogg', '3gp', 'amr', 'mts', 'flv', 'webm'],
  txt: ['txt'],
};
/** 「기타」 형식을 자주 쓰는 순서로 */
export const ETC_ORDER = ['dwg', 'eml', 'msg', 'dxf', 'html', 'htm', 'xml', 'json', 'log', 'gul', 'epub', 'skp', 'mht', 'mhtml', 'md', 'exe', 'msi'];
for (const [fam, list] of Object.entries(FAMILY_EXTS)) for (const e of list) FAMILY_OF[e] = fam;
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'wma', 'aac', 'flac', 'ogg', 'amr']);
/** 종류 묶음에 드는 확장자 (Rust paths::kind_family와 같아야 한다) */
export function extsOfFamily(fam) {
  return FAMILY_EXTS[fam] || [];
}
export function kindFamily(item) {
  if (!item || item.kind === 'folder') return 'dir';
  const ext = (item.ext || extFromName(item.name || '')).toLowerCase();
  return FAMILY_OF[ext] || 'etc';
}
export function familyOfExt(ext) {
  return FAMILY_OF[(ext || '').toLowerCase()] || 'etc';
}

export const STATUS_BADGES = {
  encrypted: '암호 걸림',
  drm: '문서보안 파일',
  unreadable: '읽을 수 없는 형식',
  no_text: '미리보기 없음',
  pending_ocr: '미리보기 없음',
  error: '읽기 실패',
};

let ocrAvailableState = true;

export function setOcrAvailable(available) {
  ocrAvailableState = available !== false;
}

/**
 * 결과 줄의 상태 배지 (6-8차):
 * - 글자를 못 뽑은 문서(no_text)는 PDF가 아니면 내용이 없는 문서 → 배지 없음
 * - 글자 인식이 필요한 PDF는 쪽 그림으로 미리보기가 되므로 배지 없음
 * - 그 밖에 글자 인식이 필요한 것(tif 등)은 「미리보기 없음」
 */
export function getStatusBadge(status, ext = '') {
  const e = (ext || '').toLowerCase();
  if (status === 'no_text' || status === 'pending_ocr') {
    if (e === 'pdf') return null;
    if (status === 'no_text') return null;
    return '미리보기 없음';
  }
  return STATUS_BADGES[status] || null;
}

/** 미리보기 머리줄의 종류 이름 (6-8차) */
export function kindLabelOf(kind, ext) {
  if (kind === 'folder') return '폴더';
  const e = (ext || '').toLowerCase();
  const fam = FAMILY_OF[e] || 'etc';
  const up = e.toUpperCase();
  switch (fam) {
    case 'hwp': return '한글 문서';
    case 'pdf': return 'PDF 문서';
    case 'docx': return '워드 문서';
    case 'xlsx': return e === 'csv' ? 'CSV 파일' : '엑셀 문서';
    case 'pptx': return '피피티 문서';
    case 'img': return up ? `그림 (${up})` : '그림';
    case 'zip': return '압축 파일';
    case 'media': return AUDIO_EXTS.has(e) ? `음악·녹음 (${up})` : `동영상 (${up})`;
    case 'txt': return '텍스트 파일';
    default: return up ? `${up} 파일` : '파일';
  }
}

let toastTimer = null;

export function showToast(message, ms = 3000) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
    toastTimer = null;
  }, ms);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatDate(ms) {
  const d = new Date(ms);
  const now = new Date();
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (isToday) {
    return `오늘 ${hhmm}`;
  }
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} ${hhmm}`;
}

export function extFromName(name) {
  const dot = name ? name.lastIndexOf('.') : -1;
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function createSvgUse(symbolId) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

/** [[글자, 강조여부], ...] 배열을 textContent / <mark>로 안전하게 채운다 */
export function appendParts(parent, parts) {
  if (!parts || parts.length === 0) return;
  for (const [seg, isMark] of parts) {
    if (!seg) continue;
    if (isMark) {
      const mark = document.createElement('mark');
      mark.textContent = seg;
      parent.appendChild(mark);
    } else {
      parent.appendChild(document.createTextNode(seg));
    }
  }
}

export function createFileIcon(kind, ext, path = null) {
  const wrap = document.createElement('span');
  if (kind === 'folder') {
    wrap.className = 'fi dir';
    wrap.appendChild(createSvgUse('folder'));
    applySysIcon(wrap, kind, ext, path, 32);
    return wrap;
  }

  const lower = (ext || '').toLowerCase();
  const fam = familyOfExt(lower);
  const cls = fam === 'etc' ? 'txt' : fam;

  wrap.className = `fi ${cls}`;
  wrap.appendChild(createSvgUse('page'));

  const tag = document.createElement('b');
  tag.textContent = lower ? lower.toUpperCase().slice(0, 4) : 'FILE';
  wrap.appendChild(tag);
  applySysIcon(wrap, kind, lower, path, 32);
  return wrap;
}

function createMiniTable(sheet) {
  const table = document.createElement('table');
  table.className = 'mini';

  if (sheet.header && sheet.header.length > 0) {
    const tr = document.createElement('tr');
    for (const h of sheet.header) {
      const th = document.createElement('th');
      th.textContent = h;
      tr.appendChild(th);
    }
    table.appendChild(tr);
  }

  if (sheet.row && sheet.row.length > 0) {
    const tr = document.createElement('tr');
    for (const cellParts of sheet.row) {
      const td = document.createElement('td');
      appendParts(td, cellParts);
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }

  return table;
}

/** 홈·검색 결과·사본 카드 공용 생성기 */
export function createCard(item, options = {}) {
  const {
    isHome = false,
    nameParts = null,
    snippet = null,
    sheet = null,
    status = 'ok',
    copyCount = 0,
    isGroupOpen = false,
    onSelect,
    onOpen,
    onToggleCopies,
    onContextMenu,
    onPointerDown,
  } = options;

  const card = document.createElement('div');
  card.className = 'card';
  card.dataset.path = item.path;

  const ext = item.ext || extFromName(item.name);
  card.appendChild(createFileIcon(item.kind, ext, item.path));

  const mid = document.createElement('div');
  mid.className = 'mid';

  const nm = document.createElement('div');
  nm.className = 'nm';
  if (nameParts && nameParts.length > 0) {
    appendParts(nm, nameParts);
  } else {
    nm.textContent = item.name || '';
  }
  mid.appendChild(nm);

  const pt = document.createElement('div');
  pt.className = 'pt';
  const pth = document.createElement('span');
  pth.className = 'pth';
  const bdi = document.createElement('bdi');
  bdi.textContent = item.archiveName ? `${item.archiveName} 속` : (item.dir || '');
  if (item.archiveName) {
    pth.title = `${item.path} > ${item.archiveEntryPath || item.name}`;
  }
  pth.appendChild(bdi);
  // 6-5차: 경로 앞에 크기 (예: 15KB · D:\업무\…)
  if (item.kind !== 'folder' && item.size != null && item.size >= 0) {
    const sz = document.createElement('span');
    sz.className = 'psz';
    sz.textContent = `${formatSize(item.size)} ·`;
    pt.appendChild(sz);
  }
  pt.appendChild(pth);
  mid.appendChild(pt);

  if (sheet) {
    mid.appendChild(createMiniTable(sheet));
  } else if (snippet && snippet.parts && snippet.parts.length > 0) {
    const sn = document.createElement('div');
    sn.className = 'sn';
    appendParts(sn, snippet.parts);
    mid.appendChild(sn);
  }

  card.appendChild(mid);

  const warnText = !isHome ? getStatusBadge(status, ext) : null;
  const rt = document.createElement('div');
  let sameBtn = null;
  let sameIconUse = null;

  if (copyCount > 0) {
    rt.className = 'rt col';

    const r1 = document.createElement('span');
    r1.className = 'r1';
    if (warnText) {
      const warn = document.createElement('span');
      warn.className = 'warn';
      warn.textContent = warnText;
      r1.appendChild(warn);
    }
    const dt = document.createElement('span');
    dt.className = 'dt';
    dt.textContent = formatDate(item.mtime);
    r1.appendChild(dt);
    rt.appendChild(r1);

    sameBtn = document.createElement('button');
    sameBtn.type = 'button';
    sameBtn.tabIndex = -1;
    sameBtn.className = 'same' + (isGroupOpen ? ' open' : '');
    sameBtn.appendChild(document.createTextNode(`똑같은 파일 ${copyCount}개`));
    const chevSvg = createSvgUse(isGroupOpen ? 'up' : 'chev');
    sameIconUse = chevSvg.firstElementChild;
    sameBtn.appendChild(chevSvg);

    sameBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    sameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (onToggleCopies) onToggleCopies();
    });
    sameBtn.addEventListener('dblclick', (e) => {
      e.stopPropagation();
    });

    rt.appendChild(sameBtn);
  } else {
    rt.className = 'rt';
    if (isHome) {
      const how = document.createElement('span');
      how.className = 'how';
      how.textContent = item.how || '수정';
      rt.appendChild(how);
    } else if (warnText) {
      const warn = document.createElement('span');
      warn.className = 'warn';
      warn.textContent = warnText;
      rt.appendChild(warn);
    }
    const dt = document.createElement('span');
    dt.className = 'dt';
    dt.textContent = formatDate(isHome ? (item.at || item.mtime) : item.mtime);
    rt.appendChild(dt);
  }

  card.appendChild(rt);

  card.addEventListener('mousedown', (e) => {
    // 목록 클릭 시에도 커서가 검색창을 떠나지 않게 한다
    e.preventDefault();
    if (e.button === 0 && onPointerDown) {
      onPointerDown(e, card, item);
    }
  });
  card.addEventListener('click', (e) => {
    if (onSelect) onSelect(card, item, e);
  });
  card.addEventListener('dblclick', () => {
    if (onOpen) onOpen(item);
  });
  card.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (onContextMenu) onContextMenu(e, card, item);
  });

  return { card, sameBtn, sameIconUse };
}
