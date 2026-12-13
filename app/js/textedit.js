// PDF 본문의 글줄을 원래 자리에 고친다. 편집 중인 값은 확정할 때만 모델에 넣는다.
import { h, clamp, iconButton, colorRow } from './ui.js';
import { hexToRgb, rgbToHex, rectToDisp, toDisp, fromDisp } from './engine/shared.js';
import { telemetry } from './telemetry.js';

const FONT_ALIASES = [
  ['함초롬바탕', 'HCR Batang', 'HCRBatang', 'HANBatang'],
  ['함초롬돋움', 'HCR Dotum', 'HCRDotum', 'HANDotum'],
  ['HY견고딕', 'HYGothic', 'HYGoThic-Extra'],
  ['맑은 고딕', 'Malgun Gothic', 'MalgunGothic'],
  ['바탕', 'Batang'], ['굴림', 'Gulim'], ['휴먼명조', 'HumanMyeongjo', 'Hancom HMJE', 'Hancom HMJE_V'],
  ['돋움', 'Dotum'], ['바탕체', 'BatangChe'], ['굴림체', 'GulimChe'], ['돋움체', 'DotumChe'],
  ['궁서', 'Gungsuh'], ['궁서체', 'GungsuhChe']
];
const FREQUENT = ['함초롬바탕', '함초롬돋움', '맑은 고딕', '바탕', '굴림', '휴먼명조'];
const FALLBACK = ['바탕', '맑은 고딕'];
const BUILTIN_CATALOG = [{
  family: 'Pretendard',
  fullName: 'Pretendard Regular',
  postscriptName: 'Pretendard-Regular',
  style: 'Regular',
  _builtin: true
}];
const DEFAULTS = { size: 14, color: [0, 0, 0], bold: false, italic: false, sp: 0 };
const STYLE_KEYS = ['font', 'size', 'color', 'bold', 'italic', 'sp'];
const takeStyle = mk => Object.fromEntries(STYLE_KEYS.map(key => [key, mk[key]]));
const sameStyle = (a, b) => a.font?.postscriptName === b.font?.postscriptName &&
  a.size === b.size && (a.sp || 0) === (b.sp || 0) && !!a.bold === !!b.bold &&
  !!a.italic === !!b.italic && rgbToHex(a.color) === rgbToHex(b.color);
export const textStyle = tab => ({ ...DEFAULTS, color: '#000000', ...tab.app.settings.textStyle });

export function boxFontStyle(mk) {
  return {
    fontFamily: mk.font ? JSON.stringify(mk.font.family) : '',
    fontWeight: mk.bold ? '700' : '',
    fontStyle: mk.italic ? 'italic' : ''
  };
}

function faceFor(catalog, font, bold, italic) {
  if (!font) return font;
  const face = catalog.find(f => f.postscriptName === font.postscriptName);
  if (face && isBold(face) === !!bold && isItalic(face) === !!italic) return font;
  const match = bestFace(catalog.filter(f => f.family === font.family), !!bold, !!italic);
  return match ? fontValue(match) : font;
}
const sort = new Intl.Collator('ko');
const normalize = name => name.toLowerCase().replace(/[\s_,.-]/g, '');
const suffix = /(?:[\s,_-]*(?:bolditalic|boldoblique|semibold|demibold|extrabold|ultrabold|regular|oblique|italic|medium|heavy|light|black|bold|book|roman|psmt|mt))+$/i;
const rawName = name => name.replace(/^[A-Z]{6}\+/, '');
const baseName = name => rawName(name).replace(suffix, '') || rawName(name);
const aliasesFor = name => FONT_ALIASES.find(list => list.some(n => normalize(n) === normalize(name)));
const displayName = name => aliasesFor(name)?.[0] || name;
const namesOf = face => [face.family, face.fullName, face.postscriptName];
const isBold = face => /bold|demi|heavy|black|굵게/i.test(face.style);
const isItalic = face => /italic|oblique|slanted|기울임/i.test(face.style);

function facesNamed(catalog, name) {
  const names = new Set((aliasesFor(baseName(name)) || [baseName(name)]).map(normalize));
  return catalog.filter(face => namesOf(face).some(n => names.has(normalize(baseName(n)))));
}

