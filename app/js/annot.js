// 주석 화면 처리: 그리기·도형·형광펜·지우개·텍스트 상자·메모와 개체 선택, 플로팅 바.
// 저장은 엔진이 맡으며, 여기서는 화면 표시와 조작만 처리한다.
import { h, icon, clear, clamp, dragTrack, showMenu, closeMenu, closePopover, colorSwatch, colorRow, toast, toastError, openDialog } from './ui.js';
import {
  dispSize, toDisp, fromDisp, rectToDisp, rectFromDisp, hexToRgb, rgbToHex, simplify, markBounds, markHit,
  eraseStrokes, translateMark, stampFrame, stampPoint, strokeMidpoint,
  TEXT_LH, TEXT_PAD, NOTE_SIZE, defaultNotePopup, notePopupMoved
} from './engine/shared.js';
import { rangeRects } from './engine/textfind.js';
import { TextEdit, textStyle, boxFontStyle } from './textedit.js';
import { approvalLayout, editPlacedStamp, renderStamp } from './stamptext.js';
import { cropDialog } from './imageins.js';
import { telemetry } from './telemetry.js';

// 찍힌 도장 색 바꾸기: 만들 때와 같은 고정 색
const STAMP_COLORS_TEXT = [['빨강', '#e60012'], ['남색', '#1f2a7a'], ['검정', '#000000']];
const STAMP_COLORS_APPROVAL = [['검정', '#000000'], ['빨강', '#e60012'], ['남색', '#1f2a7a']];

const SVG = 'http://www.w3.org/2000/svg';
const FONT = "Pretendard, 'Malgun Gothic', sans-serif";
const NOTE_RGB = [1, 0.82, 0.3];
const MEMO_RGB = [1, 0.78, 0.36];
const MM = 72 / 25.4;
export const NOTE_COLORS = [
  ['노랑', NOTE_RGB], ['주황', [1, 0.62, 0.32]], ['분홍', [1, 0.6, 0.74]],
  ['초록', [0.52, 0.82, 0.48]], ['파랑', [0.5, 0.74, 1]], ['보라', [0.74, 0.6, 1]]
];
const CARD_W = 196;

