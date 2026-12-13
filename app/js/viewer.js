// 문서 보기: 배치, 확대·축소, 스크롤, 렌더 캐시, 텍스트 선택, 주석·도구 오버레이.
import { h, icon, clamp, rafThrottle, debounce, showMenu, closeMenu, dragTrack, clear, iconButton, confirmBox, toast, toastError, GRID_COLORS, MAIN_COLORS } from './ui.js';
import { AnnotLayer, isHighlighter } from './annot.js';
import { dispSize, pageBox, toDisp, fromDisp, rectToDisp, rectFromDisp, pageKey, wmPositions, pnumText, pnumAnchor, pnumFor, hexToRgb, rgbToHex } from './engine/shared.js';
import { rangeRects } from './engine/textfind.js';
import { HIGHLIGHT_COLORS, STROKE_WIDTH } from './optbar.js';
import { pngURL } from './stamp.js';
import { sortStamps } from './stamptext.js';
import { telemetry } from './telemetry.js';

// 메뉴에 보일 색 이름: 색상값으로 대략의 우리말 이름을 붙인다(예: 노랑, 연한 파랑).
function colorName(hex) {
  const [r, g, b] = hexToRgb(hex);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (d < 0.08) return l < 0.12 ? '검정' : l > 0.92 ? '흰색' : l > 0.6 ? '연한 회색' : l < 0.35 ? '진한 회색' : '회색';
  const s = d / (1 - Math.abs(2 * l - 1));
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue >= 15 && hue < 45 && l < 0.45) return '갈색';
  const base = hue < 15 || hue >= 340 ? '빨강' : hue < 45 ? '주황' : hue < 65 ? '노랑' : hue < 100 ? '연두'
    : hue < 160 ? '초록' : hue < 185 ? '청록' : hue < 202 ? '하늘' : hue < 245 ? '파랑' : hue < 275 ? '남색'
    : hue < 295 ? '보라' : hue < 315 ? '자주' : '분홍';
  return (l > 0.72 || s < 0.35 && l > 0.55 ? '연한 ' : l < 0.3 ? '진한 ' : '') + base;
}

const PT = 96 / 72;
const GAP = 8, ROW_GAP = 12, PAD_X = 16, PAD_T = 12, BAR_H = 56, SB = 10;
const MIN_Z = 0.1, MAX_Z = 16;
// 스캔 문서 정리의 쪽 둘레 반원: 쪽을 감싼 원과의 틈, 눈금·숫자 두께, 보이는 범위(위쪽 0° 기준 ±)
const ARC_GAP = 14, ARC_OUT = 40, ARC_SPAN = 50, ARC_MAX = 45;
const ZOOM_LIST = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MAX_PIXELS = 7e6;
const PAGE_CACHE_PIXELS = 36e6;
export const HL_COLOR = [1, 0.92, 0.23];
export const NOTE_COLOR = [1, 0.78, 0.36];

function rowAt(ys, y) {
  let lo = 0, hi = ys.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ys[mid] <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}

class BitmapCache {
  constructor(budget) {
    this.budget = budget;
    this.map = new Map();
    this.total = 0;
  }
  key(k, scale) { return k + '@' + scale.toFixed(4); }
  get(k, scale) {
    const id = this.key(k, scale);
    const e = this.map.get(id);
    if (!e) return null;
    this.map.delete(id);
    this.map.set(id, e);
    return e.bitmap;
  }
  any(k) {
    let best = null;
    for (const e of this.map.values()) if (e.k === k && (!best || e.scale > best.scale)) best = e;
    return best ? best.bitmap : null;
  }
  put(k, scale, bitmap) {
    const id = this.key(k, scale);
    const old = this.map.get(id);
    if (old) { this.total -= old.px; this.map.delete(id); try { old.bitmap.close(); } catch (e) { /* 무시 */ } }
    const px = bitmap.width * bitmap.height;
    this.map.set(id, { k, scale, bitmap, px });
    this.total += px;
    this.trim();
  }
  trim() {
    while (this.total > this.budget) {
      const first = this.map.keys().next().value;
      const e = this.map.get(first);
      this.map.delete(first);
      this.total -= e.px;
      try { e.bitmap.close(); } catch (x) { /* 무시 */ }
    }
  }
  clear() {
    for (const e of this.map.values()) { try { e.bitmap.close(); } catch (x) { /* 무시 */ } }
    this.map.clear();
    this.total = 0;
  }
}

export function indexInfo(info) {
  const L = info.lines.length / 4;
  const ls = new Int32Array(L).fill(-1), le = new Int32Array(L).fill(-1);
  const chars = info.chars, lineOf = info.lineOf;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\n') continue;
    const ln = lineOf[i];
    if (ls[ln] < 0) ls[ln] = i;
    le[ln] = i + 1;
  }
  info.ls = ls;
  info.le = le;
  return info;
}

export function hitChar(info, x, y, loose) {
  if (!info || !info.ls) return null;
  if (info.ocrLayout) {
    info = info.ocrLayout;
    [x, y] = toDisp(info.page, x, y);
  }
  const L = info.lines, n = L.length / 4;
  // 글줄 상자를 조금 넓혀 판정한다(위아래 줄 높이의 45%, 좌우 60%). 글자 가장자리에 걸친 포인터도 글줄로 잡는다.
  let best = -1, bestD = Infinity;
  for (let l = 0; l < n; l++) {
    if (info.ls[l] < 0) continue;
    const x0 = L[l * 4], y0 = L[l * 4 + 1], x1 = L[l * 4 + 2], y1 = L[l * 4 + 3];
    if (x >= x0 - 1 && x <= x1 + 1 && y >= y0 && y <= y1) { best = l; bestD = 0; break; }
    const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
    const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
    const lh = y1 - y0;
    if (!loose && (dy > Math.min(lh * 0.45, 9) || dx > Math.min(lh * 0.6, 12))) continue;
    const d = dy * 4 + dx;
    if (d < bestD) { bestD = d; best = l; }
  }
  if (best < 0) return null;
  let ci = info.ls[best], cd = Infinity;
  const r = info.rects;
  for (let i = info.ls[best]; i < info.le[best]; i++) {
    const mid = (r[i * 4] + r[i * 4 + 2]) / 2;
    const d = Math.abs(x - mid);
    if (d < cd) { cd = d; ci = i; }
  }
  const after = x > (r[ci * 4] + r[ci * 4 + 2]) / 2;
  return { line: best, index: ci, caret: ci + (after ? 1 : 0), exact: bestD === 0 };
}

function rgba(c, a) {
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
}

export class Viewer {
  constructor(tab) {
    this.tab = tab;
    this.firstPaintPending = true;
    this.geom = new Map();
    this.views = new Map();
    this.rows = [];
    this.rowY = [];
    this.cache = new BitmapCache(PAGE_CACHE_PIXELS);
    this.bitmapGeneration = 0;
    this.sideScrollTop = 0;
    this.ppp = PT;
    this.pre = new Map();
    this.spaceHeld = false;
    this.edgeAcc = 0;
    this.lastScrollMove = 0;
    this.lastZoomMove = 0;
    this.lastWheel = 0;

    this.content = h('div', { class: 'v-content' });
    this.scroller = h('div', { class: 'v-scroll', tabIndex: -1 }, this.content);
    this.findRange = h('div', { class: 'v-find-range', hidden: true, 'aria-hidden': 'true' });
    this.findTrack = h('canvas', { class: 'v-find-track', width: SB, hidden: true, 'aria-hidden': 'true' });
    this.findTrack.addEventListener('click', e => {
      const hit = this.findTrackHits[Math.floor(e.offsetY)];
      if (hit >= 0 && this.findTrackResults === this.tab.find?.results) this.tab.finder.go(hit, false, this.findTrackResults);
    });
    this.drawFindTrackSoon = rafThrottle(() => this.drawFindTrack());
    this.bar = this.buildBar();
    this.ocrStatus = h('span', { role: 'status' });
    const stopOcr = iconButton('dismiss16', '글자 인식 중지', () => tab.stopOcr(true));
    stopOcr.setAttribute('aria-label', '글자 인식 중지');
    this.ocrProgress = h('div', { class: 'v-ocr', hidden: true }, this.ocrStatus, stopOcr);
    this.anchorEl = h('div', { class: 'v-autoscroll' }, icon('scroll', 20));
    this.hintEl = h('div', { class: 'v-hint', role: 'status' });
    this.el = h('div', { class: 'viewer' }, this.scroller, this.findRange, this.findTrack, this.bar, this.ocrProgress, this.anchorEl, this.hintEl);
    this.an = new AnnotLayer(this);

    this.syncSoon = rafThrottle(() => this.sync());
    this.renderSoon = debounce(() => this.requestRenders(), 85);
    this.detailSoon = debounce(() => this.requestRenders(true), 70);

    this.scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.scroller.addEventListener('wheel', e => this.onWheel(e), { passive: false });
    this.scroller.addEventListener('pointerdown', () => { this.rightEraseGesture = false; }, true);
    this.scroller.addEventListener('pointerdown', e => this.onPointerDown(e));
    this.scroller.addEventListener('pointermove', rafThrottle(e => {
      if (this.scroller.matches(':hover')) this.onHover(e);
    }));
    this.scroller.addEventListener('click', e => this.onClick(e));
    this.onKeyUp = e => { if (e.key === ' ' || e.code === 'Space') this.spaceUp(); };
    this.onBlur = () => { if (this.spaceHeld) this.spaceUp(true); };
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.onBlur);
    this.scroller.addEventListener('dblclick', e => this.onDblClick(e));
    // 도장 패널의 카드를 본문으로 끌어다 놓으면 그 자리에 찍는다(tools.js STAMP_DRAG_TYPE).
    const stampDrag = e => e.dataTransfer?.types.includes('application/x-onpdf-stamp');
    this.scroller.addEventListener('dragover', e => {
      if (!stampDrag(e) || !this.hitPage(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    this.scroller.addEventListener('drop', e => {
      if (!stampDrag(e)) return;
      e.preventDefault();
      const stamp = this.tab.app.dragStamp, hit = this.hitPage(e);
      if (stamp && hit && stamp.id === e.dataTransfer.getData('application/x-onpdf-stamp')) this.an.dropStamp(stamp, hit);
    });
    this.scroller.addEventListener('contextmenu', e => {
      if (e.button === 2 && this.rightEraseGesture) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
    this.scroller.addEventListener('contextmenu', e => this.onContextMenu(e));
    this.scroller.addEventListener('auxclick', e => { if (e.button === 1) e.preventDefault(); });
    this.ro = new ResizeObserver(() => {
      this.onResize();
      if (this.tab.finder?.isOpen && this.el.clientWidth) this.tab.finder.place();
    });
    this.ro.observe(this.el);

    const t = tab;
    this.offs = [
      t.on('model', () => this.onModel()),
      t.on('cur', from => {
        if (from !== 'viewer' && from !== 'sideBySide') {
          this.showCur();
          t.app.syncSideBySideScroll(t);
        }
        this.updateBar();
        this.an.textEdit.offerOcr();
      }),
      t.on('view', () => { this.layout(false); this.showCur(); this.updateBar(); }),
      t.on('tool', reason => {
        if (reason !== 'settings') this.updateCursor();
        this.redrawAll();
        if (reason === 'settings') this.an.refreshCursor();
      }),
      t.on('info', key => { for (const pv of this.views.values()) if (pv.page.src + ':' + pv.page.idx === key) this.drawMarks(pv); }),
      t.on('textsel', () => { this.redrawLayer('sel'); if (!t.textSel || !this.selecting) this.an.showSelBar(); }),
      t.on('find', () => { this.redrawLayer('find'); this.drawFindTrackSoon(); }),
      t.on('draft', () => this.redrawLayer('tool')),
      t.on('sel', () => { if (t.draft) this.redrawLayer('tool'); })
    ];
  }

  dispose() {
    this.ro.disconnect();
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.onBlur);
    for (const off of this.offs) off();
    this.discardBitmaps();
    this.stopAutoScroll();
  }

  discardBitmaps() {
    this.bitmapGeneration++;
    for (const pv of this.views.values()) this.dropView(pv);
    this.views.clear();
    for (const job of this.pre.values()) job.cancel();
    this.pre.clear();
    this.cache.clear();
  }

  setCacheShare(count) {
    this.cache.budget = PAGE_CACHE_PIXELS / count;
    this.cache.trim();
  }

  // ───────────── 하단 바 ─────────────
  showOcrProgress(current, total) {
    this.ocrProgress.hidden = !total;
    this.ocrStatus.textContent = total ? `글자 인식 중 ${current}/${total}` : '';
  }

  buildBar() {
    this.pageInput = h('input', { class: 'vb-in vb-page', type: 'text', title: '페이지 이동 (Alt+G)', 'aria-label': '페이지 이동', spellcheck: false });
    this.pageTotal = h('span', { class: 'vb-total' });
    this.zoomInput = h('input', { class: 'vb-in vb-zoom', type: 'text', title: '배율 입력 (Ctrl+0 맞춤 · Ctrl+1 100% · Ctrl+2 너비)', 'aria-label': '배율', spellcheck: false });
    const commitPage = () => {
      const n = parseInt(this.pageInput.value, 10);
      if (Number.isFinite(n)) this.tab.setCur(clamp(n - 1, 0, this.tab.model.pages.length - 1));
      this.updateBar();
    };
    this.pageInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { commitPage(); this.pageInput.blur(); } else if (e.key === 'Escape') { this.updateBar(); this.pageInput.blur(); }
    });
    this.pageInput.addEventListener('blur', () => this.updateBar());
    this.pageInput.addEventListener('focus', () => this.pageInput.select());
    const commitZoom = () => {
      const n = parseFloat(String(this.zoomInput.value).replace('%', ''));
      if (Number.isFinite(n) && n > 0) this.setZoom(clamp(n / 100, MIN_Z, MAX_Z), 'custom');
      this.updateBar();
    };
    this.zoomInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { commitZoom(); this.zoomInput.blur(); } else if (e.key === 'Escape') { this.updateBar(); this.zoomInput.blur(); }
    });
    this.zoomInput.addEventListener('blur', () => this.updateBar());
    this.zoomInput.addEventListener('focus', () => this.zoomInput.select());
    this.zoomArrow = h('button', { type: 'button', class: 'vb-arrow', title: '배율·맞춤 선택', 'aria-label': '배율·맞춤 선택', onclick: () => this.zoomMenu() }, icon('chevDown16', 12));
    this.viewBtn = h('button', { type: 'button', class: 'vb-btn', title: '보기 방식', 'aria-label': '보기 방식', onclick: () => this.viewMenu() },
      icon('onePage', 16), h('span', null, '보기'), icon('chevDown16', 12));
    this.prevBtn = iconButton('chevLeft', '이전 페이지 (←)', () => this.step(-1), 'vb-i');
    this.nextBtn = iconButton('chevRight', '다음 페이지 (→)', () => this.step(1), 'vb-i');
    return h('div', { class: 'v-bar' },
      this.prevBtn, this.pageInput, this.pageTotal, this.nextBtn,
      h('span', { class: 'vb-sep' }),
      iconButton('zoomOut', '축소 (Ctrl+-)', () => this.zoomStep(-1), 'vb-i vb-zi'),
      h('span', { class: 'vb-zoombox' }, this.zoomInput, this.zoomArrow),
      iconButton('zoomIn', '확대 (Ctrl++)', () => this.zoomStep(1), 'vb-i vb-zi'),
      h('span', { class: 'vb-sep' }),
      this.viewBtn);
  }