function bestFace(faces, bold, italic) {
  return faces.find(f => isBold(f) === bold && isItalic(f) === italic && !/light|medium|demi|semi|heavy|black|extra/i.test(f.style))
    || faces.find(f => isBold(f) === bold && isItalic(f) === italic)
    || faces.find(f => isBold(f) === bold) || faces.find(f => !isBold(f) && !isItalic(f)) || faces[0];
}

export function resolveOriginal(catalog, style) {
  const name = rawName(style.name || '');
  const matches = facesNamed(catalog, name);
  const wanted = !!style.serif || /batang|myeongjo|myungjo|mincho|ming|serif|times|garamond|georgia|바탕|명조/i.test(name) && !/sans/i.test(name);
  const fallback = FALLBACK[wanted ? 0 : 1];
  const bold = !!style.bold || /bold|demi|heavy|black/i.test(name.slice(baseName(name).length));
  const italic = !!style.italic || /italic|oblique/i.test(name.slice(baseName(name).length));
  const exact = matches.find(f => namesOf(f).slice(1).some(n => normalize(n) === normalize(name)) &&
    isBold(f) === bold && isItalic(f) === italic);
  const fallbackFaces = facesNamed(catalog, fallback);
  const face = exact || bestFace(matches.length ? matches : (fallbackFaces.length ? fallbackFaces : catalog), bold, italic) || catalog[0];
  const fallbackLabel = face ? displayName(face.family) : fallback;
  const label = name ? displayName(matches.length ? face.family : baseName(name)) : fallbackLabel;
  return { face, bold, italic, substituted: !matches.length && !!name, label: !matches.length && name ? `${label} (대신: ${fallbackLabel})` : label };
}

let catalogPromise;
export function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = Promise.resolve()
      .then(() => typeof window !== 'undefined' && window.queryLocalFonts ? window.queryLocalFonts() : [])
      .then(fonts => {
        const list = (fonts || []).filter(face => !face.family.startsWith('@'))
          .sort((a, b) => sort.compare(displayName(a.family), displayName(b.family)));
        return list.length ? list : BUILTIN_CATALOG;
      })
      .catch(() => BUILTIN_CATALOG);
  }
  return catalogPromise;
}

export function fontFamilyChoices(catalog) {
  const byFamily = new Map();
  for (const f of catalog) {
    if (!byFamily.has(f.family)) byFamily.set(f.family, []);
    byFamily.get(f.family).push(f);
  }
  const groups = new Map([...byFamily].map(([family, faces]) => [family, bestFace(faces, false, false)]));
  const option = f => [f.postscriptName, displayName(f.family)];
  const frequent = FREQUENT.flatMap(name => {
    const face = bestFace(facesNamed(catalog, name), false, false);
    return face ? [option(face)] : [];
  });
  return { catalog, groups, frequent, list: [...groups.values()].map(option) };
}

// TTC인 경우 선택한 PostScript 이름의 얼굴 번호를 찾아 MuPDF에 넘긴다.
function collectionIndex(bytes, name) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = offset => view.getUint16(offset), u32 = offset => view.getUint32(offset);
  if (view.byteLength < 12 || u32(0) !== 0x74746366) return 0;
  const decode = new TextDecoder('utf-16be');
  for (let i = 0; i < u32(8); i++) {
    const offset = u32(12 + i * 4), count = u16(offset + 4);
    for (let k = 0; k < count; k++) {
      const table = offset + 12 + k * 16;
      if (u32(table) !== 0x6e616d65) continue;
      const n = u32(table + 8), store = n + u16(n + 4);
      for (let j = 0; j < u16(n + 2); j++) {
        const rec = n + 6 + j * 12;
        if (u16(rec + 6) !== 6) continue;
        const start = store + u16(rec + 10);
        const value = bytes.subarray(start, start + u16(rec + 8));
        const ps = u16(rec) === 1 ? new TextDecoder().decode(value) : decode.decode(value);
        if (ps === name) return i;
      }
    }
  }
  throw new Error(`「${name}」 글꼴 데이터를 찾을 수 없습니다.`);
}

