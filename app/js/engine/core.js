// 팔공PDF 엔진 코어. MuPDF 모듈을 주입받아 워커와 Node 테스트에서 같은 코드를 쓴다.
import {
  wmPositions, pnumText, pnumAnchor, pnumFor, hexToRgb, rgbToHex, dirVec, textBoxSize, textBoxRect, stampFrame,
  TEXT_LH, TEXT_ASC, TEXT_PAD, NOTE_SIZE, defaultNotePopup, notePopupMoved, fromDisp, rectToDisp, rectFromDisp
} from './shared.js';
import { findText, scanMaskRect } from './textfind.js';
import { MASK_CONTENT, positionRedactedText } from './redact-text.js';
import { layoutStatement, statementTexts } from '../gwannae/layout.js';
import { GWANNAE_ATTACHMENT } from '../gwannae/pdf-state.js';
import { layoutTravel } from '../gwanoe/layout.js';
import { layoutSheets } from '../nameplate/layout.js';
import { convertHwpx, prepareHwpx } from '../hwpx/index.js';
import { extractPage, overlaps } from '../hwpx/extract.js';
import { baselineLines } from '../hwpx/layout.js';
import { scanArtwork } from '../hwpx/scan.js';
import { findTables } from '../hwpx/table.js';
import { inspectScan, angledScanCoverage, scanRaster, scanExtent, scanOcrChoice, scanIsBlank, sharpenScan, scanDeskew, scanJpeg, toneScan } from './scan-clean.js';

const GWANOE_ATTACHMENT = 'palgongpdf-gwanoe.json';

export const COMPRESS_LEVELS = {
  basic: { dpi: 150, quality: 78 },
  strong: { dpi: 96, quality: 48 }
};

function mkErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function hasKeys(o) {
  if (!o) return false;
  for (const k in o) return true;
  return false;
}

function num(v) {
  const s = (Math.round(v * 10000) / 10000).toString();
  return s === '-0' ? '0' : s;
}

function mstr(m) {
  return m.map(num).join(' ');
}

// 겹친 이미지 영역은 한 번만 센다.
function isScan(chars, images, [x0, y0, x1, y1]) {
  if (!images.length || chars.replace(/\s/g, '').length >= 5) return false;
  return coversPage(images, [x0, y0, x1, y1], 0.5);
}

function coversPage(images, [x0, y0, x1, y1], fraction) {
  const threshold = (x1 - x0) * (y1 - y0) * fraction;
  const rects = images.map(([l, t, r, b]) => [Math.max(l, x0), Math.max(t, y0), Math.min(r, x1), Math.min(b, y1)])
    .filter(([l, t, r, b]) => r > l && b > t);
  const areas = rects.map(([l, t, r, b]) => (r - l) * (b - t));
  if (areas.some(a => a >= threshold)) return true;
  if (areas.reduce((sum, a) => sum + a, 0) < threshold) return false;
  const xs = [...new Set(rects.flatMap(r => [r[0], r[2]]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 1; i < xs.length; i++) {
    const left = xs[i - 1], right = xs[i];
    const slice = rects.filter(r => r[0] < right && r[2] > left).sort((a, b) => a[1] - b[1]);
    let bottom = y0;
    for (const [, t, , b] of slice) {
      if (b > bottom) { area += (right - left) * (b - Math.max(t, bottom)); bottom = b; }
    }
    if (area >= threshold) return true;
  }
  return false;
}

function quadRect(q) {
  return [
    Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]),
    Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])
  ];
}

function rectQuad(r) {
  return [r[0], r[1], r[2], r[1], r[0], r[3], r[2], r[3]];
}

// JPEG EXIF 방향(1~8). 없으면 1.
export function jpegOrientation(b) {
  try {
    if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let p = 2;
    const n = Math.min(b.length, 1 << 18);
    while (p + 4 < n) {
      if (b[p] !== 0xff) return 1;
      const marker = b[p + 1];
      const len = (b[p + 2] << 8) | b[p + 3];
      if (marker === 0xe1 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) {
        const t = p + 10;
        const le = b[t] === 0x49;
        const u16 = o => le ? (b[o] | (b[o + 1] << 8)) : ((b[o] << 8) | b[o + 1]);
        const u32 = o => le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
          : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
        const ifd = t + u32(t + 4);
        const cnt = u16(ifd);
        for (let i = 0; i < cnt; i++) {
          const e = ifd + 2 + i * 12;
          if (e + 12 > n) break;
          if (u16(e) === 0x0112) {
            const v = u16(e + 8);
            return v >= 1 && v <= 8 ? v : 1;
          }
        }
        return 1;
      }
      if (marker === 0xda) return 1;
      p += 2 + len;
    }
  } catch (e) { /* 무시 */ }
  return 1;
}

