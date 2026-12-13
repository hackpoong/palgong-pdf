// 통합 검색 창: 돋보기 버튼 아래 [검색어  3/17  Aa  ↑ ↓  ✕] + 결과 목록(문서에서 N건 · 기능).
// Ctrl+F는 문서 결과가 위, Ctrl+K는 기능이 위. 입력하는 대로 문서 전체를 훑는다.
import { h, icon, iconButton, clamp, debounce, rafThrottle, toast } from './ui.js';
import { hexToRgb } from './engine/shared.js';
import { commandSource, matchCommands, recentCommandIds, runCommand } from './palette.js';
import { telemetry } from './telemetry.js';

const MAX_ROWS = 300;   // 문서 결과는 앞에서부터 이만큼만 목록에 그린다(표시 줄·이동은 전체).
const MAX_COMMANDS = 8;

export class FindBar {
  constructor(tab) {
    this.tab = tab;
    this.isOpen = false;
    this.cache = new Map();   // src:idx → hits (현재 검색어 기준)
    this.query = '';
    this.caseSensitive = false;
    this.token = 0;
    this.pos = -1;            // 전체 결과 중 현재 위치(0부터)
    this.done = false;
    this.mode = 'doc';        // 위에 오는 묶음: 'doc' | 'cmd'
    this.active = 'doc';      // 키보드가 움직이는 묶음
    this.cmdSel = 0;
    this.collapsed = false;
    this.source = null;       // 기능 목록(열 때마다 새로 모은다)
    this.build();
  }

  build() {
    this.input = h('input', { class: 'fb-in', type: 'text', placeholder: '문서 내용이나 기능 찾기', spellcheck: false, 'aria-label': '찾을 내용',
      role: 'combobox', 'aria-expanded': 'false', 'aria-autocomplete': 'list' });
    this.count = h('span', { class: 'fb-count', 'aria-live': 'polite' });
    const b = (ic, title, fn, cls = '') => iconButton(ic, title, fn, ('fb-ib ' + cls).trim());
    this.caseBtn = h('button', { type: 'button', class: 'fb-ib fb-case', title: '대소문자 구분', 'aria-label': '대소문자 구분', 'aria-pressed': 'false',
      onclick: () => { this.caseSensitive = !this.caseSensitive; this.caseBtn.classList.toggle('on', this.caseSensitive); this.caseBtn.setAttribute('aria-pressed', String(this.caseSensitive)); this.restart(); this.input.focus(); } }, 'Aa');
    this.prevBtn = b('chevUp', '이전 (Shift+Enter)', () => this.step(-1));
    this.nextBtn = b('chevDown', '다음 (Enter)', () => this.step(1));
    this.docSec = h('div', { class: 'fs-sec fs-doc', role: 'group', 'aria-label': '문서에서' });
    this.cmdSec = h('div', { class: 'fs-sec fs-cmd', role: 'group', 'aria-label': '기능' });
    this.panel = h('div', { class: 'fs-panel', hidden: true });
    this.hint = h('div', { class: 'fs-hint' }, 'Enter 다음 결과 · Tab 묶음 이동 · Esc 닫기');
    this.el = h('div', { class: 'findbar', hidden: true, role: 'search' },
      h('div', { class: 'fb-line' },
        icon('search', 16), this.input, this.count, this.caseBtn, h('span', { class: 'fb-vsep' }), this.prevBtn, this.nextBtn, b('dismiss16', '닫기 (Esc)', () => this.close(), 'fb-x')),
      this.panel);
    this.el.addEventListener('pointerdown', e => e.stopPropagation());
    this.el.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
    this.restartSoon = debounce(() => this.restart(), 220);
    this.paintListSoon = rafThrottle(() => this.paintList());
    this.input.addEventListener('input', () => {
      this.cmdSel = 0;
      this.expand();
      if (this.input.value.trim()) this.restartSoon();
      else { this.restartSoon.cancel(); this.restart(); }
      this.paintList();
    });
    this.input.addEventListener('focus', () => this.expand());
    this.input.addEventListener('keydown', e => this.onKey(e));
    // 본문을 누르면 목록은 접고 검색 줄만 남긴다.
    this.outside = e => { if (this.isOpen && !this.el.contains(e.target)) this.collapse(); };
    this.tab.on('model', () => { if (this.isOpen) this.paint(); });
    this.tab.on('ocr', () => {
      this.done = false;
      this.cache.clear();
      if (this.isOpen) this.restart();
    });
    this.updateCount();
  }