  updateBar() {
    const t = this.tab, n = t.model.pages.length;
    if (document.activeElement !== this.pageInput) this.pageInput.value = String(t.cur + 1);
    this.pageTotal.textContent = '/ ' + n;
    if (document.activeElement !== this.zoomInput) this.zoomInput.value = Math.round(t.view.zoom * 100) + '%';
    this.prevBtn.disabled = t.cur <= 0;
    this.nextBtn.disabled = t.cur >= n - 1;
    const ic = this.viewBtn.firstChild;
    this.viewBtn.replaceChild(icon(t.view.two ? 'twoPage' : 'onePage', 16), ic);
  }

  zoomMenu() {
    const v = this.tab.view;
    const items = [
      { label: '페이지 맞춤', icon: 'fitPage', checked: v.mode === 'page', hint: 'Ctrl+0', onClick: () => this.setZoom(null, 'page') },
      { label: '너비 맞춤', icon: 'fitWidth', checked: v.mode === 'width', hint: 'Ctrl+2', onClick: () => this.setZoom(null, 'width') },
      { label: '높이 맞춤', icon: 'fitHeight', checked: v.mode === 'height', onClick: () => this.setZoom(null, 'height') },
      '-'
    ];
    for (const z of ZOOM_LIST) {
      items.push({ label: Math.round(z * 100) + '%', checked: v.mode === 'custom' && Math.abs(v.zoom - z) < 0.005, hint: z === 1 ? 'Ctrl+1' : '', onClick: () => this.setZoom(z, 'custom') });
    }
    if (this.bar.classList.contains('narrow')) {
      items.push('-',
        { label: '확대', icon: 'zoomIn', hint: 'Ctrl++', onClick: () => this.zoomStep(1) },
        { label: '축소', icon: 'zoomOut', hint: 'Ctrl+-', onClick: () => this.zoomStep(-1) });
    }
    showMenu(items, { anchor: this.zoomArrow.parentNode, up: true }, { cls: 'menu-compact' });
  }

  viewMenu() {
    showMenu(this.viewMenuItems(), { anchor: this.viewBtn, up: true, align: 'right' });
  }

  viewMenuItems() {
    const t = this.tab, v = t.view;
    return [
      { label: '한 페이지 보기', icon: 'onePage', checked: !v.two, onClick: () => t.setView({ two: false }) },
      { label: '두 페이지 보기', icon: 'twoPage', checked: v.two, onClick: () => t.setView({ two: true }) },
      { label: '표지 페이지 표시', icon: 'cover', checked: v.two && v.cover, disabled: !v.two, title: '두 페이지 보기에서 첫 페이지를 혼자 표시합니다', onClick: () => t.setView({ cover: !v.cover }) },
      '-',
      { label: '연속 스크롤', icon: 'scroll', checked: v.cont, onClick: () => t.setView({ cont: !v.cont }) }
    ];
  }

  // ───────────── 배치 ─────────────
  sizes() {
    const pages = this.tab.model.pages;
    if (this._sizesFor !== pages) {
      this._sizes = pages.map(dispSize);
      this._sizesFor = pages;
    }
    return this._sizes;
  }

  buildRows() {
    const pages = this.tab.model.pages, v = this.tab.view, n = pages.length, sz = this.sizes();
    const rows = [];
    const rowOf = new Int32Array(n);
    const push = idxs => {
      let sumW = 0, maxH = 0;
      for (const i of idxs) { sumW += sz[i][0]; if (sz[i][1] > maxH) maxH = sz[i][1]; rowOf[i] = rows.length; }
      rows.push({ idxs, sumW, maxH, fitW: v.two && idxs.length === 1 ? sumW * 2 : sumW });
    };
    if (v.two) {
      let i = 0;
      if (v.cover && n) { push([0]); i = 1; }
      for (; i < n; i += 2) push(i + 1 < n ? [i, i + 1] : [i]);
    } else {
      for (let i = 0; i < n; i++) push([i]);
    }
    this.rows = rows;
    this.rowOf = rowOf;
  }

  layout(keep) {
    const W = this.el.clientWidth, H = this.el.clientHeight;
    if (!W || !H) { this.pendingLayout = true; return; }
    this.pendingLayout = false;
    const t = this.tab, v = t.view, pages = t.model.pages;
    const anchor = keep ? this.captureAnchor() : null;
    this.buildRows();
    const rows = this.rows;
    if (!rows.length) return;
    const curRow = this.rowOf[clamp(t.cur, 0, pages.length - 1)];
    const gaps = v.two ? GAP : 0;
    if (v.mode !== 'custom') {
      let sw = 0, mh = 0;
      if (v.cont) { for (const r of rows) { if (r.fitW > sw) sw = r.fitW; if (r.maxH > mh) mh = r.maxH; } }
      else { sw = rows[curRow].fitW; mh = rows[curRow].maxH; }
      const aw = W - 2 * PAD_X - gaps, ah = H - PAD_T - BAR_H;
      let z;
      if (v.mode === 'arc') z = this.arcZoom(rows[curRow], W, H);
      else if (v.mode === 'page') z = Math.min(aw / sw, ah / mh) / PT;
      else if (v.mode === 'width') {
        z = aw / sw / PT;
        const tall = (v.cont && rows.length > 1) || PAD_T + mh * z * PT + BAR_H > H + 0.5;
        if (tall) z = (aw - SB) / sw / PT;
      } else {
        z = ah / mh / PT;
        if (sw * z * PT + gaps + 2 * PAD_X > W + 0.5) z = (ah - SB) / mh / PT;
      }
      v.zoom = clamp(z, MIN_Z, MAX_Z);
    }
    const ppp = this.ppp = v.zoom * PT;
    const sz = this.sizes();
    this.geom.clear();
    const rowW = r => r.sumW * ppp + GAP * (r.idxs.length - 1);
    let contentW, contentH;
    if (v.cont) {
      let maxW = 0, y = PAD_T;
      const ys = new Float64Array(rows.length + 1);
      for (let k = 0; k < rows.length; k++) {
        ys[k] = y;
        const w = rowW(rows[k]);
        if (w > maxW) maxW = w;
        y += rows[k].maxH * ppp + ROW_GAP;
      }
      ys[rows.length] = y;
      contentH = Math.max(H, y - ROW_GAP + BAR_H);
      let viewW = W - (contentH > H ? SB : 0);
      contentW = Math.max(viewW, maxW + 2 * PAD_X);
      this.rowY = ys;
      for (let k = 0; k < rows.length; k++) {
        const r = rows[k];
        let x = (contentW - rowW(r)) / 2;
        for (const i of r.idxs) {
          const w = sz[i][0] * ppp, hh = sz[i][1] * ppp;
          this.geom.set(pages[i].id, { x, y: ys[k] + (r.maxH * ppp - hh) / 2, w, h: hh, row: k });
          x += w + GAP;
        }
      }
    } else {
      const r = rows[curRow];
      const rw = rowW(r), rh = r.maxH * ppp;
      let viewW = W, viewH = H;
      contentW = Math.max(viewW, rw + 2 * PAD_X);
      contentH = Math.max(viewH, PAD_T + rh + BAR_H);
      if (contentW > viewW + 0.5) { viewH = H - SB; contentH = Math.max(viewH, PAD_T + rh + BAR_H); }
      if (contentH > viewH + 0.5) { viewW = W - SB; contentW = Math.max(viewW, rw + 2 * PAD_X); }
      const top = PAD_T + Math.max(0, (viewH - PAD_T - BAR_H - rh) / 2);
      let x = (contentW - rw) / 2;
      for (const i of r.idxs) {
        const w = sz[i][0] * ppp, hh = sz[i][1] * ppp;
        this.geom.set(pages[i].id, { x, y: top + (rh - hh) / 2, w, h: hh, row: curRow });
        x += w + GAP;
      }
      this.rowY = null;
    }
    this.contentW = contentW;
    this.contentH = contentH;
    this.content.style.width = Math.round(contentW) + 'px';
    this.content.style.height = Math.round(contentH) + 'px';
    this.findTrackLayout = null;
    this.drawFindTrackSoon();
    if (anchor) this.restoreAnchor(anchor);
    this.sideScrollTop = this.scroller.scrollTop;
    this.sync();
    this.updateBar();
    this.drawScanArc();
  }

  // 결과나 배치가 바뀔 때만 전체 마커와 쪽별 세로 좌표를 준비한다.
  buildFindTrack(height, markerColor) {
    const t = this.tab, f = t.find, track = this.findTrack;
    const pages = t.model.pages;
    const ticks = new Map(), byPage = new Map();
    let active;
    for (const [i, r] of f.results.entries()) {
      const p = pages[r.pi];
      if (!r.hit.rects.length || p?.id !== r.pageId) continue;
      const rects = r.hit.rects.map(rect => {
        const [, top, , bottom] = rectToDisp(p, rect);
        return [top, bottom];
      });
      const y = rects[0][0];
      const g = this.geom.get(p.id);
      const ratio = this.rowY && g
        ? (g.y + clamp(y * this.ppp, 0, g.h)) / this.contentH
        : (r.pi + clamp(y / dispSize(p)[1], 0, 1)) / pages.length;
      const pixel = clamp(Math.round(ratio * height), 0, height - 1);
      const tick = { pixel, i, rects };
      if (!byPage.has(p.id)) byPage.set(p.id, []);
      byPage.get(p.id).push(tick);
      if (!ticks.has(pixel)) ticks.set(pixel, tick);
      if (i === f.pos) active = tick;
    }
    const base = h('canvas', { width: SB, height });
    const ctx = base.getContext('2d'), hits = new Int32Array(height).fill(-1);
    ctx.fillStyle = markerColor;
    for (const tick of ticks.values()) this.paintFindTick(ctx, hits, tick, true);
    for (const [y, tick] of ticks) hits[y] = tick.i;
    // 마커가 있는 곳만 클릭을 받고, 범위 띠는 스크롤바에 입력을 전달한다.
    const segments = [];
    for (let y = 0; y < height;) {
      if (hits[y] < 0) { y++; continue; }
      const top = y++;
      while (y < height && hits[y] >= 0) y++;
      segments.push(`M0 ${top}H${SB}V${y}H0Z`);
    }
    track.style.clipPath = segments.length ? `path("${segments.join(' ')}")` : '';
    track.hidden = !segments.length;
    this.findRange.hidden = track.hidden;
    return { base, hits, byPage, active, results: f.results, markerColor, height };
  }

  paintFindTick(ctx, hits, { pixel, i }, clearFirst = false) {
    const top = Math.max(0, pixel - 1), bottom = Math.min(hits.length, pixel + 2);
    if (clearFirst) ctx.clearRect(0, top, SB, bottom - top);
    ctx.fillRect(0, top, SB, bottom - top);
    hits.fill(i, top, bottom);
  }

  drawFindTrack() {
    const t = this.tab, f = t.find, track = this.findTrack, s = this.scroller;
    const height = s.clientHeight, pages = t.model.pages;
    if (!height || !this.geom.size || !f?.results?.length) {
      this.findTrackLayout = null;
      track.hidden = this.findRange.hidden = true;
      return;
    }
    if (track.height !== height) track.height = height;
    const style = getComputedStyle(track);
    const markerColor = style.color;
    let layout = this.findTrackLayout;
    if (!layout || layout.results !== f.results || layout.height !== height || layout.markerColor !== markerColor) {
      layout = this.findTrackLayout = this.buildFindTrack(height, markerColor);
    }
    if (track.hidden) return;
    const ctx = track.getContext('2d'), hits = this.findTrackHits = layout.hits.slice();
    this.findTrackResults = f.results;
    ctx.clearRect(0, 0, SB, height);
    ctx.drawImage(layout.base, 0, 0);
    ctx.fillStyle = style.accentColor;
    const top = s.scrollTop, bottom = top + height;
    const ys = this.rowY;
    const row = this.rowOf[t.cur];
    const first = ys ? rowAt(ys, top) : row;
    const last = ys ? rowAt(ys, bottom) : row;
    for (let k = first; k <= last; k++) {
      for (const i of this.rows[k].idxs) {
        const p = pages[i], g = this.geom.get(p.id), ticks = layout.byPage.get(p.id);
        if (!g || !ticks) continue;
        const lo = Math.max(0, (top - g.y) / this.ppp), hi = Math.min(g.h / this.ppp, (bottom - g.y) / this.ppp);
        if (lo >= hi) continue;
        for (const tick of ticks) {
          if (tick.rects.some(([a, b]) => b > lo && a < hi)) this.paintFindTick(ctx, hits, tick);
        }
      }
    }
    if (layout.active) {
      ctx.fillStyle = style.getPropertyValue('--find-current');
      this.paintFindTick(ctx, hits, layout.active);
    }
    const idxs = this.rows[row].idxs;
    const start = ys ? top / this.contentH : idxs[0] / pages.length;
    const end = ys ? Math.min(1, bottom / this.contentH) : (idxs.at(-1) + 1) / pages.length;
    this.findRange.style.top = start * height + 'px';
    this.findRange.style.height = Math.max(1, (end - start) * height) + 'px';
  }

