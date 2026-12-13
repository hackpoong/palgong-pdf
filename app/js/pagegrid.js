// 썸네일 목록(왼쪽 패널)과 전체보기. 보이는 카드만 만들고, 끌어서 순서를 바꾼다.
import { h, icon, iconButton, clamp, debounce, rafThrottle, showMenu, dragTrack, isImagePath } from './ui.js';
import { dispSize, pageKey } from './engine/shared.js';
import { miniMarks } from './annot.js';

export class PageGrid {
  constructor(tab, kind) {
    this.tab = tab;
    this.side = kind === 'side';
    this.cards = new Map();
    this.slots = [];
    this.rects = [];
    this.slotOf = new Map();
    this.pending = null;
    this.drag = null;
    this.anchor = null;
    this.partTimer = 0;
    this.partNodes = [];
    this.inner = h('div', { class: 'pgi' });
    this.band = h('div', { class: 'pg-band' });
    this.el = h('div', { class: 'pgrid ' + (this.side ? 'pgrid-side' : 'pgrid-grid'), tabIndex: -1 }, this.inner);
    this.inner.appendChild(this.band);
    this.syncSoon = rafThrottle(() => this.sync());
    this.el.addEventListener('scroll', this.syncSoon, { passive: true });
    this.el.addEventListener('pointerdown', e => this.onPointerDown(e));
    this.el.addEventListener('contextmenu', e => this.onContextMenu(e));
    this.el.addEventListener('dblclick', e => this.onDblClick(e));
    this.el.addEventListener('dragover', e => this.onFileOver(e));
    this.el.addEventListener('dragleave', e => this.onFileLeave(e));
    this.el.addEventListener('drop', e => this.onFileDrop(e));
    this.thumbScale = this.side ? 1 : Math.max(1, this.gridScale());
    if (!this.side) this.buildZoomBar();
    this.ro = new ResizeObserver(() => { if (this.el.clientWidth) this.layout(); });
    this.ro.observe(this.el);
    const t = tab;
    this.offs = [
      t.on('model', () => { this.pending = null; this.layout(); if (this.side) this.ensureVisible(t.cur); }),
      t.on('sel', () => this.updateClasses()),
      t.on('cur', () => { this.updateClasses(); if (this.side) this.ensureVisible(t.cur); }),
      t.on('thumb', key => { for (const c of this.cards.values()) if (c.key === key && c.drawnKey !== key) this.drawThumb(c); }),
      t.on('gridmode', () => { if (!this.side) { this.cancelPending(); this.updateMode(); } }),
      t.on('split', () => this.updateClasses()),
      t.on('info', () => { for (const c of this.cards.values()) this.drawMarks(c); })
    ];
    this.updateMode();
  }

  dispose() {
    this.clearPart();
    this.ro.disconnect();
    this.renderZoomed?.cancel();
    for (const off of this.offs) off();
    for (const c of this.cards.values()) this.dropCard(c);
    this.cards.clear();
  }

  clearPart() {
    clearTimeout(this.partTimer);
    this.partTimer = 0;
    for (const el of this.partNodes) el.classList.remove('part-before', 'part-after');
    this.partNodes.length = 0;
  }

  visible() {
    return this.el.clientWidth > 0 && this.el.offsetParent !== null;
  }

  onShow() {
    if (!this.side) this.thumbScale = Math.max(this.thumbScale, this.gridScale());
    if (this.el.clientWidth) this.layout();
  }

  updateMode() {
    this.clearPart();
    const m = this.side ? null : this.tab.gridMode;
    this.el.classList.toggle('mode-insert', this.side || m === 'insert');
    this.el.classList.toggle('mode-extract', m === 'extract');
    this.el.classList.toggle('mode-split', m === 'split');
  }

  // ───────────── 전체보기 배율 ─────────────
  gridScale() {
    return clamp(Number(this.tab.app.settings.gridScale) || 1, 0.6, 2);
  }

  buildZoomBar() {
    const range = this.zoomRange = h('input', { class: 'pg-zoom-range', type: 'range', min: 0.6, max: 2, step: 0.1,
      'aria-label': '전체보기 크기', oninput: () => this.setScale(range.valueAsNumber) });
    this.zoomOut = iconButton('zoomOutCircle', '축소 (Ctrl+휠)', () => this.setScale(this.gridScale() - 0.1), 'vb-i');
    this.zoomIn = iconButton('zoomInCircle', '확대 (Ctrl+휠)', () => this.setScale(this.gridScale() + 0.1), 'vb-i');
    this.zoomBar = h('div', { class: 'v-bar pg-zoom' }, this.zoomOut, range, this.zoomIn);
    const wheel = e => {
      if (!e.ctrlKey || !e.deltaY) return;
      e.preventDefault();
      this.setScale(this.gridScale() - Math.sign(e.deltaY) * 0.1, e);
    };
    this.el.addEventListener('wheel', wheel, { passive: false });
    this.zoomBar.addEventListener('wheel', wheel, { passive: false });
    this.renderZoomed = debounce(() => {
      this.el.classList.remove('zooming');
      const scale = this.gridScale();
      if (scale <= this.thumbScale) return;
      this.thumbScale = scale;
      this.sync();
    }, 200);
  }