const fontBytes = new Map();
export async function textEditFonts(pages, fallbackFont = null) {
  const keys = new Set(pages.flatMap(p => p.marks.filter(mk => ['textedit', 'text'].includes(mk.type) && mk.font && mk.text.trim())
    .map(mk => mk.font.postscriptName)));
  if (!keys.size) return {};
  const catalog = await loadCatalog();
  const entries = await Promise.all([...keys].map(async key => {
    if (!fontBytes.has(key)) {
      const face = catalog.find(f => f.postscriptName === key);
      if ((!face || face._builtin || !face.blob) && fallbackFont) {
        const data = Promise.resolve(fallbackFont()).then(bytes => ({ bytes, index: 0 }))
          .catch(error => { fontBytes.delete(key); throw error; });
        fontBytes.set(key, data);
      } else {
        if (!face) throw new Error(`「${key}」 글꼴을 찾을 수 없습니다.`);
        const data = face.blob().then(async blob => {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          return { bytes, index: collectionIndex(bytes, key) };
        }).catch(error => { fontBytes.delete(key); throw error; });
        fontBytes.set(key, data);
      }
    }
    return [key, await fontBytes.get(key)];
  }));
  return Object.fromEntries(entries);
}

function textLine(info, i) {
  const start = info.ls[i];
  const text = start >= 0 ? info.chars.slice(start, info.le[i]) : '';
  if (!text.trim()) return null;
  const rect = Array.from(info.lines.subarray(i * 4, i * 4 + 4));
  const style = info.lineStyles[i];
  return { rect, text, style, ocr: !style || !!style.ocr };
}

function linesOf(info) {
  const lines = [];
  for (let i = 0; i < info.ls.length; i++) {
    const line = textLine(info, i);
    if (line) lines.push(line);
  }
  return lines;
}

function background(pv, rect, sample) {
  const c = pv.canvas;
  if (!pv.key || !c.width || !c.height) return [1, 1, 1];
  const page = pv.ov.getBoundingClientRect(), canvas = c.getBoundingClientRect();
  const kx = c.width / canvas.width, ky = c.height / canvas.height;
  const px = x => (page.left - canvas.left + x * page.width / pv.ov.offsetWidth) * kx;
  const py = y => (page.top - canvas.top + y * page.height / pv.ov.offsetHeight) * ky;
  const [a, b, d, e] = [px(rect[0]), py(rect[1]), px(rect[2]), py(rect[3])];
  const x0 = Math.max(0, Math.floor(a) - 3), y0 = Math.max(0, Math.floor(b) - 3);
  const x1 = Math.min(c.width, Math.ceil(d) + 3), y1 = Math.min(c.height, Math.ceil(e) + 3);
  if (x1 <= x0 || y1 <= y0) return [1, 1, 1];
  const width = x1 - x0, height = y1 - y0;
  sample.canvas.width = width;
  sample.canvas.height = height;
  sample.drawImage(c, x0, y0, width, height, 0, 0, width, height);
  const data = sample.getImageData(0, 0, width, height).data;
  const counts = new Map();
  let best = 0xffffff, max = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (x >= a && x < d && y >= b && y < e) continue;
    const i = ((y - y0) * width + (x - x0)) * 4;
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if (n > max) { best = key; max = n; }
  }
  return [best >> 16, (best >> 8) & 255, best & 255].map(v => v / 255);
}

const lineKey = (rect, ocr) => `${+ocr}:${rect.join(',')}`;
const fontValue = face => ({ family: face.family, postscriptName: face.postscriptName });

export class TextEdit {
  constructor(an) {
    this.an = an;
    this.v = an.v;
    this.tab = an.tab;
    this.catalog = [];
    this.active = false;
    this.colorRow = null;
    this.finishedBy = new WeakSet();
    this.measure = document.createElement('canvas').getContext('2d');
    this.sample = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    this.outside = e => {
      if (!this.edit || this.edit.el.contains(e.target) || this.panelTarget(e.target)) return;
      if ((this.canStepHistory(-1) && this.tab.btnUndo.contains(e.target)) ||
          (this.canStepHistory(1) && this.tab.btnRedo.contains(e.target))) return;
      if (e.type === 'pointerdown') this.finishedBy.add(e);
      this.finish(true);
    };
  }