const rgba = (c, a) => `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
const svgEl = (tag, attrs) => { const e = document.createElementNS(SVG, tag); for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]); return e; };
export const isHighlighter = mk => mk.type === 'ink' && (mk.hl || mk.opacity < 1);
export const noteColor = mk => mk.color || (mk.type === 'note' ? NOTE_RGB : MEMO_RGB);
const noteKey = (pageId, refId) => pageId + '|' + refId;
const vectorLayer = (p, cls, hl = false) => {
  const [w, h] = dispSize(p);
  return svgEl('svg', { class: cls + (hl ? ' mk-hlink' : ''), viewBox: `0 0 ${w} ${h}`, 'aria-hidden': 'true' });
};

// 글꼴 수치: 줄 위에서 기준선까지의 거리(글자 크기 배수). 화면과 저장 결과의 글자 높이를 맞춘다.
let _metrics = null;
export function textMetrics() {
  if (_metrics) return _metrics;
  let asc = 0.98;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `400 100px ${FONT}`;
    const m = ctx.measureText('가Hg');
    const a = m.fontBoundingBoxAscent, d = m.fontBoundingBoxDescent;
    if (a > 10 && d >= 0) asc = ((TEXT_LH * 100 - (a + d)) / 2 + a) / 100;
  } catch (e) { /* 기본값 사용 */ }
  _metrics = { asc };
  return _metrics;
}

// 화면이 실제로 나누는 대로 줄을 구한다(저장 결과와 같은 줄 바꿈).
let _mirror = null;
function mirrorEl() {
  if (!_mirror) {
    _mirror = h('div', { class: 'tx-mirror', 'aria-hidden': 'true' });
    document.body.appendChild(_mirror);
  }
  return _mirror;
}

export function wrapLines(text, size, sp, w, style) {
  const src = String(text || '');
  if (!src) return [''];
  const m = mirrorEl();
  m.style.width = Math.max(4, w - TEXT_PAD * 2) + 'px';
  m.style.fontSize = size + 'px';
  m.style.letterSpacing = (sp || 0) + 'px';
  Object.assign(m.style, boxFontStyle(style || {}));
  m.textContent = src;
  const node = m.firstChild;
  const lines = [];
  let cur = '', top = null;
  const range = document.createRange();
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') { lines.push(cur); cur = ''; top = null; continue; }
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const r = range.getClientRects()[0];
    if (r) {
      if (top != null && r.top > top + size * 0.5) { lines.push(cur); cur = ''; }
      top = r.top;
    }
    cur += ch;
  }
  lines.push(cur);
  m.textContent = '';
  return lines.map(s => s.replace(/\r/g, ''));
}

export function linesOf(mk) {
  if (!mk.lines) mk.lines = wrapLines(mk.text, mk.size, mk.sp, mk.w, mk);
  return mk.lines;
}

function smoothPath(pts) {
  const n = pts.length / 2;
  if (n === 0) return '';
  if (n === 1) return `M${pts[0]} ${pts[1]}l0.01 0`;
  let d = `M${pts[0]} ${pts[1]}`;
  for (let i = 1; i < n - 1; i++) {
    const [mx, my] = strokeMidpoint(pts[i * 2], pts[i * 2 + 1], pts[i * 2 + 2], pts[i * 2 + 3]);
    d += ` Q${pts[i * 2]} ${pts[i * 2 + 1]} ${mx.toFixed(2)} ${my.toFixed(2)}`;
  }
  return d + ` L${pts[n * 2 - 2]} ${pts[n * 2 - 1]}`;
}

function dispPts(p, s) {
  const out = new Array(s.length);
  for (let i = 0; i + 1 < s.length; i += 2) { const d = toDisp(p, s[i], s[i + 1]); out[i] = +d[0].toFixed(2); out[i + 1] = +d[1].toFixed(2); }
  return out;
}

function arrowHead(a, b, width) {
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const length = Math.max(7, width * 3.6), spread = Math.PI / 6;
  return [angle - spread, angle + spread].map(v => [b[0] - length * Math.cos(v), b[1] - length * Math.sin(v)]);
}

function annotationHit(mk, x, y, r) {
  if (markHit(mk, x, y, r)) return true;
  if (mk.type !== 'shape' || !mk.fill || (mk.shape !== 'rect' && mk.shape !== 'oval')) return false;
  const [x0, y0, x1, y1] = markBounds(mk);
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  return mk.shape === 'rect' || Math.hypot((2 * x - x0 - x1) / (x1 - x0), (2 * y - y0 - y1) / (y1 - y0)) <= 1;
}

// SVG에 그리는 마크(그리기·도형). 썸네일에도 같은 그림을 쓴다.
function drawVector(svg, p, mk) {
  const w = mk.width || 1;
  const common = { fill: 'none', stroke: rgba(mk.color || [0, 0, 0], 1), 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  if (mk.type === 'ink') {
    common['stroke-opacity'] = 1;
    for (const s of mk.strokes) svg.appendChild(svgEl('path', Object.assign({ d: smoothPath(dispPts(p, s)) }, common)));
    return;
  }
  const line = mk.shape === 'line' || mk.shape === 'arrow';
  const fill = !line && mk.fill ? mk.fill : null;
  const stroke = line ? (mk.color || [0, 0, 0]) : (mk.color === null && fill ? null : (mk.color || [0, 0, 0]));
  const strokeOpacity = mk.strokeOpacity ?? mk.opacity ?? 1;
  const fillOpacity = mk.fillOpacity ?? mk.opacity ?? 1;
  common.fill = fill ? rgba(fill, 1) : 'none';
  if (fill && fillOpacity < 1) common['fill-opacity'] = fillOpacity;
  if (stroke) {
    common.stroke = rgba(stroke, 1);
    if (mk.dash) common['stroke-dasharray'] = `${3 * w},${2 * w}`;
  } else {
    common.stroke = 'none';
  }
  if (mk.shape === 'arrow') {
    const g = svgEl('g', { opacity: strokeOpacity });
    svg.appendChild(g);
    svg = g;
  } else if (stroke && strokeOpacity < 1) {
    common['stroke-opacity'] = strokeOpacity;
  }
  const a = toDisp(p, mk.a[0], mk.a[1]), b = toDisp(p, mk.b[0], mk.b[1]);
  if (mk.shape === 'rect') {
    svg.appendChild(svgEl('rect', Object.assign({ x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(a[0] - b[0]), height: Math.abs(a[1] - b[1]) }, common)));
  } else if (mk.shape === 'oval') {
    svg.appendChild(svgEl('ellipse', Object.assign({ cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, rx: Math.abs(a[0] - b[0]) / 2, ry: Math.abs(a[1] - b[1]) / 2 }, common)));
  } else {
    svg.appendChild(svgEl('line', Object.assign({ x1: a[0], y1: a[1], x2: b[0], y2: b[1] }, common)));
    if (mk.shape === 'arrow') {
      const [[x1, y1], [x2, y2]] = arrowHead(a, b, w);
      svg.appendChild(svgEl('path', Object.assign({}, common, { d: `M${x1} ${y1}L${b[0]} ${b[1]}L${x2} ${y2}`, fill: 'none' })));
    }
  }
}

// 썸네일용 가벼운 겹침 그림: 마스킹·형광펜·그리기·도형은 그대로, 텍스트·메모는 작은 표시.
function stampDisplay(p, mk) {
  const [[x, y], [rx, ry], [bx, by]] = stampFrame(mk.rect, mk.angle).map(pt => toDisp(p, ...pt));
  const w = Math.hypot(rx - x, ry - y), hgt = Math.hypot(bx - x, by - y);
  return { w, hgt, matrix: [(rx - x) / w, (ry - y) / w, (bx - x) / hgt, (by - y) / hgt, x, y] };
}

// 처음 찍는 도장의 폭(mm): 결재란은 칸이 많아 크게 시작한다.
const stampWmm = stamp => stamp.lastWmm || (stamp.textSettings?.kind === 'approval' ? 70 : 25);

const stampAngle = angle => ((angle + 180) % 360 + 360) % 360 - 180;

function stampImage(p, mk, preview = false) {
  const { w, hgt, matrix } = stampDisplay(p, mk);
  return h('img', { class: 'mk-stamp' + (preview ? ' mk-stamp-live' : ''), src: mk.png, alt: '', draggable: false,
    style: { width: w + 'px', height: hgt + 'px', transform: `matrix(${matrix.join(',')})`, opacity: mk.opacity != null && mk.opacity < 1 ? mk.opacity : '' } });
}

function maskTextGraphic(p, mk, index, attrs) {
  if (mk.shape !== 'text') return null;
  const runs = mk.replacement?.filter(run => run.rectIndex === index);
  if (!runs?.length) return null;
  const [left, top, right, bottom] = rectToDisp(p, mk.rects[index]);
  const svg = svgEl('svg', { viewBox: `0 0 ${right - left} ${bottom - top}`, 'aria-hidden': 'true', ...attrs });
  for (const run of runs) {
    const [x, y] = toDisp(p, run.x, run.y);
    const [rx, ry] = toDisp(p, run.x + run.dx, run.y + run.dy);
    const dx = rx - x, dy = ry - y;
    const text = svgEl('text', { fill: mk.textColor ? rgba(mk.textColor, 1) : '#000000', 'font-family': FONT,
      'font-size': run.size, textLength: run.width, lengthAdjust: 'spacingAndGlyphs',
      transform: `matrix(${dx} ${dy} ${-dy} ${dx} ${x - left} ${y - top})` });
    text.textContent = run.text;
    svg.appendChild(text);
  }
  return svg;
}

export function miniMarks(tab, p) {
  const list = tab.marksOf(p);
  if (!list.length) return null;
  const svg = vectorLayer(p, 'pc-marks'), hl = vectorLayer(p, 'pc-marks', true);
  for (const layer of [svg, hl]) layer.setAttribute('preserveAspectRatio', 'none');
  for (const { mark: mk } of list) {
    if (mk.rects) {
      for (const [i, r] of mk.rects.entries()) {
        const d = rectToDisp(p, r);
        if (mk.type === 'mask') {
          const box = { x: d[0], y: d[1], width: d[2] - d[0], height: d[3] - d[1] };
          const bg = mk.shape === 'text' ? (mk.bg || [1, 1, 1]) : (mk.color || [0, 0, 0]);
          const white = mk.shape !== 'text' && bg.every(c => c === 1);
          svg.appendChild(svgEl('rect', { ...box, fill: rgba(bg, 1),
            class: white ? 'mk-white-mini' : null }));
          const text = maskTextGraphic(p, mk, i, box);
          if (text) svg.appendChild(text);
        }
        else if (mk.type === 'hl') hl.appendChild(svgEl('rect', { x: d[0], y: d[1], width: d[2] - d[0], height: d[3] - d[1], fill: rgba(mk.color || [1, 0.92, 0.23], 1) }));
        else {
          const y = mk.type === 'ul' ? d[3] : (d[1] + d[3]) / 2;
          svg.appendChild(svgEl('line', { x1: d[0], y1: y, x2: d[2], y2: y, stroke: rgba(mk.color || [0.9, 0.1, 0.1], 1), 'stroke-width': 1.2 }));
        }
      }
    } else if (mk.type === 'ink' || mk.type === 'shape') drawVector(isHighlighter(mk) ? hl : svg, p, mk);
    else if (mk.type === 'stamp') {
      const { w, hgt, matrix } = stampDisplay(p, mk);
      svg.appendChild(svgEl('image', { href: mk.png, width: w, height: hgt, transform: `matrix(${matrix.join(' ')})`, opacity: mk.opacity ?? 1 }));
    } else if (mk.type === 'text') {
      const d = rectToDisp(p, markBounds(mk));
      svg.appendChild(svgEl('rect', { x: d[0], y: d[1], width: d[2] - d[0], height: d[3] - d[1], fill: rgba(mk.color || [0, 0, 0], 0.28) }));
    } else if (mk.type === 'note') {
      const d = toDisp(p, mk.x, mk.y);
      svg.appendChild(svgEl('rect', { x: d[0], y: d[1], width: NOTE_SIZE, height: NOTE_SIZE, fill: rgba(mk.color || NOTE_RGB, 1), stroke: '#8a6d00', 'stroke-width': 1 }));
    }
  }
  if (!hl.childElementCount) return svg;
  if (!svg.childElementCount) return hl;
  return h('div', { class: 'pc-marks' }, hl, svg);
}

export class AnnotLayer {
  constructor(viewer) {
    this.v = viewer;
    this.tab = viewer.tab;
    this.edit = null;        // 텍스트 상자 편집 상태
    this.textEdit = new TextEdit(this);
    this.objects = [];      // 선택한 개체 {kind, pageId, refId|n}
    this.openState = new Map(); // 메모 펼침(보기 상태; 문서 변경으로 치지 않는다)
    this.noteDraft = null;   // 아직 문서에 넣지 않은 새 메모
    this.preview = null;
    this.stamp = null;
    this.cards = new Map();
    this.cardLayer = h('div', { class: 'note-layer' });
    this.bar = null;
    this.cursor = h('div', { class: 'pen-cursor' });
    viewer.content.appendChild(this.cardLayer);
    viewer.el.appendChild(this.cursor);
    viewer.scroller.addEventListener('pointerleave', () => {
      this.lastPointer = null;
      this.cursor.style.display = 'none';
      this.stampGhost(null);
    });
  }

  reset() {
    this.cancelEdit();
    this.selectObject(null);
    this.nudge = null;
    this.preview = null;
    this.openState.clear();
    this.noteDraft = null;
    this.noteDrag = null;
    this.hideBar();
    clear(this.cardLayer);
    this.cards.clear();
  }

  // ───────────── 그리기 ─────────────
  draw(pv) {
    const t = this.tab, p = pv.page, L = pv.layers.marks;
    clear(L);
    const svg = vectorLayer(p, 'mk-svg'), hl = vectorLayer(p, 'mk-svg', true);
    const previews = this.preview?.pageId === p.id ? this.preview.marks : null;
    const list = t.marksOf(p);
    this.textEdit.draw(pv, list);
    const textEditCount = L.childElementCount;
    if (this.noteDraft && this.noteDraft.pageId === p.id) list.push({ mark: this.noteDraft.mk, ref: { id: '@draft', base: null }, draft: true });
    for (const ent of list) {
      const ref = ent.ref;
      const mk = previews?.has(ref.id) ? previews.get(ref.id) : ent.mark;
      if (!mk) continue;
      if (mk.type === 'mask') this.drawMask(pv, mk, ref);
      else if (mk.rects) this.drawMarkup(pv, mk, ref);
      else if (mk.type === 'ink' || mk.type === 'shape') {
        const highlighter = isHighlighter(mk);
        drawVector(highlighter ? hl : svg, p, mk);
        if (highlighter && (mk.text || this.isOpen(p.id, ref, mk))) {
          const d = rectToDisp(p, markBounds(mk));
          this.drawNoteIcon(pv, mk, ref, [d[2], d[1] - 9], false);
        }
      }
      else if (mk.type === 'stamp') L.appendChild(stampImage(p, mk));
      else if (mk.type === 'text') { if (!(this.edit && this.edit.refId === ref.id)) this.drawText(pv, mk, ref); }
      else if (mk.type === 'note') this.drawNoteIcon(pv, mk, ref, toDisp(p, mk.x, mk.y), true);
    }
    // 글자 인식 패널 「인식 결과 표시」: 인식한 낱말 상자를 연하게 겹쳐 보인다.
    if (t.ocrOverlay) {
      const o = t.ocrPages.get(p.src + ':' + p.idx)?.data;
      if (o) for (const line of o.lines) for (const w of line) L.appendChild(this.v.rectEl(p, rectFromDisp(o.page, w.rect), 'ocr-word'));
    }
    if (svg.childElementCount) L.insertBefore(svg, L.children[textEditCount] || null);
    if (hl.childElementCount) L.insertBefore(hl, L.children[textEditCount] || null);
    this.drawObj(pv);
    this.layoutCards();
  }

  drawMask(pv, mk, ref) {
    const t = this.tab, p = pv.page, L = pv.layers.marks;
    mk.rects.forEach((r, k) => {
      const el = this.v.rectEl(p, r, 'mk-mask ov-int');
      if (mk.shape === 'text') {
        el.classList.add('mk-mask-text');
        el.style.background = rgba(mk.bg || [1, 1, 1], 1);
        const text = maskTextGraphic(p, mk, k, { class: 'mk-mask-glyphs' });
        if (text) el.appendChild(text);
      } else if (mk.color) {
        el.style.background = rgba(mk.color, 1);
        if (mk.color.every(c => c === 1)) el.classList.add('mk-mask-white');
      }
      const travel = t.gwannae?.state || t.gwanoe?.state;
      el.title = travel ? '마스킹 영역 (오른쪽 클릭 또는 × 로 해제)' : '마스킹 영역';
      el.dataset.mark = ref.id;
      if (k === 0) {
        const x = h('button', { type: 'button', class: 'mk-x', title: '마스킹 해제', 'aria-label': '마스킹 해제' }, icon('dismiss16', 10));
        x.addEventListener('pointerdown', e => e.stopPropagation());
        x.addEventListener('click', e => { e.stopPropagation(); t.removeMark(p.id, ref); });
        el.appendChild(x);
      }
      if (travel) el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); t.removeMark(p.id, ref); });
      L.appendChild(el);
    });
  }

  drawMarkup(pv, mk, ref) {
    const p = pv.page, L = pv.layers.marks;
    const col = mk.color || (mk.type === 'hl' ? [1, 0.92, 0.23] : [0.9, 0.1, 0.1]);
    for (const r of mk.rects) {
      const el = this.v.rectEl(p, r, mk.type === 'hl' ? 'mk-hl' : 'mk-line mk-' + mk.type);
      if (mk.type === 'hl') el.style.background = rgba(col, 1);
      else el.style.setProperty('--c', rgba(col, 1));
      L.appendChild(el);
    }
    if ((mk.text || ref.id === '@draft' || this.isOpen(p.id, ref, mk)) && mk.rects.length) {
      const d = rectToDisp(p, mk.rects[mk.rects.length - 1]);
      this.drawNoteIcon(pv, mk, ref, [d[2], d[1] - 9], false);
    }
  }

  drawText(pv, mk, ref) {
    const p = pv.page;
    const d = toDisp(p, mk.x, mk.y);
    const ang = (((mk.dir || 0) + (p.rot || 0)) % 360 + 360) % 360;
    const lines = linesOf(mk);
    const el = h('div', {
      class: 'mk-text ov-int', title: '두 번 눌러서 글자 고치기', dataset: { mark: ref.id },
      style: { left: d[0] + 'px', top: d[1] + 'px', width: mk.w + 'px', fontSize: mk.size + 'px', letterSpacing: (mk.sp || 0) + 'px', color: rgba(mk.color || [0, 0, 0], 1), transform: ang ? `rotate(${ang}deg)` : '', ...boxFontStyle(mk) }
    }, lines.join('\n'));
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const tool = this.tab.tool;
      if (tool !== 'select' && tool !== 'textedit') return;
      e.stopPropagation();
      e.preventDefault();
      this.tab.focusArea = 'view';
      this.tab.setTextSel(null);
      this.selectObject({ kind: 'text', pageId: p.id, refId: ref.id }, e.ctrlKey);
      this.v.scroller.focus({ preventScroll: true });
    });
    el.addEventListener('dblclick', e => {
      if (['select', 'textedit'].includes(this.tab.tool) && !e.ctrlKey) this.startEdit(p.id, ref, mk);
    });
    pv.layers.marks.appendChild(el);
  }

  // 메모 아이콘. free: 스티커 노트(끌어서 옮김), 아니면 글자에 붙은 메모
  drawNoteIcon(pv, mk, ref, at, free) {
    const t = this.tab, p = pv.page;
    const open = this.isOpen(p.id, ref, mk);
    const tip = mk.text ? (mk.text.length > 200 ? mk.text.slice(0, 200) + '…' : mk.text) : '메모';
    const b = h('button', {
      type: 'button', class: 'mk-note ov-int' + (free ? ' free' : '') + (open ? ' open' : ''), title: open ? '눌러서 접기' : tip, 'aria-label': '메모: ' + tip,
      dataset: { mark: ref.id }, style: { left: at[0] + 'px', top: at[1] + 'px', color: rgba(noteColor(mk), 1) }
    }, icon('noteFilled', 18));
    const toggle = () => {
      const select = t.tool === 'select' && ref.id !== '@draft';
      if (select) {
        t.focusArea = 'view';
        t.setTextSel(null);
        this.selectObject({ kind: 'note', pageId: p.id, refId: ref.id });
      }
      this.toggleNote(p.id, ref, mk, !select);
      if (select) this.v.scroller.focus({ preventScroll: true });
    };
    b.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      if (t.tool === 'eraser' && ref.id !== '@draft') return;
      e.stopPropagation();
      e.preventDefault();
      if (t.tool === 'eraser') { this.dropDraft(); return; }
      if (e.ctrlKey && t.tool === 'select' && ref.id !== '@draft') {
        t.focusArea = 'view';
        t.setTextSel(null);
        this.selectObject({ kind: 'note', pageId: p.id, refId: ref.id }, true);
        this.v.scroller.focus({ preventScroll: true });
        return;
      }
      const start = [mk.x, mk.y];
      let moved = false, cur = start;
      dragTrack(e, {
        threshold: 4, cursor: free ? 'move' : null,
        move: (ev, dx, dy) => {
          if (!free) return;
          moved = true;
          const s = toDisp(p, start[0], start[1]);
          const [W, H] = dispSize(p);
          const k = this.v.ppp, size = NOTE_SIZE / k;
          cur = fromDisp(p, clamp(s[0] + dx / k, 0, Math.max(0, W - size)), clamp(s[1] + dy / k, 0, Math.max(0, H - size)));
          const d = toDisp(p, cur[0], cur[1]);
          b.style.left = d[0] + 'px';
          b.style.top = d[1] + 'px';
          const card = this.cards.get(noteKey(p.id, ref.id));
          if (card) {
            this.noteDrag = { pageId: p.id, refId: ref.id, dx: cur[0] - start[0], dy: cur[1] - start[1] };
            this.placeCard(card);
          }
        },
        end: ev => {
          this.noteDrag = null;
          if (ev.type === 'pointercancel') { if (moved) this.redrawPage(p.id); return; }
          if (moved) {
            const patch = translateMark(mk, cur[0] - start[0], cur[1] - start[1]);
            patch.open = this.isOpen(p.id, ref, mk);
            this.updateNote(p.id, ref, patch);
          } else toggle();
        }
      });
    });
    b.addEventListener('click', e => { if (e.detail === 0) toggle(); });
    b.addEventListener('contextmenu', e => this.noteMenu(e, p.id, ref, mk, this.cards.get(noteKey(p.id, ref.id))));
    pv.layers.marks.appendChild(b);
  }

  // ───────────── 메모 카드 ─────────────
  isOpen(pageId, ref, mk) {
    return this.openState.get(noteKey(pageId, ref.id)) ?? !!mk.open;
  }

  remapNote(pageId, from, to) {
    if (from.id === to.id) return;
    const key = noteKey(pageId, from.id), next = noteKey(pageId, to.id);
    if (this.openState.has(key)) {
      this.openState.set(next, this.openState.get(key));
      this.openState.delete(key);
    }
    for (const object of this.objects) {
      if (object.pageId === pageId && object.refId === from.id) this.remapObject(object, from, to);
    }
    const c = this.cards.get(key);
    if (c) {
      this.cards.delete(key);
      this.cards.set(next, c);
      c.ref = to;
    }
  }

  updateNote(pageId, ref, patch) {
    if (ref.id === '@draft') {
      if (this.noteDraft) Object.assign(this.noteDraft.mk, patch);
      this.redrawPage(pageId);
      return ref;
    }
    return this.tab.groupUndo(() => {
      const next = this.tab.updateMark(pageId, ref, patch);
      this.remapNote(pageId, ref, next);
      return next;
    });
  }

  async noteMenu(e, pageId, ref, mk, card) {
    e.preventDefault(); e.stopPropagation();
    const ta = card?.ta, inText = ta && e.target === ta;
    const token = this.noteMenuToken = {};
    closeMenu();
    const selected = inText && ta.selectionStart !== ta.selectionEnd;
    const clipboard = inText ? await window.native.readText().catch(() => '') : '';
    if (token !== this.noteMenuToken || (card && !card.el.isConnected) || !this.tab.active) return;
    const currentRef = () => card?.ref || ref;
    const currentMark = () => card?.mk || mk;
    const textAction = async (cut = false) => {
      const start = ta.selectionStart, end = ta.selectionEnd;
      if (start === end) return;
      const value = ta.value;
      const copied = await window.native.copyText(value.slice(start, end)).catch(() => false);
      if (cut && copied && ta.isConnected && ta.value === value &&
          start === ta.selectionStart && end === ta.selectionEnd) this.replaceNoteText(ta, '');
    };
    const items = inText ? [
      { label: '잘라내기', icon: 'cut', hint: 'Ctrl+X', disabled: !selected, onClick: () => textAction(true) },
      { label: '복사', icon: 'copy', hint: 'Ctrl+C', disabled: !selected, onClick: () => textAction() },
      { label: '붙여넣기', icon: 'paste', hint: 'Ctrl+V', disabled: !clipboard, onClick: () => this.replaceNoteText(ta, clipboard) },
      { label: '모두 선택', icon: 'selectAll', hint: 'Ctrl+A', onClick: () => { ta.focus({ preventScroll: true }); ta.select(); } },
      '-'
    ] : [
      { label: '메모 내용 복사', icon: 'copy', onClick: () => window.native.copyText(ta?.value ?? currentMark().text ?? '') },
      '-'
    ];
    const current = rgbToHex(noteColor(mk));
    const swatches = NOTE_COLORS.map(([label, color]) => {
      const value = rgbToHex(color), active = value === current;
      return colorSwatch(value, label, active, () => {
        closeMenu();
        if (!active) this.updateNote(pageId, currentRef(), { color });
      });
    });
    const open = this.isOpen(pageId, ref, mk);
    const colors = h('div', { class: 'note-colors', role: 'group', 'aria-label': '메모 색' }, swatches);
    items.push({
      label: open ? '메모 접기' : '메모 펴기', icon: open ? 'zoomOut' : 'note',
      onClick: () => this.toggleNote(pageId, currentRef(), currentMark())
    });
    if (notePopupMoved(mk)) items.push({
      label: '원래 위치로', icon: 'undo', onClick: () => this.resetNotePosition(pageId, currentRef(), currentMark())
    });
    items.push('-', { content: colors }, '-', {
      label: mk.type === 'note' ? '메모 지우기' : '메모와 형광펜 지우기', icon: 'delete', onClick: () => {
        if (currentRef().id === '@draft') this.dropDraft();
        else this.tab.removeMark(pageId, currentRef());
      }
    });
    const t = this.tab, page = t.pageById(pageId);
    if (page && !t.gwannae?.state && !t.gwanoe?.state) items.push('-', this.v.pageContextItem(page));
    showMenu(items, { x: e.clientX, y: e.clientY }, {
      label: '메모', keepFocus: true, focus: !document.activeElement?.matches('.nc-ta')
    });
  }

  replaceNoteText(ta, text) {
    ta.focus({ preventScroll: true });
    // 입력란의 Ctrl+Z 이력과 편집 중인 줄바꿈을 유지한다.
    if (document.execCommand(text ? 'insertText' : 'delete', false, text)) return;
    ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  moveNoteCard(pageId, ref, pop, open) {
    const card = this.cards.get(noteKey(pageId, ref.id));
    const patch = { pop, open };
    if (card && ref.id !== '@draft') patch.text = card.ta.value.trim();
    this.updateNote(pageId, ref, patch);
  }

  resetNotePosition(pageId, ref, mk) {
    if (notePopupMoved(mk)) this.moveNoteCard(pageId, ref, defaultNotePopup(mk), this.isOpen(pageId, ref, mk));
  }

  toggleNote(pageId, ref, mk, focus = true) {
    const next = !this.isOpen(pageId, ref, mk), key = noteKey(pageId, ref.id);
    this.openState.set(key, next);
    if (next && ref.id !== '@draft') telemetry?.metric('use', 'note.act.open');
    if (!next) this.saveCard(this.cards.get(key));
    this.redrawPage(pageId);
    if (next && focus) this.cards.get(key)?.ta.focus({ preventScroll: true });
  }

  // 메모를 펴고 입력할 수 있게 한다(내용이 없는 형광펜에 메모를 붙일 때도 쓴다).
  openNote(pageId, ref) {
    const key = noteKey(pageId, ref.id);
    if (!this.openState.get(key)) telemetry?.metric('use', 'note.act.open');
    this.openState.set(key, true);
    this.redrawPage(pageId);
    this.cards.get(key)?.ta.focus({ preventScroll: true });
  }

  // 보이는 쪽의 펼친 메모 카드를 만들고 자리를 잡는다.
  layoutCards() {
    const v = this.v, t = this.tab;
    const want = new Map();
    for (const pv of v.views.values()) {
      const p = pv.page;
      const list = t.marksOf(p);
      if (this.noteDraft && this.noteDraft.pageId === p.id) list.push({ mark: this.noteDraft.mk, ref: { id: '@draft', base: null } });
      for (const { mark: mk, ref } of list) {
        const isNote = mk.type === 'note';
        if (!isNote && !isHighlighter(mk) && (!mk.rects?.length || mk.type === 'mask')) continue;
        if (this.preview?.pageId === p.id && this.preview.marks.get(ref.id) === null) continue;
        if (!this.isOpen(p.id, ref, mk)) continue;
        want.set(noteKey(p.id, ref.id), { pv, mk, ref, isNote });
      }
    }
    for (const [key, c] of this.cards) {
      if (!want.has(key)) {
        this.cards.delete(key);
        if (document.activeElement === c.ta && this.isOpen(c.pv.id, c.ref, c.mk) &&
          !(this.preview?.pageId === c.pv.id && this.preview.marks.get(c.ref.id) === null)) this.saveCard(c);
        c.el.remove(); c.link.remove();
      }
    }
    for (const [key, w] of want) {
      let c = this.cards.get(key);
      if (!c) { c = this.makeCard(w); this.cards.set(key, c); }
      c.pv = w.pv; c.mk = w.mk; c.ref = w.ref;
      const color = noteColor(w.mk);
      c.el.style.setProperty('--note-bg', rgba(color.map(v => 0.8 + v * 0.2), 1));
      c.el.style.setProperty('--note-border', rgba(color.map(v => v * 0.72), 1));
      if (document.activeElement !== c.ta && c.ta.value !== (w.mk.text || '')) { c.ta.value = w.mk.text || ''; this.fitCard(c); }
      this.placeCard(c);
    }
  }

  makeCard(w) {
    const t = this.tab;
    const ta = h('textarea', { class: 'nc-ta', placeholder: '메모를 입력하세요', spellcheck: false, rows: 1, 'aria-label': '메모 내용' });
    ta.value = w.mk.text || '';
    const fold = h('button', { type: 'button', class: 'nc-b', title: '접기', 'aria-label': '메모 접기' }, icon('zoomOut', 14));
    const del = h('button', { type: 'button', class: 'nc-b', title: '지우기', 'aria-label': '메모 지우기' }, icon('delete', 14));
    const grip = h('div', { class: 'nc-grip', title: '끌어서 옮기기 · 두 번 눌러 원래 위치로' });
    const el = h('div', { class: 'note-card' + (w.isNote ? '' : ' memo') }, grip, ta, h('div', { class: 'nc-acts' }, fold, del));
    const link = h('div', { class: 'note-link' });
    const c = { el, link, ta, pv: w.pv, mk: w.mk, ref: w.ref, isNote: w.isNote };
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('wheel', e => { if (ta.scrollHeight > ta.clientHeight + 1) e.stopPropagation(); }, { passive: true });
    el.addEventListener('contextmenu', e => this.noteMenu(e, c.pv.id, c.ref, c.mk, c));
    ta.addEventListener('pointerdown', e => { if (e.button === 2) e.preventDefault(); });
    ta.addEventListener('input', () => { this.fitCard(c); this.placeCard(c); });
    ta.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ta.blur(); if (c.ref.id !== '@draft') this.toggleNote(c.pv.id, c.ref, c.mk); }
      else if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); ta.blur(); }
    });
    ta.addEventListener('blur', () => this.saveCard(c));
    fold.addEventListener('click', () => this.toggleNote(c.pv.id, c.ref, c.mk));
    del.addEventListener('click', () => { if (c.ref.id === '@draft') this.dropDraft(); else t.removeMark(c.pv.id, c.ref); });
    grip.addEventListener('dblclick', () => this.resetNotePosition(c.pv.id, c.ref, c.mk));
    grip.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const g0 = this.v.geom.get(c.pv.id);
      if (!g0) return;
      const sx = parseFloat(el.style.left) || 0, sy = parseFloat(el.style.top) || 0;
      let nx = sx, ny = sy;
      dragTrack(e, {
        cursor: 'move', threshold: 4,
        move: (ev, dx, dy) => { nx = sx + dx; ny = sy + dy; el.style.left = nx + 'px'; el.style.top = ny + 'px'; this.placeLink(c, nx, ny); },
        end: (ev, moved) => {
          if (!moved) return;
          if (ev.type === 'pointercancel') { this.placeCard(c); return; }
          const g = this.v.geom.get(c.pv.id);
          if (!g) return;
          const pop = fromDisp(c.pv.page, (nx - g.x) / this.v.ppp, (ny - g.y) / this.v.ppp);
          this.moveNoteCard(c.pv.id, c.ref, pop, true);
        }
      });
    });
    this.cardLayer.appendChild(link);
    this.cardLayer.appendChild(el);
    this.fitCard(c);
    return c;
  }

  fitCard(c) {
    c.ta.style.height = 'auto';
    c.ta.style.height = Math.min(168, Math.max(22, c.ta.scrollHeight)) + 'px';
  }

  anchorOf(c, mk = c.mk) {
    const p = c.pv.page, g = this.v.geom.get(c.pv.id), k = this.v.ppp;
    if (!g) return null;
    if (c.isNote) { const d = toDisp(p, mk.x, mk.y); return [g.x + d[0] * k + NOTE_SIZE * 0.5, g.y + d[1] * k + NOTE_SIZE * 0.5, NOTE_SIZE * 0.5 + 4]; }
    const d = rectToDisp(p, mk.rects?.at(-1) || markBounds(mk));
    return [g.x + d[2] * k + 9, g.y + d[1] * k, 12];
  }

  placeCard(c) {
    const v = this.v, g = v.geom.get(c.pv.id), k = v.ppp;
    const drag = this.noteDrag;
    const mk = drag?.pageId === c.pv.id && drag.refId === c.ref.id ? translateMark(c.mk, drag.dx, drag.dy) : c.mk;
    const a = this.anchorOf(c, mk);
    if (!g || !a) { c.el.style.display = c.link.style.display = 'none'; return; }
    c.el.style.display = '';
    const ch = c.el.offsetHeight || 40;
    let x, y;
    const w = CARD_W;
    if (notePopupMoved(mk)) {
      const d = toDisp(c.pv.page, mk.pop[0], mk.pop[1]);
      x = g.x + d[0] * k; y = g.y + d[1] * k;
    } else {
      x = a[0] + a[2] + 2; y = a[1] - (c.isNote ? NOTE_SIZE * 0.5 : 0);
    }
    if (c.w !== w) { c.w = w; c.el.style.width = w + 'px'; this.fitCard(c); }
    x = clamp(x, 2, Math.max(2, v.contentW - w - 2));
    y = clamp(y, 2, Math.max(2, v.contentH - ch - 2));
    c.el.style.left = Math.round(x) + 'px';
    c.el.style.top = Math.round(y) + 'px';
    this.placeLink(c, x, y, a);
  }

  // 아이콘과 카드를 잇는 가는 선(카드가 떨어져 있을 때만)
  placeLink(c, x, y, a = this.anchorOf(c)) {
    if (!a) { c.link.style.display = 'none'; return; }
    const tx = x < a[0] ? x + (c.w || CARD_W) : x, ty = y + 12;
    const dx = tx - a[0], dy = ty - a[1], len = Math.hypot(dx, dy);
    if (len < a[2] + 14) { c.link.style.display = 'none'; return; }
    const ang = Math.atan2(dy, dx);
    c.link.style.display = '';
    c.link.style.left = (a[0] + Math.cos(ang) * a[2]) + 'px';
    c.link.style.top = (a[1] + Math.sin(ang) * a[2]) + 'px';
    c.link.style.width = (len - a[2]) + 'px';
    c.link.style.transform = `rotate(${ang}rad)`;
  }

  saveCard(c) {
    if (!c) return;
    const text = c.ta.value.trim();
    const t = this.tab;
    if (c.ref.id === '@draft') {
      const d = this.noteDraft;
      if (!d) return;
      if (!text) return;       // 빈 새 메모는 포커스를 잃어도 남겨 두고, 다른 곳을 누르면 버린다(closeDraft).
      this.noteDraft = null;
      telemetry?.metric('use', 'note.act.new');
      t.groupUndo(() => {
        const ref = t.addMark(d.pageId, Object.assign({}, d.mk, { text, open: this.isOpen(d.pageId, c.ref, d.mk) }));
        this.remapNote(d.pageId, c.ref, ref);
      });
      if (d.fromSel) t.setTextSel(null);
      return;
    }
    const p = t.pageById(c.pv.id), ent = p && t.findMark(p, c.ref.id);
    if (!ent) return;
    if (text === (ent.mark.text || '')) { if (!text && !c.isNote) this.openState.delete(noteKey(c.pv.id, c.ref.id)); return; }
    if (!text && c.isNote) { t.removeMark(c.pv.id, c.ref); return; }
    telemetry?.metric('use', 'note.act.edit');
    this.updateNote(c.pv.id, c.ref, { text, open: this.isOpen(c.pv.id, c.ref, c.mk) });
  }

  dropDraft() {
    const d = this.noteDraft;
    if (!d) return;
    this.noteDraft = null;
    telemetry?.metric('use', 'note.act.empty_close');
    this.openState.delete(noteKey(d.pageId, '@draft'));
    const pv = this.v.views.get(d.pageId);
    if (pv) this.draw(pv); else this.layoutCards();
  }

  // 새 메모 초안 정리: 내용이 있으면 넣고, 없으면 버린다.
  closeDraft() {
    if (!this.noteDraft) return;
    this.saveCard(this.cards.get(noteKey(this.noteDraft.pageId, '@draft')));
    if (this.noteDraft) this.dropDraft();
  }

  startNote(pageId, mk, fromSel) {
    this.closeDraft();
    this.noteDraft = { pageId, mk: Object.assign({ text: '', open: true }, mk), fromSel: !!fromSel };
    const pv = this.v.views.get(pageId);
    if (pv) this.draw(pv);
    const c = this.cards.get(noteKey(pageId, '@draft'));
    if (c) { c.ta.focus({ preventScroll: true }); requestAnimationFrame(() => { if (this.noteDraft && document.activeElement !== c.ta) c.ta.focus({ preventScroll: true }); }); }
  }

  // 선택한 글자에 붙는 메모(형광펜 주석 + 내용)
  memoFromSelection() {
    const t = this.tab, r = t.selRange();
    if (!r) return;
    const rects = rangeRects(r.info, r.lo, r.hi);
    if (!rects.length) return;
    this.hideBar();
    this.startNote(r.p.id, { type: 'hl', rects, color: MEMO_RGB }, true);
  }

  // ───────────── 포인터: 그리기·도형·형광펜·지우개 ─────────────
  pagePoint(pv, r, ev) {
    const p = pv.page, [dw, dh] = dispSize(p);
    const X = clamp((ev.clientX - r.left) / this.v.ppp, 0, dw), Y = clamp((ev.clientY - r.top) / this.v.ppp, 0, dh);
    return { X, Y, pt: fromDisp(p, X, Y) };
  }

  tempSvg(pv, hl) {
    const svg = vectorLayer(pv.page, 'mk-svg mk-live', hl);
    pv.layers.edit.appendChild(svg);
    return svg;
  }

  setStamp(stamp) {
    const t = this.tab;
    if (stamp) {
      if (t.tool !== 'select') t.setTool('select');
      t.setTextSel(null);
      this.selectObject(null);
      this.setHoverImage(null, -1);
    }
    this.stamp = stamp;
    if (!stamp) this.stampGhost(null);
    if (stamp || t.activeTool === 'stamp') t.setActiveTool(stamp ? 'stamp' : null);
    t.emit('stamp', stamp?.id);
  }

  // 찍기 전: 마지막 크기의 반투명 도장이 커서를 따라다닌다.
  stampGhost(hit) {
    const stamp = this.stamp;
    if (!hit || !stamp) { this.ghost?.remove(); this.ghost = null; return; }
    const p = hit.pv.page, w = stampWmm(stamp) * MM, hgt = w / (stamp.w / stamp.h);
    const rect = [hit.X - w / 2, hit.Y - hgt / 2, hit.X + w / 2, hit.Y + hgt / 2];
    const mk = { type: 'stamp', rect: [...fromDisp(p, rect[0], rect[1]), ...fromDisp(p, rect[2], rect[3])], png: stamp.png };
    const img = stampImage(p, mk, true);
    img.classList.add('mk-stamp-ghost');
    this.ghost?.remove();
    this.ghost = img;
    hit.pv.layers.edit.appendChild(img);
  }

  // 도장 목록의 도장을 표식으로 만든다. 글자 도장·결재란은 설정을 함께 넣어 찍은 뒤에도 글자를 고칠 수 있게 한다.
  stampMark(stamp, rect) {
    // 넣은 이미지: 도장 목록과 무관, 원래 크기(natural)를 기억해 「원본 비율로 되돌리기」에 쓴다.
    if (stamp.image) return { type: 'stamp', image: true, rect, png: stamp.png, natural: [stamp.w, stamp.h] };
    const mk = { type: 'stamp', stampId: stamp.id, rect, png: stamp.png };
    if (stamp.textSettings) mk.textSettings = structuredClone(stamp.textSettings);
    return mk;
  }

  // 끌어다 놓기: 놓은 자리를 가운데로 마지막 크기로 찍고 바로 고른다.
  dropStamp(stamp, hit) {
    const t = this.tab, p = hit.pv.page, [pw, ph] = dispSize(p);
    if (t.saving || t.disposed) return;
    let w = stampWmm(stamp) * MM, hgt = w / (stamp.w / stamp.h);
    const k = Math.min(1, pw / w, ph / hgt);
    w *= k; hgt *= k;
    const x = clamp(hit.X - w / 2, 0, pw - w), y = clamp(hit.Y - hgt / 2, 0, ph - hgt);
    const rect = [...fromDisp(p, x, y), ...fromDisp(p, x + w, y + hgt)];
    if (t.tool !== 'select') t.setTool('select');
    t.setTextSel(null);
    this.setStamp(null);
    const ref = t.addMark(p.id, this.stampMark(stamp, rect));
    if (stamp.image) {
      telemetry?.metric('use', 'imageins.act.add');
      telemetry?.metric('use', 'imageins.res.done');
    } else {
      telemetry?.metric('use', 'stamp.act.place');
      telemetry?.metric('use', 'stamp.res.done');
      t.panel?.markApplied('stamp');
      this.rememberStampUse(stamp);
    }
    t.focusArea = 'view';
    this.v.scroller.focus({ preventScroll: true });
    this.selectObject({ kind: 'stamp', pageId: p.id, refId: ref.id });
  }

  rememberStampUse(stamp, width) {
    window.native.stamps.setLastSize(stamp.id, width).catch(() => toastError('도장 사용 기록을 저장하지 못했습니다'));
  }

  stampDown(e, hit) {
    const t = this.tab, stamp = this.stamp, pv = hit.pv, p = pv.page;
    if (!stamp) return;
    e.preventDefault();
    this.stampGhost(null);
    const r = pv.el.getBoundingClientRect(), [pw, ph] = dispSize(p), ratio = stamp.w / stamp.h;
    const a = [hit.X, hit.Y];
    const rectAt = (ev, started) => {
      if (!started) {
        const w = stampWmm(stamp) * MM, hgt = w / ratio;
        return [a[0] - w / 2, a[1] - hgt / 2, a[0] + w / 2, a[1] + hgt / 2];
      }
      const { X, Y } = this.pagePoint(pv, r, ev);
      const dx = X - a[0], dy = Y - a[1];
      const boundX = dx < 0 ? a[0] : pw - a[0], boundY = dy < 0 ? a[1] : ph - a[1];
      const w = Math.min(Math.abs(dx) || Infinity, (Math.abs(dy) || Infinity) * ratio, boundX, boundY * ratio);
      if (!(w > 0) || (!dx && !dy)) return null;
      const x = a[0] + (dx < 0 ? -w : w), y = a[1] + (dy < 0 ? -w : w) / ratio;
      return [Math.min(a[0], x), Math.min(a[1], y), Math.max(a[0], x), Math.max(a[1], y)];
    };
    const make = rect => this.stampMark(stamp, [...fromDisp(p, rect[0], rect[1]), ...fromDisp(p, rect[2], rect[3])]);
    let preview;
    dragTrack(e, {
      cursor: 'crosshair', threshold: 3,
      move: ev => {
        preview?.remove();
        const rect = rectAt(ev, true);
        if (!rect || this.stamp !== stamp) return;
        preview = stampImage(p, make(rect), true);
        pv.layers.edit.appendChild(preview);
      },
      end: (ev, started) => {
        preview?.remove();
        if (ev.type === 'pointercancel' || this.stamp !== stamp) return;
        const rect = rectAt(ev, started);
        if (!rect) return;
        const ref = t.addMark(p.id, make(rect));
        stamp.lastWmm = (rect[2] - rect[0]) / MM;
        if (stamp.image) {
          telemetry?.metric('use', 'imageins.act.add');
          telemetry?.metric('use', 'imageins.res.done');
        } else {
          telemetry?.metric('use', 'stamp.act.place');
          telemetry?.metric('use', 'stamp.res.done');
          t.panel?.markApplied('stamp');
          this.rememberStampUse(stamp, stamp.lastWmm);
        }
        // 한 번 찍으면 찍은 도장을 바로 고른다(크기·회전 손잡이). Shift를 누른 채 찍으면 계속 찍는다.
        if (!ev.shiftKey && ref) {
          this.setStamp(null);
          this.selectObject({ kind: 'stamp', pageId: p.id, refId: ref.id });
        }
      }
    });
  }

  // 자유 곡선과 직선(펜 또는 형광펜)
  inkDown(e, hit, style) {
    const pv = hit.pv, p = pv.page;
    e.preventDefault();
    const r = pv.el.getBoundingClientRect();
    const hl = style.hl || style.opacity < 1;
    const svg = this.tempSvg(pv, hl);
    const attrs = { fill: 'none', stroke: style.color, 'stroke-width': style.width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-opacity': 1 };
    const path = svgEl('path', attrs);
    svg.appendChild(path);
    const disp = [hit.X, hit.Y], pts = [hit.x, hit.y];
    const a = [hit.X, hit.Y];
    let last = e, straight = false, endPt, holdAt, holdTimer;
    const drawLine = (ev, snap) => {
      clearTimeout(holdTimer);
      straight = true;
      let { X, Y } = this.pagePoint(pv, r, ev);
      if (snap) {
        const dx = X - a[0], dy = Y - a[1];
        const step = Math.PI / 4, ang = Math.round(Math.atan2(dy, dx) / step) * step;
        const ux = Math.cos(ang), uy = Math.sin(ang), [w, h] = dispSize(p);
        // 쪽 경계에서도 각도를 유지한다.
        const len = Math.min(Math.hypot(dx, dy),
          ux > 1e-8 ? (w - a[0]) / ux : ux < -1e-8 ? -a[0] / ux : Infinity,
          uy > 1e-8 ? (h - a[1]) / uy : uy < -1e-8 ? -a[1] / uy : Infinity);
        X = a[0] + ux * len; Y = a[1] + uy * len;
      }
      endPt = fromDisp(p, X, Y);
      path.setAttribute('d', smoothPath([...a, X, Y]));
    };
    const shiftDown = ev => { if (ev.key === 'Shift' && !ev.repeat) drawLine(last, true); };
    window.addEventListener('keydown', shiftDown, true);
    path.setAttribute('d', smoothPath(disp));
    if (e.shiftKey) drawLine(e, true);
    dragTrack(e, {
      cursor: 'none',
      move: ev => {
        last = ev;
        this.moveCursor(ev);
        if (straight || ev.shiftKey) { drawLine(ev, ev.shiftKey); return; }
        const evs = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
        for (const c of (evs.length ? evs : [ev])) {
          const q = this.pagePoint(pv, r, c);
          const n = disp.length;
          if (Math.hypot(q.X - disp[n - 2], q.Y - disp[n - 1]) < 0.3 / this.v.ppp) continue;
          disp.push(+q.X.toFixed(2), +q.Y.toFixed(2));
          pts.push(q.pt[0], q.pt[1]);
        }
        path.setAttribute('d', smoothPath(disp));
        if (!holdAt && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 10) return;
        if (holdAt && Math.hypot(ev.clientX - holdAt.clientX, ev.clientY - holdAt.clientY) <= 3) return;
        clearTimeout(holdTimer);
        holdAt = ev;
        holdTimer = setTimeout(() => {
          drawLine(last, last.shiftKey);
          path.animate([{ strokeWidth: style.width }, { strokeWidth: style.width * 1.25 }, { strokeWidth: style.width }], 150);
        }, 500);
      },
      end: ev => {
        clearTimeout(holdTimer);
        window.removeEventListener('keydown', shiftDown, true);
        svg.remove();
        if (ev.type === 'pointercancel') return;
        const s = straight ? [hit.x, hit.y, ...endPt] : simplify(pts, Math.min(0.6, 0.35 / this.tab.view.zoom));
        const mark = { type: 'ink', strokes: [s], color: hexToRgb(style.color), width: style.width, opacity: 1 };
        if (hl) mark.hl = true;
        this.tab.addMark(p.id, mark);
      }
    });
  }

  shapeDown(e, hit, shape) {
    const t = this.tab, pv = hit.pv, p = pv.page;
    e.preventDefault();
    const r = pv.el.getBoundingClientRect();
    const svg = this.tempSvg(pv);
    const a = [hit.x, hit.y];
    let b = a;
    const st = t.shapeStyle;
    const line = shape === 'line' || shape === 'arrow';
    const fill = !line && st.fill ? hexToRgb(st.fill) : null;
    const color = line ? hexToRgb(st.color || '#e81224') : (st.color === null && fill ? null : hexToRgb(st.color || '#e81224'));
    const strokeOpacity = st.strokeOpacity ?? st.opacity ?? 1;
    const fillOpacity = st.fillOpacity ?? st.opacity ?? 1;
    const base = { type: 'shape', shape, color, width: st.width, fill, opacity: strokeOpacity, fillOpacity, strokeOpacity, dash: st.dash };
    dragTrack(e, {
      cursor: 'crosshair',
      move: ev => {
        let q = this.pagePoint(pv, r, ev);
        if (ev.shiftKey) {
          // Shift: 정사각형·정원, 선은 45도 단위
          const A = toDisp(p, a[0], a[1]);
          let dx = q.X - A[0], dy = q.Y - A[1];
          if (shape === 'line' || shape === 'arrow') {
            const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), len = Math.hypot(dx, dy);
            dx = Math.cos(ang) * len; dy = Math.sin(ang) * len;
          } else { const m = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * m; dy = Math.sign(dy || 1) * m; }
          q = { pt: fromDisp(p, A[0] + dx, A[1] + dy) };
        }
        b = q.pt;
        clear(svg);
        drawVector(svg, p, Object.assign({ a, b }, base));
      },
      end: () => {
        svg.remove();
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 3) return;
        const ref = t.addMark(p.id, Object.assign({ a, b }, base));
        this.selectObject({ kind: 'shape', pageId: p.id, refId: ref.id });
      }
    });
  }

  // 끄는 동안 지워진 부분을 그려 보고, 손을 떼면 한 번에 반영한다.
  eraseDown(e, hit, firstRefId, onClick) {
    const t = this.tab, pv = hit.pv, p = pv.page;
    e.preventDefault();
    const r = pv.el.getBoundingClientRect();
    const list = t.marksOf(p), marks = new Map();
    const rad = t.eraser.size / 2 / this.v.ppp, part = t.eraser.mode === 'part';
    const test = (x, y, refId) => {
      let changed = false;
      for (const { mark, ref } of list) {
        const mk = marks.has(ref.id) ? marks.get(ref.id) : mark;
        if (!mk || (ref.id !== refId && !annotationHit(mk, x, y, rad))) continue;
        if (part && mk.type === 'ink') {
          const cut = eraseStrokes(mk.strokes, x, y, rad);
          if (!cut.changed) continue;
          marks.set(ref.id, cut.strokes.length ? Object.assign({}, mk, { strokes: cut.strokes }) : null);
        } else marks.set(ref.id, null);
        changed = true;
      }
      return changed;
    };
    const begin = () => {
      this.preview = { pageId: p.id, marks };
      if (test(hit.x, hit.y, firstRefId)) this.draw(pv);
    };
    if (!onClick) begin();
    let last = [hit.x, hit.y];
    dragTrack(e, {
      threshold: onClick ? 3 : 0,
      cursor: 'none',
      move: ev => {
        if (onClick && !this.rightErasing) {
          this.rightErasing = true;
          this.v.scroller.classList.add('drag-erase');
          begin();
        }
        const q = this.pagePoint(pv, r, ev).pt;
        // 빠르게 끌어도 빠뜨리지 않게 중간 지점도 본다.
        const steps = Math.max(1, Math.ceil(Math.hypot(q[0] - last[0], q[1] - last[1]) / (rad / 2)));
        let changed = false;
        for (let i = 1; i <= steps; i++) {
          if (test(last[0] + (q[0] - last[0]) * i / steps, last[1] + (q[1] - last[1]) * i / steps)) changed = true;
        }
        if (changed) this.draw(pv);
        last = q;
        this.moveCursor(ev);
      },
      end: (ev, moved) => {
        if (onClick && !moved) { if (ev.type !== 'pointercancel') onClick(ev); return; }
        this.preview = null;
        if (ev.type !== 'pointercancel' && marks.size) {
          telemetry?.metric('use', 'annot.eraser.apply');
          t.groupUndo(() => {
            const removed = [];
            for (const { ref } of list) {
              const mk = marks.get(ref.id);
              if (mk === null) removed.push(ref);
              else if (mk) t.updateMark(p.id, ref, { strokes: mk.strokes });
            }
            t.removeMarks(p.id, removed);
          }, false, '지우개');
        } else this.draw(pv);
        if (onClick) {
          this.rightErasing = false;
          this.v.scroller.classList.remove('drag-erase');
          this.v.onHover(ev);
        }
      }
    });
  }

  // 굵기·색이 보이는 원형 커서
  refreshCursor() {
    const e = this.lastPointer;
    if (!e) return;
    this.moveCursor({ ...e, target: document.elementFromPoint(e.clientX, e.clientY) });
  }

  moveCursor(e) {
    const t = this.tab, c = this.cursor;
    const { clientX, clientY } = e;
    const target = e.target?.isConnected ? e.target : document.elementFromPoint(clientX, clientY);
    if (!this.v.scroller.contains(target)) { this.lastPointer = null; c.style.display = 'none'; return; }
    this.lastPointer = { clientX, clientY, target };
    let d = 0, color = '', eraser = false;
    if (this.rightErasing || t.tool === 'eraser') { d = t.eraser.size; eraser = true; }
    else if (t.tool === 'pen') { d = t.pen.width * this.v.ppp; color = t.pen.color; }
    else if (t.tool === 'hl') { d = t.hlPen.width * this.v.ppp; color = t.hlPen.color; }
    const markTarget = eraser && target.closest?.('.mk-mask, .mk-note, .mk-text') && !target.closest('.mk-x');
    if (!d || this.v.spaceHeld || t.activeTool || (!markTarget && target.closest('.ov-int, .note-card, .fbar'))) { c.style.display = 'none'; return; }
    if (!eraser && t.tool === 'hl' && this.v.scroller.classList.contains('cur-text')) { c.style.display = 'none'; return; }
    d = Math.max(4, d);
    const er = this.v.el.getBoundingClientRect();
    c.style.display = 'block';
    c.style.width = c.style.height = d + 'px';
    c.style.left = (e.clientX - er.left - d / 2) + 'px';
    c.style.top = (e.clientY - er.top - d / 2) + 'px';
    c.className = 'pen-cursor' + (eraser ? ' eraser' : t.tool === 'hl' ? ' hl' : '');
    c.style.background = eraser ? '' : color;
  }

  // ───────────── 텍스트 상자 ─────────────
  textDown(e, hit) {
    const t = this.tab, p = hit.pv.page;
    e.preventDefault();
    if (this.edit) { this.commitEdit(); return; }
    const st = textStyle(t);
    const [dw] = dispSize(p);
    const w = clamp(dw - hit.X - 12, 60, 220);
    const X = clamp(hit.X, 2, Math.max(2, dw - w - 2)), Y = Math.max(2, hit.Y - st.size * 0.8);
    const xy = fromDisp(p, X, Y);
    this.startEdit(p.id, null, {
      type: 'text', x: xy[0], y: xy[1], w, dir: (360 - (p.rot || 0)) % 360,
      size: st.size, color: hexToRgb(st.color), sp: st.sp, font: st.font, bold: st.bold, italic: st.italic, text: ''
    });
  }

  startEdit(pageId, ref, mark) {
    this.commitEdit();
    this.closeDraft();
    this.selectObject(null);
    this.hideBar();
    const t = this.tab, pv = this.v.views.get(pageId);
    if (!pv) return;
    const p = pv.page;
    const mk = Object.assign({}, mark);
    const ta = h('textarea', { class: 'tx-ta', placeholder: '여기에 입력하세요…', spellcheck: false, rows: 1, 'aria-label': '넣을 글자' });
    ta.value = mk.text || '';
    const grip = h('div', { class: 'tx-grip ov-int', title: '끌어서 옮기기' }, icon('grip', 14));
    const wh = h('div', { class: 'tx-w ov-int', title: '끌어서 너비 조절' });
    const el = h('div', { class: 'tx-edit' }, grip, ta, wh);
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('contextmenu', e => e.stopPropagation());
    el.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
    const ang = () => ((((mk.dir || 0) + (p.rot || 0)) % 360) + 360) % 360;
    const apply = () => {
      const d = toDisp(p, mk.x, mk.y);
      el.style.left = d[0] + 'px';
      el.style.top = d[1] + 'px';
      el.style.width = mk.w + 'px';
      el.style.transform = ang() ? `rotate(${ang()}deg)` : '';
      ta.style.fontSize = mk.size + 'px';
      ta.style.letterSpacing = (mk.sp || 0) + 'px';
      ta.style.color = rgba(mk.color, 1);
      Object.assign(ta.style, boxFontStyle(mk));
      ta.style.height = 'auto';
      ta.style.height = Math.max(mk.size * TEXT_LH + TEXT_PAD * 2, ta.scrollHeight) + 'px';
    };
    ta.addEventListener('input', () => { mk.text = ta.value; ta.style.height = 'auto'; ta.style.height = Math.max(mk.size * TEXT_LH + TEXT_PAD * 2, ta.scrollHeight) + 'px'; });
    ta.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') this.finishTextSelection();
      else if (!this.textEdit.handleStyleKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
    });
    const dragBy = (ev, fn) => {
      if (ev.button !== 0) return;
      ev.preventDefault(); ev.stopPropagation();
      const start = { x: mk.x, y: mk.y, w: mk.w };
      const a = ang() * Math.PI / 180;
      dragTrack(ev, { cursor: fn === 'w' ? 'ew-resize' : 'move', move: (m, dx, dy) => {
        const k = this.v.ppp;
        if (fn === 'w') mk.w = clamp(start.w + (dx * Math.cos(a) + dy * Math.sin(a)) / k, 30, 2000);
        else {
          const s = toDisp(p, start.x, start.y);
          const q = fromDisp(p, s[0] + dx / k, s[1] + dy / k);
          mk.x = q[0]; mk.y = q[1];
        }
        apply();
      }, end: () => ta.focus() });
    };
    grip.addEventListener('pointerdown', e => dragBy(e, 'move'));
    wh.addEventListener('pointerdown', e => dragBy(e, 'w'));
    pv.layers.edit.appendChild(el);
    this.edit = { pageId, ref, refId: ref ? ref.id : null, mk, el, ta, orig: mark, apply };
    apply();
    if (ref) this.draw(pv);
    ta.focus({ preventScroll: true });
    if (ta.value) ta.setSelectionRange(ta.value.length, ta.value.length);
    t.emit('annotEdit');
  }

  setEditStyle(key, value) {
    this.textEdit.set(key, value);
  }

  commitEdit() {
    this.textEdit.finish(true);
    const ed = this.edit;
    if (!ed) return;
    this.edit = null;
    const t = this.tab;
    const mk = ed.mk;
    mk.text = ed.ta.value.replace(/\s+$/, '');
    ed.el.remove();
    closePopover();
    t.emit('annotEdit');
    if (!mk.text.trim()) {
      if (ed.ref) t.removeMark(ed.pageId, ed.ref);
      else this.redrawPage(ed.pageId);
      return;
    }
    const o = ed.orig, styles = ed.styles?.slice(0, ed.styleIndex + 1) || [];
    let ref = ed.ref;
    const save = base => {
      const data = { ...base, lines: wrapLines(base.text, base.size, base.sp, base.w, base) };
      if (ref) ref = t.updateMark(ed.pageId, ref, data);
      else ref = t.addMark(ed.pageId, data);
    };
    if (!ref) save({ ...mk, ...styles[0] });
    for (const style of styles.slice(1)) save({ ...(ed.ref ? o : mk), ...style });
    if (ed.ref && (o.text !== mk.text || o.x !== mk.x || o.y !== mk.y || o.w !== mk.w)) save(mk);
    if (!ed.ref && ref) {
      telemetry?.metric('use', 'textedit.act.box');
      telemetry?.metric('use', 'textedit.res.done');
      t.panel?.markApplied('textedit');
    } else if (ed.ref && (styles.length > 0 || o.text !== mk.text)) {
      telemetry?.metric('use', 'textedit.act.edit');
      telemetry?.metric('use', 'textedit.res.done');
      t.panel?.markApplied('textedit');
    }
    if (ed.ref && !styles.length && o.text === mk.text && o.x === mk.x && o.y === mk.y && o.w === mk.w) this.redrawPage(ed.pageId);
    return ref;
  }

  finishTextSelection() {
    const pageId = this.edit.pageId, ref = this.commitEdit();
    if (ref) this.selectObject({ kind: 'text', pageId, refId: ref.id });
    this.v.scroller.focus({ preventScroll: true });
  }

  cancelEdit() {
    this.textEdit.finish(false);
    const ed = this.edit;
    if (!ed) return;
    this.edit = null;
    ed.el.remove();
    closePopover();
    telemetry?.metric('use', 'textedit.res.cancel');
    this.tab.emit('annotEdit');
    this.redrawPage(ed.pageId);
  }

  redrawPage(pageId) {
    const pv = this.v.views.get(pageId);
    if (pv) this.draw(pv);
  }

  onDropView(pv) {
    if (this.textEdit.edit?.pageId === pv.id) this.textEdit.finish(true);
    if (this.edit && this.edit.pageId === pv.id) this.commitEdit();
  }

  // ───────────── 개체 선택 ─────────────
  get obj() { return this.objects.at(-1) || null; }

  objectEntry(object) {
    if (!object || object.kind === 'image') return null;
    const page = this.tab.pageById(object.pageId);
    if (!page) return null;
    const ent = this.tab.findMark(page, object.refId) || this.tab.findMark(page, object.baseRefId);
    return ent && { ...ent, object, page };
  }

  selectedObjects() {
    return this.objects.map(o => this.objectEntry(o)).filter(Boolean);
  }

  remapObject(object, from, to) {
    if (from.id === to.id) return;
    object.baseRefId = from.id;
    object.refId = to.id;
  }

  patchObject({ object, page, ref }, patch) {
    const next = this.tab.updateMark(page.id, ref, patch);
    if (object.kind === 'note') this.remapNote(page.id, ref, next);
    this.remapObject(object, ref, next);
    return next;
  }

  selectObject(o, additive = false) {
    if (!o && !this.objects.length) return;
    const prev = this.objects;
    this.nudge = null;
    if (additive) {
      const objects = this.selectedObjects();
      const has = objects.some(ent => ent.page.id === o.pageId && ent.ref.id === o.refId);
      this.objects = has ? objects.filter(ent => ent.page.id !== o.pageId || ent.ref.id !== o.refId).map(ent => ent.object)
        : [...objects.map(ent => ent.object), o];
    } else this.objects = o ? [o] : [];
    for (const id of new Set([...prev, ...this.objects].map(object => object.pageId))) {
      const pv = this.v.views.get(id);
      if (pv) this.drawObj(pv);
    }
    if (!o) { if (this.bar && this.bar.kind !== 'sel') this.hideBar(); }
    else if (o.kind === 'image') this.showImageBar(o);
    else if (o.kind === 'stamp' && this.objects.length === 1) this.showStampBar();
    else this.hideBar();
    this.tab.emit('object');
  }

  // 선택 테두리와 손잡이, 사진 위 점선
  drawObj(pv) {
    const L = pv.layers.obj;
    clear(L);
    for (const b of pv.layers.marks.querySelectorAll('.mk-note.chosen')) b.classList.remove('chosen');
    const t = this.tab, p = pv.page, o = this.obj;
    const hov = this.hoverImg;
    const info = t.infoCached(p);
    if (hov && hov.pageId === p.id && info && info.images[hov.n] && !(o && o.kind === 'image' && o.pageId === p.id && o.n === hov.n)) {
      L.appendChild(this.v.rectEl(p, info.images[hov.n], 'img-hover'));
    }
    if (o?.kind === 'image' && o.pageId === p.id) {
      if (info && info.images[o.n]) L.appendChild(this.v.rectEl(p, info.images[o.n], 'img-sel'));
    }
    for (const object of this.objects) {
      if (object.pageId !== p.id) continue;
      const ent = this.objectEntry(object);
      if (!ent || (this.preview?.pageId === p.id && this.preview.marks.get(ent.ref.id) === null)) continue;
      this.drawObject(pv, ent);
    }
  }

  drawObject(pv, ent) {
    const p = pv.page, L = pv.layers.obj, o = ent.object;
    const mk = ent.mark;
    if (o.kind === 'note') {
      for (const b of pv.layers.marks.querySelectorAll('.mk-note')) {
        if (b.dataset.mark === ent.ref.id) b.classList.add('chosen');
      }
      return;
    }
    if ((o.kind !== 'shape' && o.kind !== 'stamp') || this.objects.length > 1) {
      L.appendChild(this.v.rectEl(p, markBounds(mk), 'obj-box'));
      return;
    }
    const stamp = o.kind === 'stamp', line = mk.shape === 'line' || mk.shape === 'arrow';
    if (stamp) {
      const { w, hgt, matrix } = stampDisplay(p, mk);
      L.appendChild(h('div', { class: 'obj-box obj-stamp-box',
        style: { width: w + 'px', height: hgt + 'px', transform: `matrix(${matrix.join(',')})` } }));
      const [, , bx, by, x, y] = matrix;
      const gap = 26 / this.v.ppp, margin = 12 / this.v.ppp;
      const [pageW, pageH] = dispSize(p);
      const at = [clamp(x + matrix[0] * w / 2 - bx * gap, margin, pageW - margin),
        clamp(y + matrix[1] * w / 2 - by * gap, margin, pageH - margin)];
      const handle = h('div', { class: 'obj-rotate ov-int', style: { left: at[0] + 'px', top: at[1] + 'px' }, title: '끌어서 회전 (Shift: 15°씩)' },
        h('span', null, icon('rotateCw', 14)));
      handle.addEventListener('pointerdown', e => this.vectorDrag(e, pv, ent, 'rotate'));
      L.appendChild(handle);
    } else if (!line) L.appendChild(this.v.rectEl(p, markBounds(mk), 'obj-box'));
    const [x0, y0, x1, y1] = stamp ? markBounds({ type: 'stamp', rect: mk.rect }) : markBounds(mk);
    const pts = stamp ? [['a', [x0, y0]], ['b', [x1, y1]], ['ab', [x0, y1]], ['ba', [x1, y0]]]
      : line ? [['a', mk.a], ['b', mk.b]] : [['a', mk.a], ['b', mk.b], ['ab', [mk.a[0], mk.b[1]]], ['ba', [mk.b[0], mk.a[1]]]];
    for (const [key, pt] of pts) {
      const d = toDisp(p, ...(stamp ? stampPoint(mk.rect, mk.angle, pt) : pt));
      const hd = h('div', { class: 'obj-h ov-int', style: { left: d[0] + 'px', top: d[1] + 'px' }, title: '끌어서 크기 조절' }, h('span'));
      hd.addEventListener('pointerdown', e => this.vectorDrag(e, pv, ent, key));
      L.appendChild(hd);
    }
  }

  // key: 'a'|'b'|'ab'|'ba' 모서리, 'move' 전체 이동, 'rotate' 도장 회전
  vectorDrag(e, pv, ent, key) {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const t = this.tab, p = pv.page, mk = ent.mark;
    const r = pv.el.getBoundingClientRect();
    const s = this.pagePoint(pv, r, e).pt;
    let next = null;
    const stamp = mk.type === 'stamp';
    const rotating = key === 'rotate';
    const center = rotating && toDisp(p, (mk.rect[0] + mk.rect[2]) / 2, (mk.rect[1] + mk.rect[3]) / 2);
    const direction = ev => Math.atan2((ev.clientY - r.top) / this.v.ppp - center[1], (ev.clientX - r.left) / this.v.ppp - center[0]);
    const startAngle = rotating ? direction(e) : 0;
    const label = rotating && h('output', { class: 'obj-rotate-angle' });
    const live = stamp ? h('div', { class: 'mk-live' }) : this.tempSvg(pv, isHighlighter(mk));
    if (stamp) pv.layers.edit.appendChild(live);
    this.hideBar();
    dragTrack(e, {
      threshold: 2, cursor: rotating ? 'grabbing' : key === 'move' ? 'move' : 'crosshair',
      move: ev => {
        if (!next) {
          this.preview = { pageId: p.id, marks: new Map([[ent.ref.id, null]]) };
          this.draw(pv);
        }
        const q = this.pagePoint(pv, r, ev).pt;
        if (key === 'move') next = translateMark(mk, q[0] - s[0], q[1] - s[1]);
        else if (rotating) {
          const angle = (mk.angle || 0) + (direction(ev) - startAngle) * 180 / Math.PI;
          next = { ...mk, angle: stampAngle(ev.shiftKey ? Math.round(angle / 15) * 15 : angle) };
          label.value = Math.round(next.angle) + '°';
          label.style.left = (ev.clientX - r.left + 10) / this.v.ppp + 'px';
          label.style.top = (ev.clientY - r.top + 10) / this.v.ppp + 'px';
        } else if (stamp) next = { ...mk, rect: this.resizeStamp(mk, key, q) };
        else {
          const a = key === 'a' ? q : key === 'ab' ? [q[0], mk.a[1]] : key === 'ba' ? [mk.a[0], q[1]] : mk.a;
          const b = key === 'b' ? q : key === 'ab' ? [mk.b[0], q[1]] : key === 'ba' ? [q[0], mk.b[1]] : mk.b;
          next = Object.assign({}, mk, { a, b });
        }
        clear(live);
        if (stamp) live.appendChild(stampImage(p, next));
        else drawVector(live, p, next);
        if (label) live.appendChild(label);
      },
      end: ev => {
        live.remove();
        this.preview = null;
        const commit = next && ev.type !== 'pointercancel' && (!rotating || next.angle !== (mk.angle || 0));
        const nr = commit ? t.updateMark(p.id, ent.ref, next) : ent.ref;
        if (next && !commit) this.redrawPage(p.id);
        this.selectObject({ kind: mk.type, pageId: p.id, refId: nr.id });
      }
    });
  }

  resizeStamp({ rect, angle }, key, q) {
    q = stampPoint(rect, -angle, q);
    const [x0, y0, x1, y1] = markBounds({ type: 'stamp', rect });
    const sx = key === 'a' || key === 'ab' ? -1 : 1, sy = key === 'a' || key === 'ba' ? -1 : 1;
    const x = sx < 0 ? x1 : x0, y = sy < 0 ? y1 : y0;
    const w = x1 - x0, hgt = y1 - y0;
    const scale = Math.max(3 / Math.max(w, hgt), ((q[0] - x) * sx * w + (q[1] - y) * sy * hgt) / (w * w + hgt * hgt));
    const X = x + sx * w * scale, Y = y + sy * hgt * scale;
    const xs = [Math.min(x, X), Math.max(x, X)], ys = [Math.min(y, Y), Math.max(y, Y)];
    const ax = +(rect[0] > rect[2]), ay = +(rect[1] > rect[3]);
    const cx = (x + X) / 2, cy = (y + Y) / 2;
    const [rx, ry] = stampPoint(rect, angle, [cx, cy]);
    return [xs[ax] + rx - cx, ys[ay] + ry - cy, xs[1 - ax] + rx - cx, ys[1 - ay] + ry - cy];
  }

  // 벡터 주석을 사진이나 본문보다 먼저 선택한다.
  vectorAt(p, x, y) {
    const r = 2 / this.v.ppp, list = this.tab.marksOf(p);
    for (let i = list.length - 1; i >= 0; i--) {
      const mk = list[i].mark;
      if (mk.type === 'hl' || mk.type === 'stamp' ? markHit(mk, x, y, 0)
        : (mk.type === 'shape' || mk.type === 'ink') && annotationHit(mk, x, y, r)) return list[i];
    }
    return null;
  }

  selectDown(e, hit, onText) {
    const t = this.tab, pv = hit.pv, p = pv.page;
    const ent = this.vectorAt(p, hit.x, hit.y);
    if (ent) {
      t.setTextSel(null);
      this.v.downAt = null;
      this.v.scroller.focus({ preventScroll: true });
      this.selectObject({ kind: ent.mark.type, pageId: p.id, refId: ent.ref.id }, e.ctrlKey);
      if (!e.ctrlKey && ent.mark.type !== 'hl') this.vectorDrag(e, pv, ent, 'move');
      else e.preventDefault();
      return true;
    }
    if (onText) { this.selectObject(null); return false; }
    const n = this.imageAt(p, hit.x, hit.y);
    if (n >= 0) {
      e.preventDefault();
      t.setTextSel(null);
      this.selectObject({ kind: 'image', pageId: p.id, n });
      return true;
    }
    this.selectObject(null);
    return false;
  }

  offerMaskOcr(p) {
    const t = this.tab;
    if (t.ocrDeclined || t.ocrUnavailable) return false;
    const info = t.infoCached(p);
    if (info && !info.scan) return false;
    if (t.ocrPages.has(p.src + ':' + p.idx)) return false;
    t.offerOcr(p);
    return !!info?.scan;
  }

  imageAt(p, x, y) {
    const info = this.tab.infoCached(p);
    if (!info || !info.images) return -1;
    let best = -1, area = Infinity;
    info.images.forEach((b, i) => {
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return;
      const a = (b[2] - b[0]) * (b[3] - b[1]);
      if (a < area) { area = a; best = i; }
    });
    return best;
  }

  setHoverImage(pageId, n) {
    const cur = this.hoverImg;
    if ((cur ? cur.pageId + ':' + cur.n : '') === (n >= 0 ? pageId + ':' + n : '')) return;
    this.hoverImg = n >= 0 ? { pageId, n } : null;
    for (const id of new Set([cur && cur.pageId, pageId].filter(Boolean))) { const pv = this.v.views.get(id); if (pv) this.drawObj(pv); }
  }

  deleteObject() {
    const entries = this.selectedObjects();
    if (!entries.length) return false;
    this.selectObject(null);
    this.tab.groupUndo(() => {
      for (const { page, ref } of entries) this.tab.removeMark(page.id, ref);
    });
    return true;
  }

  copyObject() {
    const o = this.obj;
    if (!o || o.kind !== 'image') return false;
    const p = this.tab.pageById(o.pageId);
    if (p) this.tab.copyImageAt(p, o.n);
    return true;
  }

  // 화면 방향의 이동량을 페이지 좌표로 바꾸고, 붙일 때는 주석이 쪽 안에 오게 한다.
  offsetMark(p, mk, dx, dy, keepInside = false) {
    if (keepInside) {
      const [W, H] = dispSize(p);
      let [x0, y0, x1, y1] = rectToDisp(p, markBounds(mk));
      if (mk.type === 'note') {
        [x0, y0] = toDisp(p, mk.x, mk.y);
        x1 = x0 + NOTE_SIZE / this.v.ppp; y1 = y0 + NOTE_SIZE / this.v.ppp;
      } else if (mk.type === 'shape') {
        const width = mk.width || 1, margin = width / 2;
        if (mk.shape === 'arrow') {
          for (const [x, y] of arrowHead(toDisp(p, ...mk.a), toDisp(p, ...mk.b), width)) {
            x0 = Math.min(x0, x); y0 = Math.min(y0, y);
            x1 = Math.max(x1, x); y1 = Math.max(y1, y);
          }
        }
        x0 -= margin; y0 -= margin; x1 += margin; y1 += margin;
      }
      dx = clamp(dx, -x0, Math.max(-x0, W - x1));
      dy = clamp(dy, -y0, Math.max(-y0, H - y1));
    }
    const [x0, y0] = fromDisp(p, 0, 0), [x1, y1] = fromDisp(p, dx, dy);
    return translateMark(mk, x1 - x0, y1 - y0);
  }

  pasteMark(p, mark, kind, sourceRef, hit) {
    const t = this.tab;
    if (!p) return false;
    t.setTool('select');
    t.setTextSel(null);
    t.focusArea = 'view';
    this.v.scroller.focus({ preventScroll: true });
    let dx = 10, dy = 10;
    if (hit) {
      const [x0, y0, x1, y1] = rectToDisp(p, markBounds(mark));
      dx = hit.X - (x0 + x1) / 2;
      dy = hit.Y - (y0 + y1) / 2;
    }
    const shifted = this.offsetMark(p, structuredClone(mark), dx, dy, true);
    const ref = sourceRef?.base == null ? t.addMark(p.id, shifted) : t.groupUndo(() => {
      // 원본은 같은 위치에 새 마크로 바꾸고 복제본도 함께 넣는다.
      const replacement = t.updateMark(p.id, sourceRef, {});
      if (kind === 'note') this.remapNote(p.id, sourceRef, replacement);
      return t.addMark(p.id, shifted);
    });
    this.selectObject({ kind, pageId: p.id, refId: ref.id });
    return true;
  }

  copyMark(ent) {
    const t = this.tab, o = ent.object, mk = ent.mark;
    const mark = structuredClone(mk);
    if (o.kind === 'note') mark.open = this.isOpen(ent.page.id, ent.ref, mk);
    // 시스템에 이미 있던 그림과 복사 후 새로 가져온 그림을 구분한다.
    const clipboardImage = window.native.stampClipboard(true).catch(() => null);
    t.app.annotClip = { mark, kind: o.kind, clipboardImage };
    return true;
  }

  // 찍힌 도장 하나를 고른 상태의 동작(떠 있는 바·우클릭 메뉴 공용)
  stampEntry() {
    const o = this.obj;
    if (!o || o.kind !== 'stamp' || this.objects.length !== 1) return null;
    return this.objectEntry(o);
  }

  // 보이는 쪽 가운데(화면 가운데에 가까운 곳)에 이미지를 넣고 바로 고른다.
  insertImageCenter(stamp) {
    const t = this.tab, p = t.model.pages[t.cur], pv = p && this.v.views.get(p.id);
    if (!pv) return;
    const r = this.v.scroller.getBoundingClientRect();
    const hit = this.v.hitPage({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }, pv);
    this.dropStamp(stamp, hit);
  }

  async cropImage(ent) {
    telemetry?.metric('use', 'imageins.act.crop');
    const out = await cropDialog(ent.mark.png);
    if (!out) {
      telemetry?.metric('use', 'imageins.res.cancel');
      return;
    }
    const cur = this.objectEntry(ent.object);
    if (!cur || cur.mark !== ent.mark) return;
    const p = cur.page, dr = rectToDisp(p, cur.mark.rect);
    const cx = (dr[0] + dr[2]) / 2, cy = (dr[1] + dr[3]) / 2;
    const ww = Math.abs(dr[2] - dr[0]) * out.fw, hh = Math.abs(dr[3] - dr[1]) * out.fh;
    const rect = [...fromDisp(p, cx - ww / 2, cy - hh / 2), ...fromDisp(p, cx + ww / 2, cy + hh / 2)];
    const nr = this.tab.groupUndo(() => this.tab.updateMark(p.id, cur.ref, { png: out.png, natural: [out.w, out.h], rect }), false, '이미지 자르기');
    telemetry?.metric('use', 'imageins.res.done');
    this.selectObject({ kind: 'stamp', pageId: p.id, refId: nr.id });
  }

  imageOpacity(ent, anchor) {
    const now = ent.mark.opacity ?? 1;
    const set = v => {
      const cur = this.objectEntry(ent.object);
      if (!cur || (cur.mark.opacity ?? 1) === v) return;
      const nr = this.tab.groupUndo(() => this.tab.updateMark(cur.page.id, cur.ref, { opacity: v }), false, '이미지 투명도');
      this.selectObject({ kind: 'stamp', pageId: cur.page.id, refId: nr.id });
    };
    showMenu([100, 75, 50, 25].map(n => ({ label: n === 100 ? '불투명 (100%)' : `${n}%`, checked: Math.round(now * 100) === n, onClick: () => set(n / 100) })),
      anchor ? { anchor } : { x: innerWidth / 2, y: innerHeight / 2 }, { label: '투명도' });
  }

  // 회전 0°, 원래 그림 비율(폭 유지)
  resetImage(ent) {
    const cur = this.objectEntry(ent.object);
    if (!cur) return;
    const mk = cur.mark, p = cur.page, [nw, nh] = mk.natural || [1, 1];
    const dr = rectToDisp(p, mk.rect);
    const cx = (dr[0] + dr[2]) / 2, cy = (dr[1] + dr[3]) / 2, ww = Math.abs(dr[2] - dr[0]), hh = ww * nh / nw;
    const rect = [...fromDisp(p, cx - ww / 2, cy - hh / 2), ...fromDisp(p, cx + ww / 2, cy + hh / 2)];
    const nr = this.tab.groupUndo(() => this.tab.updateMark(p.id, cur.ref, { rect, angle: 0 }), false, '이미지 원본 비율');
    telemetry?.metric('use', 'imageins.act.reset');
    telemetry?.metric('use', 'imageins.res.done');
    this.selectObject({ kind: 'stamp', pageId: p.id, refId: nr.id });
  }

  stampMenuItems(ent) {
    const t = this.tab, clip = t.app.annotClip, editable = !!ent.mark.textSettings;
    return [
      { label: '잘라내기', icon: 'cut', hint: 'Ctrl+X', onClick: () => { this.copyMark(ent); this.deleteObject(); } },
      { label: '복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => this.copyMark(ent) },
      { label: '붙여넣기', icon: 'paste', hint: 'Ctrl+V', disabled: !clip, onClick: () => this.pasteMark(ent.page, clip.mark, clip.kind) },
      '-',
      ...(editable ? [{ label: '도장 수정', icon: 'textedit', hint: '두 번 클릭', onClick: () => this.editStampText(ent) }] : []),
      ...(ent.mark.image ? [
        { label: '자르기…', icon: 'crop', onClick: () => this.cropImage(ent) },
        { label: '투명도', icon: 'drop', onClick: () => this.imageOpacity(ent) },
        { label: '원본 비율로 되돌리기', icon: 'refresh', onClick: () => this.resetImage(ent) }
      ] : []),
      { label: '복제', icon: 'docCopy', hint: 'Ctrl+D', onClick: () => this.pasteMark(ent.page, ent.mark, 'stamp', ent.ref) },
      '-',
      { label: '삭제', icon: 'delete', hint: 'Delete', onClick: () => this.deleteObject() }
    ];
  }

  // 글자 도장·결재란 모달 수정. at: 누른 자리(화면 좌표) — 결재란은 그 칸의 입력 칸에 커서를 두고 모두 선택한다.
  async editStampText(ent, at) {
    const mk = ent.mark, s0 = mk.textSettings, t = this.tab, p = ent.page;
    if (!s0 || this.editingStamp) return;
    let focusCell = null;
    if (s0.kind === 'approval') {
      const L = approvalLayout(s0), { w, hgt, matrix } = stampDisplay(p, mk);
      focusCell = L.cells[0];
      if (at) {
        const [a, b, c, d, e, f] = matrix, det = a * d - b * c;
        const u = (d * (at[0] - e) - c * (at[1] - f)) / det, v = (-b * (at[0] - e) + a * (at[1] - f)) / det;
        const fx = u / w * L.width, fy = v / hgt * L.height;
        focusCell = L.cells.find(q => fx >= q.x && fx <= q.x + q.w && fy >= q.y && fy <= q.y + q.hitH) || focusCell;
      }
    }
    this.editingStamp = true;
    try {
      const result = await editPlacedStamp(t.app, s0, focusCell);
      if (!result) return;
      const norm = v => ({ ...v, whiteBg: !!v.whiteBg });
      if (JSON.stringify(norm(result.textSettings)) === JSON.stringify(norm(s0))) return;
      const cur = this.objectEntry(ent.object);
      if (!cur || cur.mark !== mk) return;
      const dr = rectToDisp(p, mk.rect);
      const cx = (dr[0] + dr[2]) / 2, cy = (dr[1] + dr[3]) / 2, hh = Math.abs(dr[3] - dr[1]);
      const ww = hh * (result.w / result.h);
      const rect = [...fromDisp(p, cx - ww / 2, cy - hh / 2), ...fromDisp(p, cx + ww / 2, cy + hh / 2)];
      const nr = t.groupUndo(() => t.updateMark(p.id, cur.ref, {
        png: result.png, textSettings: result.textSettings, rect
      }), false, '도장 수정');
      this.selectObject({ kind: 'stamp', pageId: p.id, refId: nr.id });
    } catch (err) {
      toastError('도장을 수정하지 못했습니다');
    } finally {
      this.editingStamp = false;
    }
  }

  // 찍힌 글자 도장·결재란의 색 바꾸기(목록의 원본은 그대로)
  async setStampColor(ent, color) {
    const t = this.tab, p = ent.page, mk = ent.mark;
    if (!mk.textSettings || mk.textSettings.color === color) return;
    try {
      const settings = { ...structuredClone(mk.textSettings), color };
      const r = await renderStamp(settings);
      const cur = this.objectEntry(ent.object);
      if (!cur || cur.mark !== mk) return;
      const nr = t.groupUndo(() => t.updateMark(p.id, cur.ref, { png: r.png, textSettings: settings }), false, '도장 색 바꾸기');
      this.selectObject({ kind: 'stamp', pageId: p.id, refId: nr.id });
    } catch (err) { toastError('도장 색을 바꾸지 못했습니다'); }
  }

  showStampBar() {
    const ent = this.stampEntry();
    if (!ent) return;
    const mk = ent.mark, items = [];
    let colorBar = null;
    if (mk.textSettings) {
      // 펜 색처럼: 고정 색 + 사용자 색 + (+)
      const fixed = mk.textSettings.kind === 'approval' ? STAMP_COLORS_APPROVAL : STAMP_COLORS_TEXT;
      const row = colorRow(this.tab.app, { colors: fixed, value: () => mk.textSettings.color, label: '도장 색',
        pick: color => this.setStampColor(ent, color),
        preview: () => ({ input: () => {}, commit: color => this.setStampColor(ent, color), cancel: () => {} }) });
      colorBar = row;
      items.push({ el: row.el }, '-');
      items.push({ icon: 'textedit', cap: '수정', title: '도장 수정 (두 번 클릭)', run: () => this.editStampText(ent) });
    }
    if (mk.image) {
      items.push({ icon: 'crop', cap: '자르기', title: '자르기', run: () => this.cropImage(ent) });
      items.push({ icon: 'drop', cap: '투명도', title: '투명도', run: b => this.imageOpacity(ent, b) });
      items.push({ icon: 'refresh', cap: '원래 비율', title: '원본 비율로 되돌리기', run: () => this.resetImage(ent) });
      items.push('-');
    }
    items.push({ icon: 'docCopy', cap: '복제', title: '복제 (Ctrl+D)', run: () => this.pasteMark(ent.page, mk, 'stamp', ent.ref) });
    items.push({ icon: 'delete', cap: '삭제', title: '삭제 (Delete)', run: () => this.deleteObject() });
    this.showBar('stamp', ent.page.id, markBounds(mk), items, mk.image ? '이미지' : '도장');
    this.stampColors = colorBar;
  }
  handleObjectKey(e, ctrl, key) {
    const t = this.tab, o = this.obj, clip = t.app.annotClip;
    if (ctrl && key === 'v' && clip) return this.pasteMark(t.model.pages[t.cur], clip.mark, clip.kind);
    if (!o || o.kind === 'image' || t.focusArea !== 'view') return false;
    const ent = this.objectEntry(o);
    if (!ent) return false;
    const p = ent.page;
    const mk = ent.mark;
    if (o.kind === 'textedit') {
      if (e.ctrlKey || e.altKey || e.metaKey) return false;
      if (key === 'Delete' || key === 'Backspace') return this.deleteObject();
      if (key === 'Escape') { this.selectObject(null); return true; }
      return false;
    }
    if (ctrl && key === 'c') return this.copyMark(ent);
    if (ctrl && key === 'x' && o.kind === 'stamp') { this.copyMark(ent); return this.deleteObject(); }
    if (ctrl && key === 'd') return this.pasteMark(p, o.kind === 'note' ? { ...mk, open: this.isOpen(p.id, ent.ref, mk) } : mk, o.kind, ent.ref);
    if (ctrl && mk.type === 'stamp' && this.objects.length === 1 && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      this.patchObject(ent, { angle: stampAngle((mk.angle || 0) + (key === 'ArrowLeft' ? -1 : 1)) });
      return true;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    if (key === 'Delete' || key === 'Backspace') return this.deleteObject();
    if (key === 'Escape') { this.selectObject(null); return true; }
    if (key === 'Enter' && o.kind === 'text') { this.startEdit(p.id, ent.ref, mk); return true; }
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
    if (!dir) return false;
    const time = performance.now(), prev = this.nudge;
    const merge = prev?.model === t.model && prev.pageId === p.id && prev.refId === o.refId && time - prev.time <= 1000;
    const step = e.shiftKey ? 10 : 1;
    const patch = this.offsetMark(p, mk, dir[0] * step, dir[1] * step);
    const next = t.groupUndo(() => {
      return this.patchObject(ent, patch);
    }, merge);
    this.nudge = { model: t.model, pageId: p.id, refId: next.id, time };
    return true;
  }

  // Esc: 편집 중인 것부터 차례로 닫는다. 처리했으면 true
  escape() {
    if (this.textEdit.finish(false, true)) return true;
    if (this.edit) { this.finishTextSelection(); return true; }
    if (this.noteDraft) { this.closeDraft(); return true; }
    if (this.obj) { this.selectObject(null); return true; }
    if (this.bar) { this.hideBar(); return false; }
    return false;
  }

  // ───────────── 플로팅 바 ─────────────
  hideBar() {
    this.stampColors?.close();
    this.stampColors = null;
    if (!this.bar) return;
    this.bar.el.remove();
    this.bar = null;
  }

  // rect: 페이지 좌표 사각형. 그 위쪽(자리가 없으면 아래쪽)에 놓는다.
  showBar(kind, pageId, rect, items, label) {
    this.hideBar();
    // 단추마다 cap(짧은 이름)이 있으면 아이콘 아래에 작은 글자로 보인다
    const capt = items.some(it => it && it.cap);
    const el = h('div', { class: 'fbar' + (capt ? ' capt' : ''), role: 'toolbar', 'aria-label': label || '개체 도구' });
    for (const it of items) {
      if (it === '-') { el.appendChild(h('span', { class: 'fb-sep' })); continue; }
      if (it.el) { el.appendChild(it.el); continue; }
      const b = h('button', { type: 'button', class: 'fb-b', title: it.title, 'aria-label': it.title }, icon(it.icon, 18),
        it.cap ? h('span', { class: 'fb-cap', 'aria-hidden': 'true' }, it.cap) : it.text ? h('span', null, it.text) : null);
      b.addEventListener('click', e => { e.stopPropagation(); it.run(b); });
      el.appendChild(b);
    }
    if (label && !capt) el.appendChild(h('span', { class: 'fb-label' }, label));
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
    this.v.content.appendChild(el);
    this.bar = { el, kind, pageId, rect };
    this.placeBar();
  }

  placeBar() {
    const b = this.bar;
    if (!b) return;
    const v = this.v, pv = v.views.get(b.pageId), g = v.geom.get(b.pageId);
    if (!pv || !g) { b.el.style.display = 'none'; return; }
    b.el.style.display = '';
    const d = rectToDisp(pv.page, b.rect), k = v.ppp;
    const w = b.el.offsetWidth, hh = b.el.offsetHeight;
    let x = g.x + d[2] * k - w, y = g.y + d[1] * k - hh - 8;
    if (b.kind === 'sel' || b.kind === 'stamp') x = g.x + (d[0] + d[2]) / 2 * k - w / 2;
    const top = v.scroller.scrollTop + 4;
    const bottom = v.scroller.scrollTop + v.scroller.clientHeight - hh - 64;
    // 도장은 위쪽에 회전 손잡이가 있으므로 아래에 놓는다(자리가 없으면 위).
    if (b.kind === 'stamp') y = g.y + d[3] * k + 12 > bottom ? g.y + d[1] * k - hh - 34 : g.y + d[3] * k + 12;
    else if (y < top) y = Math.min(g.y + d[3] * k + 8, bottom);
    b.el.style.left = Math.round(clamp(x, 4, Math.max(4, v.contentW - w - 4))) + 'px';
    b.el.style.top = Math.round(Math.max(4, y)) + 'px';
  }

  showSelBar() {
    const t = this.tab, r = t.selRange();
    if (!r || t.tool !== 'select') { if (this.bar && this.bar.kind === 'sel') this.hideBar(); return; }
    const rects = rangeRects(r.info, r.lo, r.hi);
    if (!rects.length) return;
    const b = markBounds({ rects });
    const edit = this.v.selectionEdit(r);
    this.showBar('sel', r.p.id, b, [
      // 순서: 복사·수정 | 밑줄·취소선 | 형광펜·메모·가리기
      { icon: 'copy', cap: '복사', title: '복사 (Ctrl+C)', run: () => { t.copySelection(); this.hideBar(); toast('복사했습니다', { timeout: 1500 }); } },
      ...(edit ? [{ icon: 'textedit', cap: '수정', title: '텍스트 수정', run: edit }] : []),
      '-',
      { icon: 'underline', cap: '밑줄', title: '밑줄', run: () => { this.hideBar(); t.markSelection('ul'); } },
      { icon: 'strike', cap: '취소선', title: '취소선', run: () => { this.hideBar(); t.markSelection('st'); } },
      '-',
      { icon: 'highlight', cap: '형광펜', title: '형광펜', run: () => { this.hideBar(); t.markSelection('hl'); } },
      { icon: 'note', cap: '메모', title: '메모', run: () => this.memoFromSelection() },
      { icon: 'mask', cap: '가리기', title: '가리기 (저장할 때 내용 삭제)', run: () => { this.hideBar(); t.markSelection('mask'); } }
    ], '선택한 글자');
  }

  showImageBar(o) {
    const t = this.tab, p = t.pageById(o.pageId), info = t.infoCached(p);
    if (!p || !info || !info.images[o.n]) return;
    const rect = info.images[o.n];
    this.showBar('image', o.pageId, rect, [
      { icon: 'copy', cap: '복사', title: '이미지 복사 (Ctrl+C)', run: () => t.copyImageAt(p, o.n) },
      { icon: 'download', cap: '저장', title: '이미지 저장…', run: () => t.saveImageAt(p, o.n) },
      { icon: 'expand', cap: '크게 보기', title: '크게 보기', run: () => this.lightbox(p, o.n) },
      { icon: 'mask', cap: '가리기', title: '이미지 가리기 (저장할 때 삭제)', run: () => { this.selectObject(null); t.addMark(p.id, { type: 'mask', rects: [rect.slice()] }); telemetry?.metric('use', 'mask.mode.manual'); } }
    ], '이미지');
  }

  async lightbox(p, n) {
    try {
      const r = await this.tab.engine.call('extractImage', { src: p.src, idx: p.idx, n });
      const url = URL.createObjectURL(new Blob([r.bytes], { type: 'image/png' }));
      const img = h('img', { class: 'lb-img', src: url, alt: '문서 안의 이미지' });
      const d = openDialog({
        title: `이미지 · ${r.w} × ${r.h}px`, cls: 'lightbox', width: Math.min(window.innerWidth - 60, Math.max(420, r.w + 48)),
        content: h('div', { class: 'lb-wrap' }, img),
        buttons: [{ label: '닫기', value: null, kind: 'primary' }, { label: '저장…', value: 'save' }, { label: '복사', value: 'copy' }]
      });
      const v = await d.result;
      URL.revokeObjectURL(url);
      if (v === 'save') this.tab.saveImageAt(p, n);
      else if (v === 'copy') this.tab.copyImageAt(p, n);
    } catch (e) {
      toastError('이미지를 열지 못했습니다');
    }
  }
}