  captureAnchor(pt) {
    const sr = this.scroller.getBoundingClientRect();
    const vx = pt ? pt.clientX - sr.left : sr.width / 2;
    const vy = pt ? pt.clientY - sr.top : Math.min(sr.height / 3, 200);
    const cx = this.scroller.scrollLeft + vx, cy = this.scroller.scrollTop + vy;
    let best = null, bd = Infinity;
    for (const [id, g] of this.geom) {
      const dx = cx < g.x ? g.x - cx : cx > g.x + g.w ? cx - g.x - g.w : 0;
      const dy = cy < g.y ? g.y - cy : cy > g.y + g.h ? cy - g.y - g.h : 0;
      const d = dx + dy;
      if (d < bd) { bd = d; best = id; if (d === 0) break; }
    }
    if (!best) return null;
    const g = this.geom.get(best);
    return { id: best, fx: (cx - g.x) / g.w, fy: (cy - g.y) / g.h, vx, vy };
  }

  restoreAnchor(a) {
    const g = this.geom.get(a.id);
    if (!g) return;
    this.scroller.scrollLeft = Math.round(g.x + a.fx * g.w - a.vx);
    this.scroller.scrollTop = Math.round(g.y + a.fy * g.h - a.vy);
  }

  onResize() {
    if (!this.el.clientWidth) return;
    this.bar.classList.toggle('narrow', this.el.clientWidth < 400);
    this.layout(true);
  }

  onShow() {
    if (this.pendingLayout || !this.geom.size) {
      this.layout(false);
      this.showCur();
    } else {
      this.sync();
    }
  }

  onModel() {
    const t = this.tab;
    for (const [id, pv] of this.views) {
      const p = t.pageById(id);
      if (p) pv.page = p;
    }
    this.layout(true);
    if (!t.view.cont) this.clampScroll();
    this.redrawAll();
  }

  clampScroll() {
    const s = this.scroller;
    s.scrollTop = clamp(s.scrollTop, 0, Math.max(0, this.contentH - s.clientHeight));
  }

  // 현재 페이지를 화면에 놓는다. 어느 방향에서 넘어와도 같은 위치(페이지 위쪽).
  showCur(rect) {
    const t = this.tab, p = t.model.pages[t.cur];
    if (!p) return;
    if (!t.view.cont || !this.geom.has(p.id)) this.layout(false);
    const g = this.geom.get(p.id);
    if (!g) return;
    const s = this.scroller;
    if (t.view.cont) s.scrollTop = Math.round(g.y - PAD_T);
    else s.scrollTop = 0;
    if (!rect) s.scrollLeft = Math.round(Math.max(0, (this.contentW - s.clientWidth) / 2));
    this.sideScrollTop = s.scrollTop;
    if (rect) this.reveal(p, rect);
    this.sync();
  }

  // 페이지 좌표 사각형이 보이도록 스크롤
  reveal(p, rect) {
    const g = this.geom.get(p.id);
    if (!g) return;
    const d = rectToDisp(p, rect), s = this.scroller, k = this.ppp;
    const x0 = g.x + d[0] * k, y0 = g.y + d[1] * k, x1 = g.x + d[2] * k, y1 = g.y + d[3] * k;
    const vw = s.clientWidth, vh = s.clientHeight - BAR_H;
    if (y0 < s.scrollTop + 20 || y1 > s.scrollTop + vh - 20) s.scrollTop = Math.round(Math.max(0, (y0 + y1) / 2 - vh / 2));
    if (x0 < s.scrollLeft + 10 || x1 > s.scrollLeft + vw - 10) s.scrollLeft = Math.round(Math.max(0, (x0 + x1) / 2 - vw / 2));
  }

  step(dir) {
    const t = this.tab, n = t.model.pages.length;
    let i = t.cur;
    if (t.view.two) {
      const r = clamp(this.rowOf[i] + dir, 0, this.rows.length - 1);
      i = this.rows[r].idxs[0];
    } else i = clamp(i + dir, 0, n - 1);
    if (i !== t.cur) t.setCur(i);
  }

  // ───────────── 확대·축소 ─────────────
  setZoom(z, mode, pt) {
    this.lastZoomMove = performance.now();
    const v = this.tab.view;
    if (mode !== v.mode) telemetry?.metric('use', mode === 'custom' ? 'view.zoom.custom' : 'view.zoom.fit');
    const a = this.captureAnchor(pt);
    v.mode = mode;
    if (z != null) v.zoom = clamp(z, MIN_Z, MAX_Z);
    this.zooming = true;
    this.layout(false);
    if (a && mode === 'custom') this.restoreAnchor(a);
    else if (a) { this.restoreAnchor(a); this.clampScroll(); }
    this.sideScrollTop = this.scroller.scrollTop;
    this.zooming = false;
    this.sync(true);
    this.renderSoon();
    this.tab.app.rememberView(this.tab);
  }