  setScale(value, pointer) {
    const scale = clamp(Math.round(value * 10) / 10, 0.6, 2);
    if (scale === this.gridScale()) return;
    let anchor;
    if (pointer && this.m && this.slots.length) {
      const r = this.el.getBoundingClientRect(), m = this.m;
      const y = pointer.clientY - r.top, cy = y + this.el.scrollTop;
      const row = Math.max(0, Math.floor((cy - m.top + m.gy / 2) / (m.ch + m.gy)));
      const col = clamp(Math.floor((pointer.clientX - r.left - m.x0 + m.gx / 2) / (m.cw + m.gx)), 0, m.cols - 1);
      const i = Math.min(this.slots.length - 1, row * m.cols + col), q = this.rects[i];
      anchor = { id: this.slots[i].id, y, at: (cy - q.y) / q.h };
    }
    this.tab.app.saveSetting('gridScale', scale);
    this.el.classList.add('zooming');
    this.layout(anchor);
    this.renderZoomed();
  }

  // ───────────── 배치 ─────────────
  metrics() {
    const W = this.el.clientWidth;
    if (this.side) {
      const pad = 12;
      return { W, pad, fw: Math.max(40, W - pad * 2 - 8), gy: 18, top: 22 };
    }
    const scale = this.gridScale();
    const cw = 150 * scale, fh = 212 * scale, ch = fh + 26, gx = 36, gy = 14, pad = 38;
    const cols = Math.max(1, Math.floor((W - pad * 2 - 8 + gx) / (cw + gx)));
    const count = this.tab.model.pages.length + (this.pending ? 1 : 0);
    const used = Math.max(1, Math.min(cols, count));
    const x0 = Math.max(pad, (W - 8 - (used * cw + (used - 1) * gx)) / 2);
    return { W, cw, fh, ch, gx, gy, cols, x0, top: 18 };
  }

  computeRects(slots, m) {
    const rects = new Array(slots.length);
    let total = 0;
    if (this.side) {
      let y = m.top;
      for (let i = 0; i < slots.length; i++) {
        const [dw, dh] = slots[i].size;
        let fw = m.fw, fh = fw * dh / dw;
        const maxH = m.fw * 1.5;
        if (fh > maxH) { fh = maxH; fw = fh * dw / dh; }
        rects[i] = { x: m.pad, y, w: m.fw, h: fh, fx: (m.fw - fw) / 2, fy: 0, fw, fh };
        y += fh + m.gy;
      }
      total = y + 10;
    } else {
      for (let i = 0; i < slots.length; i++) {
        const [dw, dh] = slots[i].size;
        const col = i % m.cols, row = Math.floor(i / m.cols);
        const s = Math.min(m.cw / dw, m.fh / dh);
        const fw = dw * s, fh = dh * s;
        rects[i] = { x: m.x0 + col * (m.cw + m.gx), y: m.top + row * (m.ch + m.gy), w: m.cw, h: m.ch, fx: (m.cw - fw) / 2, fy: (m.fh - fh) / 2, fw, fh };
      }
      total = m.top + Math.ceil(slots.length / m.cols) * (m.ch + m.gy) + 46;
    }
    return { rects, total };
  }

  buildSlots() {
    const pages = this.tab.model.pages;
    const d = this.drag;
    const slots = [];
    for (const p of pages) {
      if (d && d.ids.has(p.id)) continue;
      slots.push({ id: p.id, size: dispSize(p) });
    }
    if (d) slots.splice(clamp(d.target, 0, slots.length), 0, { gap: true, size: d.size });
    else if (this.pending || this.fileAt != null) {
      const at = this.fileAt != null ? this.fileAt : this.pending.at;
      const ref = pages[clamp(at - 1, 0, pages.length - 1)];
      slots.splice(clamp(at, 0, slots.length), 0, { gap: true, size: ref ? dispSize(ref) : [595, 842] });
    }
    return slots;
  }