export function createEngine(mupdf) {
  const { Matrix, Rect } = mupdf;
  const RGB = mupdf.ColorSpace.DeviceRGB;
  const GRAY = mupdf.ColorSpace.DeviceGray;
  const MAX_PIXELS = 100_000_000;
  const MAX_RASTER_BYTES = 1_500_000_000;
  const sources = new Map();
  const pending = new Map();

  // ───────────────────────── 열기 ─────────────────────────
  function openPdf(bytes, password) {
    let doc;
    try {
      doc = new mupdf.PDFDocument(bytes);
    } catch (e) {
      throw mkErr('BADPDF', 'PDF 파일을 열 수 없습니다. 파일이 손상되었거나 PDF 형식이 아닙니다.');
    }
    if (doc.needsPassword()) {
      if (password == null || password === '') {
        doc.destroy();
        throw mkErr('PASSWORD', '암호가 필요한 문서입니다.');
      }
      if (!doc.authenticatePassword(password)) {
        doc.destroy();
        throw mkErr('PASSWORD_WRONG', '암호가 올바르지 않습니다.');
      }
    }
    let n = 0;
    try { n = doc.countPages(); } catch (e) { n = 0; }
    if (n <= 0) {
      doc.destroy();
      throw mkErr('BADPDF', 'PDF 파일을 열 수 없습니다. 페이지를 읽지 못했습니다.');
    }
    return doc;
  }

  function imageToPdf(bytes, o = {}) {
    let img;
    try {
      img = new mupdf.Image(bytes);
    } catch (e) {
      throw mkErr('BADIMG', '이미지 파일을 열 수 없습니다.');
    }
    const iw = img.getWidth(), ih = img.getHeight();
    const ori = jpegOrientation(bytes);
    const swap = ori >= 5;
    let xr = img.getXResolution(), yr = img.getYResolution();
    if (!(xr >= 50 && xr <= 1200)) xr = 96;
    if (!(yr >= 50 && yr <= 1200)) yr = xr;
    const dw = swap ? ih : iw, dh = swap ? iw : ih;
    const natW = dw * 72 / (swap ? yr : xr), natH = dh * 72 / (swap ? xr : yr);
    const m = o.margin || 0;
    let pw, ph, W, H;
    let box = null;
    if (o.size === 'a4') box = [595.28, 841.89];
    else if (o.size === 'letter') box = [612, 792];
    else if (Array.isArray(o.size)) box = [o.size[0], o.size[1]];
    if (box) {
      let [bw, bh] = box;
      const wantLand = o.orient === 'landscape' || (o.orient !== 'portrait' && dw > dh);
      if (wantLand !== (bw > bh)) [bw, bh] = [bh, bw];
      const s = Math.min((bw - 2 * m) / natW, (bh - 2 * m) / natH);
      W = natW * s; H = natH * s; pw = bw; ph = bh;
    } else {
      W = natW; H = natH;
      const k = Math.min(1, 14000 / Math.max(W + 2 * m, H + 2 * m));
      W *= k; H *= k;
      pw = W + 2 * m; ph = H + 2 * m;
    }
    const x = (pw - W) / 2, y = (ph - H) / 2;
    let cm;
    if (ori === 6 || ori === 5) cm = [0, -H, W, 0, x, y + H];
    else if (ori === 8 || ori === 7) cm = [0, H, -W, 0, x + W, y];
    else if (ori === 3 || ori === 4) cm = [-W, 0, 0, -H, x + W, y + H];
    else cm = [W, 0, 0, H, x, y];
    const doc = new mupdf.PDFDocument();
    const ref = doc.addImage(img);
    const res = doc.newDictionary();
    const xo = doc.newDictionary();
    xo.put('Im0', ref);
    res.put('XObject', xo);
    const pageObj = doc.addPage([0, 0, pw, ph], 0, res, 'q ' + mstr(cm) + ' cm /Im0 Do Q');
    doc.insertPage(-1, pageObj);
    img.destroy();
    return doc;
  }

  function blankPdf(o = {}) {
    const size = Array.isArray(o.size) ? o.size : [595.28, 841.89];
    const doc = new mupdf.PDFDocument();
    const pageObj = doc.addPage([0, 0, Math.max(10, size[0]), Math.max(10, size[1])], 0, doc.newDictionary(), '');
    doc.insertPage(-1, pageObj);
    return doc;
  }

  function openAny(s) {
    const opts = s.imgOpts ?? undefined;
    if (s.kind === 'blank') return blankPdf(opts);
    return s.kind === 'image' ? imageToPdf(s.bytes, opts) : openPdf(s.bytes, s.password);
  }

  function boxOf(obj, key) {
    const v = obj.getInheritable(key);
    if (!v || v.isNull() || !v.isArray() || v.length < 4) return null;
    const a = [v.get(0).asNumber(), v.get(1).asNumber(), v.get(2).asNumber(), v.get(3).asNumber()];
    if (!a.every(Number.isFinite)) return null;
    return [Math.min(a[0], a[2]), Math.min(a[1], a[3]), Math.max(a[0], a[2]), Math.max(a[1], a[3])];
  }

  // 페이지를 로드하지 않고 크기를 빠르게 읽는다.
  function pageSizes(doc, activity) {
    const n = doc.countPages();
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      if ((i & 15) === 0) activity?.();
      let w = 612, h = 792;
      try {
        const o = doc.findPage(i);
        let mb = boxOf(o, 'MediaBox') || [0, 0, 612, 792];
        if (mb[2] - mb[0] < 1 || mb[3] - mb[1] < 1) mb = [0, 0, 612, 792];
        const cb = boxOf(o, 'CropBox');
        let b = mb;
        if (cb) {
          const x = [Math.max(mb[0], cb[0]), Math.max(mb[1], cb[1]), Math.min(mb[2], cb[2]), Math.min(mb[3], cb[3])];
          if (x[2] - x[0] >= 1 && x[3] - x[1] >= 1) b = x;
        }
        let uu = 1;
        const u = o.get('UserUnit');
        if (u && u.isNumber()) uu = u.asNumber() || 1;
        let rot = 0;
        const r = o.getInheritable('Rotate');
        if (r && r.isNumber()) rot = ((Math.round(r.asNumber() / 90) * 90) % 360 + 360) % 360;
        w = (b[2] - b[0]) * uu; h = (b[3] - b[1]) * uu;
        if (rot === 90 || rot === 270) [w, h] = [h, w];
      } catch (e) { /* 기본값 사용 */ }
      out[i * 2] = w; out[i * 2 + 1] = h;
    }
    return out;
  }

  function addSource(id, a, activity) {
    let bytes = a.bytes;
    if (!bytes && a.kind !== 'blank') {
      const p = pending.get(id);
      if (!p) throw mkErr('NOBYTES', '파일 데이터가 없습니다.');
      bytes = p.bytes;
      a = Object.assign({}, p, a, { bytes });
    }
    let doc;
    try {
      doc = openAny(a);
    } catch (e) {
      if (e.code === 'PASSWORD' || e.code === 'PASSWORD_WRONG') pending.set(id, a);
      throw e;
    }
    pending.delete(id);
    const S = {
      id, doc, kind: a.kind || 'pdf', bytes: a.keepBytes === false ? null : bytes, password: a.password || null,
      imgOpts: a.imgOpts || null, strip: a.strip !== false && (a.kind || 'pdf') === 'pdf',
      stripped: new Map(), pages: new Map(), texts: new Map()
    };
    sources.set(id, S);
    let encrypted = false, docKind = 'unknown';
    try { const enc = doc.getMetaData('encryption'); encrypted = !!enc && enc !== 'None'; } catch (e) { /* 무시 */ }
    if (S.kind === 'pdf') {
      const g = k => { try { return doc.getMetaData(k) || ''; } catch (e) { return ''; } };
      const sig = (g('info:Producer') + ' ' + g('info:Creator')).toLowerCase();
      if (sig.trim()) {
        if (/hancom|hwp|한글|한컴/.test(sig)) docKind = 'hwp';
        else if (/microsoft|word|excel|powerpoint|office|pscript|print to pdf/.test(sig)) docKind = 'office';
        else if (/\boz\b|oz report|forcs/.test(sig)) docKind = 'oz';
        else if (/unidocs|ezpdf/.test(sig)) docKind = 'unidocs';
        else if (/chrome|chromium|edge|skia|mozilla|firefox|safari|webkit/.test(sig)) docKind = 'browser';
        else docKind = 'other';
      }
    }
    return { pageCount: doc.countPages(), sizes: pageSizes(doc, activity), encrypted, docKind };
  }

  function dropSource(id) {
    const S = sources.get(id);
    if (!S) return;
    for (const e of S.pages.values()) {
      try { if (e.list) e.list.destroy(); e.page.destroy(); } catch (x) { /* 무시 */ }
    }
    try { S.doc.destroy(); } catch (x) { /* 무시 */ }
    sources.delete(id);
  }

  function sourceBytes(id) {
    const S = sources.get(id);
    if (S && S.kind === 'blank') return { bytes: null, kind: S.kind, password: null, imgOpts: S.imgOpts };
    if (!S || !S.bytes) throw mkErr('NOBYTES', '원본 데이터를 찾을 수 없습니다.');
    return { bytes: S.bytes.slice(), kind: S.kind, password: S.password, imgOpts: S.imgOpts };
  }

  function normColor(c, fallback = [1, 0.92, 0.23]) {
    if (!c || !c.length) return fallback;
    if (c.length === 1) return [c[0], c[0], c[0]];
    if (c.length === 3) return [c[0], c[1], c[2]];
    if (c.length === 4) {
      const k = 1 - c[3];
      return [(1 - c[0]) * k, (1 - c[1]) * k, (1 - c[2]) * k];
    }
    return fallback;
  }

  // ───────────────────────── 표준 주석 ↔ 마크 ─────────────────────────
  // 화면에서 편집할 수 있게 떼어 내는 주석 종류. 저장할 때도 같은 기준·같은 순서로 센다.
  const MARKUP = { Highlight: 'hl', Underline: 'ul', StrikeOut: 'st' };
  const BLACK = [0, 0, 0];

  function editableAnnot(a) {
    let t;
    try { t = a.getType(); } catch (e) { return false; }
    if (MARKUP[t] || t === 'Ink' || t === 'Text' || t === 'Square' || t === 'Circle') return true;
    try {
      const o = a.getObject();
      if (t === 'FreeText') return o.get('CL').isNull() && o.get('RC').isNull();
      if (t === 'Line') {
        const le = a.getLineEndingStyles();
        return le.start === 'None' && (le.end === 'None' || le.end === 'OpenArrow' || le.end === 'ClosedArrow');
      }
    } catch (e) { /* 읽지 못하면 그대로 둔다 */ }
    return false;
  }

  function baseAnnots(page) {
    return page.getAnnotations().filter(editableAnnot);
  }

  function popupOf(a) {
    const out = { open: false, pop: null };
    try { if (a.hasOpen()) out.open = !!a.getIsOpen(); } catch (e) { /* 무시 */ }
    try {
      const r = a.getPopup();
      if (r && r[2] - r[0] > 1 && r[3] - r[1] > 1) out.pop = [r[0], r[1]];
    } catch (e) { /* 무시 */ }
    return out;
  }

  // 페이지 변환에서 PDF 사용자 공간의 방향(반시계 각도) → 페이지 좌표 방향(시계 각도, 90도 단위)
  function dirFromPdf(page, deg) {
    const m = page.getTransform();
    const r = deg * Math.PI / 180;
    const vx = Math.cos(r), vy = Math.sin(r);
    const fx = m[0] * vx + m[2] * vy, fy = m[1] * vx + m[3] * vy;
    return ((Math.round(Math.atan2(fy, fx) / (Math.PI / 2)) * 90) % 360 + 360) % 360;
  }

  function dirToPdf(page, dir) {
    const inv = Matrix.invert(page.getTransform());
    const [ux, uy] = dirVec(dir);
    const vx = inv[0] * ux + inv[2] * uy, vy = inv[1] * ux + inv[3] * uy;
    return ((Math.round(Math.atan2(vy, vx) / (Math.PI / 2)) * 90) % 360 + 360) % 360;
  }

  function hasMultiply(a) {
    const obj = a.getObject();
    if (obj.get('BM').asName() === 'Multiply') return true;
    let ap = obj.get('AP', 'N');
    if (!ap.isStream()) {
      const state = obj.get('AS');
      if (state.isName()) ap = ap.get(state.asName());
    }
    const ext = ap.get('Resources', 'ExtGState');
    let found = false;
    if (ext.isDictionary()) ext.forEach(v => { if (v.get('BM').asName() === 'Multiply') found = true; });
    return found;
  }

  // 주석 → 화면용 마크(페이지 좌표). 읽지 못하면 null.
  function describeAnnot(a, page) {
    try {
      const t = a.getType();
      if (MARKUP[t]) {
        let rects = [];
        try { rects = a.getQuadPoints().map(quadRect); } catch (x) { rects = [a.getBounds()]; }
        const mk = Object.assign({ type: MARKUP[t], rects, color: normColor(a.getColor(), t === 'Highlight' ? undefined : [0.9, 0.1, 0.1]), text: a.getContents() || '' }, popupOf(a));
        if (rects.length && !notePopupMoved(mk)) mk.pop = null;
        return mk;
      }
      if (t === 'Ink') {
        const strokes = a.getInkList().map(s => { const o = []; for (const p of s) o.push(p[0], p[1]); return o; }).filter(s => s.length >= 2);
        const mk = { type: 'ink', strokes, color: normColor(a.getColor(), BLACK), width: a.getBorderWidth() || 1, opacity: 1 };
        if (a.getOpacity() < 1 || hasMultiply(a)) {
          Object.assign(mk, { hl: true, text: a.getContents() || '' }, popupOf(a));
          if (!notePopupMoved(mk)) mk.pop = null;
        }
        return mk;
      }
      if (t === 'Text') {
        const r = a.getRect();
        const mk = Object.assign({ type: 'note', x: r[0], y: r[1], text: a.getContents() || '', color: normColor(a.getColor(), [1, 0.82, 0.3]) }, popupOf(a));
        if (!notePopupMoved(mk)) mk.pop = null;
        return mk;
      }
      if (t === 'Square' || t === 'Circle' || t === 'Line') {
        const line = t === 'Line';
        const rawColor = a.getColor();
        const fill = line ? null : normColor(a.getInteriorColor(), null);
        const color = !line && (!rawColor || !rawColor.length) && fill ? null : normColor(rawColor, BLACK);
        const strokeOpacity = a.getOpacity();
        const fillProp = !line ? a.getObject().get('PalgongFillOpacity') : null;
        const fillOpacity = fillProp && fillProp.isNumber() ? fillProp.asNumber() : strokeOpacity;
        const mk = {
          type: 'shape', color, width: a.getBorderWidth() || 1,
          fill, opacity: strokeOpacity, fillOpacity, strokeOpacity, dash: a.getBorderStyle() === 'Dashed'
        };
        if (line) {
          mk.shape = a.getLineEndingStyles().end === 'None' ? 'line' : 'arrow';
          [mk.a, mk.b] = a.getLine();
        } else {
          const r = a.getRect();
          mk.shape = t === 'Square' ? 'rect' : 'oval';
          mk.a = [r[0], r[1]]; mk.b = [r[2], r[3]];
        }
        return mk;
      }
      if (t === 'FreeText') {
        const o = a.getObject();
        const r = a.getRect();
        let size = 12, color = BLACK, sp = 0, rot = 0;
        const style = {};
        try { const da = a.getDefaultAppearance(); if (da.size > 0) size = da.size; color = normColor(da.color, BLACK); } catch (x) { /* 무시 */ }
        try {
          const ds = o.get('DS');
          if (ds.isString()) {
            const text = ds.asString();
            const spacing = /letter-spacing\s*:\s*(-?[\d.]+)pt/.exec(text);
            if (spacing) sp = parseFloat(spacing[1]) || 0;
            if (/font-weight\s*:\s*bold(?:;|$)/.test(text)) style.bold = true;
            if (/font-style\s*:\s*italic(?:;|$)/.test(text)) style.italic = true;
            const family = /font-family\s*:\s*("(?:\\.|[^"\\])*")/.exec(text);
            if (family) {
              const base = o.get('AP', 'N', 'Resources', 'Font', 'F0', 'BaseFont');
              if (base.isName()) style.font = { family: JSON.parse(family[1]), postscriptName: base.asName().replace(/^[A-Z]{6}\+/, '') };
            }
          }
        } catch (x) { /* 무시 */ }
        try { const ro = o.get('Rotate'); if (ro.isNumber()) rot = ro.asNumber(); } catch (x) { /* 무시 */ }
        const dir = dirFromPdf(page, rot);
        const horiz = dir === 0 || dir === 180;
        const x = dir === 0 || dir === 270 ? r[0] : r[2];
        const y = dir === 0 || dir === 90 ? r[1] : r[3];
        return { type: 'text', x, y, w: Math.max(20, horiz ? r[2] - r[0] : r[3] - r[1]), dir, size, color, sp, text: a.getContents() || '', ...style };
      }
    } catch (e) { /* 아래에서 null */ }
    return null;
  }

  const PAGE_CACHE = 6;

  function getPage(S, idx) {
    let e = S.pages.get(idx);
    if (e) {
      S.pages.delete(idx);
      S.pages.set(idx, e);
      return e;
    }
    const page = S.doc.loadPage(idx);
    if (S.strip && !S.stripped.has(idx)) {
      // 편집 가능한 주석은 화면에서 직접 그리므로 보기용 문서에서는 떼어 낸다(원본 바이트는 그대로).
      // 목록의 순서는 저장할 때 baseAnnots()와 같아야 한다. 읽지 못한 주석은 null로 자리를 지킨다.
      const list = [];
      try {
        const hs = baseAnnots(page);
        for (const a of hs) list.push(describeAnnot(a, page));
        hs.forEach((a, k) => { if (list[k]) page.deleteAnnotation(a); });
        if (list.some(Boolean)) page.update();
      } catch (x) { /* 주석을 읽지 못하면 그대로 둔다 */ }
      S.stripped.set(idx, list);
    }
    e = { page, list: null };
    S.pages.set(idx, e);
    while (S.pages.size > PAGE_CACHE) {
      const k = S.pages.keys().next().value;
      const old = S.pages.get(k);
      S.pages.delete(k);
      try { if (old.list) old.list.destroy(); old.page.destroy(); } catch (x) { /* 무시 */ }
    }
    return e;
  }

  function getList(S, idx) {
    const e = getPage(S, idx);
    if (!e.list) e.list = e.page.toDisplayList(true);
    return e;
  }

  // ───────────────────────── 보기 ─────────────────────────
  // a: {src, idx, rot, box:[x0,y0,x1,y1], scale, clip?:[x0,y0,x1,y1](장치 픽셀, 페이지 왼쪽 위 기준)}
  function render(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const e = getList(S, a.idx);
    const m = Matrix.concat(Matrix.scale(a.scale, a.scale), Matrix.rotate(a.rot || 0));
    const full = Rect.transform(a.box, m);
    const fx0 = Math.floor(full[0] + 0.001), fy0 = Math.floor(full[1] + 0.001);
    const fx1 = Math.max(fx0 + 1, Math.ceil(full[2] - 0.001)), fy1 = Math.max(fy0 + 1, Math.ceil(full[3] - 0.001));
    let bbox = [fx0, fy0, fx1, fy1];
    if (a.clip) {
      bbox = [
        Math.max(fx0, fx0 + Math.floor(a.clip[0])), Math.max(fy0, fy0 + Math.floor(a.clip[1])),
        Math.min(fx1, fx0 + Math.ceil(a.clip[2])), Math.min(fy1, fy0 + Math.ceil(a.clip[3]))
      ];
      if (bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) bbox = [fx0, fy0, fx0 + 1, fy0 + 1];
    }
    const pix = new mupdf.Pixmap(RGB, bbox, true);
    pix.clear(255);
    try {
      const dev = new mupdf.DrawDevice(Matrix.identity, pix);
      try {
        e.list.run(dev, m);
        dev.close();
      } finally {
        dev.destroy();
      }
      if (a.png) return { bytes: pix.asPNG().slice(), offset: [fx0 - full[0], fy0 - full[1]] };
      const w = pix.getWidth(), h = pix.getHeight();
      return { w, h, x: bbox[0] - fx0, y: bbox[1] - fy0, pixels: new Uint8ClampedArray(pix.getPixels()) };
    } finally {
      pix.destroy();
    }
  }

  function getText(S, idx) {
    let t = S.texts.get(idx);
    if (t) return t;
    const e = getList(S, idx);
    const chars = [], rects = [], lineOf = [], colors = [], lines = [], images = [], lineStyles = [], maskMetrics = [];
    let li = -1;
    let first, prev, gap, gaps, dx, dy;
    const st = e.list.toStructuredText('preserve-whitespace,preserve-images');
    try {
      st.walk({
        beginLine(bbox, _mode, direction) {
          if (chars.length) { chars.push('\n'); rects.push(0, 0, 0, 0); lineOf.push(li); colors.push(0); maskMetrics.push(0, 0, 0, 0, 0, 0); }
          li++;
          [dx, dy] = direction;
          lines.push(bbox[0], bbox[1], bbox[2], bbox[3]);
          first = prev = null;
          gap = gaps = 0;
        },
        onChar(c, origin, font, size, q, color) {
          try {
            if (!c.trim()) { prev = null; }
            else {
              const name = font.getName();
              if (!first) first = { name, size, color, baseline: origin[1], bold: font.isBold(), italic: font.isItalic(), serif: font.isSerif() };
              if (prev && prev.name === name && prev.size === size && Math.abs(origin[1] - prev.y) < 0.1) {
                const spacing = origin[0] - prev.end;
                if (Math.abs(spacing) <= size / 2) { gap += spacing; gaps++; }
              }
              prev = { name, size, y: origin[1], end: origin[0] + font.advanceGlyph(font.encodeCharacter(c.codePointAt(0)), 0) * size };
            }
          } finally { font.destroy(); }
          const x0 = Math.min(q[0], q[2], q[4], q[6]), y0 = Math.min(q[1], q[3], q[5], q[7]);
          const x1 = Math.max(q[0], q[2], q[4], q[6]), y1 = Math.max(q[1], q[3], q[5], q[7]);
          const end = Math.max(q[0] * dx + q[1] * dy, q[2] * dx + q[3] * dy, q[4] * dx + q[5] * dy, q[6] * dx + q[7] * dy);
          const rgb = color.reduce((v, n) => v * 256 + Math.round(n * 255), 0);
          for (let k = 0; k < c.length; k++) {
            chars.push(c[k]);
            rects.push(x0, y0, x1, y1);
            lineOf.push(li);
            colors.push(rgb);
            maskMetrics.push(origin[0], origin[1], size, dx, dy, end - origin[0] * dx - origin[1] * dy);
          }
        },
        endLine() {
          lineStyles.push(first && { ...first, sp: gaps ? Math.round(gap / gaps * 100) / 100 : 0 });
        },
        onImageBlock(bbox, _matrix, image) {
          images.push([bbox[0], bbox[1], bbox[2], bbox[3]]);
          image.destroy();
        }
      });
    } finally {
      st.destroy();
    }
    const text = chars.join('');
    // 5단계에서 저장한 투명 글자층도 스캔의 글줄로 고칠 수 있게 한다.
    if (images.length) for (const style of lineStyles) {
      if (style && /^[A-Z]{6}\+OCR$/.test(style.name)) style.ocr = true;
    }
    t = {
      chars: text, scan: isScan(text, images, e.page.getBounds()), rects: new Float32Array(rects), lineOf: new Int32Array(lineOf),
      colors: new Uint32Array(colors), lines: new Float32Array(lines), lineStyles, images, maskMetrics: new Float32Array(maskMetrics)
    };
    S.texts.set(idx, t);
    if (S.texts.size > 40) S.texts.delete(S.texts.keys().next().value);
    return t;
  }

  function pageInfo(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const t = getText(S, a.idx);
    return {
      chars: t.chars, rects: t.rects.slice(), lineOf: t.lineOf.slice(), colors: t.colors.slice(), lines: t.lines.slice(),
      maskMetrics: t.maskMetrics.slice(), lineStyles: t.lineStyles, scan: t.scan, images: t.images,
      annots: S.stripped.get(a.idx) || [], links: getLinks(S, a.idx)
    };
  }

  // 메모 배지에 필요한 원본 주석만 읽는다. 글자·이미지 추출은 쪽을 열 때 한다.
  function sourceMemos({ src, from, to }, activity) {
    const S = sources.get(src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const result = [];
    for (let idx = from; idx < to; idx++) {
      activity?.();
      if (!S.stripped.has(idx)) {
        const annots = S.doc.findPage(idx).get('Annots');
        if (!annots.isArray() || !annots.length) continue;
        getPage(S, idx);
      }
      const notes = [];
      S.stripped.get(idx)?.forEach((mark, base) => {
        if ((['note', 'hl', 'ul', 'st'].includes(mark?.type) || (mark?.type === 'ink' && mark.hl)) && mark.text?.trim()) {
          notes.push({ base, mark });
        }
      });
      if (notes.length) result.push({ idx, notes });
    }
    return result;
  }

  function getLinks(S, idx) {
    const out = [];
    try {
      const e = getPage(S, idx);
      for (const l of e.page.getLinks()) {
        const b = l.getBounds();
        let uri = '';
        try { uri = l.getURI() || ''; } catch (x) { /* 무시 */ }
        if (l.isExternal()) out.push({ rect: [b[0], b[1], b[2], b[3]], uri });
        else {
          let page = -1;
          try { page = S.doc.resolveLink(l); } catch (x) { /* 무시 */ }
          if (page >= 0) out.push({ rect: [b[0], b[1], b[2], b[3]], page });
        }
        if (out.length >= 400) break;
      }
    } catch (x) { /* 링크를 읽지 못해도 보기에는 지장 없다 */ }
    return out;
  }

  // 책갈피(목차): [{title, page, depth}]
  function outline(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const out = [];
    const walk = (items, depth) => {
      for (const it of items || []) {
        if (out.length >= 5000) return;
        let page = typeof it.page === 'number' ? it.page : -1;
        if (page < 0 && it.uri) { try { page = S.doc.resolveLink(it.uri); } catch (x) { page = -1; } }
        out.push({ title: String(it.title || '').trim() || '(제목 없음)', page, depth });
        if (it.down && depth < 12) walk(it.down, depth + 1);
      }
    };
    try { walk(S.doc.loadOutline(), 0); } catch (x) { /* 목차 없음 */ }
    return out;
  }

  // a: {src, idx, spec} → [{s,e,type,text,rects,mrects}]
  function find(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const t = getText(S, a.idx);
    const frame = a.text?.maskOcrFrame;
    return findText(a.text || t, a.spec, () => {
      try {
        const page = getPage(S, a.idx).page;
        if (frame && t.scan) return scanAccountTables(page, a.text, frame);
        return t.accountTables ??= accountTables(page);
      } catch { return []; }
    });
  }

  function tableCells(tables, toPage) {
    const cellsOf = table => [table.cells.map(({ box, row, col, rowSpan, colSpan }) => ({
      box: toPage(box.map(v => v / 100)), row, col, rowSpan, colSpan
    })), ...table.cells.flatMap(cell => (cell.tables || []).flatMap(cellsOf))];
    return tables.flatMap(cellsOf);
  }

  function accountTables(page) {
    const extracted = extractPage(mupdf, page);
    const { tables } = findTables(extracted, baselineLines(extracted.glyphs));
    const bounds = page.getBounds();
    return tableCells(tables, box => box.map((v, i) => v + bounds[i % 2]));
  }

  function scanAccountTables(page, text, frame) {
    const scan = scanArtwork(mupdf, page, { angle: frame.angle, rotation: (360 - (frame.rot || 0)) % 360 }, false);
    const glyphs = [];
    for (let i = 0; i < text.chars.length; i++) {
      if (!text.chars[i].trim()) continue;
      const [x, y, right, bottom] = rectToDisp(frame, text.rects.subarray(i * 4, i * 4 + 4)).map(v => Math.round(v * 100));
      if (right <= x || bottom <= y) continue;
      glyphs.push({ char: text.chars[i], x, y: y + 0.85 * (bottom - y), kind: 'ocr',
        height: bottom - y, advance: right - x, ratio: 100, dx: 1, dy: 0, order: i });
    }
    const { tables } = findTables({ ...scan, glyphs }, baselineLines(glyphs), scan.graphics, true);
    return tableCells(tables, box => rectFromDisp(frame, box));
  }

  function sampleMaskItem(list, pageBounds, item) {
    const mrects = item.mrects || item.rects || [];
    const r = mrects[0];
    const fallbackText = item.maskSample?.firstColor || BLACK;
    if (!r || r[2] <= r[0] || r[3] <= r[1]) return { bg: [1, 1, 1], textColor: fallbackText };
    const textRects = item.rects?.length ? item.rects : [[r[0] + 0.6, r[1] + 0.6, r[2] - 0.6, r[3] - 0.6]];
    const pad = 0.6;
    const x0 = Math.max(pageBounds[0], r[0] - pad);
    const y0 = Math.max(pageBounds[1], r[1] - pad);
    const x1 = Math.min(pageBounds[2], r[2] + pad);
    const y1 = Math.min(pageBounds[3], r[3] + pad);
    if (x1 <= x0 || y1 <= y0) return { bg: [1, 1, 1], textColor: fallbackText };
    const scale = Math.min(3, 1200 / Math.max(1, x1 - x0, y1 - y0));
    const m = Matrix.scale(scale, scale);
    const fx0 = Math.floor(x0 * scale), fy0 = Math.floor(y0 * scale);
    const fx1 = Math.max(fx0 + 1, Math.ceil(x1 * scale)), fy1 = Math.max(fy0 + 1, Math.ceil(y1 * scale));
    const pix = new mupdf.Pixmap(RGB, [fx0, fy0, fx1, fy1], false);
    pix.clear(255);
    try {
      const dev = new mupdf.DrawDevice(Matrix.identity, pix);
      try { list.run(dev, m); dev.close(); }
      finally { dev.destroy(); }
      const px = pix.getPixels(), w = pix.getWidth(), h = pix.getHeight();
      const padIn = 0.15;
      const insideGlyph = (x, y) => textRects.some(q => x >= q[0] - padIn && x <= q[2] + padIn && y >= q[1] - padIn && y <= q[3] + padIn);
      const bins = new Map();
      let total = 0;
      for (let py = 0; py < h; py++) {
        const y = (fy0 + py + 0.5) / scale;
        for (let pxCol = 0; pxCol < w; pxCol++) {
          const x = (fx0 + pxCol + 0.5) / scale;
          if (insideGlyph(x, y)) continue;
          const off = (py * w + pxCol) * 3;
          const br = Math.round(px[off] / 8), bgBin = Math.round(px[off + 1] / 8), bb = Math.round(px[off + 2] / 8);
          const key = (br << 12) | (bgBin << 6) | bb;
          bins.set(key, (bins.get(key) || 0) + 1);
          total++;
        }
      }
      let bg = [1, 1, 1];
      if (total >= 8) {
        let bestKey = 0, bestCount = 0;
        for (const [k, c] of bins) if (c > bestCount) { bestCount = c; bestKey = k; }
        const mr = (bestKey >> 12) * 8, mg = ((bestKey >> 6) & 63) * 8, mb = (bestKey & 63) * 8;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let py = 0; py < h; py++) {
          const y = (fy0 + py + 0.5) / scale;
          for (let pxCol = 0; pxCol < w; pxCol++) {
            const x = (fx0 + pxCol + 0.5) / scale;
            if (insideGlyph(x, y)) continue;
            const off = (py * w + pxCol) * 3;
            const R = px[off], G = px[off + 1], B = px[off + 2];
            if (Math.abs(R - mr) <= 10 && Math.abs(G - mg) <= 10 && Math.abs(B - mb) <= 10) {
              sr += R; sg += G; sb += B; cnt++;
            }
          }
        }
        if (cnt / total >= 0.45) {
          const rAvg = sr / cnt, gAvg = sg / cnt, bAvg = sb / cnt;
          bg = (rAvg >= 252 && gAvg >= 252 && bAvg >= 252) ? [1, 1, 1] : [rAvg / 255, gAvg / 255, bAvg / 255];
        }
      }
      let textColor = item.maskSample?.firstColor || null;
      if (!textColor) {
        const fr = item.maskSample?.firstRect || textRects[0];
        const [bgR, bgG, bgB] = bg.map(v => Math.round(v * 255));
        const gx0 = Math.max(0, Math.floor(fr[0] * scale) - fx0);
        const gy0 = Math.max(0, Math.floor(fr[1] * scale) - fy0);
        const gx1 = Math.min(w, Math.ceil(fr[2] * scale) - fx0);
        const gy1 = Math.min(h, Math.ceil(fr[3] * scale) - fy0);
        let maxDist = 0;
        for (let py = gy0; py < gy1; py++) {
          for (let pxCol = gx0; pxCol < gx1; pxCol++) {
            const off = (py * w + pxCol) * 3;
            const d = Math.abs(px[off] - bgR) + Math.abs(px[off + 1] - bgG) + Math.abs(px[off + 2] - bgB);
            if (d > maxDist) maxDist = d;
          }
        }
        if (maxDist >= 30) {
          const thr = Math.max(24, maxDist * 0.65);
          let sr = 0, sg = 0, sb = 0, cnt = 0;
          for (let py = gy0; py < gy1; py++) {
            for (let pxCol = gx0; pxCol < gx1; pxCol++) {
              const off = (py * w + pxCol) * 3;
              const R = px[off], G = px[off + 1], B = px[off + 2];
              if (Math.abs(R - bgR) + Math.abs(G - bgG) + Math.abs(B - bgB) >= thr) {
                sr += R; sg += G; sb += B; cnt++;
              }
            }
          }
          if (cnt) textColor = [sr / cnt / 255, sg / cnt / 255, sb / cnt / 255];
        }
        if (!textColor) textColor = (bgR + bgG + bgB) / 3 < 90 ? [1, 1, 1] : BLACK;
      }
      return { bg, textColor };
    } finally {
      pix.destroy();
    }
  }

  function maskColors(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const e = getList(S, a.idx);
    const bounds = e.page.getBounds();
    return (a.items || []).map(item => sampleMaskItem(e.list, bounds, item));
  }

  function scanPage(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    return getText(S, a.idx).scan;
  }

  function extractImage(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const e = getList(S, a.idx);
    let out = null, n = 0;
    const st = e.list.toStructuredText('preserve-images');
    try {
      st.walk({
        onImageBlock(bbox, transform, image) {
          if (n++ !== a.n || out) return;
          out = imageToPng(image);
        }
      });
    } finally {
      st.destroy();
    }
    if (!out) throw mkErr('NOIMG', '이미지를 찾지 못했습니다.');
    return out;
  }

  function imageToPng(image) {
    let pix = image.toPixmap();
    try {
      const cs = pix.getColorSpace();
      if (!cs || !(cs.isGray() || cs.isRGB())) {
        const c = pix.convertToColorSpace(RGB, false);
        pix.destroy();
        pix = c;
      }
      return { bytes: pix.asPNG().slice(), w: pix.getWidth(), h: pix.getHeight() };
    } finally {
      pix.destroy();
    }
  }

  function info(a) {
    const S = sources.get(a.src);
    if (!S) throw mkErr('NOSRC', '문서가 닫혔습니다.');
    const d = S.doc;
    const g = k => { try { return d.getMetaData(k) || ''; } catch (e) { return ''; } };
    return {
      format: g('format'), encryption: g('encryption'),
      title: g('info:Title'), author: g('info:Author'), subject: g('info:Subject'), keywords: g('info:Keywords'),
      creator: g('info:Creator'), producer: g('info:Producer'),
      created: g('info:CreationDate'), modified: g('info:ModDate'),
      pageCount: d.countPages()
    };
  }

  // ───────────────────────── 합성(저장) ─────────────────────────
  function openSources(list, activity) {
    const docs = new Map();
    for (const s of list) {
      docs.set(s.id, { doc: openAny(s), s });
      activity?.();
    }
    return docs;
  }

  function prepareScanClean(spec, activity) {
    const docs = openSources(spec.sources, activity);
    const output = spec.preview ? null : new mupdf.PDFDocument();
    const changed = [];
    let current = null;
    const release = () => {
      current?.page.destroy();
      current?.copy?.destroy();
      current = null;
      mupdf.emptyStore();
    };
    const pageFor = index => {
      release();
      const p = spec.pages[index], src = docs.get(p.src);
      if (p.marks?.some(mark => mark.type !== 'mask' && mark.type !== 'textedit')) return 'protected';
      const hasAnnots = scanHasAnnots(src.doc, p.idx);
      if (hasAnnots && !hasKeys(p.bdel)) return 'protected';
      if (p.marks?.some(mark => mark.type === 'textedit' ||
          (mark.type === 'mask' && mark.shape === 'text' && mark.replacement?.length))) return 'text';
      current = { p, page: src.doc.loadPage(p.idx) };
      const box = current.box = p.crop || current.page.getBounds();
      const scan = current.scan = inspectScan(mupdf, current.page, box);
      const covered = !scan.visible && coversPage(scan.images, box, 0.6) &&
        (!scan.angled.length || angledScanCoverage(scan, box, 0.6));
      if (!covered) { release(); return 'text'; }
      if (hasAnnots || p.marks?.length) {
        const edited = { ...p, scanOrigin: null, rot: 0, crop: null, ocr: null };
        const copy = current.copy = compose(docs, { pages: [edited], graftOnly: true }).doc;
        if (scanHasAnnots(copy, 0)) { release(); return 'protected'; }
        current.page.destroy();
        current.page = copy.loadPage(0);
      }
      current.budget = Math.max(8192, Math.ceil((src.s.bytes?.length || 0) * 1.15 / src.doc.countPages()));
      return 'scan';
    };
    const ocrImage = rotation => {
      const { page, box, p, scan } = current;
      const turn = (p.rot || 0) + rotation;
      const [w, h] = scanExtent(box, turn);
      const pixmap = scanRaster(mupdf, page, box, turn, 0, w, h, Math.min(1800 / Math.max(w, h), scan.scale));
      try { return pixmap.asPNG(); }
      finally { pixmap.destroy(); mupdf.emptyStore(); }
    };
    const apply = results => {
      const { page, box, p, scan, budget } = current;
      const opt = spec.options;
      // 사람이 정한 기울기(opt.angle, 시계 방향이 +)가 있으면 자동 방향·기울기 대신 그 각도로 돌린다
      const manual = Number.isFinite(opt.angle) ? opt.angle : null;
      const recog = manual == null ? scanOcrChoice(results) : { rotation: 0, angle: null };
      const base = p.rot || 0;
      const turn = base + (opt.orient && manual == null ? recog.rotation : 0);
      const angle = manual != null ? -manual : opt.deskew ? scanDeskew(mupdf, page, box, turn, scan.scale, recog.angle) : 0;
      const [w, h] = scanExtent(box, base);
      // 확대(1~1.5): 쪽 크기는 그대로, 안의 그림만 키워 돌린 뒤 생긴 빈 모서리를 밖으로 밀어낸다
      const zoom = Number.isFinite(opt.zoom) && opt.zoom > 1 ? Math.min(opt.zoom, 2) : 1;
      const tn = opt.tone;
      const tone = !!tn && !!(tn.white || tn.bright || tn.contrast || (tn.color && tn.color !== 'keep'));
      const result = { changed: false, resetOcr: false };
      try {
        if (opt.blank && !spec.preview) {
          const pixmap = scanRaster(mupdf, page, box, base, 0, w, h, Math.min(540 / Math.max(w, h), scan.scale));
          try {
            if (!results.some(item => item.result?.ok && item.result.lines?.some(line => line.words?.some(word => word.text?.trim())))
                && scanIsBlank(pixmap)) result.blank = pixmap.asPNG();
          } finally { pixmap.destroy(); }
        }
        if (turn === base && !angle && zoom === 1 && !opt.sharp && !tone && !spec.preview) return result;
        // 기울기만 돌리면 원본 그림을 다시 그리지 않고 돌려 놓기만 한다(화질·용량 그대로, 빈 모서리는 흰색)
        if (!spec.preview && turn === base && (angle || zoom !== 1) && !opt.sharp && !tone) {
          const [doc, idx] = current.copy ? [current.copy, 0] : [docs.get(p.src).doc, p.idx];
          const { form, T } = pageForm(output, doc, idx);
          const [l, t, r, b] = box;
          const place = Matrix.concat(Matrix.concat(Matrix.concat(Matrix.concat(Matrix.translate(-(l + r) / 2, -(t + b) / 2),
            Matrix.rotate(turn - angle)), Matrix.scale(zoom, zoom)), Matrix.translate(w / 2, h / 2)), [1, 0, 0, -1, 0, h]);
          const at = ([x, y]) => [place[0] * x + place[2] * y + place[4], place[1] * x + place[3] * y + place[5]];
          const clip = [[l, t], [r, t], [r, b], [l, b]].map(at).map(([x, y], i) => `${num(x)} ${num(y)} ${i ? 'l' : 'm'}`).join(' ');
          const resources = output.newDictionary(), xobjects = output.newDictionary();
          xobjects.put('Pg', form);
          resources.put('XObject', xobjects);
          const ops = `q 1 g 0 0 ${num(w)} ${num(h)} re f Q\nq ${clip} h W n\nq ${mstr(Matrix.concat(T, place))} cm /Pg Do Q Q`;
          const pageObject = output.addPage([0, 0, w, h], 0, resources, ops);
          try { output.insertPage(-1, pageObject); }
          finally { pageObject.destroy(); resources.destroy(); xobjects.destroy(); }
          changed.push(p.id);
          result.changed = true;
          result.resetOcr = !!p.hadOcr;
          return result;
        }
        const scale = spec.preview ? Math.min(scan.scale, 1800 / Math.max(w, h)) : scan.scale;
        const pixmap = scanRaster(mupdf, page, box, turn, angle, w, h, scale, manual == null, zoom);
        let gray = null;
        try {
          if (opt.sharp) sharpenScan(pixmap, opt.strength);
          if (tone) toneScan(pixmap, tn);
          if (spec.preview) result.preview = pixmap.asPNG();
          else {
            // 회색·흑백으로 바꾸면 한 채널 그림으로 저장해 용량을 줄인다
            gray = tone && tn.color && tn.color !== 'keep' ? pixmap.convertToColorSpace(GRAY, false) : null;
            const pic = gray || pixmap;
            const jpg = scanJpeg(pic, budget);
            const image = output.addRawStream(jpg, {
              Type: output.newName('XObject'), Subtype: output.newName('Image'), Filter: output.newName('DCTDecode'),
              Width: pic.getWidth(), Height: pic.getHeight(), ColorSpace: output.newName(gray ? 'DeviceGray' : 'DeviceRGB'), BitsPerComponent: 8
            });
            const resources = output.newDictionary();
            const xobjects = output.newDictionary();
            xobjects.put('Scan', image);
            resources.put('XObject', xobjects);
            const pageObject = output.addPage([0, 0, w, h], 0, resources, `q ${mstr([w, 0, 0, h, 0, 0])} cm /Scan Do Q`);
            try { output.insertPage(-1, pageObject); }
            finally { pageObject.destroy(); resources.destroy(); xobjects.destroy(); image.destroy(); }
            changed.push(p.id);
            result.changed = true;
            result.resetOcr = scan.hidden || !!p.hadOcr;
          }
        } finally { gray?.destroy(); pixmap.destroy(); }
        return result;
      } finally { release(); }
    };
    return {
      pageFor, ocrImage, apply,
      finish() {
        try {
          const bytes = changed.length ? finishSave(output, { dedupe: true }, true, () => {}).bytes : null;
          return { bytes, changed };
        } finally {
          release();
          output?.destroy();
          destroyDocs(docs);
        }
      }
    };
  }

  function scanHasAnnots(doc, index) {
    const page = doc.findPage(index), list = page.get('Annots');
    try { return list.isArray() && list.length > 0; }
    finally { list.destroy(); page.destroy(); }
  }

  function appendContent(doc, pobj, ops, xobjs, fonts, gstates, streamName) {
    let res = pobj.get('Resources');
    if (xobjs || !res.isDictionary()) {
      const inh = pobj.getInheritable('Resources');
      res = doc.newDictionary();
      if (inh && inh.isDictionary()) inh.forEach((v, k) => res.put(k, v));
      pobj.put('Resources', res);
    }
    const ensure = (key, items) => {
      if (!items) return;
      let d = res.get(key);
      if (key === 'XObject' || !d.isDictionary()) {
        const before = d;
        d = doc.newDictionary();
        if (before.isDictionary()) before.forEach((v, k) => d.put(k, v));
        res.put(key, d);
      }
      for (const k in items) d.put(k, items[k]);
    };
    ensure('XObject', xobjs);
    ensure('Font', fonts);
    ensure('ExtGState', gstates);
    const c = pobj.get('Contents');
    const arr = doc.newArray();
    arr.push(doc.addStream('q\n', doc.newDictionary()));
    if (c.isArray()) c.forEach(v => arr.push(v));
    else if (!c.isNull()) arr.push(c);
    const stream = doc.addStream('\nQ\n' + ops, doc.newDictionary());
    if (streamName) stream.put(streamName, doc.newBoolean(true));
    arr.push(stream);
    pobj.put('Contents', arr);
  }

  function pdfStr(s) {
    return '(' + s.replace(/[\\()]/g, '\\$&') + ')';
  }

  function writeStamps(doc, page, marks, images) {
    const stamps = marks.filter(mk => mk.type === 'stamp');
    if (!stamps.length) return;
    const obj = page.getObject();
    const res = obj.getInheritable('Resources');
    const resources = res.isDictionary() ? res.get('XObject') : null;
    const inv = Matrix.invert(page.getTransform());
    const xobjs = {}, gstates = {};
    let index = 0, ops = '';
    for (const mk of stamps) {
      let ref = images.get(mk.png);
      if (!ref) {
        // 도장은 PNG, 넣은 이미지는 PNG 또는 JPEG(data URL)
        const binary = atob(mk.png.slice(mk.png.indexOf(',') + 1));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const img = new mupdf.Image(bytes);
        try { ref = doc.addImage(img); } // PNG 알파는 이미지 XObject의 SMask가 된다.
        finally { img.destroy(); }
        images.set(mk.png, ref);
      }
      let name;
      do { name = 'Im' + index++; } while (resources?.isDictionary() && !resources.get(name).isNull());
      const [[x, y], [rx, ry], [bx, by]] = stampFrame(mk.rect, mk.angle);
      const matrix = Matrix.concat([rx - x, ry - y, x - bx, y - by, bx, by], inv);
      xobjs[name] = ref;
      // 넣은 이미지의 투명도
      const op = mk.opacity != null && mk.opacity < 1 ? Math.max(0.05, Math.round(mk.opacity * 100) / 100) : 1;
      let gs = '';
      if (op < 1) {
        const gname = 'OnImG' + Math.round(op * 100);
        if (!gstates[gname]) {
          const d = doc.newDictionary();
          d.put('Type', doc.newName('ExtGState'));
          d.put('ca', doc.newReal(op));
          d.put('CA', doc.newReal(op));
          gstates[gname] = doc.addObject(d);
        }
        gs = '/' + gname + ' gs ';
      }
      ops += 'q ' + gs + mstr(matrix) + ' cm /' + name + ' Do Q\n';
    }
    appendContent(doc, obj, ops, xobjs, null, Object.keys(gstates).length ? gstates : null);
  }

  function writeOcr(doc, page, data, F, name, edits, marks) {
    const tr = Matrix.invert(page.getTransform());
    const replaced = edits.filter(mk => mk.ocr).map(mk => rectToDisp(data.page, mk.rect));
    const masks = data.angle ? marks.filter(mk => mk.type === 'mask').flatMap(mk => mk.rects) : [];
    const frame = { ...data.page, angle: data.angle };
    let ops = '';
    for (const line of data.lines) {
      if (replaced.some(r => line.every(({ rect: w }) =>
        w[0] >= r[0] - 0.01 && w[1] >= r[1] - 0.01 && w[2] <= r[2] + 0.01 && w[3] <= r[3] + 0.01))) continue;
      for (const { text, rect } of line) {
        if (masks.length && masks.some(mask => overlaps(mask, scanMaskRect(frame, rect)))) continue;
        const [x0, y0, x1, y1] = rect;
        const size = (y1 - y0) / (F.asc - F.desc);
        const run = glyphRun(F, text, size, 0);
        if (!(run.w > 0)) continue;
        const y = y0 + size * F.asc;
        const [x, yy] = fromDisp(data.page, x0, y);
        const [rx, ry] = fromDisp(data.page, x0 + 1, y);
        const [ux, uy] = fromDisp(data.page, x0, y - 1);
        const tm = Matrix.concat([rx - x, ry - yy, ux - x, uy - yy, x, yy], tr);
        ops += '/' + name + ' ' + num(size) + ' Tf ' + num(100 * (x1 - x0) / run.w) + ' Tz ' + mstr(tm) + ' Tm ' + run.hex + ' Tj\n';
      }
    }
    if (ops) appendContent(doc, page.getObject(), 'q\nBT 3 Tr\n' + ops + 'ET\nQ\n', null, { [name]: F.ref });
  }

  function writeTextEdits(doc, page, edits, ocrFrame, fonts, getFont) {
    if (!edits.length) return;
    let redactions = false;
    for (const { rect: [x0, y0, x1, y1], ocr } of edits) {
      if (ocr && ocrFrame) continue;
      const a = page.createAnnotation('Redact');
      try {
        const inset = Math.min(0.5, (y1 - y0) / 4);
        a.setRect([x0, y0 + inset, x1, y1 - inset]);
        a.update();
        redactions = true;
      } finally { a.destroy(); }
    }
    if (redactions) {
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE,
        mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    }
    const tr = Matrix.invert(page.getTransform());
    let ops = '';
    for (const mk of edits) {
      const [x0, y0, x1, y1] = mk.rect;
      if (mk.ocr) {
        ops += 'q ' + mstr(tr) + ' cm ' + mstr(mk.bg) + ' rg ' +
          mstr([x0, y0, x1 - x0, y1 - y0]) + ' re f Q\n';
      }
      if (!mk.text.trim()) continue;
      const F = getFont(mk.font.postscriptName);
      fonts[F.name] = F.ref;
      const frame = mk.ocr ? ocrFrame : null;
      const x = frame ? rectToDisp(frame, mk.rect)[0] : x0, y = mk.baseline;
      const pt = (u, v) => frame ? fromDisp(frame, u, v) : [u, v];
      const [bx, by] = pt(x, y), [rx, ry] = pt(x + 1, y);
      const [ux, uy] = pt(x + (mk.italic && !F.italic ? 0.2 : 0), y - 1);
      const tm = Matrix.concat([rx - bx, ry - by, ux - bx, uy - by, bx, by], tr);
      const pos = tm[0] === 1 && !tm[1] && !tm[2] && tm[3] === 1
        ? mstr(tm.slice(4)) + ' Td' : mstr(tm) + ' Tm';
      const color = mstr(mk.color);
      const bold = mk.bold && !F.bold ? color + ' RG ' + num(mk.size / 40) + ' w 2 Tr ' : '';
      ops += 'q BT /' + F.name + ' ' + num(mk.size) + ' Tf ' + num(mk.sp || 0) + ' Tc ' +
        color + ' rg ' + bold + pos + ' ' + glyphRun(F, mk.text, mk.size, mk.sp).hex + ' Tj ET Q\n';
    }
    if (ops) appendContent(doc, page.getObject(), ops, null, fonts);
  }

  function textStyleFonts(dst, spec, tag) {
    const texts = new Map(), fonts = new Map();
    for (const p of spec.pages) for (const mk of p.marks || []) {
      if (!(mk.type === 'text' || mk.type === 'textedit') || !mk.font || !mk.text.trim()) continue;
      const key = mk.font.postscriptName;
      if (!texts.has(key)) texts.set(key, []);
      texts.get(key).push(...(mk.type === 'text' ? (mk.lines || mk.text.split(/\r?\n/)) : [mk.text]));
    }
    return {
      get(key) {
        if (!fonts.has(key)) {
          const face = spec.textEditFonts?.[key];
          const F = makeFont(dst, face?.bytes, texts.get(key), false, { name: key, index: face?.index });
          fonts.set(key, { ...F, name: tag + 'E' + fonts.size, bold: F.font.isBold(), italic: F.font.isItalic() });
        }
        return fonts.get(key);
      },
      destroy() { for (const F of fonts.values()) F.font.destroy(); }
    };
  }

  function graftAnnotations(dst, page, srcPage, map, findTarget) {
    const annots = srcPage.get('Annots');
    const unit = srcPage.get('UserUnit');
    if (!unit.isNull()) page.put('UserUnit', map.graftObject(unit));
    if (!annots.isArray() || !annots.length) return;
    const array = dst.newArray();
    const pairs = [], refs = new Map();
    annots.forEach(original => {
      if (!original.isDictionary()) return;
      const copy = dst.addObject(dst.newDictionary());
      if (original.isIndirect()) refs.set(original.asIndirect(), copy);
      pairs.push([original, copy]);
      array.push(copy);
    });
    const copyDest = value => {
      // A local page reference must point into the output page tree.
      if (!value.isArray() || !value.length || !value.get(0).isIndirect()) return map.graftObject(value);
      const target = findTarget(value.get(0).asIndirect());
      if (!target) return null;
      const result = dst.newArray();
      result.push(target);
      for (let i = 1; i < value.length; i++) result.push(map.graftObject(value.get(i)));
      return result;
    };
    for (const [original, copy] of pairs) {
      const widget = original.get('Subtype').asName() === 'Widget';
      original.forEach((value, key) => {
        if (key === 'P') return;
        if (key === 'Popup' || key === 'Parent' || key === 'IRT') {
          const ref = value.isIndirect() && refs.get(value.asIndirect());
          if (ref) copy.put(key, ref);
        } else if (key === 'Dest') {
          const dest = copyDest(value);
          if (dest) copy.put(key, dest);
        } else if (key === 'A' && value.get('S').asName() === 'GoTo') {
          const dest = copyDest(value.get('D'));
          if (dest) {
            const action = dst.newDictionary();
            action.put('S', dst.newName('GoTo'));
            action.put('D', dest);
            copy.put('A', action);
          }
        } else copy.put(key, map.graftObject(value));
      });
      if (widget) {
        for (const key of ['FT', 'Ff', 'V', 'DV', 'DA', 'Q']) {
          const value = original.getInheritable(key);
          if (copy.get(key).isNull() && !value.isNull()) copy.put(key, map.graftObject(value));
        }
      }
      copy.put('P', page);
    }
    page.put('Annots', array);
  }

  // spec: {sources, main, graftOnly, pages, wm, pnum}
  function compose(docs, spec, progress = () => {}) {
    const pages = spec.pages;
    const n = pages.length;
    if (!n) throw mkErr('EMPTY', '저장할 페이지가 없습니다.');
    const fromBase = new Array(n).fill(false);
    const mainPageRefs = new Map();
    let dst = null;
    const mainEntry = spec.main != null && !spec.graftOnly ? docs.get(spec.main) : null;
    const origin = p => p.scanOrigin || p;
    if (mainEntry) {
      const seen = new Set(), order = [];
      pages.forEach((p, i) => {
        const base = origin(p);
        if (base.src === spec.main && !seen.has(base.idx)) { seen.add(base.idx); order.push(base.idx); fromBase[i] = true; }
      });
      if (order.length || mainEntry.doc.getTrailer().get('Encrypt').isDictionary()) {
        dst = mainEntry.doc;
        if (order.length !== n) for (const idx of order) mainPageRefs.set(idx, dst.findPage(idx).asIndirect());
        const same = order.length === dst.countPages() && order.every((v, i) => v === i);
        if (!same) dst.rearrangePages(order);
      }
    }
    const created = !dst;
    if (!dst) dst = new mupdf.PDFDocument();
    const tag = 'On' + Math.floor(Math.random() * 1e6).toString(36);
    let F = null;
    const getFont = () => F || (F = makeFont(dst, spec.font, specTexts(spec)));
    let ocrFont = null;
    const getOcrFont = () => ocrFont || (ocrFont = makeFont(dst, spec.ocrFont,
      pages.flatMap(p => p.ocr ? p.ocr.lines.flatMap(line => line.map(word => word.text)) : []), true));
    const styledFonts = textStyleFonts(dst, spec, tag);
    const maps = new Map();
    const stampImages = new Map();
    const grafted = [];
    const mapFor = srcDoc => {
      if (!maps.has(srcDoc)) maps.set(srcDoc, dst.newGraftMap());
      return maps.get(srcDoc);
    };
    let dup = null;
    for (let i = 0; i < n; i++) {
      const p = pages[i];
      if (fromBase[i]) continue;
      const ent = docs.get(p.src);
      if (!ent) throw mkErr('NOSRC', '원본 문서를 찾을 수 없습니다.');
      let srcDoc = ent.doc;
      if (srcDoc === dst) {
        if (!dup) dup = openAny(ent.s);
        srcDoc = dup;
      }
      const map = mapFor(srcDoc);
      map.graftPage(i >= dst.countPages() ? -1 : i, srcDoc, p.idx);
      grafted.push({ i, srcPage: srcDoc.findPage(p.idx), map });
      if ((i & 15) === 0) progress(0.05 + 0.25 * (i / n));
    }
    if (grafted.length) {
      progress(0.3);
      const pageRefs = new Map();
      const remember = (src, ref, index) => {
        if (!pageRefs.has(src)) pageRefs.set(src, new Map());
        const refs = pageRefs.get(src);
        if (!refs.has(ref)) refs.set(ref, dst.findPage(index));
      };
      for (let i = 0; i < n; i++) {
        if ((i & 15) === 0) progress(0.3);
        if (!fromBase[i]) continue;
        remember(spec.main, mainPageRefs.get(origin(pages[i]).idx), i);
      }
      for (const { i, srcPage } of grafted) {
        if ((i & 15) === 0) progress(0.3);
        const src = pages[i].src;
        remember(src, srcPage.asIndirect(), i);
        const base = pages[i].scanOrigin;
        if (base) {
          const original = docs.get(base.src)?.doc;
          // The original page tree may already have been rearranged when the base PDF is the destination.
          const ref = original === dst ? mainPageRefs.get(base.idx) : original?.findPage(base.idx).asIndirect();
          if (ref !== undefined) remember(base.src, ref, i);
        }
      }
      for (const { i, srcPage, map } of grafted) {
        if ((i & 15) === 0) progress(0.3);
        graftAnnotations(dst, dst.findPage(i), srcPage, map, ref => pageRefs.get(pages[i].src)?.get(ref));
      }
    }
    for (let i = 0; i < n; i++) {
      if ((i & 15) === 0) progress(0.3);
      const p = pages[i];
      if (!fromBase[i] || !p.scanOrigin) continue;
      const source = docs.get(p.src).doc;
      const from = source.findPage(p.idx), to = dst.findPage(i), map = mapFor(source);
      const box = map.graftObject(from.get('MediaBox'));
      for (const key of ['MediaBox', 'CropBox', 'ArtBox', 'BleedBox', 'TrimBox']) to.put(key, box);
      for (const key of ['Contents', 'Resources']) to.put(key, map.graftObject(from.get(key)));
      for (const key of ['Annots', 'Thumb', 'Group', 'PieceInfo', 'StructParents']) to.delete(key);
      to.put('Rotate', 0);
      to.put('UserUnit', 1);
    }
    progress(0.3);

    for (let i = 0; i < n; i++) {
      const p = pages[i];
      const marks = p.marks || [];
      if (!(p.rot || p.crop || marks.length || hasKeys(p.bdel) || p.ocr)) continue;
      const page = dst.loadPage(i);
      try {
        if (hasKeys(p.bdel)) {
          baseAnnots(page).forEach((a, k) => { if (p.bdel[k]) page.deleteAnnotation(a); });
        }
        const edits = marks.filter(mk => mk.type === 'textedit');
        writeTextEdits(dst, page, edits, p.ocr?.page, {}, styledFonts.get);
        // 인식 글자도 원본 글자와 함께 가릴 수 있도록 마스킹 전에 넣는다.
        if (p.ocr) writeOcr(dst, page, p.ocr, getOcrFont(), tag + 'O', edits, marks);
        // 마스킹을 먼저 적용해 새로 넣는 주석이 함께 지워지지 않게 한다.
        const maskMarks = marks.filter(mk => mk.type === 'mask' && mk.rects.length);
        const positioned = !maskMarks.length || positionRedactedText(dst, page);
        let masks = '';
        let hasMaskText = false;
        for (const mk of maskMarks) {
          const full = !positioned && mk.fullRects;
          const replacement = positioned && mk.shape === 'text' && mk.replacement?.length ? mk.replacement : null;
          const color = (replacement ? (mk.bg || [1, 1, 1]) : (mk.color || BLACK)).map(num).join(' ');
          const rawRects = full || mk.rects;
          const redactRects = positioned ? mk.rects : rawRects.map(r => {
            const pad = Math.min(2.5, Math.max(1.5, Math.min(r[2] - r[0], r[3] - r[1]) * 0.15));
            return [r[0] - pad, r[1] - pad, r[2] + pad, r[3] + pad];
          });
          for (const r of redactRects) {
            const a = page.createAnnotation('Redact');
            try { a.setRect(r); a.update(); } finally { a.destroy(); }
          }
          let rects = '';
          for (const r of positioned ? mk.rects : rawRects) {
            rects += mstr([r[0], r[1], r[2] - r[0], r[3] - r[1]]) + ' re\n';
          }
          if (rects) masks += color + ' rg\n' + rects + 'f\n';
          if (rects && replacement) {
            hasMaskText = true;
            masks += 'q\n' + rects + 'W n\n' + (mk.textColor || BLACK).map(num).join(' ') + ' rg\n';
            for (const { text, x, y, dx, dy, size, width } of replacement) {
              const run = glyphRun(getFont(), text, size, 0);
              if (!(run.w > 0)) continue;
              masks += 'BT /' + tag + 'M ' + num(size) + ' Tf ' + num(100 * width / run.w) + ' Tz ' +
                mstr([dx, dy, dy, -dx, x, y]) + ' Tm ' + run.hex + ' Tj ET\n';
            }
            masks += 'Q\n';
          }
        }
        if (masks) {
          page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_PIXELS,
            mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_REMOVE);
          const inv = Matrix.invert(page.getTransform());
          appendContent(dst, page.getObject(), 'q ' + mstr(inv) + ' cm\n' + masks + 'Q\n', null,
            hasMaskText ? { [tag + 'M']: getFont().ref } : null, null, MASK_CONTENT);
        }
        writeStamps(dst, page, marks, stampImages);
        writePageMarks(dst, page, marks, getFont, spec.textAsc || TEXT_ASC, styledFonts.get);
        if (p.crop) page.setPageBox('CropBox', p.crop);
        if (p.rot) {
          const obj = page.getObject();
          const cur = obj.getInheritable('Rotate');
          const r = cur && cur.isNumber() ? cur.asNumber() : 0;
          obj.put('Rotate', (((r + p.rot) % 360) + 360) % 360);
        }
      } finally {
        page.destroy();
      }
      if ((i & 7) === 0) progress(0.3 + 0.3 * (i / n));
    }
    styledFonts.destroy();
    progress(0.6);

    // 워터마크·쪽 번호·머리글/바닥글: 본문 뒤에 실제 글자로 덧쓴다.
    const wms = spec.wm || [];
    const hf = spec.hf && spec.hf.items ? spec.hf.items.filter(it => it.text && it.text.trim()) : [];
    if (wms.length || spec.pnum || hf.length) {
      const F = getFont();
      const gs = new Map();
      const gstate = op => {
        const key = Math.round(op * 100);
        if (!gs.has(key)) {
          const d = dst.newDictionary();
          d.put('Type', dst.newName('ExtGState'));
          d.put('ca', dst.newReal(key / 100));
          d.put('CA', dst.newReal(key / 100));
          gs.set(key, { name: tag + 'G' + key, ref: dst.addObject(d) });
        }
        return gs.get(key);
      };
      const line = (text, size, color, tm) => {
        const run = glyphRun(F, text, size, 0);
        return 'BT /' + tag + 'F ' + num(size) + ' Tf ' + color.map(num).join(' ') + ' rg ' + mstr(tm) + ' Tm ' + run.hex + ' Tj ET\n';
      };
      for (let i = 0; i < n; i++) {
        const p = pages[i];
        const mine = wms.filter(w => w.pages === 'all' || w.pages.includes(p.id));
        const pn = spec.pnum ? (p.pn !== undefined ? p.pn : pnumFor(spec.pnum, i, n)) : null;
        if (!mine.length && !pn && !hf.length) continue;
        const page = dst.loadPage(i);
        try {
          const b = page.getBounds();
          const W = b[2] - b[0], H = b[3] - b[1];
          const inv = Matrix.invert(page.getTransform());
          let ops = '';
          const gso = {};
          for (const w of mine) {
            const tw = glyphRun(F, w.text, w.size, 0).w;
            const c = hexToRgb(w.color || '#000000');
            const g = gstate(w.opacity == null ? 1 : w.opacity);
            gso[g.name] = g.ref;
            for (const [cx, cy] of wmPositions(W, H, w)) {
              let m = [1, 0, 0, -1, -tw / 2, w.size * 0.35];
              m = Matrix.concat(m, Matrix.rotate(-(w.angle || 0)));
              m = Matrix.concat(m, Matrix.translate(b[0] + cx, b[1] + cy));
              m = Matrix.concat(m, inv);
              ops += 'q /' + g.name + ' gs ' + line(w.text, w.size, c, m) + 'Q\n';
            }
          }
          const edge = (sp, text) => {
            const tw = glyphRun(F, text, sp.size, 0).w;
            const an = pnumAnchor(W, H, sp);
            const tm = Matrix.concat([1, 0, 0, -1, b[0] + an.x - tw * an.align, b[1] + an.y], inv);
            ops += 'q ' + line(text, sp.size, hexToRgb(sp.color || '#000000'), tm) + 'Q\n';
          };
          if (pn) edge(spec.pnum, pnumText(spec.pnum, pn.n, pn.total));
          for (const it of hf) edge({ pos: it.pos, size: spec.hf.size || 10, margin: spec.hf.margin || 28, color: spec.hf.color }, it.text.trim());
          const fo = {};
          fo[tag + 'F'] = F.ref;
          appendContent(dst, page.getObject(), ops, null, fo, hasKeys(gso) ? gso : null);
        } finally {
          page.destroy();
        }
        if ((i & 15) === 0) progress(0.6 + 0.1 * (i / n));
      }
    }
    progress(0.7);
    // 같은 쪽을 복제하면 그 쪽의 글꼴·이미지가 한 벌 더 들어가므로, 저장할 때 같은 내용의 스트림을 하나로 합친다.
    if (dup) { spec.dedupe = true; try { dup.destroy(); } catch (e) { /* 무시 */ } }
    return { doc: dst, created };
  }

  // ───────────────────────── 주석 쓰기 ─────────────────────────
  // 저장 파일에 넣는 글꼴. 쓰인 글자만 남긴 뒤 대상 문서로 옮겨, 원본 문서의 다른 글꼴은 건드리지 않는다.
  function specTexts(spec) {
    const out = [];
    for (const p of spec.pages || []) for (const mk of p.marks || []) {
      if (mk.type === 'text' && !mk.font) out.push(mk.text || '', ...(mk.lines || []));
      if (mk.type === 'mask' && mk.shape === 'text') for (const run of mk.replacement || []) out.push(run.text);
    }
    for (const w of spec.wm || []) out.push(w.text || '');
    for (const it of (spec.hf && spec.hf.items) || []) out.push(it.text || '');
    if (spec.pnum) out.push('0123456789 /-–PageofN쪽전체중');
    return out;
  }

  function makeFont(dst, bytes, texts, ocr = false, face = null) {
    if (!bytes) throw mkErr('NOFONT', '글꼴 데이터를 찾을 수 없습니다.');
    const font = new mupdf.Font(face?.name || (ocr ? 'OCR' : 'Pretendard'), bytes, face?.index || 0);
    const tmp = new mupdf.PDFDocument();
    const ref = tmp.addFont(font);
    const originalName = face && ref.get('BaseFont').asName();
    const seen = new Map([[0, 0]]);
    let hex = '';
    for (const s of texts) {
      for (const ch of s.replace(/\t/g, '    ')) {
        const cp = ch.codePointAt(0);
        const g = font.encodeCharacter(cp);
        if (face && !g) {
          tmp.destroy();
          font.destroy();
          throw mkErr('NOGLYPH', `「${face.name}」 글꼴에 「${ch}」 글자가 없습니다.`);
        }
        if (!seen.has(g)) { seen.set(g, cp); hex += g.toString(16).padStart(4, '0'); }
      }
    }
    const res = tmp.newDictionary(), fd = tmp.newDictionary();
    fd.put('F0', ref);
    res.put('Font', fd);
    tmp.insertPage(-1, tmp.addPage([0, 0, 200, 200], 0, res, 'BT /F0 10 Tf <' + (hex || '0000') + '> Tj ET'));
    try {
      tmp.subsetFonts();
      if (face && ref.get('BaseFont').asName() === originalName) throw new Error('subsetFonts');
    } catch (e) {
      if (ocr || face) {
        tmp.destroy();
        font.destroy();
        throw ocr ? mkErr('OCRFONT', '글자 인식 결과에 쓴 글꼴을 부분 담기할 수 없습니다.')
          : mkErr('TEXTEDITFONT', `「${face.name}」 글꼴을 부분 담기할 수 없습니다.`);
      }
      /* 기존 주석과 워터마크는 줄이지 못하면 전체 글꼴을 넣는다. */
    }
    // 한 글리프를 여러 문자가 같이 쓰면(공백과 줄 바꿈 없는 공백 등) 글자 추출 결과가 달라질 수 있다.
    // 실제로 쓴 문자로 읽히도록 ToUnicode 대응표 끝에 덧붙인다.
    try {
      const tu = ref.get('ToUnicode');
      if (tu.isStream()) {
        const u16 = cp => {
          if (cp < 0x10000) return cp.toString(16).padStart(4, '0');
          const v = cp - 0x10000;
          return (0xd800 + (v >> 10)).toString(16) + (0xdc00 + (v & 0x3ff)).toString(16);
        };
        const pairs = [...seen].filter(([g]) => g > 0).map(([g, cp]) => '<' + g.toString(16).padStart(4, '0') + '> <' + u16(cp) + '>');
        let add = '';
        for (let i = 0; i < pairs.length; i += 100) {
          const part = pairs.slice(i, i + 100);
          add += part.length + ' beginbfchar\n' + part.join('\n') + '\nendbfchar\n';
        }
        const cmap = tu.readStream().asString();
        const at = cmap.lastIndexOf('endcmap');
        if (at > 0 && add) tu.writeStream(cmap.slice(0, at) + add + cmap.slice(at));
      }
    } catch (e) { /* 대응표를 고치지 못해도 모양은 같다 */ }
    const out = dst.graftObject(ref);
    const desc = ocr || face ? ref.get('DescendantFonts', 0, 'FontDescriptor') : null;
    const asc = desc ? desc.get('Ascent').asNumber() / 1000 : 0;
    const dsc = desc ? desc.get('Descent').asNumber() / 1000 : 0;
    tmp.destroy();
    return { font, ref: out, asc: asc > dsc ? asc : 0.8, desc: asc > dsc ? dsc : -0.2 };
  }

  function glyphRun(F, text, size, sp) {
    let hex = '', w = 0, n = 0;
    for (const ch of String(text).replace(/\t/g, '    ')) {
      const g = F.font.encodeCharacter(ch.codePointAt(0));
      hex += g.toString(16).padStart(4, '0');
      w += F.font.advanceGlyph(g, 0) * size;
      n++;
    }
    return { hex: '<' + hex + '>', w: w + (sp || 0) * Math.max(0, n - 1) };
  }

  function pdfDateNow() {
    const d = new Date(), p = v => String(v).padStart(2, '0');
    return 'D:' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function setPopup(a, mk) {
    if (!mk.text && !mk.pop) return;
    const [x, y] = mk.pop || defaultNotePopup(mk);
    try { a.setPopup([x, y, x + 200, y + 120]); a.setIsOpen(!!mk.open); } catch (e) { /* 팝업 없이도 내용은 남는다 */ }
  }

  function writePageMarks(doc, page, marks, getFont, asc, getStyledFont) {
    const texts = [];
    for (const mk of marks) {
      if (mk.type === 'mask' || mk.type === 'stamp' || mk.type === 'textedit') continue;
      if (mk.type === 'text') texts.push(mk);
      else writeAnnot(doc, page, mk);
    }
    // 텍스트 상자는 모양 스트림을 직접 만든다(다른 주석을 모두 쓴 뒤에 붙인다).
    for (const mk of texts) {
      if (mk.font && mk.text.trim()) {
        const F = getStyledFont(mk.font.postscriptName);
        addFreeText(doc, page, mk, F, (TEXT_LH + F.asc + F.desc) / 2);
      } else addFreeText(doc, page, mk, getFont(), asc);
    }
  }

  function setInkMultiply(doc, a) {
    const obj = a.getObject();
    const ap = obj.get('AP', 'N');
    const bm = doc.newName('Multiply');
    const gs = doc.newDictionary();
    gs.put('Type', doc.newName('ExtGState'));
    gs.put('BM', bm);
    let res = ap.get('Resources');
    if (!res.isDictionary()) { res = doc.newDictionary(); ap.put('Resources', res); }
    let ext = res.get('ExtGState');
    if (!ext.isDictionary()) { ext = doc.newDictionary(); res.put('ExtGState', ext); }
    ext.put('OnMultiply', gs);
    const old = ap.readStream();
    const ops = new mupdf.Buffer('/OnMultiply gs\n');
    try {
      ops.writeBuffer(old);
      ap.writeStream(ops);
      obj.put('BM', bm);
    } finally {
      old.destroy();
      ops.destroy();
    }
  }

  // MuPDF가 모양을 만들어 주는 주석들
  function writeAnnot(doc, page, mk) {
    const t = mk.type;
    if (t === 'hl' || t === 'ul' || t === 'st') {
      const a = page.createAnnotation(t === 'hl' ? 'Highlight' : t === 'ul' ? 'Underline' : 'StrikeOut');
      a.setColor(mk.color || (t === 'hl' ? [1, 0.92, 0.23] : [0.9, 0.1, 0.1]));
      a.setQuadPoints(mk.rects.map(rectQuad));
      if (mk.text) a.setContents(mk.text);
      setPopup(a, mk);
      a.update();
    } else if (t === 'ink') {
      const a = page.createAnnotation('Ink');
      a.setInkList(mk.strokes.map(s => {
        const pts = [];
        for (let i = 0; i + 1 < s.length; i += 2) pts.push([s[i], s[i + 1]]);
        if (pts.length === 1) pts.push([pts[0][0] + 0.01, pts[0][1]]);
        return pts;
      }));
      a.setColor(mk.color || BLACK);
      a.setBorderWidth(mk.width || 1);
      if (!mk.hl && mk.opacity != null && mk.opacity < 1) a.setOpacity(mk.opacity);
      if (mk.hl) {
        if (mk.text) a.setContents(mk.text);
        setPopup(a, mk);
      }
      a.update();
      if (mk.hl) setInkMultiply(doc, a);
    } else if (t === 'shape') {
      const line = mk.shape === 'line' || mk.shape === 'arrow';
      const a = page.createAnnotation(line ? 'Line' : mk.shape === 'oval' ? 'Circle' : 'Square');
      const fill = !line && mk.fill ? mk.fill : null;
      const color = line ? (mk.color || BLACK) : (mk.color === null && fill ? null : (mk.color || BLACK));
      const strokeOpacity = mk.strokeOpacity ?? mk.opacity ?? 1;
      const fillOpacity = line ? strokeOpacity : (mk.fillOpacity ?? mk.opacity ?? 1);
      if (line) {
        a.setLine(mk.a, mk.b);
        a.setLineEndingStyles('None', mk.shape === 'arrow' ? 'OpenArrow' : 'None');
      } else {
        a.setRect([Math.min(mk.a[0], mk.b[0]), Math.min(mk.a[1], mk.b[1]), Math.max(mk.a[0], mk.b[0]), Math.max(mk.a[1], mk.b[1])]);
        if (fill) a.setInteriorColor(fill);
      }
      const width = mk.width || 1;
      a.setColor(color || []);
      a.setBorderWidth(width);
      if (strokeOpacity < 1 || (!line && fill && fillOpacity < 1)) {
        a.setOpacity(strokeOpacity < 1 ? strokeOpacity : fillOpacity);
      }
      if (mk.dash) {
        const w = Math.max(1, width / 1.5);
        a.setBorderStyle('Dashed');
        a.setBorderDashPattern([3 * w, 2 * w]);
      }
      a.update();
      const obj = a.getObject();
      if (strokeOpacity < 1 || fillOpacity < 1) {
        obj.put('CA', doc.newReal(strokeOpacity));
        const gs = obj.get('AP', 'N', 'Resources', 'ExtGState', 'H');
        if (gs && gs.isDictionary()) {
          gs.put('CA', doc.newReal(strokeOpacity));
          gs.put('ca', doc.newReal(fillOpacity));
        }
      }
      if (!line && fillOpacity !== strokeOpacity) {
        obj.put('PalgongFillOpacity', doc.newReal(fillOpacity));
      }
    } else if (t === 'note') {
      const a = page.createAnnotation('Text');
      a.setRect([mk.x, mk.y, mk.x + NOTE_SIZE, mk.y + NOTE_SIZE]);
      a.setIcon('Note');
      a.setColor(mk.color || [1, 0.82, 0.3]);
      a.setContents(mk.text || '');
      setPopup(a, mk);
      a.update();
    }
  }

  // 텍스트 상자 = FreeText 주석. 한글이 어느 뷰어에서나 같게 보이도록 모양 스트림(AP)을 직접 쓴다.
  function addFreeText(doc, page, mk, F, asc) {
    const lines = (mk.lines && mk.lines.length ? mk.lines : String(mk.text || '').split('\n'));
    const m = Object.assign({}, mk, { lines });
    const [W, H] = textBoxSize(m);
    const c = mk.color || BLACK;
    const sp = mk.sp || 0;
    const color = mstr(c);
    let ops = 'q BT /F0 ' + num(mk.size) + ' Tf ' + color + ' rg ' + num(sp) + ' Tc\n';
    if (mk.bold && !F.bold) ops += color + ' RG ' + num(mk.size / 40) + ' w 2 Tr\n';
    const shear = mk.italic && !F.italic ? '0.2' : '0';
    lines.forEach((ln, i) => {
      const y = H - TEXT_PAD - (i * TEXT_LH + asc) * mk.size;
      ops += '1 0 ' + shear + ' 1 ' + num(TEXT_PAD) + ' ' + num(y) + ' Tm ' + glyphRun(F, ln, mk.size, sp).hex + ' Tj\n';
    });
    ops += 'ET Q';
    const inv = Matrix.invert(page.getTransform());
    const [ux, uy, vx, vy] = dirVec(mk.dir);
    let mat = Matrix.concat([1, 0, 0, -1, 0, H], [ux, uy, vx, vy, mk.x, mk.y]);
    mat = Matrix.concat(mat, inv);
    const rect = Rect.transform(textBoxRect(m), inv);
    const arr = vals => { const a = doc.newArray(); for (const v of vals) a.push(doc.newReal(Math.round(v * 1000) / 1000)); return a; };
    const res = doc.newDictionary(), fd = doc.newDictionary();
    fd.put('F0', F.ref);
    res.put('Font', fd);
    const ap = doc.newDictionary();
    ap.put('Type', doc.newName('XObject'));
    ap.put('Subtype', doc.newName('Form'));
    ap.put('BBox', arr([0, 0, W, H]));
    ap.put('Matrix', arr(mat));
    ap.put('Resources', res);
    const stream = doc.addStream(ops, ap);
    const pobj = page.getObject();
    const a = doc.newDictionary();
    a.put('Type', doc.newName('Annot'));
    a.put('Subtype', doc.newName('FreeText'));
    a.put('Rect', arr([Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])]));
    a.put('Contents', doc.newString(String(mk.text || '')));
    a.put('DA', doc.newString('/Helv ' + num(mk.size) + ' Tf ' + c.map(num).join(' ') + ' rg'));
    let style = 'font: ' + num(mk.size) + 'pt Pretendard; color: ' + rgbToHex(c) + '; letter-spacing: ' + num(sp) + 'pt';
    if (mk.font) style += '; font-family: ' + JSON.stringify(mk.font.family);
    if (mk.bold) style += '; font-weight: bold';
    if (mk.italic) style += '; font-style: italic';
    a.put('DS', doc.newString(style));
    a.put('F', doc.newInteger(4));
    a.put('M', doc.newString(pdfDateNow()));
    a.put('P', pobj);
    const rot = dirToPdf(page, mk.dir);
    if (rot) a.put('Rotate', doc.newInteger(rot));
    const bs = doc.newDictionary();
    bs.put('W', doc.newInteger(0));
    a.put('BS', bs);
    const apd = doc.newDictionary();
    apd.put('N', stream);
    a.put('AP', apd);
    const ref = doc.addObject(a);
    let annots = pobj.get('Annots');
    if (annots.isNull() || !annots.isArray()) { annots = doc.newArray(); pobj.put('Annots', annots); }
    annots.push(ref);
  }

  function collectImages(doc, pageObj, visit) {
    const seen = new Set();
    const walk = (res, depth) => {
      if (!res || res.isNull() || !res.isDictionary()) return;
      const xo = res.get('XObject');
      if (xo.isNull() || !xo.isDictionary()) return;
      xo.forEach(v => {
        try {
          if (!v.isIndirect()) return;
          const id = v.asIndirect();
          if (seen.has(id)) return;
          seen.add(id);
          const sub = v.get('Subtype');
          const name = sub.isName() ? sub.asName() : '';
          if (name === 'Image') visit(id, v);
          else if (name === 'Form' && depth < 4) walk(v.get('Resources'), depth + 1);
        } catch (e) { /* 손상된 개체는 건너뛴다 */ }
      });
    };
    walk(pageObj.getInheritable('Resources'), 0);
  }

  function filterNames(obj) {
    const f = obj.get('Filter');
    if (f.isNull()) return [];
    if (f.isName()) return [f.asName()];
    const out = [];
    if (f.isArray()) f.forEach(v => { if (v.isName()) out.push(v.asName()); });
    return out;
  }

  function rewriteImages(doc, level, progress = () => {}) {
    const need = new Map();
    const n = doc.countPages();
    for (let i = 0; i < n; i++) {
      let pobj;
      try { pobj = doc.findPage(i); } catch (e) { continue; }
      const mb = boxOf(pobj, 'MediaBox') || [0, 0, 612, 792];
      const inch = Math.max(mb[2] - mb[0], mb[3] - mb[1]) / 72;
      collectImages(doc, pobj, id => { need.set(id, Math.max(need.get(id) || 0, inch)); });
    }
    let k = 0, saved = 0, reduced = false;
    for (const [id, inch] of need) {
      k++;
      if ((k & 3) === 0) progress(k / need.size);
      let image = null, pix = null, dev = null;
      try {
        const obj = doc.newIndirect(id);
        if (!obj.isStream()) continue;
        const W = obj.get('Width').asNumber(), H = obj.get('Height').asNumber();
        if (!(W > 0 && H > 0) || W * H < 96 * 96) continue;
        const im = obj.get('ImageMask');
        if (im.isBoolean() && im.asBoolean()) continue;
        const bpc = obj.get('BitsPerComponent');
        if (bpc.isNumber() && bpc.asNumber() === 1) continue;
        if (!obj.get('Mask').isNull()) continue;
        const filters = filterNames(obj);
        if (filters.some(f => f === 'JPXDecode' || f === 'JBIG2Decode' || f === 'CCITTFaxDecode')) continue;
        image = doc.loadImage(obj);
        const cs = image.getColorSpace();
        if (!cs) continue;
        const type = cs.getType();
        let target;
        if (type === 'Gray') target = GRAY;
        else if (type === 'RGB' || type === 'Indexed' || type === 'BGR') target = RGB;
        else if (type === 'CMYK' && level === COMPRESS_LEVELS.strong) target = RGB;
        else continue;
        const maxPx = Math.max(64, Math.ceil(inch * level.dpi));
        const desired = Math.min(1, maxPx / Math.max(W, H));
        const limited = Math.sqrt(MAX_PIXELS / W / H);
        const s = Math.min(desired, limited < desired ? limited * 0.999 : desired);
        if (s < desired) reduced = true;
        const w2 = Math.max(1, Math.round(W * s)), h2 = Math.max(1, Math.round(H * s));
        if (obj.get('Length').asNumber() > MAX_RASTER_BYTES / 4) continue;
        const raw = obj.readRawStream();
        const rawLen = raw.getLength();
        raw.destroy();
        pix = new mupdf.Pixmap(target, [0, 0, w2, h2], false);
        pix.clear(255);
        dev = new mupdf.DrawDevice(Matrix.identity, pix);
        dev.fillImage(image, [w2, 0, 0, h2, 0, 0], 1);
        dev.close();
        const jpg = pix.asJPEG(level.quality, false);
        if (jpg.length < rawLen * 0.88) {
          obj.writeRawStream(jpg);
          obj.put('Filter', doc.newName('DCTDecode'));
          obj.delete('DecodeParms');
          obj.delete('Decode');
          obj.put('Width', w2);
          obj.put('Height', h2);
          obj.put('BitsPerComponent', 8);
          obj.put('ColorSpace', doc.newName(target === GRAY ? 'DeviceGray' : 'DeviceRGB'));
          saved += rawLen - jpg.length;
        }
      } catch (e) {
        /* 처리하지 못한 이미지는 원본을 유지한다 */
      } finally {
        try { if (dev) dev.destroy(); if (pix) pix.destroy(); if (image) image.destroy(); } catch (x) { /* 무시 */ }
      }
    }
    return { saved, reduced };
  }

  function saveOptions(spec) {
    const o = [];
    if (spec.compress) o.push('garbage=4', 'compress=yes', 'compress-fonts=yes', 'compress-images=yes', 'objstms=yes');
    else o.push(spec.dedupe ? 'garbage=4' : 'garbage=3', 'compress=yes', 'compress-fonts=yes', 'objstms=yes');
    const sec = spec.security;
    if (sec && sec.mode === 'set') {
      // 권한 비트: 인쇄 4·2048, 편집 8·32·256·1024, 복사 16
      let perm = -1;
      if (sec.perms) {
        if (!sec.perms.print) perm &= ~(4 | 2048);
        if (!sec.perms.edit) perm &= ~(8 | 32 | 256 | 1024);
        if (!sec.perms.copy) perm &= ~16;
      }
      o.push('encrypt=aes-256');
      if (sec.user) o.push('user-password=' + sec.user);
      o.push('owner-password=' + (sec.owner || sec.user), 'permissions=' + perm);
    } else if (sec && sec.mode === 'remove') {
      o.push('encrypt=none');
    } else if (spec.created) {
      o.push('encrypt=none');
    } else {
      o.push('encrypt=keep');
    }
    return o.join(',');
  }

  function checkHidden(doc, remove, activity) {
    const fail = () => { throw mkErr('HIDDEN', '숨은 정보를 완전히 제거하지 못했습니다.'); };
    const del = (obj, key) => {
      if (!obj.isDictionary() || obj.get(key).isNull()) return;
      if (!remove) fail();
      obj.delete(key);
    };
    const trailer = doc.getTrailer(), root = trailer.get('Root');
    del(trailer, 'Info');
    del(root, 'OpenAction');
    const names = root.get('Names');
    del(names, 'EmbeddedFiles');
    del(names, 'JavaScript');
    for (let i = 0; i < doc.countPages(); i++) {
      if ((i & 15) === 0) activity();
      del(doc.findPage(i), 'Thumb');
    }

    const seen = new Set();
    const stack = [[root, '']];
    let scanned = 0;
    while (stack.length) {
      if ((scanned++ & 1023) === 0) activity();
      const [obj, context] = stack.pop();
      if (!obj.isDictionary() && !obj.isArray()) continue;
      if (obj.isIndirect()) {
        const id = obj.asIndirect() + ':' + context;
        if (seen.has(id)) continue;
        seen.add(id);
      }
      if (obj.isArray()) {
        if (context === 'annotation') {
          for (let i = obj.length - 1; i >= 0; i--) {
            if (obj.get(i).get('Subtype').asName() !== 'FileAttachment') continue;
            if (!remove) fail();
            obj.delete(i);
          }
        }
        obj.forEach(value => stack.push([value, context]));
        continue;
      }
      for (const key of ['AF', 'Metadata', 'PieceInfo', 'AA']) del(obj, key);
      const type = obj.get('Type').asName();
      if (context || type === 'Annot') del(obj, 'A');
      if (context === 'outline' || context === 'annotation' && obj.get('Subtype').asName() === 'Link') del(obj, 'Dest');
      obj.forEach((value, key) => {
        let next = '';
        if (key === 'Annots') next = 'annotation';
        else if (key === 'Outlines' || context === 'outline' && ['First', 'Last', 'Next', 'Prev', 'Parent'].includes(key)) next = 'outline';
        else if (key === 'Fields' || context === 'field' && ['Kids', 'Parent'].includes(key) || context === 'annotation' && key === 'Parent') next = 'field';
        else if (context === 'annotation' && ['IRT', 'Popup'].includes(key)) next = 'annotation';
        stack.push([value, next]);
      });
    }
  }

  function finishSave(doc, spec, created, progress, incremental = false) {
    const keepEncryption = !created && !['set', 'remove'].includes(spec.security?.mode)
      && doc.getTrailer().get('Encrypt').isDictionary();
    const password = spec.security?.mode === 'set' ? spec.security.user || ''
      : keepEncryption ? spec.sources?.find(s => s.id === spec.main)?.password || '' : '';
    let reduced = false;
    if (spec.compress) {
      const level = COMPRESS_LEVELS[spec.compress] || COMPRESS_LEVELS.basic;
      ({ reduced } = rewriteImages(doc, level, v => progress(0.7 + 0.2 * v)));
    }
    progress(0.9);
    const clean = spec.clean || {};
    const checking = () => progress(0.9);
    if (clean.strip) checkHidden(doc, true, checking);
    if (clean.flatten) { try { doc.bake(true, false); } catch (e) { throw mkErr('BAKE', '주석을 본문에 합치지 못했습니다.'); } }
    if (clean.strip && clean.flatten) checkHidden(doc, true, checking);
    if (spec.meta && !clean.strip) {
      const map = { title: 'info:Title', author: 'info:Author', subject: 'info:Subject', keywords: 'info:Keywords' };
      for (const k in map) if (k in spec.meta) { try { doc.setMetaData(map[k], String(spec.meta[k] || '')); } catch (e) { /* 무시 */ } }
    }
    if (!clean.strip) { try { doc.setMetaData('info:Producer', 'PalgongPDF'); } catch (e) { /* 무시 */ } }
    const stateAttachment = spec.gwannaeAttachment ? [GWANNAE_ATTACHMENT, spec.gwannaeAttachment]
      : spec.gwanoeAttachment ? [GWANOE_ATTACHMENT, spec.gwanoeAttachment] : null;
    if (stateAttachment && !clean.strip) {
      const now = new Date();
      const [name, state] = stateAttachment;
      const bytes = new TextEncoder().encode(JSON.stringify(state));
      if (name === GWANOE_ATTACHMENT && bytes.length > 32_000_000) {
        throw mkErr('STATE_SIZE', '증빙이 많아 다시 고칠 수 있게 저장할 수 없습니다.');
      }
      doc.insertEmbeddedFile(name, doc.addEmbeddedFile(name, 'application/json', bytes, now, now));
    }
    let buf;
    try { buf = doc.saveToBuffer(incremental ? 'incremental' : saveOptions(Object.assign({}, spec, { created }))); }
    catch (e) {
      if (keepEncryption) throw mkErr('KEEP_ENCRYPTION', '원본 PDF의 암호를 유지하지 못했습니다.');
      throw e;
    }
    const out = buf.asUint8Array().slice();
    buf.destroy();
    if (clean.strip || keepEncryption) {
      let output;
      try {
        output = openPdf(out, password);
        if (keepEncryption && !output.getTrailer().get('Encrypt').isDictionary()) {
          throw mkErr('KEEP_ENCRYPTION', '원본 PDF의 암호를 유지하지 못했습니다.');
        }
        if (clean.strip) checkHidden(output, false, checking);
      } catch (e) {
        if (keepEncryption && !output) throw mkErr('KEEP_ENCRYPTION', '원본 PDF의 암호를 유지하지 못했습니다.');
        throw e;
      } finally { output?.destroy(); }
    }
    return { bytes: out, reduced };
  }

  // ───────── 관내출장 서류: 지급명세서 그리기 + 출장내역서 쪽 붙이기 ─────────
  // spec: { sheet, font, boldFont, attachLayout, evidenceSources, evidencePlan, attachments }
  function jobStatement(spec, progress = () => {}) {
    const doc = new mupdf.PDFDocument();
    let regular, bold;
    try {
      const texts = statementTexts(spec.sheet);
      regular = makeFont(doc, spec.font, texts, true);
      if (spec.boldFont?.length) bold = makeFont(doc, spec.boldFont, texts, true);
      const measure = (t, size, strong) => glyphRun(strong && bold ? bold : regular, t, size, 0).w;
      const lay = layoutStatement(spec.sheet, measure);
      progress(0.2);
      drawTripPage(doc, lay, regular, bold);
      progress(0.5);
      let evidence = [];
      if (spec.evidencePlan?.length) {
        evidence = appendPlannedEvidence(doc, spec.evidenceSources || [], spec.evidencePlan, spec.attachLayout || 'landscape');
      } else {
        for (const attachment of spec.attachments || []) {
          evidence.push(...appendTripEvidence(doc, attachment));
        }
      }
      progress(0.8);
      return { bytes: finishSave(doc, { garbage: true }, false, progress).bytes, pages: doc.countPages(),
        layout: { fields: lay.fields, rows: lay.rows, evidence } };
    } finally {
      regular?.font.destroy();
      bold?.font.destroy();
      try { doc.destroy(); } catch (e) { /* 무시 */ }
    }
  }

  function drawTripPage(doc, lay, regular, bold, images) {
    let ops = '';
    const Y = y => lay.h - y;
    const res = doc.newDictionary(), fd = doc.newDictionary();
    fd.put('GwF', regular.ref);
    if (bold) fd.put('GwB', bold.ref);
    res.put('Font', fd);
    const xobjects = images && doc.newDictionary();
    let imageCount = 0;
    for (const o of lay.ops) {
        if (o.t === 'rect') {
          if (o.fill) ops += `${o.fill.map(num).join(' ')} rg ${num(o.x)} ${num(Y(o.y + o.h))} ${num(o.w)} ${num(o.h)} re f\n`;
          if (o.lw) ops += `${o.stroke.map(num).join(' ')} RG ${num(o.lw)} w ${num(o.x)} ${num(Y(o.y + o.h))} ${num(o.w)} ${num(o.h)} re S\n`;
        } else if (o.t === 'line') {
          ops += `${o.stroke.map(num).join(' ')} RG ${num(o.lw)} w ${num(o.x)} ${num(Y(o.y))} m ${num(o.x2)} ${num(Y(o.y2))} l S\n`;
        } else if (o.t === 'text') {
          const font = (o.bold && bold) || regular;
          const run = glyphRun(font, o.text, o.size, o.spacing);
          const x = o.align === 'center' ? o.x - run.w / 2 : o.align === 'right' ? o.x - run.w : o.x;
          const rgb = o.color.map(num).join(' ');
          const stroke = o.bold && !bold ? `${rgb} RG ${num(o.size * 0.025)} w 2 Tr` : '0 Tr';
          ops += `BT /${o.bold && bold ? 'GwB' : 'GwF'} ${num(o.size)} Tf ${rgb} rg ${stroke} ${num(o.spacing)} Tc 1 0 0 1 ${num(x)} ${num(Y(o.y))} Tm ${run.hex} Tj ET\n`;
        } else if (o.t === 'image') {
          const name = 'GwIm' + imageCount++;
          xobjects.put(name, images.get(o.id));
          ops += `q ${num(o.w)} 0 0 ${num(o.h)} ${num(o.x)} ${num(Y(o.y + o.h))} cm /${name} Do Q\n`;
        }
    }
    if (imageCount) res.put('XObject', xobjects);
    doc.insertPage(-1, doc.addPage([0, 0, lay.w, lay.h], 0, res, ops));
  }

  function jobTravel(spec, progress = () => {}) {
    const doc = new mupdf.PDFDocument();
    let regular, bold, source, graft;
    try {
      const sample = layoutTravel(spec.sheet, (text, size) => text.length * size);
      const texts = [...sample.statements, ...sample.receipts].flatMap(page => page.ops.filter(op => op.t === 'text').map(op => op.text));
      regular = makeFont(doc, spec.font, texts, true);
      if (spec.boldFont?.length) bold = makeFont(doc, spec.boldFont, texts, true);
      const measure = (text, size, strong) => glyphRun(strong && bold ? bold : regular, text, size, 0).w;
      const layout = layoutTravel(spec.sheet, measure);
      const pages = [];
      const images = new Map();
      for (const card of spec.sheet.trip.cards) {
        if (!card.image) continue;
        const bytes = Uint8Array.from(atob(card.image.slice(card.image.indexOf(',') + 1)), c => c.charCodeAt(0));
        const image = new mupdf.Image(bytes);
        try { images.set(card.id, doc.addImage(image)); }
        finally { image.destroy(); }
      }
      const draw = page => {
        drawTripPage(doc, page, regular, bold, images);
        pages.push({ key: page.key, rows: page.rows, fields: page.fields });
      };
      layout.statements.forEach(draw);
      progress(0.3);
      if (spec.source) {
        source = openPdf(spec.source.bytes, spec.source.password);
        graft = doc.newGraftMap();
        for (const index of spec.sheet.trip.pageIndexes) {
          graft.graftPage(-1, source, index);
          pages.push({ key: 'source:' + index });
        }
      }
      layout.receipts.forEach(draw);
      progress(0.8);
      return { bytes: finishSave(doc, { garbage: true }, false, progress).bytes, pages };
    } finally {
      graft?.destroy();
      source?.destroy();
      regular?.font.destroy();
      bold?.font.destroy();
      try { doc.destroy(); } catch (e) { /* 무시 */ }
    }
  }

  // ───────── 직원명패 PDF 생성 ─────────
  // spec: { people: [{ name, job, hasPhoto, precropped, photoBytes, srcW, srcH, zoom, panX, panY }], size: { w, h }, boldFont, font }
  function jobNameplate(spec, progress = () => {}) {
    const doc = new mupdf.PDFDocument();
    let bold, regular;
    try {
      const MM_TO_PT = 72 / 25.4;
      const PAGE_W = 595.276;
      const PAGE_H = 841.89;
      const people = Array.isArray(spec.people) ? spec.people : [];
      const texts = ['이 부분은', '반으로', '접어 주세요'];
      for (const p of people) {
        if (p?.name) texts.push(String(p.name).replace(/\s+/g, ''));
        if (p?.job) texts.push(String(p.job).trim());
      }
      if (spec.boldFont?.length) bold = makeFont(doc, spec.boldFont, texts, true);
      else if (spec.font?.length) regular = makeFont(doc, spec.font, texts, true);
      const activeFont = bold || regular;
      if (!activeFont) throw mkErr('NOFONT', '글꼴 데이터를 찾을 수 없습니다.');

      const measure = (t, sizeMm) => glyphRun(activeFont, t, sizeMm * MM_TO_PT, 0).w / MM_TO_PT;
      const sheets = layoutSheets(people, spec.size, measure);
      progress(0.2);

      const imageRefs = people.map((p, i) => {
        if (!p?.hasPhoto || !p.photoBytes?.length) return null;
        const img = new mupdf.Image(p.photoBytes);
        try {
          return { name: 'NpIm' + i, ref: doc.addImage(img) };
        } finally {
          img.destroy();
        }
      });

      const parseColor = hex => {
        const s = String(hex || '#000000').replace(/^#/, '');
        if (s.length === 3) return hexToRgb('#' + s[0] + s[0] + s[1] + s[1] + s[2] + s[2]);
        return hexToRgb('#' + s);
      };
      const mm = v => v * MM_TO_PT;

      for (let si = 0; si < sheets.length; si++) {
        const sheet = sheets[si];
        let ops = `q 1 0 0 1 0 ${num(PAGE_H)} cm\n`;
        const usedImgs = new Map();

        const emitOps = list => {
          for (const op of list) {
            if (op.t === 'group') {
              const tf = op.rotate === 180
                ? `-1 0 0 -1 ${num(mm(op.tx))} ${num(-mm(op.ty))}`
                : `1 0 0 1 ${num(mm(op.tx))} ${num(-mm(op.ty))}`;
              ops += `q ${tf} cm\n`;
              emitOps(op.ops);
              ops += 'Q\n';
            } else if (op.t === 'poly') {
              if (!op.points?.length) continue;
              const rgb = parseColor(op.fill).map(num).join(' ');
              const [x0, y0] = op.points[0];
              ops += `${rgb} rg ${num(mm(x0))} ${num(-mm(y0))} m `;
              for (let i = 1; i < op.points.length; i++) {
                ops += `${num(mm(op.points[i][0]))} ${num(-mm(op.points[i][1]))} l `;
              }
              ops += 'h f\n';
            } else if (op.t === 'path') {
              let cx = 0, cy = 0, pStr = '';
              for (const seg of op.d) {
                if (seg.op === 'M') {
                  cx = seg.x; cy = seg.y;
                  pStr += `${num(mm(cx))} ${num(-mm(cy))} m `;
                } else if (seg.op === 'L') {
                  cx = seg.x; cy = seg.y;
                  pStr += `${num(mm(cx))} ${num(-mm(cy))} l `;
                } else if (seg.op === 'Q') {
                  const c1x = cx + (2 / 3) * (seg.cx - cx);
                  const c1y = cy + (2 / 3) * (seg.cy - cy);
                  const c2x = seg.x + (2 / 3) * (seg.cx - seg.x);
                  const c2y = seg.y + (2 / 3) * (seg.cy - seg.y);
                  cx = seg.x; cy = seg.y;
                  pStr += `${num(mm(c1x))} ${num(-mm(c1y))} ${num(mm(c2x))} ${num(-mm(c2y))} ${num(mm(cx))} ${num(-mm(cy))} c `;
                } else if (seg.op === 'Z') {
                  pStr += 'h ';
                }
              }
              if (op.fill) ops += `${parseColor(op.fill).map(num).join(' ')} rg `;
              if (op.stroke) ops += `${parseColor(op.stroke).map(num).join(' ')} RG ${num(mm(op.lw ?? 0.25))} w 1 J 1 j `;
              ops += pStr + (op.fill && op.stroke ? 'B\n' : op.fill ? 'f\n' : 'S\n');
            } else if (op.t === 'line') {
              const rgb = parseColor(op.stroke).map(num).join(' ');
              ops += `${rgb} RG ${num(mm(op.lw ?? 0.3))} w 0 J ${num(mm(op.x))} ${num(-mm(op.y))} m ${num(mm(op.x2))} ${num(-mm(op.y2))} l S\n`;
            } else if (op.t === 'rect') {
              if (op.fill) {
                ops += `${parseColor(op.fill).map(num).join(' ')} rg ${num(mm(op.x))} ${num(-mm(op.y + op.h))} ${num(mm(op.w))} ${num(mm(op.h))} re f\n`;
              }
              if (op.lw) {
                ops += `${parseColor(op.stroke).map(num).join(' ')} RG ${num(mm(op.lw))} w ${num(mm(op.x))} ${num(-mm(op.y + op.h))} ${num(mm(op.w))} ${num(mm(op.h))} re S\n`;
              }
            } else if (op.t === 'text') {
              const ptSize = mm(op.size);
              const run = glyphRun(activeFont, op.text, ptSize, 0);
              const rgb = parseColor(op.color).map(num).join(' ');
              const stroke = op.bold !== false && !bold ? `${rgb} RG ${num(ptSize * 0.025)} w 2 Tr` : '0 Tr';
              if (op.rotate === 90) {
                ops += `BT /NpF ${num(ptSize)} Tf ${rgb} rg ${stroke} 0 -1 1 0 ${num(mm(op.x))} ${num(-mm(op.y))} Tm ${run.hex} Tj ET\n`;
              } else {
                const tx = op.align === 'center' ? mm(op.x) - run.w / 2 : op.align === 'right' ? mm(op.x) - run.w : mm(op.x);
                ops += `BT /NpF ${num(ptSize)} Tf ${rgb} rg ${stroke} 1 0 0 1 ${num(tx)} ${num(-mm(op.y))} Tm ${run.hex} Tj ET\n`;
              }
            } else if (op.t === 'image') {
              const entry = imageRefs[op.personIndex];
              if (!entry) continue;
              usedImgs.set(entry.name, entry.ref);
              const [cx, cy, cw, ch] = op.crop || [0, 0, 1, 1];
              if (cx === 0 && cy === 0 && cw === 1 && ch === 1) {
                ops += `q ${num(mm(op.w))} 0 0 ${num(mm(op.h))} ${num(mm(op.x))} ${num(-mm(op.y + op.h))} cm /${entry.name} Do Q\n`;
              } else {
                const iw = op.w / Math.max(1e-6, cw);
                const ih = op.h / Math.max(1e-6, ch);
                const ix = op.x - cx * iw;
                const iy = op.y - cy * ih;
                ops += `q ${num(mm(op.x))} ${num(-mm(op.y + op.h))} ${num(mm(op.w))} ${num(mm(op.h))} re W n ${num(mm(iw))} 0 0 ${num(mm(ih))} ${num(mm(ix))} ${num(-mm(iy + ih))} cm /${entry.name} Do Q\n`;
              }
            }
          }
        };

        emitOps(sheet.ops);
        ops += 'Q\n';

        const res = doc.newDictionary();
        const fd = doc.newDictionary();
        fd.put('NpF', activeFont.ref);
        res.put('Font', fd);
        if (usedImgs.size) {
          const xd = doc.newDictionary();
          for (const [name, ref] of usedImgs) xd.put(name, ref);
          res.put('XObject', xd);
        }
        doc.insertPage(-1, doc.addPage([0, 0, PAGE_W, PAGE_H], 0, res, ops));
        progress(0.2 + 0.6 * ((si + 1) / Math.max(1, sheets.length)));
      }

      return { bytes: finishSave(doc, { garbage: true }, false, progress).bytes, pages: doc.countPages() };
    } finally {
      bold?.font.destroy();
      regular?.font.destroy();
      try { doc.destroy(); } catch (e) { /* 무시 */ }
    }
  }

  // 쪽을 Form XObject로 옮긴다(벡터 그대로, 글자 선택 가능). 돌아간 쪽도 화면에 보이는 방향으로 맞춘다.
  function pageForm(dst, src, idx) {
    const page = src.loadPage(idx);
    try {
      const pobj = page.getObject();
      const mb = pobj.getInheritable('MediaBox');
      const box = [0, 1, 2, 3].map(i => mb.get(i).asNumber());
      const contents = pobj.get('Contents');
      const parts = [];
      const read = o => { try { const b = o.readStream(); parts.push(b.asUint8Array().slice(), new Uint8Array([10])); b.destroy?.(); } catch (e) { /* 빈 내용 */ } };
      if (contents.isArray()) for (let i = 0; i < contents.length; i++) read(contents.get(i)); else if (!contents.isNull()) read(contents);
      const size = parts.reduce((s, p) => s + p.length, 0), data = new Uint8Array(size);
      let at = 0;
      for (const p of parts) { data.set(p, at); at += p.length; }
      const dict = dst.newDictionary();
      dict.put('Type', dst.newName('XObject'));
      dict.put('Subtype', dst.newName('Form'));
      const bb = dst.newArray();
      for (const v of box) bb.push(dst.newReal(v));
      dict.put('BBox', bb);
      const res = pobj.getInheritable('Resources');
      if (res && !res.isNull()) dict.put('Resources', dst.graftObject(res));
      const form = dst.addStream(data, dict);
      const bounds = page.getBounds();
      return { form, T: page.getTransform(), w: bounds[2] - bounds[0], h: bounds[3] - bounds[1] };
    } finally { page.destroy?.(); }
  }

  function appendPlannedEvidence(doc, sourcesList, plan, attachLayout) {
    const opened = new Map();
    const openSource = fileIndex => {
      if (opened.has(fileIndex)) return opened.get(fileIndex);
      const srcInfo = sourcesList.find(s => s.fileIndex === fileIndex);
      if (!srcInfo) throw mkErr('NOSRC', '출장내역서 원본을 찾지 못했습니다.');
      const source = mupdf.Document.openDocument(srcInfo.bytes, 'application/pdf');
      if (source.needsPassword() && !source.authenticatePassword(srcInfo.password || '')) {
        source.destroy();
        throw mkErr('PASSWORD', '출장내역서 PDF의 암호가 맞지 않습니다.');
      }
      const entry = { source, pdf: source.asPDF(), graft: doc.newGraftMap() };
      opened.set(fileIndex, entry);
      return entry;
    };
    const out = [];
    try {
      const W = 595.28, Hh = 841.89, M = 24;
      const per = attachLayout === 'portrait2' ? 2 : 1;
      for (const item of plan) {
        if (attachLayout === 'landscape') {
          const slot = item.slots[0];
          const { pdf, graft } = openSource(slot.fileIndex);
          graft.graftPage(-1, pdf, slot.index);
          const page = doc.loadPage(doc.countPages() - 1);
          try {
            const bounds = page.getBounds();
            const w = bounds[2] - bounds[0], h = bounds[3] - bounds[1];
            if (slot.strikes?.length) {
              const transform = Matrix.invert(page.getTransform());
              let ops = 'q ' + mstr(transform) + ' cm\n1 0 0 RG 0.6 w\n';
              for (const { x0, y0, x1, y1 } of slot.strikes) {
                for (const ratio of [0.4, 0.6]) {
                  const y = num(y0 + (y1 - y0) * ratio);
                  ops += num(x0) + ' ' + y + ' m ' + num(x1) + ' ' + y + ' l S\n';
                }
              }
              appendContent(doc, page.getObject(), ops + 'Q\n', null, null, null, 'PalgongGwannaeStrike');
            }
            out.push({ slots: [{ key: slot.key, fileIndex: slot.fileIndex, index: slot.index, dx: 0, dy: 0, scale: 1, w, h, srcW: w, srcH: h }] });
          } finally { page.destroy(); }
          continue;
        }
        const res = doc.newDictionary(), xd = doc.newDictionary();
        let ops = '', strikeOps = '';
        const slotsOut = [];
        for (let j = 0; j < item.slots.length && j < per; j++) {
          const slot = item.slots[j];
          const { pdf } = openSource(slot.fileIndex);
          const f = pageForm(doc, pdf, slot.index);
          const name = 'Ev' + j;
          xd.put(name, f.form);
          const cellH = (Hh - 2 * M) / per, cellY = M + j * cellH;
          const s = Math.min((W - 2 * M) / f.w, (cellH - (per > 1 ? 8 : 0)) / f.h);
          const dw = f.w * s, dh = f.h * s;
          const dx = (W - dw) / 2, dyTop = cellY + (cellH - dh) / 2;
          const origM = Matrix.concat(f.T, [1, 0, 0, -1, 0, f.h]);
          const toDest = Matrix.concat(origM, [s, 0, 0, s, dx, Hh - dyTop - dh]);
          ops += `q ${mstr(toDest)} cm /${name} Do Q\n`;
          ops += `q 0.75 0.75 0.75 RG 0.5 w ${num(dx)} ${num(Hh - dyTop - dh)} ${num(dw)} ${num(dh)} re S Q\n`;
          if (slot.strikes?.length) {
            strikeOps += `q 1 0 0 RG ${num(0.6 * s)} w\n`;
            for (const { x0, y0, x1, y1 } of slot.strikes) {
              const px0 = dx + x0 * s, px1 = dx + x1 * s;
              for (const ratio of [0.4, 0.6]) {
                const py = Hh - (dyTop + (y0 + (y1 - y0) * ratio) * s);
                strikeOps += `${num(px0)} ${num(py)} m ${num(px1)} ${num(py)} l S\n`;
              }
            }
            strikeOps += 'Q\n';
          }
          slotsOut.push({ key: slot.key, fileIndex: slot.fileIndex, index: slot.index, dx, dy: dyTop, scale: s, w: dw, h: dh, srcW: f.w, srcH: f.h, m: origM });
        }
        res.put('XObject', xd);
        doc.insertPage(-1, doc.addPage([0, 0, W, Hh], 0, res, ops));
        if (strikeOps) {
          const page = doc.loadPage(doc.countPages() - 1);
          try { appendContent(doc, page.getObject(), strikeOps, null, null, null, 'PalgongGwannaeStrike'); }
          finally { page.destroy(); }
        }
        out.push({ slots: slotsOut });
      }
      return out;
    } finally {
      for (const { graft, source } of opened.values()) {
        try { graft.destroy(); } catch (e) { /* 무시 */ }
        try { source.destroy(); } catch (e) { /* 무시 */ }
      }
    }
  }

  function appendTripEvidence(doc, { bytes, password, pages }) {
    const source = mupdf.Document.openDocument(bytes, 'application/pdf');
    const out = [];
    try {
      if (source.needsPassword() && !source.authenticatePassword(password || '')) throw mkErr('PASSWORD', '출장내역서 PDF의 암호가 맞지 않습니다.');
      const pdf = source.asPDF();
      const graft = doc.newGraftMap();
      try {
        for (const { index, strikes } of pages) {
          graft.graftPage(-1, pdf, index);
          const page = doc.loadPage(doc.countPages() - 1);
          try {
            const bounds = page.getBounds();
            const w = bounds[2] - bounds[0], h = bounds[3] - bounds[1];
            if (strikes.length) {
              const transform = Matrix.invert(page.getTransform());
              let ops = 'q ' + mstr(transform) + ' cm\n1 0 0 RG 0.6 w\n';
              for (const { x0, y0, x1, y1 } of strikes) {
                for (const ratio of [0.4, 0.6]) {
                  const y = num(y0 + (y1 - y0) * ratio);
                  ops += num(x0) + ' ' + y + ' m ' + num(x1) + ' ' + y + ' l S\n';
                }
              }
              appendContent(doc, page.getObject(), ops + 'Q\n', null, null, null, 'PalgongGwannaeStrike');
            }
            out.push({ slots: [{ index, dx: 0, dy: 0, scale: 1, w, h, srcW: w, srcH: h }] });
          } finally { page.destroy(); }
        }
      } finally { graft.destroy(); }
    } finally { source.destroy(); }
    return out;
  }

  async function readTripAttachment(pdf, name) {
    const attachment = pdf?.getEmbeddedFiles()[name];
    if (!attachment) return null;
    const ef = attachment.get('EF');
    const stream = ef.get('UF').isStream() ? ef.get('UF') : ef.get('F');
    const max = 32_000_000;
    const declared = stream.get('Params', 'Size').asNumber();
    const length = stream.get('Length').asNumber();
    if (!stream.isStream() || declared > max || length > max || declared < 0 || length < 0) return null;
    const filters = filterNames(stream);
    if (filters.length && (filters.length !== 1 || !['FlateDecode', 'Fl'].includes(filters[0]))) return null;
    const raw = stream.readRawStream();
    let bytes;
    try {
      if (raw.length > max) return null;
      bytes = raw.asUint8Array().slice();
    } finally { raw.destroy(); }
    const decoder = new TextDecoder();
    let text;
    if (!filters.length) text = decoder.decode(bytes);
    else {
      const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > max) { await reader.cancel(); return null; }
          chunks.push(decoder.decode(value, { stream: true }));
        }
        text = chunks.join('') + decoder.decode();
      } finally { reader.releaseLock(); }
    }
    return JSON.parse(text);
  }

  async function readTravelExport(id) {
    const pdf = sources.get(id)?.doc.asPDF();
    const state = await readTripAttachment(pdf, GWANOE_ATTACHMENT);
    if (state?.version !== 1 || !Array.isArray(state.pages) || state.pages.length !== pdf.countPages()) return null;
    return state;
  }

  async function readGwannaeExport(id) {
    const pdf = sources.get(id)?.doc.asPDF();
    const state = await readTripAttachment(pdf, GWANNAE_ATTACHMENT);
    if (state?.version !== 1 || !['sheet', 'full'].includes(state.kind) ||
        !Number.isInteger(state.sheetIndex) || state.sheetIndex < 0 || state.sheetIndex >= pdf.countPages()) return null;
    if (!Array.isArray(state.files) || (state.kind === 'sheet' && state.files.length)) return null;
    const used = new Set([state.sheetIndex]);
    const files = state.files.map(file => {
      if (typeof file?.name !== 'string' || !Array.isArray(file.pages) || !file.pages.length) throw new Error('붙임 쪽 정보를 읽을 수 없습니다.');
      const copy = new mupdf.PDFDocument();
      const graft = copy.newGraftMap();
      try {
        if (Array.isArray(file.slots) && file.slots.length === file.pages.length) {
          for (const slot of file.slots) {
            const pIdx = slot?.page;
            if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= pdf.countPages() || pIdx === state.sheetIndex) throw new Error('붙임 쪽 번호가 올바르지 않습니다.');
            const a4 = pdf.findPage(pIdx);
            const ev = a4?.get('Resources')?.get('XObject')?.get('Ev' + slot.slot);
            if (!ev || ev.isNull() || !Number.isFinite(slot.w) || !Number.isFinite(slot.h) || !Array.isArray(slot.m)) {
              throw new Error('붙임 배치 정보를 읽을 수 없습니다.');
            }
            const res = copy.newDictionary(), xd = copy.newDictionary();
            xd.put('Ev0', copy.graftObject(ev));
            res.put('XObject', xd);
            const ops = `q ${mstr(slot.m)} cm /Ev0 Do Q\n`;
            copy.insertPage(-1, copy.addPage([0, 0, slot.w, slot.h], 0, res, ops));
          }
        } else {
          for (const index of file.pages) {
            if (!Number.isInteger(index) || index < 0 || index >= pdf.countPages() || used.has(index)) throw new Error('붙임 쪽 번호가 올바르지 않습니다.');
            used.add(index);
            graft.graftPage(-1, pdf, index);
            const object = copy.findPage(copy.countPages() - 1);
            const streams = object.get('Contents');
            if (!streams.isArray()) continue;
            const clean = copy.newArray();
            streams.forEach(stream => {
              if (stream.get('PalgongGwannaeStrike').asBoolean()) clean.push(copy.addStream('\nQ\n', copy.newDictionary()));
              else clean.push(stream);
            });
            object.put('Contents', clean);
          }
        }
        return { bytes: finishSave(copy, { garbage: true }, true, () => {}).bytes };
      } finally { graft.destroy(); copy.destroy(); }
    });
    return { state, files };
  }

  function destroyDocs(docs, extra) {
    for (const e of docs.values()) { try { e.doc.destroy(); } catch (x) { /* 무시 */ } }
    if (extra) { try { extra.destroy(); } catch (x) { /* 무시 */ } }
  }

  // 한 파일로 저장
  function jobSave(spec, progress = () => {}) {
    progress(0.02);
    if (spec.incremental && !spec.pages.some(p => p.ocr || p.marks?.some(mk => mk.type === 'mask' || mk.type === 'stamp' || mk.type === 'textedit'))) {
      const main = spec.sources.find(s => s.id === spec.main);
      if (!main) throw mkErr('NOSRC', '원본 문서를 찾을 수 없습니다.');
      const doc = openPdf(main.bytes, main.password);
      try {
        if (doc.canBeSavedIncrementally()) {
          let F = null;
          const getFont = () => F || (F = makeFont(doc, spec.font, specTexts(spec)));
          const styledFonts = textStyleFonts(doc, spec, 'On');
          try {
            const n = spec.pages.length;
            for (let i = 0; i < n; i++) {
              const marks = spec.pages[i].marks || [];
              if (!marks.length) continue;
              const page = doc.loadPage(i);
              try {
                writePageMarks(doc, page, marks, getFont, spec.textAsc || TEXT_ASC, styledFonts.get);
              } finally {
                page.destroy();
              }
              if ((i & 7) === 0) progress(0.02 + 0.68 * (i + 1) / n);
            }
          } finally {
            styledFonts.destroy();
          }
          const result = finishSave(doc, spec, false, progress, true);
          progress(1);
          return { ...result, incremental: true };
        }
      } finally {
        doc.destroy();
      }
    }
    const docs = openSources(spec.sources, () => progress(0.02));
    let composed;
    try {
      composed = compose(docs, spec, progress);
      const result = finishSave(composed.doc, spec, composed.created, progress);
      progress(1);
      return { ...result, incremental: false };
    } finally { destroyDocs(docs, composed?.created ? composed.doc : null); }
  }

  async function jobHwpx(spec, progress = () => {}) {
    // 편집 모델을 저장과 같은 경로로 적용한 뒤, 마스크가 적용된 PDF 바이트만 읽는다.
    const edited = jobSave({ ...spec, incremental: false, compress: null, security: { mode: 'remove' } },
      value => progress(0.3 * value));
    return convertHwpx(mupdf, edited.bytes, value => progress(0.3 + 0.7 * value));
  }

  function jobHwpxPrepare(spec, progress) {
    const edited = jobSave({ ...spec, incremental: false, compress: null, security: { mode: 'remove' } },
      value => progress(0.8 * value));
    return prepareHwpx(mupdf, edited.bytes, spec.pages, coversPage, value => progress(0.8 + 0.2 * value));
  }

  // 여러 파일로 나누기. spec.parts: [{pages:[...]}], emit(index, bytes)
  function jobSplit(spec, progress = () => {}, emit = () => {}) {
    const docs = openSources(spec.sources, () => progress(0));
    const total = spec.parts.length;
    spec.parts.forEach((part, k) => {
      const sub = Object.assign({}, spec, { pages: part.pages, graftOnly: true, wm: part.wm || spec.wm });
      const sp = v => progress((k + v) / total);
      const { doc } = compose(docs, sub, sp);
      const { bytes } = finishSave(doc, sub, true, sp);
      doc.destroy();
      emit(k, bytes);
      progress((k + 1) / total);
    });
    destroyDocs(docs);
    return { count: total };
  }

  // 페이지를 이미지로. spec.raster: {dpi, format:'png'|'jpg', quality}
  function jobRaster(spec, progress = () => {}, emit = () => {}) {
    const docs = openSources(spec.sources, () => progress(0));
    const sub = Object.assign({}, spec, { graftOnly: true });
    const { doc } = compose(docs, sub, v => progress(v * 0.2));
    const buf = doc.saveToBuffer('compress=no,encrypt=none');
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    doc.destroy();
    destroyDocs(docs);
    const out = new mupdf.PDFDocument(bytes);
    const r = spec.raster;
    const n = out.countPages();
    const plan = [], requested = r.dpi / 72;
    const pixelCount = (b, s) => (Math.ceil(b[2] * s) - Math.floor(b[0] * s))
      * (Math.ceil(b[3] * s) - Math.floor(b[1] * s));
    try {
      for (let i = 0; i < n; i++) {
        const page = out.loadPage(i);
        const b = page.getBounds();
        page.destroy();
        const w = b[2] - b[0], h = b[3] - b[1];
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw mkErr('RASTER_SIZE', '페이지 크기를 읽을 수 없습니다.');
        let scale = Math.min(requested, 12000 / Math.max(w, h));
        if (pixelCount(b, scale) > MAX_PIXELS) scale = Math.min(scale, Math.sqrt(MAX_PIXELS / w / h) * 0.999);
        plan.push({ b, w, h, scale });
      }
      const budget = MAX_RASTER_BYTES / (r.print ? 12 : 8);
      const areaAt = factor => plan.reduce((sum, p) => sum + pixelCount(p.b, p.scale * factor), 0);
      let factor = 1;
      const total = areaAt(1);
      if (total > budget) {
        factor = Math.sqrt(budget / total) * 0.999;
        while (areaAt(factor) > budget && factor > 1e-6) factor *= 0.98;
        if (areaAt(factor) > budget) throw mkErr('RASTER_SIZE', '처리할 페이지가 너무 많습니다.');
      }
      for (let i = 0; i < n; i++) {
        const { w, h, scale } = plan[i];
        const s = scale * factor;
        const page = out.loadPage(i);
        try {
          const pix = page.toPixmap(Matrix.scale(s, s), RGB, false, true);
          try {
            const data = (r.format === 'jpg' ? pix.asJPEG(r.quality || 90, false) : pix.asPNG()).slice();
            emit(i, data, { w, h, pw: pix.getWidth(), ph: pix.getHeight(), reduced: s < requested });
          } finally { pix.destroy(); }
        } finally { page.destroy(); }
        progress(0.2 + 0.8 * ((i + 1) / n));
      }
      return { count: n, sizes: plan.map(({ w, h }) => [w, h]) };
    } finally { out.destroy(); }
  }

  // 문서 안의 이미지를 모두 꺼낸다.
  function jobImages(spec, progress = () => {}, emit = () => {}) {
    const docs = openSources(spec.sources, () => progress(0));
    const seen = new Set();
    const only = spec.only ? new Set(spec.only) : null;
    let count = 0;
    spec.pages.forEach((p, i) => {
      const ent = docs.get(p.src);
      if (!ent) return;
      const doc = ent.doc;
      let k = 0;
      collectImages(doc, doc.findPage(p.idx), (id, obj) => {
        const key = p.src + ':' + id;
        if (seen.has(key)) return;
        seen.add(key);
        try {
          const W = obj.get('Width').asNumber(), H = obj.get('Height').asNumber();
          if (W < 16 || H < 16) return;
          const im = obj.get('ImageMask');
          if (im.isBoolean() && im.asBoolean()) return;
          if (only && !only.has(key)) { k++; return; }
          const filters = filterNames(obj);
          let data, ext;
          const csObj = obj.get('ColorSpace');
          const csName = csObj.isName() ? csObj.asName() : '';
          if (filters.length === 1 && filters[0] === 'DCTDecode' && (csName === 'DeviceRGB' || csName === 'DeviceGray')
            && obj.get('SMask').isNull() && obj.get('Decode').isNull()) {
            data = obj.readRawStream().asUint8Array().slice();
            ext = 'jpg';
          } else {
            const image = doc.loadImage(obj);
            data = imageToPng(image).bytes;
            image.destroy();
            ext = 'png';
          }
          k++;
          count++;
          emit(count - 1, data, { key, page: i + 1, n: k, ext });
        } catch (e) { /* 꺼내지 못한 이미지는 건너뛴다 */ }
      });
      progress((i + 1) / spec.pages.length);
    });
    destroyDocs(docs);
    return { count };
  }

  // 이미 열린 문서에서 그림을 풀지 않고 이미지 개수만 센다.
  function imageCount(a, activity) {
    const seen = new Set();
    let count = 0;
    for (const p of a.pages || []) {
      activity?.();
      const S = sources.get(p.src);
      if (!S) continue;
      collectImages(S.doc, S.doc.findPage(p.idx), (id, obj) => {
        const key = p.src + ':' + id;
        if (seen.has(key)) return;
        seen.add(key);
        try {
          if (obj.get('Width').asNumber() < 16 || obj.get('Height').asNumber() < 16) return;
          const im = obj.get('ImageMask');
          if (im.isBoolean() && im.asBoolean()) return;
          count++;
        } catch (e) { /* 읽지 못한 이미지는 세지 않는다 */ }
      });
    }
    return { count };
  }

  // 문서 안의 이미지 목록: 작은 미리보기와 위치를 찾는 대로 보낸다.
  // 이미지 목록 아이콘 배지용: 그림을 풀지 않고 개수만 센다(목록과 같은 기준).
  function jobImageCount(spec, activity) {
    const docs = openSources(spec.sources, activity);
    const seen = new Set();
    let count = 0;
    spec.pages.forEach(p => {
      activity?.();
      const ent = docs.get(p.src);
      if (!ent) return;
      const doc = ent.doc;
      collectImages(doc, doc.findPage(p.idx), (id, obj) => {
        const key = p.src + ':' + id;
        if (seen.has(key)) return;
        seen.add(key);
        try {
          if (obj.get('Width').asNumber() < 16 || obj.get('Height').asNumber() < 16) return;
          const im = obj.get('ImageMask');
          if (im.isBoolean() && im.asBoolean()) return;
          count++;
        } catch (e) { /* 읽지 못한 이미지는 세지 않는다 */ }
      });
    });
    destroyDocs(docs);
    return { count };
  }

  function jobImageList(spec, progress = () => {}, emit = () => {}) {
    const docs = openSources(spec.sources, () => progress(0));
    const seen = new Set();
    let count = 0;
    spec.pages.forEach((p, i) => {
      const ent = docs.get(p.src);
      if (!ent) return;
      const doc = ent.doc;
      let k = 0;
      collectImages(doc, doc.findPage(p.idx), (id, obj) => {
        const key = p.src + ':' + id;
        if (seen.has(key)) return;
        seen.add(key);
        let image = null, pix = null, dev = null;
        try {
          const W = obj.get('Width').asNumber(), H = obj.get('Height').asNumber();
          if (W < 16 || H < 16) return;
          const im = obj.get('ImageMask');
          if (im.isBoolean() && im.asBoolean()) return;
          image = doc.loadImage(obj);
          const s = Math.min(1, 168 / Math.max(W, H));
          const w2 = Math.max(1, Math.round(W * s)), h2 = Math.max(1, Math.round(H * s));
          pix = new mupdf.Pixmap(RGB, [0, 0, w2, h2], false);
          pix.clear(255);
          dev = new mupdf.DrawDevice(Matrix.identity, pix);
          dev.fillImage(image, [w2, 0, 0, h2, 0, 0], 1);
          dev.close();
          const data = pix.asPNG().slice();
          k++;
          count++;
          emit(count - 1, data, { key, page: i + 1, pageId: p.id, n: k, w: W, h: H });
        } catch (e) { /* 읽지 못한 이미지는 건너뛴다 */ } finally {
          try { if (dev) dev.destroy(); if (pix) pix.destroy(); if (image) image.destroy(); } catch (x) { /* 무시 */ }
        }
      });
      progress((i + 1) / spec.pages.length);
    });
    destroyDocs(docs);
    return { count };
  }

  // 암호 확인·페이지 수 등 가벼운 검사
  function probe(a, activity) {
    const doc = openAny(a);
    const out = { pageCount: doc.countPages(), sizes: pageSizes(doc, activity), encrypted: doc.getTrailer().get('Encrypt').isDictionary() };
    doc.destroy();
    return out;
  }

  return {
    addSource, dropSource, sourceBytes, render, pageInfo, sourceMemos, scanPage, find, maskColors, extractImage, info, probe, outline, readGwannaeExport, readTravelExport, imageCount,
    prepareScanClean,
    jobSave, jobHwpx, jobHwpxPrepare, jobSplit, jobRaster, jobImages, jobImageList, jobImageCount, jobStatement, jobTravel, jobNameplate,
    _internal: { openPdf, imageToPdf, compose, openSources, rewriteImages, sources }
  };
}