  zoomStep(dir, pt) {
    const z = this.tab.view.zoom;
    const steps = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8, 12, 16];
    let nz;
    if (dir > 0) nz = steps.find(s => s > z * 1.01) || MAX_Z;
    else nz = [...steps].reverse().find(s => s < z * 0.99) || MIN_Z;
    this.setZoom(nz, 'custom', pt);
  }

  // ───────────── 스크롤·휠 ─────────────
  onScroll() {
    this.lastScrollMove = performance.now();
    const t = this.tab, top = this.scroller.scrollTop;
    const moved = top !== this.sideScrollTop;
    this.sideScrollTop = top;
    if (t.view.cont && !this.zooming && (!t.app.sideBySide || moved)) this.trackCur();
    if (moved) t.app.syncSideBySideScroll(t);
    if (t.find?.results?.length) this.drawFindTrackSoon();
    this.syncSoon();
  }

  trackCur() {
    const ys = this.rowY;
    if (!ys) return;
    const s = this.scroller;
    const y = s.scrollTop + this.scrollReference();
    const i = this.rows[rowAt(ys, y)].idxs[0];
    if (i !== this.tab.cur) this.tab.setCur(i, 'viewer');
  }

  scrollReference() {
    return Math.min(this.scroller.clientHeight * 0.4, 260);
  }

  // 현재 쪽과 화면 기준선이 쪽 안에서 가리키는 비율을 맞춘다.
  sideScrollPosition() {
    const t = this.tab, p = t.model.pages[t.cur];
    const g = this.geom.get(p?.id);
    if (!g || !this.scroller.clientHeight) return null;
    const y = this.scroller.scrollTop + this.scrollReference();
    return { index: t.cur, ratio: clamp((y - g.y) / g.h, 0, 1) };
  }

  applySideScrollPosition({ index, ratio }) {
    const t = this.tab, pages = t.model.pages;
    if (!pages.length || !this.scroller.clientHeight) return;
    const i = Math.min(index, pages.length - 1);
    t.setCur(i, 'sideBySide');
    if (!this.geom.has(pages[i].id)) this.layout(false);
    const g = this.geom.get(pages[i].id);
    if (!g) return;
    this.scroller.scrollTop = Math.round(g.y + ratio * g.h - this.scrollReference());
    // 스크롤 이벤트가 나중에 와도 상대 쪽으로 다시 보내지 않는다.
    this.sideScrollTop = this.scroller.scrollTop;
    this.syncSoon();
  }

  onWheel(e) {
    const t = this.tab;
    if (this.auto) this.stopAutoScroll();
    if (e.ctrlKey) {
      e.preventDefault();
      const f = Math.exp(-clamp(e.deltaY, -240, 240) * 0.0018);
      this.setZoom(t.view.zoom * f, 'custom', e);
      return;
    }
    if (t.view.cont || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const s = this.scroller, dy = e.deltaY;
    const atTop = s.scrollTop <= 0.5;
    const atBottom = s.scrollTop + s.clientHeight >= s.scrollHeight - 0.5;
    const now = performance.now();
    if ((dy > 0 && atBottom) || (dy < 0 && atTop)) {
      e.preventDefault();
      const scrollable = s.scrollHeight > s.clientHeight + 1;
      if (scrollable && now - this.lastScrollMove < 160) { this.edgeAcc = 0; return; }
      if (now - this.lastWheel > 320 || Math.sign(this.edgeAcc) !== Math.sign(dy)) this.edgeAcc = 0;
      this.lastWheel = now;
      this.edgeAcc += dy;
      if (Math.abs(this.edgeAcc) >= 90) {
        const dir = Math.sign(this.edgeAcc);
        this.edgeAcc = 0;
        const before = t.cur;
        this.step(dir);
        if (t.cur !== before && scrollable) this.lastScrollMove = now;
      }
    } else {
      this.edgeAcc = 0;
      this.lastWheel = now;
    }
  }

  pageScroll(dir) {
    const s = this.scroller, t = this.tab;
    const amount = Math.max(80, s.clientHeight - BAR_H - 40);
    const atTop = s.scrollTop <= 0.5, atBottom = s.scrollTop + s.clientHeight >= s.scrollHeight - 0.5;
    if (!t.view.cont && ((dir > 0 && atBottom) || (dir < 0 && atTop))) return this.step(dir);
    s.scrollBy({ top: dir * amount, behavior: 'smooth' });
  }

  lineScroll(dx, dy) {
    this.scroller.scrollBy({ left: dx * 60, top: dy * 60 });
  }

  // 휠 클릭 자동 스크롤
  startAutoScroll(e) {
    e.preventDefault();
    if (this.auto) return this.stopAutoScroll();
    const er = this.el.getBoundingClientRect();
    this.anchorEl.style.left = (e.clientX - er.left) + 'px';
    this.anchorEl.style.top = (e.clientY - er.top) + 'px';
    this.anchorEl.classList.add('show');
    const a = this.auto = { ox: e.clientX, oy: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), moved: false, last: performance.now(), edge: 0, fx: 0, fy: 0 };
    a.move = ev => { a.x = ev.clientX; a.y = ev.clientY; if (Math.hypot(a.x - a.ox, a.y - a.oy) > 8) a.moved = true; };
    a.up = ev => { if (ev.button === 1 && (a.moved || performance.now() - a.t0 > 350)) this.stopAutoScroll(); };
    a.down = ev => { if (performance.now() - a.t0 > 60) { ev.preventDefault(); ev.stopPropagation(); this.stopAutoScroll(); } };
    a.key = () => this.stopAutoScroll();
    window.addEventListener('pointermove', a.move, true);
    window.addEventListener('pointerup', a.up, true);
    window.addEventListener('keydown', a.key, true);
    setTimeout(() => { if (this.auto === a) window.addEventListener('pointerdown', a.down, true); }, 0);
    document.body.classList.add('autoscrolling');
    const tick = now => {
      if (this.auto !== a) return;
      const dt = Math.min(48, now - a.last);
      a.last = now;
      const speed = d => { const m = Math.abs(d) - 10; return m <= 0 ? 0 : Math.sign(d) * Math.pow(m, 1.35) * 0.012; };
      const s = this.scroller;
      a.fx += speed(a.x - a.ox) * dt;
      a.fy += speed(a.y - a.oy) * dt;
      const ix = Math.trunc(a.fx), iy = Math.trunc(a.fy);
      a.fx -= ix; a.fy -= iy;
      if (ix || iy) {
        const before = s.scrollTop;
        s.scrollLeft += ix;
        s.scrollTop += iy;
        if (!this.tab.view.cont && iy && s.scrollTop === before) {
          a.edge += dt;
          if (a.edge > 420) { a.edge = 0; this.step(Math.sign(iy)); }
        } else a.edge = 0;
      }
      a.raf = requestAnimationFrame(tick);
    };
    a.raf = requestAnimationFrame(tick);
  }

  stopAutoScroll() {
    const a = this.auto;
    if (!a) return;
    this.auto = null;
    cancelAnimationFrame(a.raf);
    window.removeEventListener('pointermove', a.move, true);
    window.removeEventListener('pointerup', a.up, true);
    window.removeEventListener('pointerdown', a.down, true);
    window.removeEventListener('keydown', a.key, true);
    this.anchorEl.classList.remove('show');
    document.body.classList.remove('autoscrolling');
  }

  startPan(e) {
    const s = this.scroller;
    const sl = s.scrollLeft, st = s.scrollTop;
    let vx = 0, vy = 0, lx = e.clientX, ly = e.clientY, lt = performance.now();
    cancelAnimationFrame(this.panRaf);
    s.classList.add('panning');
    dragTrack(e, {
      cursor: 'grabbing',
      move: (ev, dx, dy) => {
        s.scrollLeft = sl - dx;
        s.scrollTop = st - dy;
        const now = performance.now(), dt = Math.max(1, now - lt);
        vx = 0.7 * vx + 0.3 * ((ev.clientX - lx) / dt);
        vy = 0.7 * vy + 0.3 * ((ev.clientY - ly) / dt);
        lx = ev.clientX; ly = ev.clientY; lt = now;
      },
      end: () => {
        s.classList.remove('panning');
        if (performance.now() - lt > 60) return;
        let last = performance.now();
        let fx = 0, fy = 0;
        const glide = now => {
          const dt = Math.min(40, now - last);
          last = now;
          vx *= Math.pow(0.994, dt); vy *= Math.pow(0.994, dt);
          if (Math.hypot(vx, vy) < 0.03) return;
          fx -= vx * dt; fy -= vy * dt;
          const ix = Math.trunc(fx), iy = Math.trunc(fy);
          fx -= ix; fy -= iy;
          s.scrollLeft += ix; s.scrollTop += iy;
          this.panRaf = requestAnimationFrame(glide);
        };
        this.panRaf = requestAnimationFrame(glide);
      }
    });
  }

  // ───────────── 페이지 뷰 ─────────────
  sync(skipRender) {
    const t = this.tab, pages = t.model.pages, v = t.view;
    if (!this.geom.size || !this.el.clientWidth) return;
    const need = new Set();
    if (v.cont && this.rowY) {
      const s = this.scroller, st = s.scrollTop, H = s.clientHeight;
      const y0 = st - H * 0.6, y1 = st + H * 1.6;
      const ys = this.rowY;
      for (let k = rowAt(ys, y0); k < this.rows.length && ys[k] < y1; k++) for (const i of this.rows[k].idxs) need.add(pages[i].id);
    } else {
      for (const id of this.geom.keys()) need.add(id);
    }
    for (const [id, pv] of this.views) {
      if (!need.has(id) || !this.geom.has(id)) { this.dropView(pv); this.views.delete(id); }
    }
    for (const id of need) {
      const g = this.geom.get(id);
      if (!g) continue;
      let pv = this.views.get(id);
      if (!pv) {
        const p = t.pageById(id);
        if (!p) continue;
        pv = this.makeView(p);
        this.views.set(id, pv);
        this.content.appendChild(pv.el);
        this.drawAll(pv);
        t.getInfo(p);
      }
      const st = pv.el.style;
      st.transform = `translate(${Math.round(g.x)}px, ${Math.round(g.y)}px)`;
      st.width = Math.round(g.w) + 'px';
      st.height = Math.round(g.h) + 'px';
      pv.ov.style.setProperty('--s', this.ppp);
      const [dw, dh] = dispSize(pv.page);
      pv.ov.style.width = dw + 'px';
      pv.ov.style.height = dh + 'px';
      pv.el.classList.toggle('cur', t.model.pages[t.cur] === pv.page && (v.cont || v.two));
    }
    this.an.layoutCards();
    this.an.placeBar();
    if (!skipRender) this.requestRenders();
  }

  makeView(p) {
    const canvas = h('canvas', { class: 'pg-c' });
    const layers = {};
    for (const n of ['wm', 'marks', 'find', 'sel', 'obj', 'tool', 'edit']) layers[n] = h('div', { class: 'ov-l ov-' + n });
    const ov = h('div', { class: 'pg-ov' }, layers.wm, layers.marks, layers.find, layers.sel, layers.obj, layers.tool, layers.edit);
    const el = h('div', { class: 'pg', dataset: { id: p.id } }, canvas, ov);
    const pv = { id: p.id, page: p, el, canvas, ov, layers, key: null, scale: 0, job: null, detail: null, detailJob: null, detailKey: '' };
    if (this.scanPreview?.id === p.id) this.mountScanPreview(pv);
    if (this.scanLive) this.paintScanLive(pv);
    return pv;
  }

  // ───────────── 스캔 문서 정리 ─────────────
  // live = { id, angle(시계 방향 °), zoom(1~1.5), filter(CSS), grid } : 지금 쪽을 바로 돌리고 색을 어림해 보인다(정확한 미리보기 전)
  setScanLive(live) {
    this.scanLive = live;
    for (const pv of this.views.values()) this.paintScanLive(pv);
    this.drawScanArc();
  }

  paintScanLive(pv) {
    const live = this.scanLive, on = !!live && pv.id === live.id;
    const zoom = on && live.zoom > 1 ? live.zoom : 1;
    pv.el.classList.toggle('scan-live', on && (!!live.angle || zoom !== 1 || !!live.filter));
    pv.el.classList.toggle('scan-grid', on && !!live.grid);
    pv.el.style.setProperty('--scan-rot', on ? (live.angle || 0) + 'deg' : '0deg');
    pv.el.style.setProperty('--scan-zoom', String(zoom));
    pv.el.style.setProperty('--scan-filter', on && live.filter ? live.filter : 'none');
  }

  // arc = { id, get(), set(angle), dragging(on) }: 패널이 열린 동안 지금 쪽 하나만, 위쪽에 눈금 반원이 들어가게 줄여 보인다.
  // 보던 방식(연속·두 쪽·배율)은 닫을 때 되돌린다.
  setScanArc(arc) {
    const t = this.tab, v = t.view;
    this.scanArc = arc;
    if (arc && !this.arcSaved) {
      this.arcSaved = { mode: v.mode, zoom: v.zoom, cont: v.cont, two: v.two };
      Object.assign(v, { mode: 'arc', cont: false, two: false });
      t.emit('view');
    } else if (!arc && this.arcSaved) {
      Object.assign(v, this.arcSaved);
      this.arcSaved = null;
      t.emit('view');
    } else if (arc) this.layout(false);
    else this.drawScanArc();
  }

  // 쪽을 감싼 원(반지름 = 대각선 절반) + 틈 + 눈금이 위쪽 여백과 좌우에 들어가는 배율
  arcZoom(r, W, H) {
    const D = Math.hypot(r.sumW, r.maxH) / 2, ah = H - PAD_T - BAR_H;
    const reach = Math.sin(ARC_SPAN * Math.PI / 180) + 0.04;
    const s = Math.min(PAD_T + ah / 2 - ARC_GAP - ARC_OUT - 6, (W / 2 - 10) / reach - ARC_GAP - ARC_OUT) / D;
    return clamp(s / PT, MIN_Z, MAX_Z);
  }

  drawScanArc() {
    const sc = this.scanArc, g = sc && this.tab.mode !== 'grid' ? this.geom.get(sc.id) : null;
    if (!g) { this.arcEl?.remove(); return; }
    if (!this.arcEl) {
      this.arcEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      this.arcEl.setAttribute('class', 'scan-arc');
      this.arcEl.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !e.target.closest('.arc-hit, .arc-knob')) return;
        e.stopPropagation();
        this.arcDrag(e);
      });
    }
    if (this.arcEl.parentNode !== this.content) this.content.appendChild(this.arcEl);
    this.arcEl.setAttribute('width', Math.round(this.contentW));
    this.arcEl.setAttribute('height', Math.round(this.contentH));
    const cx = g.x + g.w / 2, cy = g.y + g.h / 2, R = Math.hypot(g.w, g.h) / 2 + ARC_GAP;
    this.arcGeo = { cx, cy, R };
    // 0°는 위, 시계 방향이 +
    const at = (r, d) => { const q = (d - 90) * Math.PI / 180; return [cx + r * Math.cos(q), cy + r * Math.sin(q)]; };
    const f = v => Math.round(v * 10) / 10;
    const path = (r, a0, a1) => { const [x0, y0] = at(r, a0), [x1, y1] = at(r, a1); return `M${f(x0)} ${f(y0)}A${f(r)} ${f(r)} 0 0 1 ${f(x1)} ${f(y1)}`; };
    let out = `<path class="arc-hit" d="${path(R + 16, -ARC_SPAN - 2, ARC_SPAN + 2)}"/><path class="arc-line" d="${path(R, -ARC_SPAN, ARC_SPAN)}"/>`;
    for (let d = -ARC_MAX; d <= ARC_MAX; d++) {
      const L = d % 15 === 0 ? 14 : d % 5 === 0 ? 9 : 5;
      const [x1, y1] = at(R, d), [x2, y2] = at(R + L, d);
      out += `<line class="${d % 5 ? 't1' : 't5'}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"/>`;
      if (d % 15 === 0) { const [x, y] = at(R + 27, d); out += `<text x="${f(x)}" y="${f(y + 4)}">${d > 0 ? '+' : ''}${d}°</text>`; }
    }
    const a = sc.get(), [kx, ky] = at(R, a), [ix, iy] = at(R - 18, a);
    out += `<line class="arc-needle" x1="${f(ix)}" y1="${f(iy)}" x2="${f(kx)}" y2="${f(ky)}"/><circle class="arc-knob" cx="${f(kx)}" cy="${f(ky)}" r="9"/>`;
    // 위쪽은 창 끝이라 잘리므로 반원 안쪽(손잡이 아래)에 보인다
    if (this.arcSlow > 1) { const [x, y] = at(R - 34, a); out += `<text class="arc-slow" x="${f(x)}" y="${f(y + 4)}">천천히 ×1/${this.arcSlow}</text>`; }
    this.arcEl.innerHTML = out;
  }

  // 반원 띠나 손잡이를 끌어 돌린다. 띠에서 바깥쪽으로 멀리 끌수록 천천히(1/2·1/4·1/10).
  arcDrag(e) {
    const sc = this.scanArc, geo = this.arcGeo;
    if (!sc || !geo) return;
    e.preventDefault();
    const box = this.content.getBoundingClientRect(), cx = box.left + geo.cx, cy = box.top + geo.cy;
    let last = Math.atan2(e.clientY - cy, e.clientX - cx), value = sc.get();
    sc.dragging?.(true);
    dragTrack(e, {
      cursor: 'grabbing',
      move: ev => {
        const now = Math.atan2(ev.clientY - cy, ev.clientX - cx);
        const d = ((now - last) * 180 / Math.PI + 540) % 360 - 180;
        last = now;
        const far = Math.hypot(ev.clientX - cx, ev.clientY - cy) - geo.R;
        const slow = far > 170 ? 10 : far > 110 ? 4 : far > 60 ? 2 : 1;
        value = clamp(value + d / slow, -ARC_MAX, ARC_MAX);
        this.arcSlow = slow;
        sc.set(Math.round(value * 10) / 10);
      },
      end: () => { this.arcSlow = 1; sc.dragging?.(false); this.drawScanArc(); }
    });
  }


  mountScanPreview(pv) {
    pv.scanPreview = h('img', { class: 'scan-clean-preview', src: this.scanPreview.url, alt: '', draggable: false });
    pv.el.insertBefore(pv.scanPreview, pv.ov);
    pv.el.classList.toggle('scan-clean-show', !this.scanOriginal);
  }

  setScanPreview(preview) {
    const old = this.views.get(this.scanPreview?.id);
    if (old) {
      old.scanPreview?.remove();
      old.scanPreview = null;
      old.el.classList.remove('scan-clean-show');
    }
    this.scanPreview = preview;
    this.scanOriginal = false;
    const next = this.views.get(preview?.id);
    if (next) this.mountScanPreview(next);
  }

  showScanOriginal(value) {
    this.scanOriginal = value;
    this.views.get(this.scanPreview?.id)?.el.classList.toggle('scan-clean-show', !value);
  }

  dropView(pv) {
    (this.tab.gwannae ?? this.tab.gwanoe)?.overlay.dropView(pv);
    this.an.onDropView(pv);
    if (pv.job) pv.job.cancel();
    if (pv.detailJob) pv.detailJob.cancel();
    pv.el.remove();
    pv.canvas.width = pv.canvas.height = 0;
    if (pv.detail) pv.detail.width = pv.detail.height = 0;
  }

  paint(pv, bitmap, key, scale) {
    const c = pv.canvas;
    const changed = pv.key !== key;
    if (c.width !== bitmap.width || c.height !== bitmap.height) { c.width = bitmap.width; c.height = bitmap.height; }
    const ctx = c.getContext('2d', { alpha: false });
    ctx.drawImage(bitmap, 0, 0);
    const [dw, dh] = dispSize(pv.page);
    pv.dw = dw;
    pv.dh = dh;
    pv.key = key;
    pv.scale = scale;
    pv.el.classList.add('painted');
    if (this.firstPaintPending) {
      this.firstPaintPending = false;
      if (this.tab._openStarted) {
        const dt = performance.now() - this.tab._openStarted;
        this.tab._openStarted = 0;
        telemetry?.ms(this.tab._firstDocPaint ? 'firstPaint' : 'open', dt);
      }
      this.tab.app.queuePatchnotes();
    }
    (this.tab.gwannae ?? this.tab.gwanoe)?.overlay.onPaint?.(pv);
    if (changed && this.an.textEdit.active) this.drawMarks(pv);
  }

  renderArgs(p, scale, clip) {
    return { src: p.src, idx: p.idx, rot: p.rot || 0, box: pageBox(p), scale, clip: clip || null };
  }

  requestRenders(detailOnly) {
    const t = this.tab;
    if (!this.el.clientWidth || t.el.hidden) return;
    const generation = this.bitmapGeneration;
    const dpr = window.devicePixelRatio || 1;
    const want = this.ppp * dpr;
    const curPage = t.model.pages[t.cur];
    const sr = this.scroller.getBoundingClientRect();
    const now = performance.now();
    const activeMotion = (now - this.lastScrollMove < 95) || (now - this.lastZoomMove < 95);
    if (activeMotion) this.renderSoon();
    for (const pv of this.views.values()) {
      const p = pv.page;
      const [dw, dh] = dispSize(p);
      const maxScale = Math.sqrt(MAX_PIXELS / (dw * dh));
      const base = Math.min(want, maxScale);
      const key = pageKey(p);
      const g = this.geom.get(pv.id);
      const onScreen = g && g.y + g.h > this.scroller.scrollTop - 50 && g.y < this.scroller.scrollTop + sr.height + 50;
      if (!onScreen) {
        let canceled = false;
        if (pv.detailJob) { pv.detailJob.cancel(); pv.detailJob = null; canceled = true; }
        if (pv.job) { pv.job.cancel(); pv.job = null; canceled = true; }
        if (canceled) t.busyChanged();
        if (activeMotion) continue;
      }
      if (!detailOnly) {
        const okNow = pv.key === key && Math.abs(pv.scale - base) <= base * 0.002;
        if (!okNow) {
          const hit = this.cache.get(key, base);
          if (hit) {
            telemetry?.metric('use', 'view.paint.cache');
            if (pv.job) { pv.job.cancel(); pv.job = null; }
            this.paint(pv, hit, key, base);
          } else {
            telemetry?.metric('use', 'view.paint.redraw');
            if (pv.key !== key) {
              const ph = this.cache.any(key) || t.thumbs.peek(p);
              if (ph) { this.paint(pv, ph, key, -1); }
              else if (!(pv.el.classList.contains('painted') && pv.dw === dw && pv.dh === dh)) {
                pv.el.classList.remove('painted');
                pv.key = null;
              }
            }
            const low = Math.min(base, Math.max(0.28, base * 0.35));
            const wantLow = base > low * 1.35 && (activeMotion || (onScreen && (pv.key !== key || pv.scale <= 0) && dw * dh * base * base > 650000));
            const target = wantLow ? low : base;
            const okTarget = pv.key === key && Math.abs(pv.scale - target) <= target * 0.002;
            const lowHit = wantLow && !okTarget ? this.cache.get(key, low) : null;
            if (lowHit) {
              if (pv.job) { pv.job.cancel(); pv.job = null; }
              this.paint(pv, lowHit, key, low);
            } else if (!okTarget && (!pv.job || pv.job.key !== key || Math.abs(pv.job.scale - target) > target * 0.002)) {
              if (pv.job) pv.job.cancel();
              const job = t.engine.render(this.renderArgs(p, target), p === curPage ? 0 : onScreen ? 1 : 3);
              job.key = key; job.scale = target;
              pv.job = job;
              t.busyChanged();
              job.promise.then(r => {
                if (generation !== this.bitmapGeneration) { r.bitmap.close(); t.busyChanged(); return; }
                this.cache.put(key, target, r.bitmap);
                if (pv.job === job) pv.job = null;
                if (this.views.get(pv.id) === pv && pageKey(pv.page) === key) {
                  const dprNow = window.devicePixelRatio || 1;
                  const cur = Math.min(this.ppp * dprNow, maxScale);
                  if (Math.abs(cur - target) <= cur * 0.002 || pv.scale < target || pv.key !== key) this.paint(pv, r.bitmap, key, target);
                  if (Math.abs(cur - target) > cur * 0.002) {
                    const moving = (performance.now() - this.lastScrollMove < 95) || (performance.now() - this.lastZoomMove < 95);
                    if (moving) this.renderSoon();
                    else if (onScreen) queueMicrotask(() => this.requestRenders());
                  }
                }
                t.busyChanged();
              }, () => { if (pv.job === job) pv.job = null; t.busyChanged(); });
            }
          }
        }
      }
      // 고배율: 보이는 영역만 선명하게 덧그린다.
      if (!activeMotion && want > maxScale * 1.03 && g && onScreen) {
        const er = pv.el.getBoundingClientRect();
        const m = 160;
        const x0 = clamp(sr.left - er.left - m, 0, er.width), y0 = clamp(sr.top - er.top - m, 0, er.height);
        const x1 = clamp(sr.right - er.left + m, 0, er.width), y1 = clamp(sr.bottom - er.top + m, 0, er.height);
        if (x1 - x0 > 2 && y1 - y0 > 2) {
          const clip = [Math.floor(x0 * dpr), Math.floor(y0 * dpr), Math.ceil(x1 * dpr), Math.ceil(y1 * dpr)];
          const d = pv.detailInfo;
          const covered = d && d.key === key && Math.abs(d.scale - want) < want * 0.002 &&
            d.clip[0] <= Math.max(0, (sr.left - er.left) * dpr) + 1 && d.clip[1] <= Math.max(0, (sr.top - er.top) * dpr) + 1 &&
            d.clip[2] >= Math.min(er.width, sr.right - er.left) * dpr - 1 && d.clip[3] >= Math.min(er.height, sr.bottom - er.top) * dpr - 1;
          if (!covered) {
            if (pv.detailJob) pv.detailJob.cancel();
            const job = t.engine.render(this.renderArgs(p, want, clip), 0);
            pv.detailJob = job;
            t.busyChanged();
            job.promise.then(r => {
              if (pv.detailJob === job) pv.detailJob = null;
              if (this.views.get(pv.id) !== pv || pageKey(pv.page) !== key) { r.bitmap.close(); t.busyChanged(); return; }
              const nowWant = this.ppp * (window.devicePixelRatio || 1);
              if (Math.abs(nowWant - want) > nowWant * 0.002) { r.bitmap.close(); t.busyChanged(); return; }
              if (!pv.detail) { pv.detail = h('canvas', { class: 'pg-d' }); pv.el.insertBefore(pv.detail, pv.ov); }
              const c = pv.detail;
              c.width = r.w; c.height = r.h;
              c.getContext('2d', { alpha: false }).drawImage(r.bitmap, 0, 0);
              r.bitmap.close();
              const full = [dw * want, dh * want];
              c.style.left = (r.x / full[0] * 100) + '%';
              c.style.top = (r.y / full[1] * 100) + '%';
              c.style.width = (r.w / full[0] * 100) + '%';
              c.style.height = (r.h / full[1] * 100) + '%';
              pv.detailInfo = { key, scale: want, clip: [r.x, r.y, r.x + r.w, r.y + r.h] };
              t.busyChanged();
            }, () => { if (pv.detailJob === job) pv.detailJob = null; t.busyChanged(); });
          }
        }
      } else if (pv.detail && !(want > maxScale * 1.03)) {
        pv.detail.remove();
        pv.detail.width = pv.detail.height = 0;
        pv.detail = null;
        pv.detailInfo = null;
      }
    }
  }

  // 여유 시간에 앞뒤 페이지를 미리 준비한다.
  idle() {
    const t = this.tab;
    if (t.el.hidden || t.mode !== 'doc' || !this.rows.length || !this.el.clientWidth) return false;
    const dpr = window.devicePixelRatio || 1;
    const pages = t.model.pages;
    const curRow = this.rowOf[clamp(t.cur, 0, pages.length - 1)];
    for (const off of [1, -1, 2]) {
      const r = this.rows[curRow + off];
      if (!r) continue;
      for (const i of r.idxs) {
        const p = pages[i];
        const [dw, dh] = dispSize(p);
        let ppp = this.ppp;
        if (!t.view.cont && t.view.mode !== 'custom') ppp = this.fitPppFor(curRow + off);
        const base = Math.min(ppp * dpr, Math.sqrt(MAX_PIXELS / (dw * dh)));
        const key = pageKey(p);
        const id = this.cache.key(key, base);
        if (this.cache.map.has(id) || this.pre.has(id)) continue;
        const job = t.engine.render(this.renderArgs(p, base), 9);
        this.pre.set(id, job);
        job.promise.then(r => {
          if (this.pre.get(id) !== job) { r.bitmap.close(); return; }
          this.pre.delete(id);
          this.cache.put(key, base, r.bitmap);
        }, () => { if (this.pre.get(id) === job) this.pre.delete(id); });
        return true;
      }
    }
    return false;
  }

  fitPppFor(rowIndex) {
    const r = this.rows[rowIndex], v = this.tab.view;
    const W = this.el.clientWidth, H = this.el.clientHeight;
    const gaps = v.two ? GAP : 0;
    const aw = W - 2 * PAD_X - gaps, ah = H - PAD_T - BAR_H;
    let z;
    if (v.mode === 'arc') z = this.arcZoom(r, W, H);
    else if (v.mode === 'page') z = Math.min(aw / r.fitW, ah / r.maxH) / PT;
    else if (v.mode === 'width') {
      z = aw / r.fitW / PT;
      if (PAD_T + r.maxH * z * PT + BAR_H > H + 0.5) z = (aw - SB) / r.fitW / PT;
    } else {
      z = ah / r.maxH / PT;
      if (r.fitW * z * PT + gaps + 2 * PAD_X > W + 0.5) z = (ah - SB) / r.maxH / PT;
    }
    return clamp(z, MIN_Z, MAX_Z) * PT;
  }

  // ───────────── 오버레이 ─────────────
  redrawAll() {
    for (const pv of this.views.values()) this.drawAll(pv);
  }

  redrawLayer(name) {
    for (const pv of this.views.values()) {
      if (name === 'sel') this.drawSel(pv);
      else if (name === 'find') this.drawFind(pv);
      else if (name === 'tool') { this.drawTool(pv); this.drawWm(pv); }
      else if (name === 'obj') this.an.drawObj(pv);
      else if (name === 'marks') this.drawMarks(pv);
    }
  }

  drawAll(pv) {
    this.drawWm(pv);
    this.drawMarks(pv);
    this.drawFind(pv);
    this.drawSel(pv);
    this.drawTool(pv);
    (this.tab.gwannae ?? this.tab.gwanoe)?.overlay.draw(pv);
  }

  rectEl(p, r, cls) {
    const d = rectToDisp(p, r);
    return h('div', { class: cls, style: { left: d[0] + 'px', top: d[1] + 'px', width: (d[2] - d[0]) + 'px', height: (d[3] - d[1]) + 'px' } });
  }

  drawWm(pv) {
    const t = this.tab, p = pv.page, L = pv.layers.wm;
    clear(L);
    const [W, H] = dispSize(p);
    const list = t.model.wm.filter(w => w.pages === 'all' || w.pages.includes(p.id));
    const d = t.draft;
    if (d && d.type === 'wm' && d.spec.text && t.draftApplies(p)) list.push(d.spec);
    for (const w of list) {
      for (const [cx, cy] of wmPositions(W, H, w)) {
        L.appendChild(h('div', {
          class: 'ov-wmark',
          style: {
            left: cx + 'px', top: cy + 'px', fontSize: w.size + 'px', color: w.color, opacity: w.opacity,
            transform: `translate(-50%, -50%) rotate(${-(w.angle || 0)}deg)`
          }
        }, w.text));
      }
    }
    const hfd = d && d.type === 'pnum' && d.hf ? d.hf : t.model.hf;
    if (hfd) {
      for (const it of hfd.items) {
        if (!it.text || !it.text.trim()) continue;
        const a = pnumAnchor(W, H, { pos: it.pos, margin: hfd.margin, size: hfd.size });
        L.appendChild(h('div', { class: 'ov-pnum', style: { left: a.x + 'px', top: a.y + 'px', fontSize: hfd.size + 'px', color: hfd.color || '#000', transform: `translate(${-a.align * 100}%, -78%)` } }, it.text.trim()));
      }
    }
    const pn = d && d.type === 'pnum' ? d.spec : t.model.pnum;
    if (pn) {
      const idx = t.model.pages.indexOf(p);
      const r = pnumFor(pn, idx, t.model.pages.length);
      if (r) {
        const a = pnumAnchor(W, H, pn);
        L.appendChild(h('div', {
          class: 'ov-pnum' + (d && d.type === 'pnum' ? ' draft' : ''),
          style: {
            left: a.x + 'px', top: a.y + 'px', fontSize: pn.size + 'px', color: pn.color || '#000',
            transform: `translate(${-a.align * 100}%, -78%)`
          }
        }, pnumText(pn, r.n, r.total)));
      }
    }
  }

  drawMarks(pv) {
    this.an.draw(pv);
  }

  drawFind(pv) {
    const t = this.tab, p = pv.page, L = pv.layers.find;
    clear(L);
    const f = t.find;
    if (!f) return;
    const hits = f.hits && f.hits.get(p.id);
    if (hits) for (const rs of hits) for (const r of rs) L.appendChild(this.rectEl(p, r, 'fd-hit'));
    if (f.cur && f.cur.pageId === p.id) for (const r of f.cur.rects) L.appendChild(this.rectEl(p, r, 'fd-cur' + (f.cur.mask ? ' mask' : '')));
  }

  drawSel(pv) {
    const t = this.tab, p = pv.page, L = pv.layers.sel;
    clear(L);
    const s = t.textSel;
    if (!s || s.pageId !== p.id) return;
    const info = t.infoCached(p);
    if (!info) return;
    const a = Math.min(s.a, s.b), b = Math.max(s.a, s.b);
    for (const r of rangeRects(info, a, b)) {
      const el = this.rectEl(p, r, s.mask ? 'sel-mask' : s.draft === 'hl' ? 'sel-hl' : 'sel-text');
      if (s.draft === 'hl') el.style.background = t.hlPen.color;
      else if (s.mask) el.style.background = t.maskColor;
      L.appendChild(el);
    }
  }

  drawTool(pv) {
    const t = this.tab, p = pv.page, L = pv.layers.tool;
    clear(L);
    if (this.boxDraft && this.boxDraft.pageId === p.id) {
      const el = this.rectEl(p, this.boxDraft.rect, 'mk-mask draft');
      el.style.background = t.maskColor;
      L.appendChild(el);
    }
    const d = t.draft;
    if (d && d.type === 'crop' && t.draftApplies(p)) this.drawCrop(pv, L);
  }

  // 자르기: 포토샵 자르기 도구처럼 — 모서리·변 손잡이, 상자 안을 끌면 옮기기, 어두운 곳을 끌면 새 상자,
  // 끄는 동안 3등분 격자. 상자를 두 번 누르거나 Enter로 적용(패널이 cropapply를 받음)
  drawCrop(pv, L) {
    const t = this.tab, p = pv.page, MIN = 20;
    const [W, H] = dispSize(p);
    const m = t.draft.m;
    const x0 = clamp(m.l, 0, W - MIN), y0 = clamp(m.t, 0, H - MIN);
    const x1 = clamp(W - m.r, x0 + MIN, W), y1 = clamp(H - m.b, y0 + MIN, H);
    const at = e => {
      const r = pv.el.getBoundingClientRect();
      return [clamp((e.clientX - r.left) / this.ppp, 0, W), clamp((e.clientY - r.top) / this.ppp, 0, H)];
    };
    const put = (a, b, c, dd) => t.setDraft(Object.assign({}, t.draft, { m: { l: a, t: b, r: W - c, b: H - dd } }));
    // 비율: 패널에서 고른 비율, 없으면 Shift를 누른 동안 끌기 시작할 때의 비율
    const ratioOf = (w, hh, ev, keep) => {
      const r = t.draft.ratio;
      if (r === 'page') return W / H;
      if (r === 'a4') return w >= hh ? 297 / 210 : 210 / 297;
      return ev?.shiftKey && keep ? keep : null;
    };
    const drag = (e, cursor, move) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const start = at(e);
      this.cropDragging = true;
      dragTrack(e, {
        cursor,
        move: ev => move(at(ev), start, ev),
        end: () => { this.cropDragging = false; if (t.draft?.type === 'crop') t.setDraft(Object.assign({}, t.draft)); }
      });
    };
    // 고정점(ax, ay)에서 q 쪽으로 비율 R인 상자 (sx, sy: 넓힐 방향)
    const ratioBox = (ax, ay, q, R, sx, sy) => {
      const mw = sx > 0 ? W - ax : ax, mh = sy > 0 ? H - ay : ay;
      let w = Math.max(0, sx * (q[0] - ax)), hh = Math.max(0, sy * (q[1] - ay));
      if (w < hh * R) w = hh * R; else hh = w / R;
      if (w < MIN) { w = MIN; hh = w / R; }
      if (hh < MIN) { hh = MIN; w = hh * R; }
      const k = Math.min(1, mw / w, mh / hh);
      w *= k; hh *= k;
      if (w < MIN - 0.5 || hh < MIN - 0.5) return null;
      const a = sx > 0 ? ax : ax - w, b = sy > 0 ? ay : ay - hh;
      return [a, b, a + w, b + hh];
    };
    // 어두운 곳을 끌면 새 상자
    const fresh = e => drag(e, 'crosshair', (q, s, ev) => {
      if (Math.abs(q[0] - s[0]) < 2 && Math.abs(q[1] - s[1]) < 2) return;
      const R = ratioOf(Math.abs(q[0] - s[0]), Math.abs(q[1] - s[1]), ev, null);
      if (R) {
        const bx = ratioBox(s[0], s[1], q, R, q[0] >= s[0] ? 1 : -1, q[1] >= s[1] ? 1 : -1);
        if (bx) put(...bx);
        return;
      }
      let a = Math.min(q[0], s[0]), c = Math.max(q[0], s[0]), b = Math.min(q[1], s[1]), dd = Math.max(q[1], s[1]);
      if (c - a < MIN) { c = Math.min(W, a + MIN); a = c - MIN; }
      if (dd - b < MIN) { dd = Math.min(H, b + MIN); b = dd - MIN; }
      put(a, b, c, dd);
    });
    const dim = (l, tp, w, hh) => {
      const el = h('div', { class: 'cr-dim ov-int', title: '끌어서 자를 범위를 새로 그립니다',
        style: { left: l + 'px', top: tp + 'px', width: Math.max(0, w) + 'px', height: Math.max(0, hh) + 'px' } });
      el.addEventListener('pointerdown', fresh);
      L.appendChild(el);
    };
    dim(0, 0, W, y0); dim(0, y1, W, H - y1); dim(0, y0, x0, y1 - y0); dim(x1, y0, W - x1, y1 - y0);
    // 아직 자르지 않아 상자가 쪽 전체면, 상자 안을 끌어도 새 상자를 그린다
    const whole = x0 < 0.5 && y0 < 0.5 && x1 > W - 0.5 && y1 > H - 0.5;
    const frame = h('div', { class: 'cr-frame ov-int' + (whole ? ' whole' : '') + (this.cropDragging ? ' dragging' : ''),
      title: whole ? '끌어서 자를 범위를 그립니다' : '끌어서 옮기기 · 두 번 누르면 적용',
      style: { left: x0 + 'px', top: y0 + 'px', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px' } });
    // 두 번 누르기: 첫 누름 뒤 상자가 다시 그려져 dblclick이 오지 않으므로, 누른 때·자리를 기억해 직접 가린다
    frame.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const now = performance.now(), last = this.cropTap;
      this.cropTap = { t: now, x: e.clientX, y: e.clientY };
      if (!whole && last && now - last.t < 450 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 6) {
        this.cropTap = null;
        e.preventDefault(); e.stopPropagation();
        t.emit('cropapply');
        return;
      }
      if (whole) fresh(e);
      else drag(e, 'move', (q, s) => {
        const dx = clamp(q[0] - s[0], -x0, W - x1), dy = clamp(q[1] - s[1], -y0, H - y1);
        put(x0 + dx, y0 + dy, x1 + dx, y1 + dy);
      });
    });
    L.appendChild(frame);
    const keep = (x1 - x0) / (y1 - y0);
    // 손잡이·변 끌기 (비율이 정해져 있으면 모서리는 맞은편 모서리 기준, 변은 가운데 기준으로 함께 늘어남)
    const resize = side => (q, s, ev) => {
      const R = ratioOf(x1 - x0, y1 - y0, ev, keep);
      if (R && side.length === 2) {
        const sx = side.includes('e') ? 1 : -1, sy = side.includes('s') ? 1 : -1;
        const bx = ratioBox(sx > 0 ? x0 : x1, sy > 0 ? y0 : y1, q, R, sx, sy);
        if (bx) put(...bx);
        return;
      }
      if (R) {
        if (side === 'e' || side === 'w') {
          let w = clamp(side === 'e' ? q[0] - x0 : x1 - q[0], MIN, side === 'e' ? W - x0 : x1), hh = w / R;
          if (hh > H) { hh = H; w = hh * R; }
          if (hh < MIN) { hh = MIN; w = hh * R; }
          const b = clamp((y0 + y1) / 2 - hh / 2, 0, H - hh), a = side === 'e' ? x0 : x1 - w;
          put(a, b, a + w, b + hh);
        } else {
          let hh = clamp(side === 's' ? q[1] - y0 : y1 - q[1], MIN, side === 's' ? H - y0 : y1), w = hh * R;
          if (w > W) { w = W; hh = w / R; }
          if (w < MIN) { w = MIN; hh = w / R; }
          const a = clamp((x0 + x1) / 2 - w / 2, 0, W - w), b = side === 's' ? y0 : y1 - hh;
          put(a, b, a + w, b + hh);
        }
        return;
      }
      let a = x0, b = y0, c = x1, dd = y1;
      if (side.includes('w')) a = Math.min(q[0], x1 - MIN);
      if (side.includes('e')) c = Math.max(q[0], x0 + MIN);
      if (side.includes('n')) b = Math.min(q[1], y1 - MIN);
      if (side.includes('s')) dd = Math.max(q[1], y0 + MIN);
      put(a, b, c, dd);
    };
    const cursors = { n: 'ns-resize', s: 'ns-resize', w: 'ew-resize', e: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };
    // 변 어디를 잡아도 끌린다 (화면에서 10px 두께)
    const band = 'calc(10px / var(--s, 1))', half = v => `calc(${v}px - 5px / var(--s, 1))`;
    const edges = {
      n: { left: x0 + 'px', top: half(y0), width: (x1 - x0) + 'px', height: band },
      s: { left: x0 + 'px', top: half(y1), width: (x1 - x0) + 'px', height: band },
      w: { left: half(x0), top: y0 + 'px', width: band, height: (y1 - y0) + 'px' },
      e: { left: half(x1), top: y0 + 'px', width: band, height: (y1 - y0) + 'px' }
    };
    for (const [side, style] of Object.entries(edges)) {
      const el = h('div', { class: 'cr-edge ov-int', title: '끌어서 자를 범위 조정', style: Object.assign({ cursor: cursors[side] }, style) });
      el.addEventListener('pointerdown', e => drag(e, cursors[side], resize(side)));
      L.appendChild(el);
    }
    // 포토샵처럼 모서리는 L자, 변 가운데는 짧은 막대
    const spots = { nw: [x0, y0], n: [(x0 + x1) / 2, y0], ne: [x1, y0], e: [x1, (y0 + y1) / 2],
      se: [x1, y1], s: [(x0 + x1) / 2, y1], sw: [x0, y1], w: [x0, (y0 + y1) / 2] };
    for (const [side, [x, y]] of Object.entries(spots)) {
      const el = h('div', { class: 'cr-h cr-' + side + ' ov-int', title: side.length === 2 ? '끌어서 자를 범위 조정 · Shift를 누르면 비율 유지' : '끌어서 자를 범위 조정',
        style: { left: x + 'px', top: y + 'px' } }, h('span', null, h('i', { style: { cursor: cursors[side] } })));
      el.addEventListener('pointerdown', e => drag(e, cursors[side], resize(side)));
      L.appendChild(el);
    }
  }

  // ───────────── 포인터 ─────────────
  hitPage(e, pvFixed) {
    let pv = pvFixed;
    if (!pv) {
      const el = e.target.closest ? e.target.closest('.pg') : null;
      if (!el) return null;
      pv = this.views.get(el.dataset.id);
      if (!pv) return null;
    }
    const r = pv.el.getBoundingClientRect();
    const [dw, dh] = dispSize(pv.page);
    const X = clamp((e.clientX - r.left) / this.ppp, 0, dw), Y = clamp((e.clientY - r.top) / this.ppp, 0, dh);
    const [x, y] = fromDisp(pv.page, X, Y);
    return { pv, X, Y, x, y };
  }

  updateCursor() {
    const t = this.tab, s = this.scroller;
    const hand = (t.tool === 'hand' && !t.activeTool) || this.spaceHeld;
    const free = !hand && !t.activeTool;
    s.classList.toggle('tool-hand', hand);
    s.classList.toggle('tool-mask', free && t.tool === 'mask');
    s.classList.toggle('tool-shape', free && t.tool === 'shape');
    s.classList.toggle('tool-stamp', !hand && t.activeTool === 'stamp');
    s.classList.toggle('tool-pen', free && (t.tool === 'pen' || t.tool === 'hl' || t.tool === 'eraser'));
    s.classList.toggle('tool-text', free && t.tool === 'textedit');
    s.classList.toggle('tool-note', free && t.tool === 'note');
    s.classList.remove('cur-text', 'cur-link');
    this.an.cursor.style.display = 'none';
  }

  linkAt(p, x, y) {
    const info = this.tab.infoCached(p);
    if (!info || !info.links) return null;
    return info.links.find(l => x >= l.rect[0] && x <= l.rect[2] && y >= l.rect[1] && y <= l.rect[3]) || null;
  }

  annotationAtPointer(e, pv) {
    const hit = this.hitPage(e, pv);
    if (!hit) return false;
    const { layers, page } = hit.pv;
    return layers.marks.contains(e.target) || layers.obj.contains(e.target) ||
      layers.edit.contains(e.target) || !!this.an.vectorAt(page, hit.x, hit.y);
  }

  overOverlayControl(e) {
    const control = e.target.closest('.ov-int, .note-card, .fbar, .tx-edit');
    if (!control) return false;
    return !(control.closest('.gw-page-controls') && this.tab.mode === 'doc' &&
      this.tab.tool === 'select' && !this.tab.activeTool && !this.spaceHeld && this.annotationAtPointer(e));
  }

  onHover(e) {
    const t = this.tab;
    if (document.body.classList.contains('dragging')) return;
    let text = false, link = null, img = -1, imgPage = null;
    const overUi = e.target.closest && e.target.closest('.ov-int, .note-card, .fbar');
    const hit = overUi ? null : this.hitPage(e);
    if (hit && !this.spaceHeld && !t.activeTool) {
      const p = hit.pv.page, info = t.infoCached(p);
      if (t.tool === 'select' || t.tool === 'hl' || (t.tool === 'mask' && t.maskMode !== 'box')) {
        text = !!hitChar(info, hit.x, hit.y, false) || (t.tool === 'mask' && t.maskMode === 'text');
      }
      if (t.tool === 'select' || t.tool === 'hand') link = this.linkAt(p, hit.x, hit.y);
      if (t.tool === 'select' && !text && !link && !this.an.vectorAt(p, hit.x, hit.y)) { img = this.an.imageAt(p, hit.x, hit.y); imgPage = p.id; }
    }
    const s = this.scroller;
    s.classList.toggle('cur-text', text && !link);
    s.classList.toggle('cur-link', !!link);
    const tip = link ? (link.uri || (link.page + 1) + '페이지로 이동') : '';
    if (s.title !== tip) s.title = tip;
    this.an.setHoverImage(imgPage, img);
    this.an.stampGhost(t.activeTool === 'stamp' && !this.spaceHeld && !overUi ? hit : null);
    this.an.moveCursor(e);
  }

  onPointerDown(e) {
    const t = this.tab;
    t.focusArea = 'view';
    if (e.button === 1) return this.startAutoScroll(e);
    if (t.saving) {
      if (e.button !== 0 || e.target === this.scroller || e.target.closest('.ov-int, .note-card, .fbar, .tx-edit')) return;
      if (this.spaceHeld || t.tool === 'hand') { this.spacePanned = true; return this.startPan(e); }
      const hit = this.hitPage(e);
      if (hit && t.tool === 'select') this.textDrag(e, hit, 'sel');
      return;
    }
    if (e.button === 2 && !this.spaceHeld && !t.activeTool && (t.tool === 'pen' || t.tool === 'hl')) {
      if (e.target.closest('.ov-int, .note-card, .fbar, .tx-edit')) return;
      const hit = this.hitPage(e);
      if (!hit) return;
      // Windows는 버튼을 뗄 때, 다른 환경은 누를 때 메뉴 이벤트를 보낼 수 있다.
      this.rightEraseGesture = true;
      this.an.eraseDown(e, hit, null, ev => this.onContextMenu(ev));
      return;
    }
    if (e.button !== 0) return;
    if (t.activeTool === 'stamp' && !this.spaceHeld) {
      const hit = this.hitPage(e);
      if (hit) this.an.stampDown(e, hit);
      return;
    }
    const eraseTarget = t.tool === 'eraser' && e.target.closest('.mk-mask, .mk-note, .mk-text');
    if (!eraseTarget && this.overOverlayControl(e)) return;
    if (e.target === this.scroller) return; // 스크롤바
    this.downAt = [e.clientX, e.clientY];
    const hadEdit = !!(this.an.edit || this.an.textEdit.edit || this.an.textEdit.finishedBy.has(e));
    this.an.commitEdit();
    this.an.closeDraft();
    if (this.an.bar && this.an.bar.kind === 'sel') this.an.hideBar();
    const hit = this.hitPage(e);
    if (this.spaceHeld || (t.tool === 'hand' && !t.activeTool)) {
      this.spacePanned = true;
      this.an.selectObject(null);
      return this.startPan(e);
    }
    if (t.activeTool === 'crop') return;
    switch (t.tool) {
      case 'mask': if (hit) this.maskPointer(e, hit); return;
      case 'pen': if (hit) this.an.inkDown(e, hit, { color: t.pen.color, width: t.pen.width, opacity: 1 }); return;
      case 'hl': if (hit) this.hlPointer(e, hit); return;
      case 'eraser': if (hit) this.an.eraseDown(e, hit, eraseTarget?.dataset.mark); return;
      case 'shape': if (hit) this.an.shapeDown(e, hit, t.shapeStyle.shape); return;
      case 'textedit': if (hit && !hadEdit) this.an.textDown(e, hit); return;
      case 'note': if (hit) { e.preventDefault(); this.noteAt(hit); } return;
    }
    if (!hit) { t.setTextSel(null); this.an.selectObject(null); return; }
    const onText = !!hitChar(t.infoCached(hit.pv.page), hit.x, hit.y, false);
    if (this.an.selectDown(e, hit, onText)) return;
    this.textDrag(e, hit, 'sel');
  }

  // mode: 'sel' 글자 선택, 'mask' 가리기, 'hl' 형광펜
  textDrag(e, hit, mode) {
    const t = this.tab, pv = hit.pv, p = pv.page;
    const info = t.infoCached(p);
    const c = hitChar(info, hit.x, hit.y, false);
    if (!c) { if (mode === 'sel') t.setTextSel(null); return false; }
    e.preventDefault();
    const flags = mode === 'mask' ? { mask: true } : mode === 'hl' ? { draft: 'hl' } : {};
    let a = c.caret;
    if (mode === 'sel' && e.shiftKey && t.textSel && t.textSel.pageId === p.id && !t.textSel.mask && !t.textSel.draft) a = t.textSel.a;
    this.selecting = true;
    t.setTextSel(Object.assign({ pageId: p.id, a, b: c.caret }, flags));
    dragTrack(e, {
      cursor: 'text',
      move: ev => {
        const hh = this.hitPage(ev, pv);
        const cc = hitChar(info, hh.x, hh.y, true);
        if (cc) t.setTextSel(Object.assign({ pageId: p.id, a, b: cc.caret }, flags));
      },
      end: () => {
        this.selecting = false;
        const s = t.textSel;
        if (!s) return;
        const lo = Math.min(s.a, s.b), hi = Math.max(s.a, s.b);
        if (mode === 'sel') {
          if (hi <= lo) t.setTextSel(null);
          else this.an.showSelBar();
          return;
        }
        t.setTextSel(null);
        if (hi <= lo) return;
        const rects = rangeRects(info, lo, hi, mode === 'mask' ? 0.6 : 0);
        if (!rects.length) return;
        if (mode === 'mask') t.addMark(p.id, { type: 'mask', rects });
        else t.addMark(p.id, { type: 'hl', rects, color: hexToRgb(t.hlPen.color), opacity: 1, hl: true, text: '' });
      }
    });
    return true;
  }

  // 형광펜: 글자 위(가장자리 포함)에서는 글줄을 따라, 그 밖에서는 끄는 대로 칠한다.
  hlPointer(e, hit) {
    const t = this.tab;
    if (hitChar(t.infoCached(hit.pv.page), hit.x, hit.y, false)) this.textDrag(e, hit, 'hl');
    else this.an.inkDown(e, hit, { color: t.hlPen.color, width: t.hlPen.width, opacity: 1, hl: true });
  }

  async maskPointer(e, hit) {
    const t = this.tab, pv = hit.pv, p = pv.page;
    const mode = t.maskMode;
    if (mode !== 'box') {
      if (!t.ocrDeclined && !t.ocrUnavailable && !t.ocrPages.has(p.src + ':' + p.idx)) {
        let info = t.infoCached(p);
        if (!info) {
          e.preventDefault();
          let released = false;
          const onUp = () => { released = true; };
          window.addEventListener('pointerup', onUp, { once: true });
          try { info = await t.getInfo(p); }
          finally { window.removeEventListener('pointerup', onUp); }
          if (!t.active || t.tool !== 'mask') return;
          if (info?.scan) { t.offerOcr(p); return; }
          if (released) return;
        } else if (info.scan) {
          t.offerOcr(p);
          return;
        }
      }
      const c = hitChar(t.infoCached(p), hit.x, hit.y, false);
      if (c || mode === 'text') {
        if (c) { telemetry?.metric('use', 'mask.mode.manual'); this.textDrag(e, hit, 'mask'); }
        return;
      }
    }
    telemetry?.metric('use', 'mask.mode.manual');
    e.preventDefault();
    const sx = hit.X, sy = hit.Y;
    dragTrack(e, {
      cursor: 'crosshair',
      threshold: 2,
      move: ev => {
        const hh = this.hitPage(ev, pv);
        const rect = rectFromDisp(p, [Math.min(sx, hh.X), Math.min(sy, hh.Y), Math.max(sx, hh.X), Math.max(sy, hh.Y)]);
        this.boxDraft = { pageId: p.id, rect };
        this.drawTool(pv);
      },
      end: () => {
        const d = this.boxDraft;
        this.boxDraft = null;
        this.drawTool(pv);
        if (d && d.rect[2] - d.rect[0] > 2 && d.rect[3] - d.rect[1] > 2) t.addMark(p.id, { type: 'mask', rects: [d.rect] });
      }
    });
  }

  onDblClick(e) {
    const t = this.tab;
    if (t.activeTool || t.tool !== 'select') return;
    if (this.overOverlayControl(e)) return;
    const hit = this.hitPage(e);
    if (!hit) return;
    // 글자 도장·결재란: 두 번 누르면 그 자리에서 글자를 고친다.
    const stampHit = this.an.vectorAt(hit.pv.page, hit.x, hit.y);
    if (stampHit?.mark.type === 'stamp') {
      if (stampHit.mark.textSettings) {
        this.an.selectObject({ kind: 'stamp', pageId: hit.pv.page.id, refId: stampHit.ref.id });
        const ent = this.an.stampEntry();
        if (ent) this.an.editStampText(ent, [hit.X, hit.Y]);
      }
      return;
    }
    const info = t.infoCached(hit.pv.page);
    const c = hitChar(info, hit.x, hit.y, false);
    if (!c) return;
    let a = c.index, b = c.index + 1;
    const isSp = ch => ch === ' ' || ch === '\n' || ch === ' ' || ch === '\t';
    if (isSp(info.chars[c.index])) return;
    while (a > 0 && !isSp(info.chars[a - 1])) a--;
    while (b < info.chars.length && !isSp(info.chars[b])) b++;
    t.setTextSel({ pageId: hit.pv.id, a, b });
  }

  // 링크: 끌지 않고 눌렀을 때만 따라간다.
  onClick(e) {
    const t = this.tab;
    if (e.button !== 0 || !this.downAt || Math.hypot(e.clientX - this.downAt[0], e.clientY - this.downAt[1]) > 4) return;
    if (t.activeTool || (t.tool !== 'select' && t.tool !== 'hand') || this.spaceHeld) return;
    if (e.target.closest('.ov-int, .note-card, .fbar, .tx-edit')) return;
    const hit = this.hitPage(e);
    if (!hit) return;
    const l = this.linkAt(hit.pv.page, hit.x, hit.y);
    if (l) this.followLink(hit.pv.page, l);
  }

  async followLink(p, l) {
    const t = this.tab;
    if (l.page != null) {
      const i = t.indexOfSource(p.src, l.page);
      if (i >= 0) t.jump(i);
      else toast('연결된 페이지가 문서에 없습니다', { kind: 'plain' });
      return;
    }
    if (!/^(https?:|mailto:)/i.test(l.uri || '')) { toastError('열 수 없는 링크입니다'); return; }
    const okv = await confirmBox('링크 열기', h('div', null, h('p', { class: 'dlg-text' }, '문서에 들어 있는 주소를 기본 브라우저에서 엽니다.'), h('p', { class: 'dlg-sub link-url' }, l.uri)), '열기', { width: 460 });
    if (okv) window.native.openExternal(l.uri);
  }

  selectionEdit(range, pv = this.views.get(range.p.id), line = range.info.lineOf[range.lo], e) {
    if (!pv || range.info.scan || !(line >= 0)) return;
    return () => this.an.textEdit.startFromContext(pv, range.info, line, e, range);
  }

  noteAt(hit) {
    const t = this.tab, p = hit.pv.page, [dw, dh] = dispSize(p), k = this.ppp;
    const [x, y] = fromDisp(p, clamp(hit.X - 9 / k, 0, Math.max(0, dw - 18 / k)), clamp(hit.Y - 9 / k, 0, Math.max(0, dh - 18 / k)));
    t.setTool('select');
    const color = t.app.settings.noteColor ? hexToRgb(t.app.settings.noteColor) : NOTE_COLOR;
    this.an.startNote(p.id, { type: 'note', x, y, color });
  }

  nearestPage(e) {
    let page, vertical = Infinity, horizontal = Infinity;
    for (const pv of this.views.values()) {
      const r = pv.el.getBoundingClientRect();
      const dy = Math.max(r.top - e.clientY, e.clientY - r.bottom, 0);
      const dx = Math.max(r.left - e.clientX, e.clientX - r.right, 0);
      if (dy < vertical || (dy === vertical && dx < horizontal)) {
        page = pv.page;
        vertical = dy;
        horizontal = dx;
      }
    }
    return page;
  }

  pageContextIds(p, includeSelection = true) {
    const t = this.tab;
    return includeSelection && t.sel.size > 1 && t.sel.has(p.id) ? t.scopeIds('sel') : [p.id];
  }

  pageContextItem(p, includeSelection = true) {
    return this.tab.pageMenu(this.pageContextIds(p, includeSelection), { nested: true });
  }

  async stampContextItems(hit) {
    const store = window.native.stamps;
    const items = [{ label: '도장 고르기…', icon: 'stamp', onClick: () => this.tab.panel.show('stamp') }];
    const list = await store.list().catch(() => []);
    const recent = sortStamps(list).filter(stamp => !stamp.hidden)
      .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0)).slice(0, 5);
    if (recent.length) items.push('-', ...recent.map(stamp => ({
      label: stamp.name, icon: 'stamp', onClick: async () => {
        try {
          const png = pngURL(await store.read(stamp.id));
          if (this.tab.active && this.tab.pageById(hit.pv.id)) this.an.dropStamp({ ...stamp, png }, hit);
        } catch (e) {
          toastError('도장을 열지 못했습니다');
        }
      }
    })));
    return items;
  }

  documentContextItems(p, hit, stamps) {
    const t = this.tab, clip = t.app.annotClip, editor = this.an.textEdit;
    const history = [
      (t.undoStack.length || editor.canStepHistory(-1)) && { label: '되돌리기', icon: 'undo', hint: 'Ctrl+Z', onClick: () => t.undo() },
      (t.redoStack.length || editor.canStepHistory(1)) && { label: '다시 실행', icon: 'redo', hint: 'Ctrl+Y', onClick: () => t.redo() },
      clip && { label: '붙여넣기', icon: 'paste', hint: 'Ctrl+V', onClick: () => this.an.pasteMark(p, clip.mark, clip.kind, null, hit) }
    ].filter(Boolean);
    return [
      ...history, ...(history.length ? ['-'] : []),
      ...(hit ? [
        { label: '여기에 메모 넣기', icon: 'note', onClick: () => this.noteAt(hit) },
        { label: '여기에 도장·서명 넣기', icon: 'stamp', submenu: stamps },
        '-'
      ] : []),
      this.pageContextItem(p, !!hit), '-',
      { label: '저장', icon: 'save', hint: 'Ctrl+S', onClick: () => t.saveCurrent() },
      { label: '다른 이름으로 저장…', icon: 'save', onClick: () => t.saveAs() },
      { label: '인쇄…', icon: 'print', hint: 'Ctrl+P', onClick: () => t.printDirect() },
      '-',
      { label: '찾기', icon: 'search', hint: 'Ctrl+F', onClick: () => t.finder.open() },
      { label: '보기', submenu: this.viewMenuItems() },
      { label: '문서 정보', icon: 'info', onClick: () => t.showInfo() },
      t.path && { label: '파일 위치 열기', icon: 'folderOpen', onClick: () => window.native.reveal(t.path) }
    ];
  }

  markupColorItems(p, ent, info) {
    const { mark, ref } = ent, type = mark.type;
    const line = type === 'ul' || type === 'st', shape = type === 'shape';
    const hl = type === 'hl' || isHighlighter(mark);
    const current = mark.color === null ? null : rgbToHex(mark.color || (hl ? HL_COLOR : [0, 0, 0]));
    const recent = this.tab.app.settings.userColors?.[hl ? 'hl' : 'main'] || [];
    const colors = shape ? GRID_COLORS.slice() : [...(hl ? HIGHLIGHT_COLORS : MAIN_COLORS).map(([, color]) => color), ...recent.map(slot => slot.color)];
    const original = line ? this.markupTextColor(mark, info) : null;
    const followsText = line && !mark.textColor && current === original;
    if (current && !followsText && !colors.includes(current)) colors.push(current);
    const set = color => {
      if (color === current && !followsText) return;
      const patch = { color: color === null ? null : hexToRgb(color) };
      if (line) patch.textColor = original;
      this.changeContextMark(p, ref, patch);
    };
    return [
      ...(line ? [{
        label: '글자색 따라가기', checked: followsText, checkable: true,
        onClick: () => { if (!followsText) this.changeContextMark(p, ref, { color: hexToRgb(original), textColor: null }); }
      }, '-'] : []),
      ...(shape && mark.fill && !['line', 'arrow'].includes(mark.shape) ? [{ label: '없음', checked: current === null, checkable: true, onClick: () => set(null) }] : []),
      ...[...new Set(colors)].map(color => ({
        label: colorName(color), swatch: color, checked: color === current && !followsText, checkable: true, onClick: () => set(color)
      }))
    ];
  }

  markupTextColor(mark, info) {
    if (mark.textColor) return mark.textColor;
    for (const rect of mark.rects) {
      const ch = hitChar(info, (rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2, false);
      const color = ch && info.colors[ch.index];
      if (typeof color === 'number') return '#' + color.toString(16).padStart(6, '0');
    }
    return rgbToHex(mark.color || [0, 0, 0]);
  }

  changeContextMark(p, ref, patch) {
    const next = this.tab.updateMark(p.id, ref, patch);
    if (next.id !== ref.id) {
      this.an.remapNote(p.id, ref, next);
      this.an.redrawPage(p.id);
    }
  }

  markupContextItems(p, ent, info) {
    const t = this.tab, { mark, ref } = ent;
    const type = mark.type, highlighter = isHighlighter(mark);
    const name = { hl: '형광펜', ul: '밑줄', st: '취소선', ink: highlighter ? '형광펜' : '펜', shape: '도형' }[type];
    const color = { label: '색 바꾸기', submenu: this.markupColorItems(p, ent, info), submenuClass: 'menu-compact' };
    const remove = { label: name + ' 지우기', icon: 'eraser', onClick: () => t.removeMark(p.id, ref) };
    if (mark.rects || highlighter) return [
      { label: mark.text ? '메모 보기' : '메모 추가', icon: 'note', onClick: () => this.an.openNote(p.id, ref) },
      color, '-', remove
    ];
    const { min, max, step } = STROKE_WIDTH;
    const current = mark.width ?? 1, widths = new Set([current]);
    for (let width = min; width <= max; width += step) widths.add(width);
    return [
      color,
      { label: '굵기', disabled: type === 'shape' && mark.color === null, submenuClass: 'menu-compact', submenu: [...widths].sort((a, b) => a - b).map(width => ({
        label: width + 'pt', checked: width === current, checkable: true,
        onClick: () => { if (width !== current) this.changeContextMark(p, ref, { width }); }
      })) },
      { label: '복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => this.an.copyMark({ ...ent, page: p, object: { kind: type } }) },
      '-', remove
    ];
  }

  async onContextMenu(e) {
    e.preventDefault();
    const t = this.tab;
    if (t.gwannae?.state || t.gwanoe?.state) return this.travelContextMenu(e);
    const token = this.contextMenuToken = {};
    if (e.target.closest('.note-card, .fbar, .tx-edit')) return;
    closeMenu();
    const hit = this.hitPage(e);
    const p = hit?.pv.page || this.nearestPage(e);
    if (!p) return;
    const info = t.infoCached(p) || (hit && await t.getInfo(p));
    await t.preparePageMenu(this.pageContextIds(p, !!hit));
    if (token !== this.contextMenuToken || !t.active || !t.pageById(p.id)) return;
    const pos = { x: e.clientX, y: e.clientY };
    const show = items => showMenu([...items, '-', this.pageContextItem(p)], pos);
    if (hit) {
      const { x, y, pv } = hit;
      const mask = e.target.closest('.mk-mask');
      const overlay = mask ? t.findMark(p, mask.dataset.mark) : t.markAt(p, x, y, ['mask', 'textedit'], 0);
      if (overlay?.mark.type === 'mask') return show([
        { label: '가리기 풀기', icon: 'eraser', onClick: () => t.removeMark(p.id, overlay.ref) }
      ]);
      if (overlay?.mark.type === 'textedit') return show([
        { label: '다시 고치기', icon: 'textedit', onClick: () => this.an.textEdit.restartFromContext(pv, info, overlay, e) },
        { label: '원래 글자로 되돌리기', icon: 'undo', onClick: () => t.removeMark(p.id, overlay.ref) }
      ]);
      const vector = this.an.vectorAt(p, x, y);
      if (vector?.mark.type === 'stamp') {
        this.an.selectObject({ kind: 'stamp', pageId: p.id, refId: vector.ref.id });
        return show(this.an.stampMenuItems(this.an.stampEntry()));
      }
      const r = t.selRange();
      const contains = ([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
      const ch = hitChar(info, x, y, false);
      if (r?.p.id === p.id && rangeRects(info, r.lo, r.hi, 2).some(contains)) {
        const query = info.chars.slice(r.lo, r.hi).replace(/\s+/g, ' ').trim();
        const chars = Array.from(query);
        const edit = this.selectionEdit(r, pv, ch?.line ?? info.lineOf[r.lo], e);
        return show([
          { label: '복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => t.copySelection() },
          edit && { label: '텍스트 수정', icon: 'textedit', hint: 'Ctrl+T', onClick: edit },
          query && { label: `"${chars.slice(0, 12).join('')}${chars.length > 12 ? '…' : ''}" 찾기`, icon: 'search', onClick: () => t.finder.open('doc', query) },
          '-',
          { label: '밑줄', icon: 'underline', onClick: () => t.markSelection('ul') },
          { label: '취소선', icon: 'strike', onClick: () => t.markSelection('st') },
          '-',
          { label: '형광펜', icon: 'highlight', onClick: () => t.markSelection('hl') },
          { label: '메모', icon: 'note', onClick: () => this.an.memoFromSelection() },
          { label: '가리기', icon: 'mask', onClick: () => t.markSelection('mask') }
        ]);
      }
      const markup = vector || t.markAt(p, x, y, ['ul', 'st'], 2 / this.ppp);
      if (markup) {
        if (markup.mark.type === 'ink' || markup.mark.type === 'shape') {
          t.focusArea = 'view';
          t.setTextSel(null);
          this.an.selectObject({ kind: markup.mark.type, pageId: p.id, refId: markup.ref.id });
        }
        return show(this.markupContextItems(p, markup, info));
      }
      const link = this.linkAt(p, x, y);
      if (link) return show([
        { label: '링크 열기', onClick: () => this.followLink(p, link) },
        link.page == null && link.uri && { label: '주소 복사', icon: 'copy', onClick: () => window.native.copyText(link.uri) }
      ]);
      const image = this.an.imageAt(p, x, y);
      if (image >= 0) {
        this.an.selectObject({ kind: 'image', pageId: p.id, n: image });
        return show([
          { label: '이미지 복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => t.copyImageAt(p, image) },
          { label: '이미지 저장…', icon: 'download', onClick: () => t.saveImageAt(p, image) },
          { label: '이미지 속 글자 복사', icon: 'text', onClick: () => t.copyImageText(p, image) },
          '-',
          { label: '이미지 가리기', icon: 'mask', onClick: () => {
            this.an.selectObject(null);
            t.addMark(p.id, { type: 'mask', rects: [info.images[image].slice()] });
          } }
        ]);
      }
      const stamps = await this.stampContextItems(hit);
      if (token !== this.contextMenuToken || !t.active) return;
      const glyph = ch && !/\s/.test(info.chars[ch.index]) && contains(info.rects.subarray(ch.index * 4, ch.index * 4 + 4));
      const line = glyph ? info.chars.slice(info.ls[ch.line], info.le[ch.line]) : '';
      const text = line ? [
        { label: '텍스트 수정', icon: 'textedit', hint: 'Ctrl+T', onClick: () => this.an.textEdit.startFromContext(pv, info, ch.line, e, null) },
        { label: '이 줄 복사', icon: 'copy', onClick: () => window.native.copyText(line) },
        '-'
      ] : [];
      showMenu([...text, ...this.documentContextItems(p, hit, stamps)], pos);
      return;
    }
    showMenu(this.documentContextItems(p, null), pos);
  }

  travelContextMenu(e) {
    e.preventDefault();
    const t = this.tab;
    if (e.target.closest('.note-card, .fbar, .tx-edit')) return;
    const hit = this.hitPage(e);
    if (!hit) return;
    const p = hit.pv.page, info = t.infoCached(p);
    // 찍힌 도장: 고른 뒤 도장 메뉴(잘라내기·복사·붙여넣기 | 글자 변경·복제 | 삭제)
    const stampHit = this.an.vectorAt(p, hit.x, hit.y);
    if (stampHit?.mark.type === 'stamp') {
      this.an.selectObject({ kind: 'stamp', pageId: p.id, refId: stampHit.ref.id });
      const ent = this.an.stampEntry();
      if (ent) { showMenu(this.an.stampMenuItems(ent), { x: e.clientX, y: e.clientY }); return; }
    }
    const r = t.selRange();
    const inRect = (x0, y0, x1, y1) => hit.x >= x0 && hit.x <= x1 && hit.y >= y0 && hit.y <= y1;
    const selected = r?.p === p && rangeRects(info, r.lo, r.hi, 2).some(q => inRect(...q));
    const ch = info && !info.scan ? hitChar(info, hit.x, hit.y, false) : null;
    const onText = ch && !/\s/.test(info.chars[ch.index]) &&
      inRect(...info.rects.subarray(ch.index * 4, ch.index * 4 + 4));
    const edit = ch && (selected || onText) ? {
      label: '텍스트 수정', icon: 'textedit', hint: 'Ctrl+T',
      onClick: selected ? this.selectionEdit(r, hit.pv, ch.line, e)
        : () => this.an.textEdit.startFromContext(hit.pv, info, ch.line, e, null)
    } : null;
    if (selected) {
      showMenu([
        { label: '복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => t.copySelection() },
        ...(edit ? [edit] : []),
        '-',
        { label: '밑줄', icon: 'underline', onClick: () => t.markSelection('ul') },
        { label: '취소선', icon: 'strike', onClick: () => t.markSelection('st') },
        '-',
        { label: '형광펜', icon: 'highlight', onClick: () => t.markSelection('hl') },
        { label: '메모', icon: 'note', onClick: () => this.an.memoFromSelection() },
        { label: '가리기', icon: 'mask', onClick: () => t.markSelection('mask') }
      ], { x: e.clientX, y: e.clientY });
      return;
    }
    const clipboard = [], primary = [], appearance = [], deletion = [];
    const mk = t.markAt(p, hit.x, hit.y, ['hl', 'ul', 'st', 'ink', 'shape', 'note'], 2 / this.ppp);
    if (mk) {
      const name = { hl: '형광펜', ul: '밑줄', st: '취소선', ink: '펜', shape: '도형', note: '메모' }[mk.mark.type];
      if (mk.mark.rects) primary.push({ label: mk.mark.text ? '메모 보기' : '메모 추가', icon: 'note', onClick: () => this.an.openNote(p.id, mk.ref) });
      deletion.push({ label: name + ' 지우기', icon: 'eraser', onClick: () => t.removeMark(p.id, mk.ref) });
    }
    const n = this.an.imageAt(p, hit.x, hit.y);
    if (n >= 0 && !mk) {
      const rect = info.images[n];
      this.an.selectObject({ kind: 'image', pageId: p.id, n });
      clipboard.push({ label: '이미지 복사', icon: 'copy', hint: 'Ctrl+C', onClick: () => t.copyImageAt(p, n) });
      primary.push({ label: '이미지 저장…', icon: 'download', onClick: () => t.saveImageAt(p, n) });
      appearance.push({ label: '이미지 가리기', icon: 'mask', onClick: () => { this.an.selectObject(null); t.addMark(p.id, { type: 'mask', rects: [rect.slice()] }); } });
    }
    const items = t.travelPageMenu([p.id], { clipboard, primary, appearance, deletion });
    if (edit) items.unshift(edit, '-');
    showMenu(items, { x: e.clientX, y: e.clientY });
  }

  // ───────────── 도구 힌트·Space 손 도구 ─────────────
  showHint(text) {
    clearTimeout(this._hintT);
    const el = this.hintEl;
    if (!text) { el.classList.remove('show'); return; }
    el.textContent = text;
    el.classList.add('show');
    this._hintT = setTimeout(() => el.classList.remove('show'), 4200);
  }

  // Space를 누르고 있는 동안은 손 도구. 끌지 않고 짧게 눌렀다 떼면 다음 화면으로 넘긴다.
  spaceDown(shift) {
    if (this.spaceHeld) return;
    this.spaceHeld = true;
    this.spacePanned = false;
    this.spaceT = performance.now();
    this.spaceShift = !!shift;
    this.updateCursor();
  }

  spaceUp(silent) {
    if (!this.spaceHeld) return;
    this.spaceHeld = false;
    this.updateCursor();
    const t = this.tab;
    if (!silent && !this.spacePanned && performance.now() - this.spaceT < 400 && t.active && t.mode === 'doc') this.pageScroll(this.spaceShift ? -1 : 1);
  }
}