  layout(anchor) {
    if (!this.el.clientWidth) return;
    this.clearPart();
    const m = this.m = this.metrics();
    this.el.style.setProperty('--gx', (m.gx || 0) + 'px');
    this.el.style.setProperty('--gy', m.gy + 'px');
    if (!this.side) {
      const scale = this.gridScale();
      this.el.style.setProperty('--fh', m.fh + 'px');
      this.zoomRange.value = scale;
      this.zoomOut.disabled = scale <= 0.6;
      this.zoomIn.disabled = scale >= 2;
    }
    this.slots = this.buildSlots();
    const r = this.computeRects(this.slots, m);
    this.rects = r.rects;
    this.inner.style.height = Math.round(r.total) + 'px';
    this.slotOf.clear();
    this.gapIndex = -1;
    this.slots.forEach((s, i) => { if (s.gap) this.gapIndex = i; else this.slotOf.set(s.id, i); });
    if (anchor) {
      const q = this.rects[anchor.id == null ? this.gapIndex : this.slotOf.get(anchor.id)];
      if (q) this.el.scrollTop = q.y + anchor.at * q.h - anchor.y;
    }
    this.sync();
  }

  sync() {
    if (!this.el.clientWidth) return;
    const t = this.tab;
    const st = this.el.scrollTop, H = this.el.clientHeight;
    const y0 = st - 260, y1 = st + H + 260;
    const rects = this.rects, n = rects.length;
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rects[mid].y + rects[mid].h < y0) lo = mid + 1; else hi = mid;
    }
    const need = new Set();
    let first = lo, last = lo - 1;
    for (let i = lo; i < n && rects[i].y <= y1; i++) {
      last = i;
      if (!this.slots[i].gap) need.add(this.slots[i].id);
    }
    this.range = [first, last];
    for (const [id, c] of this.cards) {
      if (!need.has(id)) { this.dropCard(c); this.cards.delete(id); }
    }
    const curId = t.model.pages[t.cur] && t.model.pages[t.cur].id;
    const total = t.model.pages.length;
    for (let i = first; i <= last; i++) {
      const s = this.slots[i];
      if (s.gap) continue;
      let c = this.cards.get(s.id);
      const p = t.pageById(s.id);
      if (!p) continue;
      if (!c) {
        c = this.makeCard(p);
        this.cards.set(s.id, c);
        this.inner.appendChild(c.el);
        c.el.classList.add('no-anim');
        requestAnimationFrame(() => c.el.classList.remove('no-anim'));
      }
      c.page = p;
      const r = rects[i];
      const st2 = c.el.style;
      st2.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
      st2.width = Math.round(r.w) + 'px';
      st2.height = Math.round(r.h) + 'px';
      const fs = c.frame.style;
      fs.left = Math.round(r.fx) + 'px';
      fs.top = Math.round(r.fy) + 'px';
      fs.width = Math.round(r.fw) + 'px';
      fs.height = Math.round(r.fh) + 'px';
      const idx = t.indexOf(s.id);
      const label = String(idx + 1);
      if (c.numText !== label) { c.num.textContent = label; c.numText = label; }
      c.el.classList.toggle('first', idx === 0);
      c.el.classList.toggle('last', idx === total - 1);
      c.el.classList.toggle('sel', t.sel.has(s.id));
      c.el.classList.toggle('cur', s.id === curId);
      c.el.classList.toggle('cut-after', t.split.cuts.has(s.id));
      c.el.classList.toggle('narrow', r.fw < 122);
      this.drawThumb(c, s.id === curId ? 4 : 6);
      this.drawMarks(c);
    }
    this.placeTemp();
  }

  updateClasses() {
    const t = this.tab;
    const curId = t.model.pages[t.cur] && t.model.pages[t.cur].id;
    for (const [id, c] of this.cards) {
      c.el.classList.toggle('sel', t.sel.has(id));
      c.el.classList.toggle('cur', id === curId);
      c.el.classList.toggle('cut-after', t.split.cuts.has(id));
    }
  }

  makeCard(p) {
    const t = this.tab;
    const id = p.id;
    const canvas = h('canvas', { class: 'pc-cv' });
    const num = h('span', { class: 'pc-num' });
    const act = (ic, title, fn, cls = '') => {
      const b = h('button', { type: 'button', class: 'pc-act ' + cls, title, 'aria-label': title }, icon(ic, 17));
      b.addEventListener('click', e => { e.stopPropagation(); fn(b); });
      return b;
    };
    // 더보기 메뉴는 오른쪽 클릭 메뉴와 같다(여러 쪽을 골랐으면 고른 쪽 전체에).
    const targets = () => t.sel.has(id) && t.sel.size > 1 ? t.model.pages.filter(p => t.sel.has(p.id)).map(p => p.id) : [id];
    const acts = h('div', { class: 'pc-acts' },
      act('docCopy', '복제', () => t.duplicate([id]), 'pc-a1'),
      act('rotateCw', '시계 방향으로 회전', () => t.rotate([id], 90), 'pc-a2'),
      act('delete', '삭제', () => t.remove([id]), 'pc-a3 pc-del'),
      act('more', '더보기', b => this.showPageMenu(targets(), { anchor: b }), 'pc-more'));
    const check = this.side ? null : h('button', { type: 'button', class: 'pc-check', title: '선택에 추가/제외', 'aria-label': '선택에 추가/제외' }, icon('check16', 12));
    const frame = h('div', { class: 'pc-frame' }, canvas, this.side ? num : null, check, acts);
    const plus = at => {
      const b = h('button', { type: 'button', class: 'pc-plus', title: '여기에 페이지 삽입', 'aria-label': '여기에 페이지 삽입' }, icon('add', 14));
      b.addEventListener('click', e => { e.stopPropagation(); this.clearPart(); this.onPlus(b, at()); });
      b.addEventListener('pointerenter', () => {
        this.clearPart();
        if (this.drag || !this.el.classList.contains('mode-insert')) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        this.partTimer = setTimeout(() => {
          this.partTimer = 0;
          if (this.drag || !this.el.classList.contains('mode-insert')) return;
          const idx = at(), pages = t.model.pages;
          const before = idx > 0 ? this.cards.get(pages[idx - 1]?.id)?.el : null;
          const after = idx < pages.length ? this.cards.get(pages[idx]?.id)?.el : null;
          if (before) { before.classList.add('part-before'); this.partNodes.push(before); }
          if (after) { after.classList.add('part-after'); this.partNodes.push(after); }
        }, 500);
      });
      b.addEventListener('pointerleave', () => this.clearPart());
      return b;
    };
    const zone = h('div', { class: 'pc-zone tail' }, plus(() => t.indexOf(id) + 1));
    const lead = h('div', { class: 'pc-zone lead' }, plus(() => 0));
    const cut = this.side ? null : h('button', { type: 'button', class: 'pc-cut', title: '이 뒤에서 나누기', 'aria-label': '이 뒤에서 나누기' }, icon('cut', 14));
    if (cut) cut.addEventListener('click', e => {
      e.stopPropagation();
      if (t.split.cuts.has(id)) t.split.cuts.delete(id); else t.split.cuts.add(id);
      t.split.dirty = t.split.cuts.size > 0;
      t.emit('split');
    });
    const el = h('div', { class: 'pc', dataset: { id } }, frame, this.side ? null : h('div', { class: 'pc-label' }, num), zone, lead, cut);
    return { id, el, frame, canvas, num, page: p, key: null, drawnKey: null, numText: '', marksKey: null, marksEl: null };
  }

  dropCard(c) {
    if (c.key && c.drawnKey !== c.key) this.tab.thumbs.cancel(c.key);
    c.el.remove();
    c.canvas.width = c.canvas.height = 0;
  }

  drawThumb(c, prio) {
    const thumbs = this.tab.thumbs;
    const key = thumbs.key(c.page, this.thumbScale);
    if (c.drawnKey === key) return;
    if (c.key && c.key !== key && c.drawnKey !== c.key) this.tab.thumbs.cancel(c.key);
    c.key = key;
    const bitmap = thumbs.get(c.page, prio || 6, this.thumbScale);
    const b = bitmap || (!c.drawnKey && thumbs.peek(c.page));
    if (!b) return;
    c.canvas.width = b.width;
    c.canvas.height = b.height;
    c.canvas.getContext('2d', { alpha: false }).drawImage(b, 0, 0);
    c.drawnKey = bitmap ? key : thumbs.key(c.page);
    c.frame.classList.add('painted');
  }

  // 썸네일 위에 주석·마스킹을 가볍게 겹쳐 그린다(쪽의 마크가 바뀌었을 때만 다시 그림).
  drawMarks(c) {
    const t = this.tab, p = c.page;
    const info = t.infoCached(p);
    const key = p.marks.length + ':' + (p.marks.length ? p.marks[p.marks.length - 1].id : '') + ':' + (info ? info.annots.length : -1) + ':' + JSON.stringify(p.bdel || 0) + ':' + pageKey(p);
    if (c.marksKey === key && c.marksPage === p) return;
    c.marksKey = key;
    c.marksPage = p;
    if (c.marksEl) { c.marksEl.remove(); c.marksEl = null; }
    c.needInfo = !info;
    if (!info && !p.marks.length) return;
    const svg = miniMarks(t, p);
    if (!svg) return;
    c.marksEl = svg;
    c.frame.insertBefore(svg, c.canvas.nextSibling);
  }

  idle() {
    if (!this.visible() || !this.range) return false;
    const t = this.tab;
    // 파일에 원래 있던 주석은 쪽 정보를 읽어야 보이므로, 여유가 있을 때 보이는 카드부터 읽는다.
    for (const c of this.cards.values()) {
      if (!c.needInfo) continue;
      const key = c.page.src + ':' + c.page.idx;
      if (t.infoPending.has(key)) return false;
      c.needInfo = false;
      t.getInfo(c.page).then(() => t.onIdle());
      return true;
    }
    const [, last] = this.range;
    for (let i = last + 1; i < Math.min(this.slots.length, last + 13); i++) {
      const s = this.slots[i];
      if (s.gap) continue;
      const p = t.pageById(s.id);
      if (!p || t.thumbs.peek(p, this.thumbScale) || t.thumbs.jobs.has(t.thumbs.key(p, this.thumbScale))) continue;
      t.thumbs.get(p, 9, this.thumbScale);
      return true;
    }
    return false;
  }

  // 썸네일·페이지 보기에서 화살표로 앞뒤 쪽(페이지 보기의 ↑↓는 한 줄씩). Shift를 누르면 고른 범위를 넓힌다.
  keyStep(dx, dy, shift) {
    const t = this.tab, pages = t.model.pages, n = pages.length;
    if (!n || this.pending || !this.el.clientWidth) return false;
    const cols = this.side ? 1 : this.metrics().cols;
    const from = clamp(t.cur, 0, n - 1);
    return this.keyGo(clamp(from + (dy ? dy * cols : dx), 0, n - 1), shift);
  }

  // Home·End·PageUp·PageDown: 처음·끝 쪽, 한 화면만큼
  keyJump(kind, shift) {
    const t = this.tab, n = t.model.pages.length;
    if (!n || this.pending || !this.el.clientWidth) return false;
    const from = clamp(t.cur, 0, n - 1);
    const idx = kind === 'home' ? 0 : kind === 'end' ? n - 1 : from + (kind === 'down' ? 1 : -1) * this.screenStep();
    return this.keyGo(clamp(idx, 0, n - 1), shift);
  }

  // 한 화면에 보이는 칸 수. 옆 썸네일은 높이가 제각각이라 지금 쪽 높이로 어림한다
  screenStep() {
    const H = this.el.clientHeight, m = this.m || this.metrics();
    if (!this.side) return Math.max(1, Math.floor(H / (m.ch + m.gy))) * m.cols;
    const p = this.tab.model.pages[this.tab.cur], i = p ? this.slotOf.get(p.id) : undefined;
    const rh = i !== undefined && this.rects[i] ? this.rects[i].h : 150;
    return Math.max(1, Math.floor(H / (rh + m.gy)));
  }

  // Ctrl+화살표: 고른 쪽을 앞뒤로 옮긴다(되돌리기 가능). 떨어져 있던 쪽은 한데 모인다
  keyMove(dx, dy) {
    const t = this.tab, pages = t.model.pages, n = pages.length;
    if (!n || this.pending || !this.el.clientWidth) return false;
    const ids = t.sel.size ? pages.filter(p => t.sel.has(p.id)).map(p => p.id) : [pages[clamp(t.cur, 0, n - 1)].id];
    const cols = this.side ? 1 : this.metrics().cols;
    const first = pages.findIndex(p => p.id === ids[0]);
    const index = clamp(first + (dy ? dy * cols : dx), 0, n - ids.length);
    const cur = pages[clamp(t.cur, 0, n - 1)].id;
    const curId = ids.includes(cur) ? cur : ids[0];
    t.move(ids, index);
    if (!t.sel.size) t.setSel(ids);
    const idx = t.indexOf(curId);
    t.setCur(idx, this.side ? undefined : 'grid');
    this.ensureVisible(idx);
    return true;
  }

  keyGo(idx, shift) {
    const t = this.tab, pages = t.model.pages, n = pages.length;
    const from = clamp(t.cur, 0, pages.length - 1);
    if (shift) {
      if (this.anchor == null || this.anchor >= n) this.anchor = from;
      const a = Math.min(this.anchor, idx), b = Math.max(this.anchor, idx);
      t.setSel(pages.slice(a, b + 1).map(p => p.id));
    } else {
      this.anchor = idx;
      t.setSel([pages[idx].id]);
    }
    t.setCur(idx, this.side ? undefined : 'grid');
    this.ensureVisible(idx);
    return true;
  }

  ensureVisible(index) {
    const p = this.tab.model.pages[index];
    if (!p || !this.el.clientWidth) return;
    const i = this.slotOf.get(p.id);
    if (i === undefined) return;
    const r = this.rects[i], st = this.el.scrollTop, H = this.el.clientHeight;
    if (r.y < st + 8) this.el.scrollTop = Math.max(0, r.y - 14);
    else if (r.y + r.h > st + H - 8) this.el.scrollTop = r.y + r.h - H + 18;
  }

  // ───────────── 삽입 ─────────────
  onPlus(btn, at) {
    const t = this.tab;
    if (this.side) {
      showMenu([
        { label: 'PDF 삽입…', icon: 'docAdd', onClick: () => t.insertFiles(at, 'pdf') },
        { label: '이미지 삽입…', icon: 'imageAdd', onClick: () => t.insertFiles(at, 'image') },
        { label: '빈 페이지 삽입', icon: 'docBlank', onClick: () => t.insertFiles(at, 'blank') }
      ], { anchor: btn });
      return;
    }
    this.pending = { at };
    this.layout();
  }

  cancelPending() {
    if (!this.pending) return;
    this.pending = null;
    this.layout();
  }

  placeTemp() {
    const show = this.gapIndex >= 0 && this.rects[this.gapIndex];
    if (!show) {
      if (this.temp) { this.temp.remove(); this.temp = null; }
      return;
    }
    const isDrag = !!this.drag || this.fileAt != null;
    if (!this.temp || this.temp._drag !== isDrag) {
      if (this.temp) this.temp.remove();
      const t = this.tab;
      if (isDrag) this.temp = h('div', { class: 'pc-temp drop' }, this.fileAt != null ? h('div', { class: 'pt-title' }, '여기에 놓기') : null);
      else {
        const choose = async kind => {
          const at = this.pending ? this.pending.at : 0;
          await t.insertFiles(at, kind);
          this.cancelPending();
        };
        this.temp = h('div', { class: 'pc-temp' },
          h('button', { type: 'button', class: 'pt-x', title: '취소 (Esc)', 'aria-label': '취소 (Esc)', onclick: () => this.cancelPending() }, icon('dismiss16', 12)),
          h('div', { class: 'pt-title' }, '여기에 삽입'),
          h('button', { type: 'button', class: 'pt-b', onclick: () => choose('pdf') }, icon('docAdd', 16), 'PDF'),
          h('button', { type: 'button', class: 'pt-b', onclick: () => choose('image') }, icon('imageAdd', 16), '이미지'),
          h('button', { type: 'button', class: 'pt-b', onclick: () => choose('blank') }, icon('docBlank', 16), '빈 페이지'));
      }
      this.temp._drag = isDrag;
      this.inner.appendChild(this.temp);
    }
    const r = this.rects[this.gapIndex];
    const st = this.temp.style;
    st.transform = `translate(${Math.round(r.x + r.fx)}px, ${Math.round(r.y + r.fy)}px)`;
    st.width = Math.round(r.fw) + 'px';
    st.height = Math.round(r.fh) + 'px';
  }

  // ───────────── 포인터 ─────────────
  cardFrom(target) {
    const el = target.closest ? target.closest('.pc') : null;
    return el ? this.cards.get(el.dataset.id) : null;
  }

  onPointerDown(e) {
    const t = this.tab;
    t.focusArea = this.side ? 'side' : 'grid';
    if (e.button !== 0) return;
    const tg = e.target;
    // 스크롤바만 건너뛴다(썸네일 아래 빈 곳도 끌어서 고를 수 있게).
    if (tg === this.el && e.offsetX >= this.el.clientWidth) return;
    if (tg.closest('.pc-plus, .pc-cut, .pc-acts, .pc-temp')) return;
    const card = tg.closest('.pc-zone') ? null : this.cardFrom(tg);
    if (!card) {
      if (tg.closest('.pc-zone')) return;
      if (this.pending) this.cancelPending();
      if (!this.side) this.bandSelect(e);
      return;
    }
    if (!tg.closest('.pc-frame') && !tg.closest('.pc-label')) return;
    const id = card.id;
    const onCheck = !!tg.closest('.pc-check');
    const canDrag = !onCheck && (this.side || !t.gridMode || t.gridMode === 'insert');
    e.preventDefault();
    this.el.focus({ preventScroll: true });
    dragTrack(e, {
      threshold: 5,
      move: ev => {
        if (!canDrag) return;
        if (!this.drag) this.beginDrag(id, ev, e);
        this.moveDrag(ev);
      },
      end: ev => {
        if (this.drag) this.endDrag();
        else this.click(id, e, onCheck);
      }
    });
  }

  click(id, e, onCheck) {
    const t = this.tab;
    const idx = t.indexOf(id);
    if (idx < 0) return;
    if (this.pending) this.cancelPending();
    if (onCheck || e.ctrlKey) {
      const s = new Set(t.sel);
      if (s.has(id)) s.delete(id); else s.add(id);
      this.anchor = idx;
      t.setSel(s);
      return;
    }
    if (e.shiftKey && this.anchor != null) {
      const a = Math.min(this.anchor, idx), b = Math.max(this.anchor, idx);
      t.setSel(t.model.pages.slice(a, b + 1).map(p => p.id));
      return;
    }
    this.anchor = idx;
    t.setSel([id]);
    t.setCur(idx, this.side ? undefined : 'grid');
  }

  onDblClick(e) {
    if (this.side) return;
    if (e.target.closest('.pc-plus, .pc-cut, .pc-acts, .pc-temp, .pc-check, .pc-zone')) return;
    const card = this.cardFrom(e.target);
    if (!card) return;
    const t = this.tab;
    t.setCur(t.indexOf(card.id), 'grid');
    t.setMode('doc');
  }

  onContextMenu(e) {
    e.preventDefault();
    const card = this.cardFrom(e.target);
    if (!card) return;
    const t = this.tab;
    let ids;
    if (t.sel.has(card.id) && t.sel.size > 1) ids = t.model.pages.filter(p => t.sel.has(p.id)).map(p => p.id);
    else { ids = [card.id]; t.setSel(ids); }
    this.showPageMenu(ids, { x: e.clientX, y: e.clientY });
  }

  async showPageMenu(ids, pos) {
    const t = this.tab;
    if (!t.gwannae?.state && !t.gwanoe?.state) {
      const token = this.contextMenuToken = {};
      await t.preparePageMenu(ids);
      if (token !== this.contextMenuToken || !t.active || !ids.every(id => t.pageById(id)) || pos.anchor?.isConnected === false) return;
    }
    showMenu(t.pageMenu(ids), pos);
  }

  bandSelect(e) {
    const t = this.tab;
    const r0 = this.el.getBoundingClientRect();
    const sx = e.clientX - r0.left + this.el.scrollLeft, sy = e.clientY - r0.top + this.el.scrollTop;
    const base = e.ctrlKey ? new Set(t.sel) : new Set();
    let lastEv = e, raf = 0;
    const apply = () => {
      const r = this.el.getBoundingClientRect();
      const cx = lastEv.clientX - r.left + this.el.scrollLeft, cy = lastEv.clientY - r.top + this.el.scrollTop;
      const x0 = Math.min(sx, cx), y0 = Math.min(sy, cy), x1 = Math.max(sx, cx), y1 = Math.max(sy, cy);
      const bs = this.band.style;
      bs.display = 'block';
      bs.left = x0 + 'px'; bs.top = y0 + 'px'; bs.width = (x1 - x0) + 'px'; bs.height = (y1 - y0) + 'px';
      const ids = new Set(base);
      for (let i = 0; i < this.rects.length; i++) {
        const s = this.slots[i], q = this.rects[i];
        if (s.gap) continue;
        const fx = q.x + q.fx, fy = q.y + q.fy;
        if (fx < x1 && fx + q.fw > x0 && fy < y1 && fy + q.fh > y0) ids.add(s.id);
      }
      if (ids.size !== t.sel.size || [...ids].some(id => !t.sel.has(id))) t.setSel(ids);
    };
    const scrollTick = () => {
      const r = this.el.getBoundingClientRect();
      let d = 0;
      if (lastEv.clientY < r.top + 30) d = -Math.min(24, (r.top + 30 - lastEv.clientY) * 0.5);
      else if (lastEv.clientY > r.bottom - 30) d = Math.min(24, (lastEv.clientY - (r.bottom - 30)) * 0.5);
      if (d) { this.el.scrollTop += d; apply(); }
      raf = requestAnimationFrame(scrollTick);
    };
    let started = false;
    dragTrack(e, {
      threshold: 4,
      move: ev => {
        lastEv = ev;
        if (!started) { started = true; raf = requestAnimationFrame(scrollTick); }
        apply();
      },
      end: (ev, moved) => {
        cancelAnimationFrame(raf);
        this.band.style.display = 'none';
        if (!moved && !e.ctrlKey && t.sel.size) t.setSel([]);
      }
    });
  }

  // ───────────── 파일을 썸네일 사이에 놓기 ─────────────
  fileTarget(e) {
    const t = this.tab, m = this.m;
    if (!m) return null;
    const r = this.el.getBoundingClientRect();
    const cx = e.clientX - r.left + this.el.scrollLeft, cy = e.clientY - r.top + this.el.scrollTop;
    const n = t.model.pages.length;
    if (this.side) {
      if (!this.fileRects) this.fileRects = this.computeRects(t.model.pages.map(p => ({ id: p.id, size: dispSize(p) })), m).rects;
      let at = 0;
      for (const q of this.fileRects) { if (q.y + q.h / 2 < cy) at++; else break; }
      return at;
    }
    const row = Math.max(0, Math.floor((cy - m.top + m.gy / 2) / (m.ch + m.gy)));
    const col = clamp(Math.round((cx - m.x0 + m.gx / 2) / (m.cw + m.gx)), 0, m.cols);
    return clamp(row * m.cols + col, 0, n);
  }

  onFileOver(e) {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files') || this.drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const at = this.fileTarget(e);
    if (at == null || at === this.fileAt) return;
    this.pending = null;
    this.fileAt = at;
    this.layout();
  }

  onFileLeave(e) {
    if (this.fileAt == null || this.el.contains(e.relatedTarget)) return;
    this.fileAt = null;
    this.fileRects = null;
    this.layout();
  }

  onFileDrop(e) {
    if (this.fileAt == null) return;
    e.preventDefault();
    e.stopPropagation();
    const at = this.fileAt;
    this.fileAt = null;
    this.fileRects = null;
    this.layout();
    const t = this.tab;
    t.app.hideDropNow();
    const paths = t.app.dropPaths(e).filter(p => /\.pdf$/i.test(p) || isImagePath(p));
    if (paths.length) t.insertFiles(at, null, paths);
  }

  // ───────────── 끌어서 순서 바꾸기 ─────────────
  beginDrag(id, ev, e0) {
    this.clearPart();
    const t = this.tab;
    const ids = t.sel.has(id) && t.sel.size > 1 ? t.model.pages.filter(p => t.sel.has(p.id)).map(p => p.id) : [id];
    const card = this.cards.get(id);
    const fr = card.frame.getBoundingClientRect();
    const cv = h('canvas', { class: 'pg-ghost-cv' });
    cv.width = card.canvas.width || 1;
    cv.height = card.canvas.height || 1;
    if (card.canvas.width) cv.getContext('2d').drawImage(card.canvas, 0, 0);
    const ghost = h('div', { class: 'pg-ghost', style: { width: fr.width + 'px', height: fr.height + 'px' } }, cv,
      ids.length > 1 ? h('span', { class: 'pg-ghost-n' }, String(ids.length)) : null);
    document.body.appendChild(ghost);
    const set = new Set(ids);
    let before = 0;
    for (const p of t.model.pages) { if (p.id === id) break; if (!set.has(p.id)) before++; }
    const rest = t.model.pages.filter(p => !set.has(p.id)).map(p => ({ id: p.id, size: dispSize(p) }));
    this.pending = null;
    this.drag = {
      ids: set, list: ids, ghost, ox: e0.clientX - fr.left, oy: e0.clientY - fr.top, size: dispSize(t.pageById(id)),
      target: before, rest, restRects: this.computeRects(rest, this.m).rects, last: ev, raf: 0
    };
    this.el.classList.add('reordering');
    const tick = () => {
      const d = this.drag;
      if (!d) return;
      const r = this.el.getBoundingClientRect();
      let dy = 0;
      if (d.last.clientY < r.top + 36) dy = -Math.min(22, (r.top + 36 - d.last.clientY) * 0.45);
      else if (d.last.clientY > r.bottom - 36) dy = Math.min(22, (d.last.clientY - (r.bottom - 36)) * 0.45);
      if (dy) { this.el.scrollTop += dy; this.retarget(d.last); }
      d.raf = requestAnimationFrame(tick);
    };
    this.drag.raf = requestAnimationFrame(tick);
    this.layout();
  }

  retarget(ev) {
    const d = this.drag, m = this.m;
    const r = this.el.getBoundingClientRect();
    const cx = ev.clientX - r.left + this.el.scrollLeft, cy = ev.clientY - r.top + this.el.scrollTop;
    let target;
    if (this.side) {
      target = 0;
      for (const q of d.restRects) { if (q.y + q.h / 2 < cy) target++; else break; }
    } else {
      const row = Math.max(0, Math.floor((cy - m.top + m.gy / 2) / (m.ch + m.gy)));
      const col = clamp(Math.round((cx - m.x0 + m.gx / 2) / (m.cw + m.gx)), 0, m.cols);
      target = clamp(row * m.cols + col, 0, d.rest.length);
    }
    if (target !== d.target) { d.target = target; this.layout(); }
  }

  moveDrag(ev) {
    const d = this.drag;
    if (!d) return;
    d.last = ev;
    d.ghost.style.transform = `translate(${ev.clientX - d.ox}px, ${ev.clientY - d.oy}px) rotate(1.5deg)`;
    this.retarget(ev);
  }

  endDrag() {
    const d = this.drag;
    if (!d) return;
    cancelAnimationFrame(d.raf);
    d.ghost.remove();
    this.drag = null;
    this.el.classList.remove('reordering');
    const before = this.tab.model;
    this.tab.move(d.list, d.target);
    if (this.tab.model === before) this.layout();
  }
}