  activate() {
    this.active = true;
    loadCatalog().then(catalog => {
      this.catalog = catalog;
      if (this.active) this.tab.emit('annotEdit');
    }).catch(() => {});
    this.offerOcr();
  }

  offerOcr() {
    const t = this.tab, p = t.model.pages[t.cur];
    if (!this.active || !t.active || !p) return;
    t.getInfo(p).then(info => {
      if (this.active && t.active && t.model.pages[t.cur]?.id === p.id && info?.scan && !t.ocrPages.has(p.src + ':' + p.idx)) t.offerOcr(p);
    });
  }

  frame(p, mk) {
    return mk.ocr ? this.tab.ocrPages.get(p.src + ':' + p.idx)?.data?.page : null;
  }

  position(p, mk) {
    const frame = this.frame(p, mk);
    const x = frame ? rectToDisp(frame, mk.rect)[0] : mk.rect[0];
    const base = frame ? fromDisp(frame, x, mk.baseline) : [x, mk.baseline];
    return { at: toDisp(p, ...base), angle: (p.rot || 0) - (frame?.rot || 0) };
  }

  draw(pv, list) {
    const p = pv.page, L = pv.layers.marks, t = this.tab;
    const info = this.active && pv.key && t.infoCached(p);
    const lines = info ? linesOf(info) : [];
    const edits = new Map();
    const onLine = (el, line, ent) => {
      el.addEventListener('pointerdown', e => {
        if (e.button !== 0 || this.v.spaceHeld) return;
        e.preventDefault(); e.stopPropagation();
        this.start(pv, line, ent, e);
      });
    };
    for (const ent of list) {
      const mk = ent.mark;
      if (mk.type !== 'textedit') continue;
      const key = lineKey(mk.rect, mk.ocr);
      edits.set(key, ent);
      if (this.edit?.pageId === p.id && this.edit.key === key) continue;
      const preview = this.preview(p, mk);
      if (t.tool === 'select') {
        preview.classList.add('ov-int');
        preview.addEventListener('pointerdown', e => {
          if (e.button !== 0 || this.v.spaceHeld) return;
          e.preventDefault(); e.stopPropagation();
          t.focusArea = 'view';
          t.setTextSel(null);
          this.an.selectObject({ kind: 'textedit', pageId: p.id, refId: ent.ref.id }, e.ctrlKey);
          this.v.scroller.focus({ preventScroll: true });
        });
      } else if (lines.length) {
        const line = lines.find(l => lineKey(l.rect, l.ocr) === key);
        if (line) {
          preview.classList.add('ov-int');
          onLine(preview, line, ent);
        }
      }
      L.appendChild(preview);
    }
    for (const line of lines) {
      const key = lineKey(line.rect, line.ocr);
      if (this.edit?.pageId === p.id && this.edit.key === key) continue;
      const box = this.v.rectEl(p, line.rect, 'te-line ov-int');
      const ent = edits.get(key);
      box.tabIndex = 0;
      box.setAttribute('role', 'button');
      box.setAttribute('aria-label', line.text);
      box.addEventListener('focus', () => { t.focusArea = 'view'; });
      box.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== 'Delete') return;
        e.preventDefault();
        this.start(pv, line, ent).then(ed => { if (e.key === 'Delete' && ed === this.edit) this.deleteLine(); });
      });
      onLine(box, line, ent);
      L.appendChild(box);
    }
  }

  preview(p, mk) {
    const cover = this.v.rectEl(p, mk.rect, 'te-cover');
    cover.style.backgroundColor = rgbToHex(mk.bg);
    const text = h('span', { class: 'te-text' }, mk.text);
    this.placeText(p, mk, text);
    text.style.left = (parseFloat(text.style.left) - parseFloat(cover.style.left)) + 'px';
    text.style.top = (parseFloat(text.style.top) - parseFloat(cover.style.top)) + 'px';
    cover.append(text);
    return cover;
  }

  placeText(p, mk, el) {
    const { at: [x, y], angle } = this.position(p, mk);
    const family = JSON.stringify(mk.font.family);
    this.measure.font = `${mk.italic ? 'italic' : 'normal'} ${mk.bold ? 700 : 400} ${mk.size}px ${family}`;
    const metrics = this.measure.measureText(mk.text || '가');
    const asc = metrics.fontBoundingBoxAscent, desc = metrics.fontBoundingBoxDescent;
    Object.assign(el.style, {
      left: x + 'px', top: (y - asc) + 'px', transformOrigin: `0 ${asc}px`,
      transform: angle ? `rotate(${angle}deg)` : '', fontFamily: family, fontSize: mk.size + 'px',
      fontWeight: mk.bold ? '700' : '400', fontStyle: mk.italic ? 'italic' : 'normal',
      letterSpacing: mk.sp + 'px', lineHeight: (asc + desc) + 'px', color: rgbToHex(mk.color)
    });
    return { width: metrics.width + mk.sp * Array.from(mk.text).length, angle, x, y };
  }

  startFromContext(pv, info, i, e, range) {
    const line = textLine(info, i);
    if (!line) return;
    const t = this.tab;
    const key = lineKey(line.rect, line.ocr);
    const ent = t.marksOf(pv.page).find(({ mark }) => mark.type === 'textedit' && lineKey(mark.rect, mark.ocr) === key);
    const at = info.ls[i], end = info.le[i];
    const selection = range && range.lo >= at && range.hi <= end ? [range.lo - at, range.hi - at] : null;
    if (t.panel.tool !== 'textedit') t.panel.show('textedit');
    t.setTextSel(null);
    return this.start(pv, line, ent, e, selection);
  }

  restartFromContext(pv, info, ent, e) {
    if (!info) return;
    const key = lineKey(ent.mark.rect, ent.mark.ocr);
    const line = linesOf(info).find(line => lineKey(line.rect, line.ocr) === key);
    if (!line) return;
    const t = this.tab;
    if (t.panel.tool !== 'textedit') t.panel.show('textedit');
    t.setTextSel(null);
    return this.start(pv, line, ent, e);
  }

  async start(pv, line, ent, e, selection) {
    const t = this.tab, p = pv.page;
    const click = e && [e.clientX, e.clientY];
    const token = this.pending = {};
    this.catalog = await loadCatalog().catch(() => BUILTIN_CATALOG);
    if (this.pending !== token || !this.active || !t.active || this.v.views.get(p.id) !== pv) return;
    this.an.commitEdit();
    this.an.selectObject(null);
    const rect = line.rect, ocr = line.ocr;
    const dr = rectToDisp(p, rect), frame = this.frame(p, line);
    const r = frame ? rectToDisp(frame, rect) : rect;
    const source = line.style || { ...DEFAULTS, size: (r[3] - r[1]) / 0.9, baseline: r[3] - (r[3] - r[1]) * 0.15 };
    const original = resolveOriginal(this.catalog, source);
    const base = { type: 'textedit', rect, ocr, text: line.text, size: source.size, color: source.color, bold: original.bold,
      italic: original.italic, sp: source.sp, bg: ent?.mark.bg || background(pv, dr, this.sample), baseline: source.baseline };
    const chosen = (ent ? this.catalog.find(f => f.postscriptName === ent.mark.font.postscriptName) : original.face) || this.catalog[0];
    if (!chosen) return;
    const mk = ent ? { ...ent.mark } : { ...base, font: fontValue(chosen) };
    const el = h('div', { class: 'te-editor' });
    const ta = h('input', { class: 'te-input ov-int', type: 'text', 'aria-label': '줄 텍스트 수정', spellcheck: false });
    ta.value = mk.text;
    el.append(ta);
    pv.layers.edit.append(el);
    const before = ent?.mark || mk;
    const ed = this.edit = { pageId: p.id, pv, key: lineKey(rect, ocr), el, ta, mk, ent, original, before: { ...before }, picked: true };
    const pos = this.paintEditor();
    this.an.redrawPage(p.id);
    t.focusArea = 'view';
    ta.addEventListener('input', () => { ed.picked = false; mk.text = ta.value; this.paintEditor(); });
    ta.addEventListener('pointerdown', () => { ed.picked = false; });
    ta.addEventListener('keydown', ev => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (this.handleStyleKey(ev)) {
        // 서식 단축키는 입력 내용을 그대로 둔다.
      } else if (ev.key === 'Delete' && ed.picked && ta.selectionStart === ta.selectionEnd && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
        this.deleteLine();
      } else if (ev.key === 'Enter' || ev.key === 'Escape') {
        this.finish(ev.key === 'Enter', true);
      } else {
        if (/^(Arrow|Home$|End$)/.test(ev.key)) ed.picked = false;
        return;
      }
      ev.preventDefault(); ev.stopPropagation();
    });
    document.addEventListener('pointerdown', this.outside, true);
    document.addEventListener('focusin', this.outside, true);
    ta.focus({ preventScroll: true });
    const bounds = pv.ov.getBoundingClientRect(), scale = this.v.ppp;
    const rad = pos.angle * Math.PI / 180;
    const x = click ? ((click[0] - bounds.left) / scale - pos.x) * Math.cos(rad) +
      ((click[1] - bounds.top) / scale - pos.y) * Math.sin(rad) : -Infinity;
    let caret = 0, prev = 0;
    for (const ch of mk.text) {
      const next = prev + this.measure.measureText(ch).width + mk.sp;
      if (x < (prev + next) / 2) break;
      prev = next;
      caret += ch.length;
    }
    ta.setSelectionRange(...(selection || [caret, caret]));
    t.emit('annotEdit');
    return ed;
  }

  paintEditor() {
    const ed = this.edit, mk = ed.mk, p = ed.pv.page;
    ed.el.querySelector('.te-cover')?.remove();
    const cover = this.v.rectEl(p, mk.rect, 'te-cover');
    cover.style.backgroundColor = rgbToHex(mk.bg);
    ed.el.prepend(cover);
    const pos = this.placeText(p, mk, ed.ta);
    const r = this.frame(p, mk) ? rectToDisp(this.frame(p, mk), mk.rect) : mk.rect;
    ed.ta.style.width = Math.max(r[2] - r[0], pos.width + 4) + 'px';
    return pos;
  }

  panelTarget(target) {
    return !!target.closest?.('.te-controls') || this.colorRow?.contains(target);
  }

  get activeEdit() { return this.edit || this.an.edit; }

  style() { return this.activeEdit?.mk || textStyle(this.tab); }

  applyStyle(ed, style) {
    Object.assign(ed.mk, style);
    if (this.edit === ed) this.paintEditor();
    else ed.apply();
    this.tab.emit('annotEdit');
    this.tab.refreshUi();
  }

  styleGesture() {
    const ed = this.activeEdit;
    if (!ed) return;
    const original = takeStyle(ed.mk), styles = ed.styles?.slice(), index = ed.styleIndex;
    const gesture = { restore: () => {
      if (gesture.ed !== ed || ed !== this.activeEdit) return;
      ed.styles = styles;
      ed.styleIndex = index;
      this.applyStyle(ed, original);
    } };
    return gesture;
  }

  set(key, value, gesture) {
    const ed = this.activeEdit, st = this.style();
    const current = takeStyle(ed ? st : { ...st, color: hexToRgb(st.color) });
    const next = { ...current, [key]: value };
    if (key === 'color') next.color = hexToRgb(value);
    if (key === 'font') {
      const face = this.catalog.find(f => f.postscriptName === value);
      next.font = value === 'original' ? (ed?.original?.face ? fontValue(ed.original.face) : ed?.orig?.font)
        : (face ? fontValue(face) : undefined);
    }
    next.font = faceFor(this.catalog, next.font, next.bold, next.italic);
    if (sameStyle(current, next)) return;
    if (!ed) {
      this.tab.app.saveSetting('textStyle', { ...next, color: rgbToHex(next.color) });
      this.tab.emit('annotEdit');
      return;
    }
    if (!ed.styles) { ed.styles = [current]; ed.styleIndex = 0; }
    if (gesture?.ed === ed && gesture.index === ed.styleIndex) ed.styles[ed.styleIndex] = next;
    else {
      ed.styles.splice(ed.styleIndex + 1, Infinity, next);
      ed.styleIndex++;
      if (gesture) { gesture.ed = ed; gesture.index = ed.styleIndex; }
    }
    this.applyStyle(ed, next);
  }

  canStepHistory(dir) {
    const ed = this.activeEdit;
    const next = (ed?.styleIndex ?? 0) + dir;
    return !!ed?.styles && next >= 0 && next < ed.styles.length;
  }

  stepHistory(dir) {
    if (!this.canStepHistory(dir)) return false;
    const ed = this.activeEdit;
    ed.styleIndex += dir;
    this.applyStyle(ed, ed.styles[ed.styleIndex]);
    return true;
  }

  changeSize(dir) {
    const size = this.style().size;
    this.set('size', clamp(size + dir * (size >= 24 ? 2 : 1), 6, 144));
  }

  handleStyleKey(e) {
    if (e.isComposing || e.keyCode === 229 || e.metaKey) return false;
    if (e.ctrlKey && !e.shiftKey && !e.altKey && ['BracketLeft', 'BracketRight'].includes(e.code)) {
      this.changeSize(e.code === 'BracketRight' ? 1 : -1);
      return true;
    }
    if (e.altKey && e.shiftKey && !e.ctrlKey && ['KeyW', 'KeyN'].includes(e.code)) {
      this.set('sp', clamp(+((this.style().sp || 0) + (e.code === 'KeyW' ? 0.5 : -0.5)).toFixed(2), -2, 30));
      return true;
    }
    if (e.ctrlKey && !e.altKey && (e.code === 'KeyZ' || e.code === 'KeyY')) {
      return this.stepHistory(e.shiftKey || e.code === 'KeyY' ? 1 : -1);
    }
    return false;
  }

  fontChoices() {
    const catalog = this.catalog, ed = this.activeEdit;
    if (this.choices?.catalog !== catalog) this.choices = fontFamilyChoices(catalog);
    const { groups, frequent, list } = this.choices;
    const style = this.style(), original = ed?.original || null;
    const family = style.font?.family;
    const origFont = original?.face || ed?.orig?.font;
    const value = family === origFont?.family ? 'original' : groups.get(family)?.postscriptName || 'original';
    const name = original?.label || (ed?.orig?.font ? displayName(ed.orig.font.family) : 'Pretendard');
    return { name, frequent, list, value };
  }

  deleteLine() {
    const ed = this.edit;
    if (!ed) return;
    ed.ta.value = '';
    ed.styleIndex = 0;
    this.finish(true, true);
  }

  finish(commit, focus = false) {
    this.pending = null;
    const ed = this.edit;
    if (!ed) return false;
    this.edit = null;
    document.removeEventListener('pointerdown', this.outside, true);
    document.removeEventListener('focusin', this.outside, true);
    ed.el.remove();
    const mk = ed.before, t = this.tab;
    if (commit && t.pageById(ed.pageId)) {
      let ref = ed.ent?.ref;
      const save = patch => {
        if (ref) t.updateMark(ed.pageId, ref, patch);
        else ref = t.addMark(ed.pageId, { ...mk, ...patch });
      };
      const styles = ed.styles?.slice(1, ed.styleIndex + 1) || [];
      for (const style of styles) save(style);
      if (mk.text !== ed.ta.value) save({ text: ed.ta.value });
      if (!ed.ta.value.trim()) {
        telemetry?.metric('use', 'textedit.act.delete');
        telemetry?.metric('use', 'textedit.res.done');
        t.panel?.markApplied('textedit');
      } else if (styles.length > 0 || mk.text !== ed.ta.value) {
        telemetry?.metric('use', 'textedit.act.edit');
        telemetry?.metric('use', 'textedit.res.done');
        telemetry?.metric('use', 'textedit.font.' + (ed.original?.substituted ? 'sub' : 'orig'));
        t.panel?.markApplied('textedit');
      }
    } else if (!commit) {
      telemetry?.metric('use', 'textedit.res.cancel');
    }
    this.an.redrawPage(ed.pageId);
    this.tab.emit('annotEdit');
    this.tab.refreshUi();
    if (focus) this.v.scroller.focus({ preventScroll: true });
    return true;
  }
}