  onKey(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const cmds = this.commands();
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
    if (e.key === 'F3') { e.preventDefault(); e.stopPropagation(); this.step(e.shiftKey ? -1 : 1); return; }
    if (e.key === 'Tab') {
      const other = this.active === 'doc' ? 'cmd' : 'doc';
      if (this.hasSection(other)) { e.preventDefault(); this.active = other; this.expand(); this.paintList(); }
      return;
    }
    const up = e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey), down = e.key === 'ArrowDown';
    if (this.active === 'cmd' && cmds.length) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.runCommand(cmds[this.cmdSel]); return; }
      if (up || down) {
        e.preventDefault();
        this.cmdSel = clamp(this.cmdSel + (down ? 1 : -1), 0, cmds.length - 1);
        this.expand();
        this.paintList();
      }
      return;
    }
    if (e.key === 'Enter' || up || down) { e.preventDefault(); this.expand(); this.step(up ? -1 : 1); }
  }

  place() {
    const btn = this.tab.btnFind, host = this.el.parentNode;
    if (!host || !btn || !btn.offsetParent) { this.el.style.left = ''; this.el.style.right = '16px'; return; }
    const hr = host.getBoundingClientRect(), br = btn.getBoundingClientRect();
    const w = this.el.offsetWidth || 440;
    const x = clamp(br.left + br.width / 2 - w / 2 - hr.left, 8, Math.max(8, hr.width - w - 8));
    this.el.style.right = 'auto';
    this.el.style.left = Math.round(x) + 'px';
  }

  toggle() { this.isOpen ? this.close() : this.open(); }

  // mode: 'doc'(Ctrl+F, 문서 결과 위) | 'cmd'(Ctrl+K, 기능 위)
  open(mode = 'doc', query) {
    const t = this.tab;
    if (t.loading) return;
    t.panel.cur?.closeBatch?.();
    if (t.mode !== 'doc') t.setMode('doc');
    const wasOpen = this.isOpen;
    this.mode = this.active = mode;
    this.cmdSel = 0;
    this.source = commandSource(t.app);
    this.source.stamps.then(stamps => {
      if (!this.source || !stamps.length) return;
      this.source.commands = [...this.source.commands, ...stamps];
      this.paintList();
    });
    if (!wasOpen) {
      this.isOpen = true;
      this.el.hidden = false;
      this.place();
      document.addEventListener('pointerdown', this.outside, true);
    }
    this.el.classList.toggle('cmd-first', mode === 'cmd');
    const r = t.selRange();
    const selected = query ?? (mode === 'doc' && r && r.hi - r.lo < 80 ? r.info.chars.slice(r.lo, r.hi).replace(/\n/g, ' ').trim() : '');
    if (selected && selected !== this.input.value) {
      this.input.value = selected;
      this.restart();
    } else if (!wasOpen) {
      if (this.input.value.trim() && (!this.done || this.input.value !== this.query)) this.restart();
      else this.paint();
    }
    if (!wasOpen) { t.refreshUi(); if (mode === 'doc') this.checkOcr(); }
    this.expand();
    this.paintList();
    this.input.focus();
    this.input.select();
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.restartSoon.cancel();
    this.token++;
    this.el.hidden = true;
    this.panel.hidden = true;
    this.source = null;
    if (!this.ocrNotice?.running) this.ocrNotice = null; // 인식 중이면 다시 열 때 진행 상황을 이어서 보인다.
    document.removeEventListener('pointerdown', this.outside, true);
    this.tab.find = null;
    this.tab.emit('find');
    this.tab.refreshUi();
  }

  collapse() {
    if (this.collapsed) return;
    this.collapsed = true;
    this.panel.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
  }

  expand() {
    this.collapsed = false;
    this.paintList();
  }

  // 검색어가 바뀌면 처음부터 다시 훑는다. 현재 쪽부터 먼저 훑어 첫 결과를 빨리 보여 준다.
  async restart() {
    this.restartSoon.cancel();
    const t = this.tab;
    const q = this.input.value;
    const tk = ++this.token;
    this.query = q.trim() ? q : '';
    this.cache.clear();
    this.eng = t.engine;
    this.pos = -1;
    this.curRef = null;
    this.done = false;
    this.paint();
    if (!this.query) return;
    const pages = t.model.pages, n = pages.length;
    const spec = { literal: { text: this.query, caseSensitive: this.caseSensitive } };
    const order = [];
    for (let i = t.cur; i < n; i++) order.push(i);
    for (let i = 0; i < t.cur; i++) order.push(i);
    t.jobBegin();
    // Ctrl+K로 열었으면 문서 결과로 화면을 옮기지 않는다(기능을 찾는 중일 수 있다).
    let jumped = this.mode === 'cmd';
    let hadErr = false, totalHits = 0;
    const t0 = performance.now();
    try {
      for (let k = 0; k < order.length; k++) {
        const p = t.model.pages[order[k]];
        if (!p) continue;
        const key = p.src + ':' + p.idx;
        if (!this.cache.has(key)) {
          let hits = [];
          try { hits = await t.findOnPage(p, spec); } catch (e) { hits = []; hadErr = true; }
          if (tk !== this.token) {
            telemetry?.metric('use', 'find.doc.cancel');
            return;
          }
          this.cache.set(key, hits);
        }
        const pageHits = this.cache.get(key).length;
        totalHits += pageHits;
        if (!jumped && pageHits) {
          jumped = true;
          telemetry?.ms('find', performance.now() - t0);
          const list = this.results();
          const at = list.findIndex(r => r.pi === order[k]);
          this.go(at >= 0 ? at : 0, true, list);
        }
        if ((k & 7) === 7 || k === order.length - 1) { this.paint(); }
      }
      this.done = true;
      telemetry?.metric('use', hadErr ? 'find.doc.partial' : totalHits > 0 ? 'find.doc.hit' : 'find.doc.zero');
      if (!this.curRef) this.pos = -1;
      this.paint();
    } finally {
      t.jobEnd();
    }
  }

  // 알려진 결과를 문서 순서로
  results() {
    const out = [];
    this.tab.model.pages.forEach((p, pi) => {
      const hs = this.cache.get(p.src + ':' + p.idx);
      if (hs) hs.forEach((hit, k) => out.push({ pi, k, hit, pageId: p.id }));
    });
    return out;
  }

  step(dir) {
    if (!this.isOpen) return this.open();
    if (!this.query) { this.input.focus(); return; }
    if (this.eng && this.eng !== this.tab.engine) { this.restart(); return; }
    const list = this.results();
    if (!list.length) { this.flashNone(); return; }
    let i;
    const cur = this.curRef;
    const at = cur ? list.findIndex(r => r.pageId === cur.pageId && r.k === cur.k) : -1;
    if (at >= 0) i = (at + dir + list.length) % list.length;
    else {
      // 현재 쪽 기준으로 가장 가까운 다음/이전 결과
      const c = this.tab.cur;
      i = dir > 0 ? list.findIndex(r => r.pi >= c) : list.map(r => r.pi <= c).lastIndexOf(true);
      if (i < 0) i = dir > 0 ? 0 : list.length - 1;
    }
    this.active = 'doc';
    this.go(i);
  }

  go(i, quiet, results = this.results()) {
    const t = this.tab, r = results[i];
    if (!r) return;
    const pi = t.indexOf(r.pageId);
    if (pi < 0) return;
    this.curRef = { pageId: r.pageId, k: r.k };
    const p = t.model.pages[pi];
    if (t.cur !== pi) { if (quiet) t.setCur(pi); else t.jump(pi); }
    this.paint();
    requestAnimationFrame(() => t.viewer.reveal(p, r.hit.rects[0]));
  }

  paint() {
    const t = this.tab;
    if (!this.isOpen || !this.query) {
      if (t.find) { t.find = null; t.emit('find'); }
      this.updateCount();
      this.paintListSoon();
      return;
    }
    const results = this.results();
    const hits = new Map();
    let cur = null;
    this.pos = -1;
    for (const [i, { pageId, k, hit }] of results.entries()) {
      if (!hits.has(pageId)) hits.set(pageId, []);
      hits.get(pageId).push(hit.rects);
      if (pageId === this.curRef?.pageId && k === this.curRef.k) {
        cur = { pageId, rects: hit.rects };
        this.pos = i;
      }
    }
    if (!cur) this.curRef = null;
    t.find = { hits, cur, results, pos: this.pos };
    t.emit('find');
    this.updateCount(results.length);
    this.paintListSoon();
  }

  updateCount(total = this.results().length) {
    let s = '';
    if (this.query) {
      if (!total) s = this.done ? '결과 없음' : '찾는 중…';
      else s = (this.pos >= 0 ? this.pos + 1 : 0) + '/' + total + (this.done ? '' : '+');
    }
    this.count.textContent = s;
    this.el.classList.toggle('none', !!this.query && this.done && !total && !this.commands().length);
    this.prevBtn.disabled = this.nextBtn.disabled = !total;
  }

  flashNone() {
    this.el.classList.remove('shake');
    void this.el.offsetWidth;
    this.el.classList.add('shake');
  }

  // ───────────── 결과 목록 ─────────────
  commands() {
    if (!this.source) return [];
    const list = matchCommands(this.source.commands, this.input.value, recentCommandIds(this.tab.app));
    return list.slice(0, MAX_COMMANDS);
  }

  hasSection(name) {
    return name === 'doc' ? !!this.query : this.commands().length > 0;
  }

  runCommand(command) {
    if (!command || command.disabled) return;
    telemetry?.metric('use', 'find.cmd.done');
    this.close();
    runCommand(this.tab.app, command);
  }

  paintList() {
    if (!this.isOpen) return;
    const cmds = this.commands();
    if (this.active === 'cmd' && !cmds.length && this.query) this.active = 'doc';
    if (this.active === 'doc' && !this.query && cmds.length) this.active = 'cmd';
    this.cmdSel = clamp(this.cmdSel, 0, Math.max(0, cmds.length - 1));
    this.paintDoc();
    this.paintCmd(cmds);
    const show = !this.collapsed && (!!this.query || cmds.length > 0 || !!this.ocrNotice);
    this.panel.hidden = !show;
    this.input.setAttribute('aria-expanded', String(show));
    const order = this.mode === 'cmd' ? [this.cmdSec, this.docSec] : [this.docSec, this.cmdSec];
    this.panel.replaceChildren(...order.filter(s => !s.hidden), this.hint);
    this.hint.textContent = this.active === 'cmd' ? 'Enter 실행 · ↑↓ 고르기 · Tab 묶음 이동 · Esc 닫기' : 'Enter 다음 결과 · Shift+Enter 이전 · Tab 묶음 이동 · Esc 닫기';
    this.panel.querySelector('.fs-row.sel')?.scrollIntoView({ block: 'nearest' });
  }

  // 스캔 쪽이 있으면 창을 띄우지 않고 「문서에서」 아래에 글자 인식 안내를 보인다.
  // 「항상 승인」을 고른 뒤로는 묻지 않고 바로 인식한다.
  async checkOcr() {
    const t = this.tab, my = this.ocrCheck = (this.ocrCheck || 0) + 1;
    if (t.ocrDeclined || t.ocrUnavailable || t.loading) return;
    if (t.ocrTask) { this.ocrNotice = { running: true }; this.paintList(); return; }
    const pages = await t.pendingScanPages().catch(() => []);
    if (my !== this.ocrCheck || !this.isOpen || !pages.length || t.ocrDeclined) return;
    if (t.app.settings.ocrAlways) { this.startOcr(pages); return; }
    this.ocrNotice = { pages, seconds: t.ocrSeconds(pages.length) };
    this.paintList();
  }

  startOcr(pages) {
    const t = this.tab;
    this.ocrNotice = { running: true, i: 0, n: pages.length };
    this.offOcr?.();
    const offs = [
      t.on('ocrprogress', (i, n) => {
        if (!this.ocrNotice?.running) return;
        if (n) Object.assign(this.ocrNotice, { i, n });
        else { this.ocrNotice = null; offs.forEach(off => off()); } // 끝(또는 중지)
        this.paintListSoon();
      })
    ];
    this.offOcr = () => offs.forEach(off => off());
    t.recognizePages(pages);
    this.paintList();
  }

  ocrNoticeEl() {
    const o = this.ocrNotice, t = this.tab;
    if (!o) return null;
    if (o.running) {
      return h('div', { class: 'fs-ocr', role: 'status' }, icon('docText', 16),
        h('span', null, o.n ? `글자 인식 중… ${o.i}/${o.n}페이지 · 끝나면 결과가 여기에 나옵니다` : '글자 인식 중…'),
        h('button', { type: 'button', class: 'btn fs-ocr-b', onclick: () => t.stopOcr(true) }, '중지'));
    }
    const s = o.seconds, time = s < 60 ? `약 ${s}초` : `약 ${Math.round(s / 60)}분`;
    return h('div', { class: 'fs-ocr', role: 'status' }, icon('docText', 16),
      h('span', null, `찾기 기능을 이용하려면 OCR 작업이 필요합니다 (예상 소요 시간: ${time})`),
      h('div', { class: 'fs-ocr-acts' },
        h('button', { type: 'button', class: 'btn primary fs-ocr-b', onclick: () => this.startOcr(o.pages) }, '승인'),
        h('button', { type: 'button', class: 'btn fs-ocr-b', title: '앞으로 스캔 문서에서 찾기를 열면 묻지 않고 바로 인식합니다',
          onclick: () => { t.app.saveSetting('ocrAlways', true); this.startOcr(o.pages); } }, '항상 승인'),
        h('button', { type: 'button', class: 'btn fs-ocr-b', onclick: () => { t.ocrDeclined = true; this.ocrNotice = null; this.paintList(); this.input.focus(); } }, '취소')));
  }

  paintDoc() {
    const sec = this.docSec;
    const notice = this.ocrNoticeEl();
    sec.hidden = !this.query && !notice;
    if (sec.hidden) return;
    const results = this.results(), n = results.length;
    const head = h('div', { class: 'fs-head' + (this.active === 'doc' ? ' on' : '') },
      h('span', null, '문서에서'), this.query ? h('b', null, !n ? (this.done ? '결과 없음' : '찾는 중…') : `${n}건${this.done ? '' : '+'}`) : null);
    if (!this.query) { sec.replaceChildren(head, notice); return; }
    const rows = results.slice(0, MAX_ROWS).map((r, i) => {
      const hit = r.hit;
      const row = h('button', { type: 'button', class: 'fs-row fs-hit' + (i === this.pos ? ' sel' : ''), tabIndex: -1,
        onclick: () => { this.active = 'doc'; this.go(i); this.input.focus(); } },
        h('span', { class: 'fs-pg' }, (r.pi + 1) + '페이지'),
        h('span', { class: 'fs-snip' }, hit.before ? '…' + hit.before : '', h('mark', null, hit.text ?? this.query), hit.after ? hit.after + '…' : ''));
      return row;
    });
    const list = h('div', { class: 'fs-list' }, rows);
    const more = n > MAX_ROWS ? h('div', { class: 'fs-more' }, `처음 ${MAX_ROWS}건만 보입니다 · Enter로 계속 이동할 수 있습니다`) : null;
    const mask = n ? h('button', { type: 'button', class: 'btn fs-mask', disabled: !this.done,
      title: this.done ? '찾은 글자를 모두 마스킹합니다. 저장할 때 내용이 삭제됩니다.' : '문서 전체를 다 찾은 뒤에 쓸 수 있습니다',
      onclick: () => this.maskAll() }, icon('mask', 16), h('span', null, `찾은 ${n}건 모두 가리기`)) : null;
    sec.replaceChildren(...[head, notice, n ? list : null, more, mask].filter(Boolean));
    sec.classList.toggle('on', this.active === 'doc');
  }

  paintCmd(cmds) {
    const sec = this.cmdSec;
    sec.hidden = !cmds.length;
    if (sec.hidden) return;
    const head = h('div', { class: 'fs-head' + (this.active === 'cmd' ? ' on' : '') }, h('span', null, this.input.value.trim() ? '기능' : '최근 실행한 기능'));
    const rows = cmds.map((it, i) => h('button', { type: 'button', tabIndex: -1, title: it.title || null, 'aria-disabled': String(!!it.disabled),
      class: 'fs-row fs-cmdrow' + (this.active === 'cmd' && i === this.cmdSel ? ' sel' : '') + (it.disabled ? ' off' : ''),
      onclick: () => this.runCommand(it), onpointerenter: () => { if (this.active === 'cmd') { this.cmdSel = i; this.markCmd(); } } },
      icon(it.icon || 'search', 16), h('span', { class: 'fs-label' }, it.label),
      it.hint ? h('span', { class: 'fs-key' }, it.hint) : null, h('span', { class: 'fs-group' }, it.group || '')));
    sec.replaceChildren(head, ...rows);
    sec.classList.toggle('on', this.active === 'cmd');
  }

  markCmd() {
    [...this.cmdSec.querySelectorAll('.fs-cmdrow')].forEach((el, i) => el.classList.toggle('sel', i === this.cmdSel));
  }

  // 찾은 글자를 모두 마스킹(개인정보 삭제와 같은 마스킹 표식, 실행 취소 한 번)
  maskAll() {
    const t = this.tab, results = this.results();
    if (!this.done || !results.length) return;
    telemetry?.metric('use', 'mask.mode.find');
    const color = hexToRgb(t.maskColor || '#000000');
    t.groupUndo(() => {
      for (const r of results) {
        const rects = (r.hit.mrects?.length ? r.hit.mrects : r.hit.rects).map(q => q.slice());
        t.addMark(r.pageId, { type: 'mask', rects, color });
      }
    }, false, '개인정보 삭제');
    toast(`찾은 ${results.length}건을 가렸습니다 · 저장할 때 내용이 삭제됩니다`, { kind: 'plain' });
    this.paintList();
  }
}