export function buildTextEditControls(tab, body, foot) {
  const te = tab.viewer.an.textEdit;
  body.classList.add('te-controls');
  const field = (label, control) => h('div', { class: 'te-field' }, h('span', { class: 'pf-l' }, label), control);
  const font = h('select', { class: 'dropdown', 'aria-label': '글꼴', onchange: () => te.set('font', font.value.replace(/^recent:/, '')) });
  const size = h('output', { class: 'pp-value', 'aria-label': '글자 크기 값' });
  const sizes = h('div', { class: 'opt-step', role: 'group', 'aria-label': '글자 크기' },
    iconButton('zoomOut', '글자 작게', () => te.changeSize(-1)), size, iconButton('zoomIn', '글자 크게', () => te.changeSize(1)));
  const colorValue = () => {
    const { color } = te.style();
    return typeof color === 'string' ? color : rgbToHex(color);
  };
  const colors = te.colorRow = colorRow(tab.app, {
    value: colorValue, pick: color => te.set('color', color),
    preview: () => {
      const initial = colorValue(), gesture = te.styleGesture();
      const apply = color => te.set('color', color, gesture);
      return {
        input: apply,
        commit: color => { apply(color); if (color === initial) gesture?.restore(); },
        cancel: () => { if (gesture) gesture.restore(); else apply(initial); }
      };
    }
  });
  const toggle = (key, label, text) => h('button', {
    type: 'button', class: 'btn te-' + key, 'aria-label': label, title: label, onclick: () => te.set(key, !te.style()[key])
  }, text);
  const bold = toggle('bold', '굵게', 'B'), italic = toggle('italic', '기울임', 'I');
  const spacing = h('input', { type: 'range', class: 'nf-range', min: -2, max: 30, step: 0.5, 'aria-label': '자간' });
  let gesture;
  spacing.addEventListener('pointerdown', () => { gesture = {}; });
  for (const event of ['pointerup', 'pointercancel', 'change']) spacing.addEventListener(event, () => { gesture = null; });
  spacing.addEventListener('input', () => te.set('sp', Number(spacing.value), gesture));
  body.append(field('글꼴', font), field('크기', sizes),
    field('색', h('div', { class: 'te-format' }, colors.el, h('div', { class: 'te-emphasis' }, bold, italic))), field('자간', spacing));
  foot.append(h('p', { class: 'te-instruction' }, '글자를 누르면 고치고, 빈 곳을 누르면 새 글을 씁니다.'));
  let shownName, shownList;
  const paint = () => {
    const st = te.style(), { name, frequent, list, value } = te.fontChoices();
    if (name !== shownName || list !== shownList) {
      shownName = name;
      shownList = list;
      const options = (items, prefix = '') => items.map(([id, title]) => h('option', { value: prefix + id }, title));
      font.replaceChildren(h('option', { value: 'original' }, name),
        ...(frequent.length ? [h('hr'), ...options(frequent, 'recent:')] : []),
        ...(list.length ? [h('hr'), ...options(list)] : []));
    }
    font.value = value;
    font.title = font.selectedOptions[0]?.textContent || '글꼴';
    size.textContent = Math.round(st.size * 10) / 10;
    colors.paint();
    bold.setAttribute('aria-pressed', String(!!st.bold));
    italic.setAttribute('aria-pressed', String(!!st.italic));
    spacing.value = st.sp || 0;
    spacing.style.setProperty('--p', ((Number(spacing.value) + 2) / 32 * 100) + '%');
  };
  const off = tab.on('annotEdit', paint);
  const offColors = tab.on('userColors', colors.paint);
  paint();
  return { dispose() {
    colors.close();
    te.colorRow = null;
    off();
    offColors();
  } };
}
