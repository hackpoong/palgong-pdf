// 오른쪽 도구 패널: 접힌 아이콘 줄, 펼친 목록, 도구 화면.
import { runJob } from './engine/client.js';
import {
  h, icon, clear, clamp, uid, button, iconButton, numField, segmented, checkbox, select, collapsible, alertBox, toast, toastError,
  stripExt, fmtBytes, arrowNav, tripleClick, colorButton, colorSwatch, paintSwatch, closeMenu, closePopover, popoverOpenFor,
  showMenu, openDialog, confirmBox, dialogOpen, extOf, isTextTarget, rafThrottle, MASK_COLORS, MASK_SHAPES
} from './ui.js';
import { dispSize, pageBox, rectFromDisp, rectToDisp, PNUM_FORMATS, hexToRgb, rgbToHex, markBounds } from './engine/shared.js';
import { maskCharacters, PATTERN_LABELS } from './engine/textfind.js';
import * as saver from './save.js';
import { STAMP_EXTS, pngURL, editStamp, drawSignature } from './stamp.js';
import { initTextStamps, editTextStamp, editApprovalStamp, sortStamps } from './stamptext.js';
import { buildTextEditControls } from './textedit.js';
import { isHighlighter, noteColor } from './annot.js';
import { buildGwannaePanel } from './gwannae/panel.js';
import { buildTravelPanel } from './gwanoe/panel.js';
import { buildScanCleanPanel } from './scan-clean.js';
import { telemetry } from './telemetry.js';
import { PANELS } from './telemetry-keys.js';

export const TOOLS = [
  { id: 'split', icon: 'cut', title: '페이지 분할', desc: '페이지 사이를 잘라 여러 파일로 저장합니다.', grid: true },
  { id: 'insert', icon: 'docAdd', title: '페이지 삽입', desc: '페이지 사이에 PDF·이미지·빈 페이지를 넣습니다.', grid: true },
  { id: 'extract', icon: 'docArrow', title: '페이지 추출', desc: '고른 페이지만 새 PDF로 저장합니다.', grid: true },
  '-',
  { id: 'watermark', icon: 'drop', title: '워터마크', desc: '페이지 위에 글자를 겹쳐 넣습니다.' },
  { id: 'crop', icon: 'crop', title: '페이지 자르기', desc: '페이지 가장자리를 잘라 냅니다.' },
  { id: 'pnum', icon: 'pageNumber', title: '페이지 번호', desc: '페이지 번호와 머리글·바닥글 문구를 넣습니다.' },
  '-',
  { id: 'mask', icon: 'mask', title: '개인정보 삭제', desc: '개인정보를 가리고, 저장할 때 내용을 실제로 삭제합니다.' },
  '-',
  { id: 'scanClean', icon: 'sparkle', title: '스캔 문서 정리' },
  { id: 'ocr', icon: 'docText', title: '글자 인식 (OCR)', desc: '스캔한 페이지의 글자를 인식해 찾기·복사·텍스트 편집을 할 수 있게 합니다. 저장하면 보이지 않는 글자 층으로 들어갑니다.' },
  { id: 'textedit', icon: 'textedit', title: '텍스트 편집', desc: '글자를 고치거나 새 글을 씁니다' },
  { id: 'stamp', icon: 'stamp', title: '도장·서명', desc: '도장·서명을 만들어 찍습니다' },
  // top: 아이콘 줄 맨 위 묶음(메모 목록 아래)에 놓는다. 전체 메뉴에는 다른 도구와 함께 나온다.
  { id: 'images', icon: 'imageMulti', title: '이미지 목록', desc: '문서에 들어 있는 사진을 보고, 복사하거나 저장합니다.', top: true }
];
const UTIL = {
  gwannae: { id: 'gwannae', icon: 'car', title: '관내출장 서류' },
  gwanoe: { id: 'gwanoe', icon: 'train', title: '관외출장 서류' },
  memoList: { id: 'memoList', icon: 'notes', title: '메모 목록' },
  save: { id: 'save', icon: 'save', title: '저장', desc: '압축·암호 같은 저장 옵션을 고른 뒤 저장합니다. 편집 내용은 이때 파일에 반영됩니다.' },
  printNup: { id: 'printNup', icon: 'twoPage', title: '모아 찍기', desc: '여러 페이지를 용지 한 장에 모아 인쇄합니다.' },
  printTile: { id: 'printTile', icon: 'grid', title: '포스터 인쇄', desc: '큰 페이지를 여러 장에 나누어 이어 붙여 인쇄합니다.' }
};
export const STAMP_DRAG_TYPE = 'application/x-onpdf-stamp';
const defOf = id => UTIL[id] || TOOLS.find(t => t && t.id === id);

const MM = 72 / 25.4;

// 자른 크기 옆에 보일 용지 이름(±2mm, 가로·세로 모두)
const PAPERS = [['A3', 297, 420], ['A4', 210, 297], ['A5', 148, 210], ['B4', 257, 364], ['B5', 182, 257], ['레터', 216, 279]];
function paperName(w, hh) {
  const a = Math.min(w, hh), b = Math.max(w, hh);
  return PAPERS.find(([, pw, ph]) => Math.abs(a - pw) <= 2 && Math.abs(b - ph) <= 2)?.[0] || '';
}

// 쪽을 작게 그려 흰 바탕이 아닌 곳의 둘레를 화면 좌표(pt)로 찾는다. 점 몇 개짜리 티끌은 무시
async function inkBox(t, p) {
  const [W, H] = dispSize(p);
  const scale = Math.min(2, 700 / Math.max(W, H));
  const r = await t.engine.render({ src: p.src, idx: p.idx, rot: p.rot || 0, box: pageBox(p), scale }, 2).promise;
  const bmp = r.bitmap, cw = bmp.width, ch = bmp.height;
  const c = new OffscreenCanvas(cw, ch), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cw, ch);
  g.drawImage(bmp, 0, 0);
  bmp.close?.();
  const d = g.getImageData(0, 0, cw, ch).data;
  const rows = new Uint32Array(ch), cols = new Uint32Array(cw);
  for (let y = 0, i = 0; y < ch; y++) for (let x = 0; x < cw; x++, i += 4) {
    if (Math.min(d[i], d[i + 1], d[i + 2]) < 200) { rows[y]++; cols[x]++; }
  }
  const speck = 1;
  const first = a => a.findIndex(v => v > speck);
  const last = a => { for (let k = a.length - 1; k >= 0; k--) if (a[k] > speck) return k; return -1; };
  const x0 = first(cols), x1 = last(cols), y0 = first(rows), y1 = last(rows);
  if (x0 < 0 || y0 < 0) return null;
  const kx = W / cw, ky = H / ch;
  return [x0 * kx, y0 * ky, (x1 + 1) * kx, (y1 + 1) * ky];
}
const WM_FONT = "400 {s}px Pretendard, 'Malgun Gothic', sans-serif";
let measureCtx = null;

export function measureWm(text, size) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = WM_FONT.replace('{s}', size);
  const w = measureCtx.measureText(text || ' ').width + size * 0.4;
  return { w, h: size * 1.3 };
}

function field(label, control, hint) {
  return h('div', { class: 'pf' }, h('div', { class: 'pf-l' }, label), control, hint ? h('div', { class: 'pf-h' }, hint) : null);
}

function footRow(...kids) {
  return h('div', { class: 'rp-acts' }, kids);
}

// 적용 범위: 「현재 페이지 / 전체 페이지」. 썸네일·전체보기에서 여러 쪽을 고르면 「전체」 자리에 「선택된 페이지 ④」가 온다.
// 고른 쪽이 생기면 「전체」를 고른 상태는 「선택」으로, 고른 쪽이 없어지면 「선택」은 처음 값으로 돌아간다.
function scopeControl(tab, value, onChange, short = false) {
  const initial = value === 'sel' ? 'cur' : value;
  const multi = () => tab.sel.size > 1;
  const fit = v => multi() ? (v === 'all' ? 'sel' : v) : (v === 'sel' ? initial : v);
  const build = () => segmented([
    { value: 'cur', label: short ? '현재' : '현재 페이지', title: '지금 보는 페이지에만 적용' },
    multi()
      ? { value: 'sel', label: [short ? '선택' : '선택된 페이지', h('span', { class: 'scope-n' }, String(tab.sel.size))],
        title: `썸네일·전체보기에서 고른 ${tab.sel.size}페이지에만 적용` }
      : { value: 'all', label: short ? '전체' : '전체 페이지', title: '모든 페이지에 적용' }
  ], value, v => { value = v; onChange(v); });
  const wrap = h('div', { class: 'scope' });
  let seg = null;
  const render = () => {
    const next = fit(value);
    if (seg) wrap.removeChild(seg.el);
    const changed = next !== value;
    value = next;
    seg = build();
    wrap.appendChild(seg.el);
    return changed;
  };
  // 처음부터 여러 쪽을 고른 채 열면 바뀐 값은 패널이 다 만들어진 뒤 알린다
  if (render()) queueMicrotask(() => onChange(value));
  const off = tab.on('sel', () => { if (render()) onChange(value); });
  return { el: wrap, dispose: off };
}

export class ToolPanel {
  constructor(tab) {
    this.tab = tab;
    this.open = false;
    this.tool = null;
    this.cur = null;
    this.inner = h('div', { class: 'rp-inner' });
    this.body = h('div', { class: 'rp-main', inert: true }, this.inner);
    this.railBtns = new Map();
    // 맨 위 묶음: 목록 패널(메모·이미지). 아이콘에 개수 배지를 단다.
    const listButton = d => {
      const badge = h('span', { class: 'memo-badge', hidden: true, 'aria-hidden': 'true' });
      const b = h('button', { type: 'button', class: 'rail-b', title: d.title, 'aria-label': d.title, onclick: () => this.toggleTool(d.id) },
        h('span', { class: 'rail-ic' }, icon(d.icon, 20), badge),
        h('span', { class: 'rail-text' }, h('b', null, d.title)));
      this.railBtns.set(d.id, b);
      return { b, badge };
    };
    const memo = listButton(UTIL.memoList);
    const images = listButton(defOf('images'));
    const memoButton = memo.b, badge = memo.badge;
    const rail = h('div', { class: 'rail', role: 'toolbar', 'aria-label': 'PDF 도구', 'aria-orientation': 'vertical' },
      memoButton, images.b, h('span', { class: 'rail-sep' }));
    this.rail = rail;
    for (const d of TOOLS) {
      if (d === '-') { rail.appendChild(h('span', { class: 'rail-sep' })); continue; }
      if (d.top) continue;
      const b = h('button', { type: 'button', class: 'rail-b', title: d.title, 'aria-label': d.title, onclick: () => this.toggleTool(d.id) },
        h('span', { class: 'rail-ic' }, icon(d.icon, 20)),
        h('span', { class: 'rail-text' }, h('b', null, d.title), h('small', null, d.desc)));
      this.railBtns.set(d.id, b);
      rail.appendChild(b);
    }
    this.autoDot = h('span', { class: 'gw-auto-dot', hidden: true, 'aria-hidden': 'true' });
    const gwannaeBtn = h('button', { type: 'button', class: 'rail-b', title: '관내출장 서류', 'aria-label': '관내출장 서류',
      onclick: () => this.onGwannaeClick() },
      h('span', { class: 'rail-ic' }, icon('car', 20), this.autoDot),
      h('span', { class: 'rail-text' }, h('b', null, '관내출장 서류')));
    this.gwannaeBtn = gwannaeBtn;
    this.railBtns.set('gwannae', gwannaeBtn);
    const gwanoeBtn = h('div', {
      class: 'rail-b rail-preparing', role: 'button', 'aria-disabled': 'true', 'aria-label': '관외출장 서류 준비 중',
      onclick: tripleClick(() => this.onGwanoeClick())
    },
      h('span', { class: 'rail-ic' }, icon(UTIL.gwanoe.icon, 20)),
      h('span', { class: 'rail-text' }, h('b', null, UTIL.gwanoe.title), h('small', { class: 'rail-soon' }, '준비 중')));
    // 팔공 업무도구: 「업무자동화 도구」를 끄고 설치하면 출장 서류 단추를 두지 않는다
    if (this.tab.app.settings.automation !== false) rail.append(h('span', { class: 'rail-sep' }), gwannaeBtn, gwanoeBtn);

    this.railToggleIc = h('span', { class: 'rail-ic' }, icon('panelRightContract', 20));
    this.railToggleLabel = h('b', null, '접기');
    this.railToggleBtn = h('button', {
      type: 'button', class: 'rail-b rail-toggle', title: '아이콘 줄 접기', 'aria-label': '아이콘 줄 접기',
      onclick: () => this.toggleRail()
    }, this.railToggleIc, h('span', { class: 'rail-text' }, this.railToggleLabel));
    rail.append(h('span', { class: 'rail-spacer', 'aria-hidden': 'true' }), h('span', { class: 'rail-sep' }), this.railToggleBtn);
    arrowNav(rail, '.rail-b:not([aria-disabled="true"])', true);
    let hoverTimer;
    rail.addEventListener('pointerenter', e => {
      if (e.pointerType === 'mouse' && !this.isRailExpanded()) hoverTimer = setTimeout(() => rail.classList.add('hover-expand'), 300);
    });
    rail.addEventListener('pointerleave', () => {
      clearTimeout(hoverTimer);
      rail.classList.remove('hover-expand');
    });
    this.el = h('div', { class: 'rpanel closed' }, this.body, h('div', { class: 'rail-slot' }, rail));
    this.memos = new MemoList(tab, memoButton, badge);
    this.imageCount = new ImageCount(tab, images.b, images.badge);
    this.paintRail();
  }

  isUtility() { return this.tool === 'save' || this.tool === 'printNup' || this.tool === 'printTile'; }

  // 창이 좁으면(app.railNarrow) 저장한 설정과 관계없이 아이콘만 보인다.
  // 그때 「펼치기」를 누르면 이번에만 펼치고 설정은 그대로 둔다.
  isRailExpanded() {
    const app = this.tab.app;
    if (this.open && this.tool) return false;
    return app.railNarrow ? !!app.railNarrowOpen : !app.settings.railCollapsed;
  }

  toggleRail() {
    const app = this.tab.app;
    if (this.open && this.tool) {
      if (app.railNarrow) app.railNarrowOpen = true;
      else app.saveSetting('railCollapsed', false);
      this.show(null);
      return;
    }
    if (app.railNarrow) app.railNarrowOpen = !app.railNarrowOpen;
    else app.saveSetting('railCollapsed', !app.settings.railCollapsed);
    this.rail.classList.remove('hover-expand');
    for (const t of app.tabs) t.panel?.paintRail();
  }

  onGwannaeClick() {
    if (this.tab.gwannae?.state) return this.toggleTool('gwannae');
    const source = this.tab.gwannaeReportPath === this.tab.path
      ? { path: this.tab.path, password: this.tab.sources.get(this.tab.mainSrc)?.password }
      : undefined;
    if (this.tab.gwannaeHint) {
      this.tab.gwannaeHint = false;
      this.setGwannaeHint(false);
    }
    return this.tab.app.openGwannae(source);
  }

  setGwannaeHint(on) {
    this.setTripHint('gwannae', on);
  }

  onGwanoeClick() {
    if (this.tab.gwanoe?.state) return this.toggleTool('gwanoe');
    return this.tab.app.openGwanoe(undefined, this.tab);
  }

  setGwanoeHint() {
    // 관외출장 진입 항목에는 자동 감지 힌트를 표시하지 않는다.
  }

  setTripHint(kind, on) {
    const active = !!on;
    const hint = kind + 'Hint';
    const cleanup = hint + 'Cleanup';
    const btn = this.railBtns.get(kind);
    if (active === !!this[hint]) return;
    this[hint] = active;
    btn.classList.toggle('gw-hint', active);
    if (active) {
      const bubble = h('div', { class: 'gw-rail-bubble', role: 'status' }, defOf(kind).title + ' 만들기');
      document.body.appendChild(bubble);
      const place = () => {
        if (!bubble.isConnected || !btn.isConnected) return;
        const r = btn.getBoundingClientRect();
        if (!r.width || !r.height) return;
        bubble.style.right = (window.innerWidth - r.left + 10) + 'px';
        bubble.style.top = (r.top + r.height / 2) + 'px';
      };
      const ro = new ResizeObserver(place);
      ro.observe(this.rail);
      const onDown = e => {
        if (btn.contains(e.target)) return;
        this.tab[hint] = false;
        this.setTripHint(kind, false);
      };
      window.addEventListener('resize', place);
      this.rail.addEventListener('scroll', place, { passive: true });
      window.addEventListener('pointerdown', onDown, true);
      place();
      requestAnimationFrame(place);
      this[cleanup] = () => {
        ro.disconnect();
        window.removeEventListener('resize', place);
        this.rail.removeEventListener('scroll', place);
        window.removeEventListener('pointerdown', onDown, true);
        bubble.remove();
      };
    } else {
      this[cleanup]?.();
      this[cleanup] = null;
    }
  }

  enableGwannae() {
    this.tab.gwannaeHint = false;
    this.setGwannaeHint(false);
    this.show('gwannae');
  }

  paintRail() {
    const showTool = this.open && !!this.tool;
    const expanded = this.isRailExpanded();
    if (expanded) this.rail.classList.remove('hover-expand');
    this.el.classList.toggle('closed', !showTool);
    this.el.classList.toggle('show-tool', showTool);
    this.el.classList.toggle('rail-expanded', expanded);
    this.body.inert = !showTool;
    this.railToggleBtn.classList.toggle('expanded', expanded);
    this.railToggleBtn.setAttribute('aria-pressed', String(expanded));
    const toggleLabel = expanded ? '아이콘 줄 접기' : '아이콘 줄 펼치기';
    this.railToggleBtn.title = toggleLabel;
    this.railToggleBtn.setAttribute('aria-label', toggleLabel);
    this.railToggleIc.replaceChildren(icon(expanded ? 'panelRightContract' : 'panelRightExpand', 20));
    this.railToggleLabel.textContent = expanded ? '접기' : '펼치기';
    const hasGw = !!this.tab.gwannae?.state;
    this.autoDot.hidden = !hasGw;
    this.gwannaeBtn.classList.toggle('gw-active', hasGw);
    for (const [id, b] of this.railBtns) {
      if (id === 'gwannae' && !hasGw) {
        b.classList.remove('on');
        b.removeAttribute('aria-pressed');
        continue;
      }
      const active = showTool && this.tool === id;
      b.classList.toggle('on', active);
      b.setAttribute('aria-pressed', String(active));
    }
  }

  toggleTool(name) {
    if (this.open && this.tool === name) this.collapse();
    else this.show(name);
  }

  // 아이콘만 남기고 접는다. 쓰던 도구는 정리한다.
  collapse() {
    if (this.tool) this.show(null);
    else this.setOpen(false);
  }

  setOpen(v) {
    this.open = v;
    this.paintRail();
    this.tab.refreshUi();
  }

  saveExtra() {
    if (this.open && this.tool === 'save' && this.cur && this.cur.extra) return this.cur.extra();
    return undefined;
  }

  focusBatch() {
    if (this.tool !== 'mask') this.show('mask');
    if (this.cur && this.cur.focusBatch) this.cur.focusBatch();
  }

  markApplied(name = this.tool) {
    if (this._panelSession && this._panelSession.name === name && !this._panelSession.applied) {
      this._panelSession.applied = true;
      telemetry?.panel(name, 'apply');
    }
  }

  _finishPanelSession() {
    if (this._panelSession) {
      if (!this._panelSession.applied) telemetry?.panel(this._panelSession.name, 'noapply');
      this._panelSession = null;
    }
  }

  dispose() {
    this._finishPanelSession();
    if (this.cur && this.cur.dispose) this.cur.dispose();
    this.cur = null;
  }

  // name: 도구 id 또는 null(패널 닫기 — 아이콘 줄만 남는다).
  show(name) {
    const t = this.tab;
    if (this.tool === 'split' && name !== 'split' && !t._leavingSplit && t.split.cuts.size && t.split.dirty) {
      t.confirmLeaveSplit().then(ok => { if (ok) this.show(name); });
      return;
    }
    closeMenu();
    this.dispose();
    const prev = this.tool;
    this.tool = name;
    if (prev === 'textedit' && name !== prev && t.tool === prev) t.setTool('select');
    if (t.draft) t.setDraft(null);
    if (t.activeTool) t.setActiveTool(null);
    if (prev && defOf(prev) && defOf(prev).grid && t.gridMode === prev && name !== prev) { t.setGridMode(null, true); t.refreshUi(); }
    if (!name) {
      clear(this.inner);
      this.setOpen(false);
      return;
    }
    const def = defOf(name);
    if (def.grid && t.gridMode !== name) { t.setGridMode(name); return; }
    if (!def.grid && name !== 'save' && name !== 'printNup' && name !== 'printTile' && t.mode !== 'doc') t.setMode('doc');
    const body = h('div', { class: 'rp-body' });
    const foot = h('div', { class: 'rp-foot' });
    clear(this.inner);
    if (t.gwannae?.state && name !== 'gwannae') {
      this.inner.appendChild(h('button', {
        type: 'button', class: 'gw-back-bar',
        onclick: () => this.show('gwannae')
      }, '← 관내출장 서류로 돌아가기'));
    }
    if (t.gwanoe?.state && name !== 'gwanoe') {
      this.inner.appendChild(h('button', {
        type: 'button', class: 'gw-back-bar', onclick: () => this.show('gwanoe')
      }, '← 관외출장 서류로 돌아가기'));
    }
    this.inner.appendChild(h('div', { class: 'rp-head' },
      h('div', { class: 'rp-title' }, def.title),
      iconButton('dismiss', '닫기', () => {
        this.show(null);
        this.railBtns.get(name)?.focus();
      }, 'rp-close')));
    if (name !== 'mask' && def.desc) this.inner.appendChild(h('div', { class: 'rp-desc' }, def.desc));
    this.inner.appendChild(body);
    this.inner.appendChild(foot);
    if (PANELS.has(name)) {
      this._panelSession = { name, applied: false };
      telemetry?.panel(name, 'open');
    }
    this.cur = BUILDERS[name](this, body, foot) || {};
    this.setOpen(true);
    if (name === 'textedit' && t.tool !== name) t.setTool(name);
  }
}

const hasMemo = mark => mark?.text?.trim() && (['note', 'hl', 'ul', 'st'].includes(mark.type) || isHighlighter(mark));
const memoRowHeight = row => row.mark ? 88 : 26;

function highlightedText(info, rects) {
  let text = '', prev = -2;
  for (let i = 0; i < info.chars.length; i++) {
    const j = i * 4, r = info.rects, ch = info.chars[i];
    if (ch === '\n' || r[j] === r[j + 2] || r[j + 1] === r[j + 3]) continue;
    const x = (r[j] + r[j + 2]) / 2, y = (r[j + 1] + r[j + 3]) / 2;
    if (!rects.some(q => x >= q[0] && x <= q[2] && y >= q[1] && y <= q[3])) continue;
    text += (text && i !== prev + 1 ? ' ' : '') + ch;
    prev = i;
  }
  return text.replace(/\s+/g, ' ').trim();
}

// 이미지 목록 아이콘 배지: 문서를 열거나 페이지 구성이 바뀐 뒤 한가할 때 이미 열린 엔진에서 가볍게 센다.
class ImageCount {
  constructor(tab, button, badge) {
    this.tab = tab;
    this.button = button;
    this.badge = badge;
    this.sig = '';
    this.timer = 0;
    this.disposed = false;
    tab.on('model', () => this.schedule());
  }

  schedule() {
    const t = this.tab;
    const sig = t.model.pages.map(p => p.src + ':' + p.idx).join(',');
    if (sig === this.sig) return;
    this.sig = sig;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const run = () => this.count(sig);
      if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 });
      else run();
    }, 800);
  }

  async count(sig) {
    const t = this.tab;
    if (this.disposed || sig !== this.sig || !t.model.pages.length) return;
    try {
      const pages = t.model.pages.map(p => ({ src: p.src, idx: p.idx }));
      const { count } = await t.engine.call('imageCount', { pages });
      if (this.disposed || sig !== this.sig) return;
      this.show(count);
    } catch (e) { /* 세지 못하면 배지를 숨긴다 */ this.show(0); }
  }

  show(n) {
    this.badge.hidden = !n;
    this.badge.textContent = String(n);
    this.button.setAttribute('aria-label', n ? `이미지 목록 (${n}개)` : '이미지 목록');
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}

class MemoList {
  constructor(tab, button, badge) {
    this.tab = tab;
    this.button = button;
    this.badge = badge;
    this.engine = tab.engine;
    this.sources = new Map();
    this.items = [];
    this.excerpts = new WeakMap();
    this.syncSoon = rafThrottle(() => this.sync());
    tab.on('model', () => this.sync());
    tab.on('ocr', () => {
      this.excerpts = new WeakMap();
      this.view?.updateExcerpts();
    });
  }

  sync() {
    const t = this.tab;
    if (this.engine !== t.engine) {
      this.engine = t.engine;
      this.sources.clear();
      this.excerpts = new WeakMap();
    }
    const items = [];
    t.model.pages.forEach((p, i) => {
      const src = t.sources.get(p.src);
      let pages = this.sources.get(src);
      if (!pages && src?.kind === 'pdf') {
        pages = new Map();
        this.sources.set(src, pages);
        this.readSource(src, pages, this.engine);
      }
      const cached = t.infoCached(p)?.annots;
      if (cached && pages && !pages.has(p.idx)) {
        const notes = [];
        cached.forEach((mark, base) => { if (hasMemo(mark)) notes.push({ mark, base }); });
        pages.set(p.idx, notes);
      }
      for (const { mark, base } of pages?.get(p.idx) || []) {
        if (!p.bdel?.[base]) items.push({ i, pageId: p.id, mark, ref: { id: 'b' + base, base } });
      }
      for (const mark of p.marks) {
        if (hasMemo(mark)) items.push({ i, pageId: p.id, mark, ref: { id: mark.id, base: null } });
      }
    });
    if (items.length === this.items.length && items.every((it, i) => {
      const old = this.items[i];
      return it.mark === old.mark && it.pageId === old.pageId && it.i === old.i;
    })) return;
    this.items = items;
    this.badge.hidden = !items.length;
    this.badge.textContent = String(items.length);
    this.button.setAttribute('aria-label', items.length ? `메모 목록 (${items.length}개)` : '메모 목록');
    this.view?.refresh();
  }

  async readSource(src, pages, engine) {
    // 한 번에 짧게 읽어 본문 렌더와 입력을 막지 않는다.
    const batch = 24;
    try {
      for (let from = 0; from < src.pageCount; from += batch) {
        const result = await engine.call('sourceMemos', { src: src.id, from, to: Math.min(from + batch, src.pageCount) });
        if (this.engine !== engine || engine.dead) return;
        for (const { idx, notes } of result) if (!pages.has(idx)) pages.set(idx, notes);
        if (result.length) this.syncSoon();
      }
    } catch (e) { /* 닫힌 원본은 현재 모델에 표시하지 않는다. */ }
  }

  excerpt(item, label) {
    const rects = item.mark.rects, t = this.tab;
    const page = t.pageById(item.pageId);
    if (!rects?.length || !page) return;
    const show = (info, render = true) => {
      if (!info || (!render && !label.isConnected)) return;
      const text = this.excerpts.get(rects) ?? highlightedText(info, rects);
      this.excerpts.set(rects, text);
      label.textContent = text;
      label.hidden = !text;
    };
    const cached = this.excerpts.get(rects);
    if (cached !== undefined) {
      label.textContent = cached;
      label.hidden = !cached;
    } else {
      const info = t.infoCached(page);
      if (info) show(info);
      else t.getInfo(page).then(info => show(info, false));
    }
  }

  async open(item) {
    const t = this.tab, i = t.indexOf(item.pageId);
    if (i < 0) return;
    t.jump(i, markBounds(item.mark));
    if (item.ref.base != null && !t.infoCached(t.pageById(item.pageId))) await t.getInfo(t.pageById(item.pageId));
    if (t.active && t.model.pages[t.cur]?.id === item.pageId) t.viewer.an.openNote(item.pageId, item.ref);
  }

  async change(item, text) {
    const t = this.tab, page = t.pageById(item.pageId);
    if (!page) return;
    if (item.ref.base != null && text != null && !t.infoCached(page)) await t.getInfo(page);
    const exists = item.ref.base == null ? page.marks.some(mark => mark.id === item.ref.id) : !page.bdel?.[item.ref.base];
    if (!exists || t.pageById(item.pageId) !== page || text === item.mark.text) return;
    if (text == null || (!text && item.mark.type === 'note')) t.removeMark(item.pageId, item.ref);
    else t.viewer.an.updateNote(item.pageId, item.ref, { text });
  }

  build(body) {
    const list = h('div', { class: 'memo-list' });
    const visibleExcerpts = new Map();
    const empty = h('p', { class: 'memo-empty' }, `메모가 없습니다. 메모 도구(${this.tab.noteShortcut})로 추가할 수 있습니다.`);
    body.classList.add('memo-body');
    body.append(list, empty);
    let rows = [], offsets = [], virtual = false, edit = null, first = -1, end = -1;
    const card = item => {
      const mk = item.mark;
      const excerpt = h('span', { class: 'memo-excerpt', hidden: true });
      const jump = h('button', { type: 'button', class: 'memo-jump', onclick: () => this.open(item) },
        h('span', { class: 'memo-dot', style: { background: rgbToHex(noteColor(mk)) } }),
        h('span', { class: 'memo-copy' }, h('span', { class: 'memo-text' }, mk.text), excerpt));
      if (mk.rects?.length) visibleExcerpts.set(excerpt, item);
      const actions = h('div', { class: 'memo-actions' });
      const el = h('div', { class: 'memo-entry' }, jump, actions);
      const editButton = iconButton('pen', '메모 수정', () => {
        edit = { item, text: item.mark.text };
        render(true);
        list.querySelector('.memo-input')?.focus();
      });
      if (edit?.item.mark === mk && edit.item.pageId === item.pageId) {
        const input = h('textarea', { class: 'inp memo-input', rows: 3, spellcheck: false, 'aria-label': '메모 수정',
          oninput: () => { edit.text = input.value; } });
        input.value = edit.text;
        const close = save => {
          const text = edit.text.trim();
          edit = null;
          if (save) this.change(item, text);
          render(true);
        };
        input.addEventListener('keydown', e => {
          if (e.isComposing || (e.key !== 'Escape' && !(e.ctrlKey && e.key === 'Enter'))) return;
          e.preventDefault(); e.stopPropagation();
          close(e.key === 'Enter');
        });
        jump.replaceWith(input);
        actions.append(iconButton('check', '메모 수정 저장', () => close(true)),
          iconButton('dismiss', '메모 수정 취소', () => close(false)));
      } else {
        actions.append(editButton, iconButton('delete', '메모 지우기', () => this.change(item, null)));
      }
      return el;
    };
    const render = force => {
      const start = virtual ? Math.max(0, body.scrollTop - 176) : 0;
      const limit = virtual ? body.scrollTop + body.clientHeight + 176 : Infinity;
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid + 1] <= start) lo = mid + 1;
        else hi = mid;
      }
      let last = lo;
      while (last < rows.length && offsets[last] < limit) last++;
      if (!force && first === lo && end === last) return;
      first = lo; end = last;
      visibleExcerpts.clear();
      const fragment = document.createDocumentFragment();
      for (let i = first; i < end; i++) {
        const row = rows[i];
        const el = row.mark ? card(row) : h('h3', { class: 'memo-page' }, `${row.i + 1}페이지`);
        if (virtual) el.style.height = memoRowHeight(row) + 'px';
        fragment.append(el);
      }
      list.style.paddingTop = virtual ? offsets[first] + 'px' : '';
      list.style.paddingBottom = virtual ? offsets.at(-1) - offsets[end] + 'px' : '';
      list.replaceChildren(fragment);
      updateExcerpts();
    };
    const updateExcerpts = () => visibleExcerpts.forEach((item, label) => this.excerpt(item, label));
    const refresh = () => {
      rows = [];
      offsets = [0];
      let page = -1;
      for (const item of this.items) {
        if (item.i !== page) { page = item.i; rows.push({ i: page }); }
        rows.push(item);
      }
      for (const row of rows) offsets.push(offsets.at(-1) + memoRowHeight(row));
      virtual = this.items.length > 200;
      empty.hidden = !!this.items.length;
      if (edit && !this.items.some(it => it.mark === edit.item.mark && it.pageId === edit.item.pageId)) edit = null;
      render(true);
    };
    const onScroll = rafThrottle(() => { if (virtual) render(false); });
    const observer = new ResizeObserver(onScroll);
    observer.observe(body);
    body.addEventListener('scroll', onScroll);
    this.view = { refresh, updateExcerpts };
    refresh();
    return { dispose: () => {
      this.view = null;
      observer.disconnect();
      body.removeEventListener('scroll', onScroll);
    } };
  }
}

function coversMaskRect(box, rect) {
  return rect.every((v, i) => i < 2 ? v >= box[i] - 1.5 : v <= box[i] + 1.5);
}

function maskColors(app, label, onPick) {
  const presets = MASK_COLORS.map(([name, color]) => colorSwatch(color, name, false, () => onPick(color)));
  const custom = colorButton(app, '#0f6cbd', onPick, { live: false });
  custom.title = '사용자 색';
  custom.setAttribute('aria-label', custom.title);
  const el = h('div', { class: 'bm-colors', role: 'group', 'aria-label': label }, ...presets, custom);
  arrowNav(el, 'button', false);
  return { el, custom, set(value, disabled = false) {
    for (const b of presets) paintSwatch(b, b.dataset.color === value);
    const isCustom = !!value && !presets.some(b => b.dataset.color === value);
    if (isCustom) custom.firstChild.style.background = value;
    paintSwatch(custom, isCustom);
    for (const b of [...presets, custom]) b.disabled = disabled;
  } };
}

function maskShapes(value, onPick) {
  const shape = segmented(MASK_SHAPES, value, onPick, { cls: 'bm-shapes' });
  shape.el.setAttribute('aria-label', '모양');
  arrowNav(shape.el, '.seg-b', false);
  return shape;
}

const maskTexts = new WeakMap();
const MASK_EXAMPLES = [
  ['phone', '전화번호', '010-1234-5678'],
  ['rrn', '주민등록번호', '900101-1234567'],
  ['email', '이메일', 'hong@example.com'],
  ['car', '차량번호', '12가 3456'],
  ['account', '계좌번호', '123-456-7890'],
  ['account', '카드번호', '1234-5678-9012-3456', 'card'],
  ['identity', '운전면허', '12-34-567890-12', 'license'],
  ['identity', '여권', 'M12345678', 'passport'],
  ['identity', '건강보험', '7-9812345670', 'health'],
  ['literal', '이름·직접 입력', '홍길동']
];

const BUILDERS = {
  gwannae: buildGwannaePanel,
  gwanoe: buildTravelPanel,
  memoList(panel, body) {
    return panel.memos.build(body);
  },
  textedit(panel, body, foot) {
    return buildTextEditControls(panel.tab, body, foot);
  },
  stamp(panel, body, foot) {
    const t = panel.tab, an = t.viewer.an, native = window.native, store = native.stamps;
    const grid = h('div', { class: 'stamp-grid' });
    const empty = h('p', { class: 'stamp-empty', hidden: true }, '아직 도장이 없습니다');
    let disposed = false, editing = false, refreshId = 0;
    body.append(grid, empty);
    const fail = err => toastError(err.message || '도장을 처리하지 못했습니다');
    const paintSelection = id => {
      for (const b of grid.children) {
        const on = b.dataset.stamp === id;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      }
    };
    const rename = async stamp => {
      const input = h('input', { class: 'inp', type: 'text', value: stamp.name, autofocus: true });
      const name = await openDialog({
        title: '이름 바꾸기', width: 360, content: h('label', { class: 'stamp-name' }, '이름', input),
        buttons: [{ label: '저장', kind: 'primary', before: () => {
          if (input.value.trim()) return input.value.trim();
          input.focus(); return false;
        } }, { label: '취소' }]
      }).result;
      if (name) { await store.rename(stamp.id, name); await refresh(); }
    };
    const remove = async stamp => {
      if (!await confirmBox('도장 삭제', `‘${stamp.name}’ 도장을 삭제할까요?`, '삭제', { danger: true })) return;
      await store.remove(stamp.id);
      if (an.stamp?.id === stamp.id) an.setStamp(null);
      await refresh();
    };
    const refresh = async (editedId) => {
      const rev = ++refreshId;
      await initTextStamps(store);
      const list = sortStamps(await store.list());
      // 그림을 못 읽은 도장 하나 때문에 목록 전체가 비지 않게, 읽은 것만 보인다
      const read = await Promise.allSettled(list.filter(stamp => !stamp.hidden)
        .map(async stamp => ({ ...stamp, png: pngURL(await store.read(stamp.id)) })));
      const stamps = read.filter(r => r.status === 'fulfilled').map(r => r.value);
      if (disposed || rev !== refreshId) return;
      grid.replaceChildren(...stamps.map(stamp => {
        const tile = h('button', { class: 'stamp-tile', type: 'button', dataset: { stamp: stamp.id }, draggable: true,
          title: `${stamp.name}\n누른 뒤 문서를 누르거나, 문서로 끌어다 놓으세요`,
          'aria-label': stamp.name,
          onclick: () => an.setStamp(an.stamp?.id === stamp.id ? null : stamp) },
          h('img', { src: stamp.png, alt: '', draggable: false }),
          h('span', { class: 'stamp-tile-caption' }, h('span', null, stamp.name)));
        // 끌어다 놓기: 도장 id만 넘기고, 본문(viewer)이 받아서 찍는다.
        tile.addEventListener('dragstart', e => {
          an.setStamp(null);
          t.app.dragStamp = stamp;
          e.dataTransfer.setData(STAMP_DRAG_TYPE, stamp.id);
          e.dataTransfer.effectAllowed = 'copy';
          const img = tile.querySelector('img');
          if (img) e.dataTransfer.setDragImage(img, img.clientWidth / 2, img.clientHeight / 2);
        });
        tile.addEventListener('dragend', () => { t.app.dragStamp = null; });
        tile.addEventListener('contextmenu', e => {
          e.preventDefault();
          const editor = () => stamp.textSettings?.kind === 'approval' ? editApprovalStamp(t.app, stamp, false) : editTextStamp(t.app, stamp, false);
          const choices = [
            ...(stamp.textSettings ? [{ label: '고치기', onClick: () => edit(editor) }] : []),
            { label: '이름 바꾸기', onClick: () => rename(stamp).catch(fail) },
            '-',
            { label: '삭제', icon: 'delete', danger: true, onClick: () => remove(stamp).catch(fail) }
          ];
          showMenu(choices, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { anchor: tile }, { toggle: tile });
        });
        return tile;
      }));
      empty.hidden = !!stamps.length;
      if (editedId && an.stamp?.id === editedId) an.setStamp(stamps.find(stamp => stamp.id === editedId) || null);
      paintSelection(an.stamp?.id);
    };
    const edit = async start => {
      if (editing || dialogOpen()) return;
      editing = true;
      try {
        const result = await start();
        if (result) { await store.save(result); await refresh(result.id); }
      } catch (err) { fail(err); }
      finally { editing = false; }
    };
    const make = button('만들기', { kind: 'primary', icon: 'add', onClick: () => {
      showMenu([
        { label: '사진으로 도장', icon: 'image', onClick: () => edit(() => editStamp(t.app)) },
        { label: '글자 도장', icon: 'text', onClick: () => edit(() => editTextStamp(t.app)) },
        { label: '결재란', icon: 'tableSplit', onClick: () => edit(() => editApprovalStamp(t.app)) },
        { label: '서명 그리기', icon: 'pen', onClick: () => edit(drawSignature) }
      ], { anchor: make }, { toggle: make });
    } });
    make.append(icon('chevDown16', 16));
    make.setAttribute('aria-haspopup', 'menu');
    foot.append(footRow(make));
    const hasFiles = e => e.dataTransfer?.types.includes('Files') && !t.app.dragStamp && !e.dataTransfer.types.includes(STAMP_DRAG_TYPE);
    const dragOver = e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      t.app.hideDropNow();
    };
    const drop = e => {
      if (!hasFiles(e)) return;
      dragOver(e);
      const file = [...e.dataTransfer.files].find(f => STAMP_EXTS.includes(extOf(f.name)));
      if (file) edit(() => editStamp(t.app, file, file.name));
      else toastError('지원하는 이미지 파일을 선택하세요');
    };
    const paste = e => {
      if (t.app.active !== t || !panel.open || t.mode !== 'doc' || dialogOpen() || isTextTarget(e.target)) return;
      const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
      if (file) { e.preventDefault(); edit(() => editStamp(t.app, file, '도장')); }
    };
    const pasteShortcut = async () => {
      const clip = t.app.annotClip;
      let image;
      try { image = await native.stampClipboard(false); }
      catch (err) { if (!clip) fail(err); }
      const before = await clip?.clipboardImage;
      if (disposed || t.app.active !== t || t.mode !== 'doc' || dialogOpen()) return;
      if (image && image.hash !== before?.hash) edit(() => editStamp(t.app, new Blob([image.bytes], { type: image.type }), '도장'));
      else if (clip) an.pasteMark(t.model.pages[t.cur], clip.mark, clip.kind);
    };
    panel.inner.addEventListener('dragenter', dragOver);
    panel.inner.addEventListener('dragover', dragOver);
    panel.inner.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    const offStamp = t.on('stamp', paintSelection);
    refresh().catch(fail);
    return { pasteShortcut, refresh: () => refresh().catch(fail), dispose() {
      disposed = true;
      offStamp();
      an.setStamp(null);
      panel.inner.removeEventListener('dragenter', dragOver);
      panel.inner.removeEventListener('dragover', dragOver);
      panel.inner.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
    } };
  },

  // ───────────── 페이지 삽입 ─────────────
  insert(panel, body) {
    const t = panel.tab;
    body.appendChild(h('div', { class: 'pf-h' }, '전체보기에서 페이지 사이에 마우스를 대면 나타나는 + 를 눌러 그 자리에 넣습니다. 파일을 썸네일 사이로 끌어다 놓아도 됩니다.'));
    const end = () => t.model.pages.length;
    body.appendChild(h('div', { class: 'pf-stack' },
      button('끝에 PDF 추가…', { icon: 'docAdd', kind: 'wide left', onClick: () => t.insertFiles(end(), 'pdf') }),
      button('끝에 이미지 추가…', { icon: 'imageAdd', kind: 'wide left', onClick: () => t.insertFiles(end(), 'image') }),
      button('끝에 빈 페이지 추가', { icon: 'docBlank', kind: 'wide left', onClick: () => t.insertFiles(end(), 'blank') })));
    body.appendChild(h('div', { class: 'pf-h' }, '이미지는 앞 페이지와 같은 크기의 페이지로 들어가고, 빈 페이지도 앞 페이지 크기를 따릅니다.'));
    return {};
  },

  // ───────────── 마스킹 ─────────────
  mask(panel, body, foot) {
    const t = panel.tab;
    // 개인정보 삭제(일괄 마스킹): 문서를 훑어 종류별 개수를 보여 주고 한 번에 가리거나 하나씩 검토한다.
    const saved = t.app.settings.maskPanel && typeof t.app.settings.maskPanel === 'object' ? t.app.settings.maskPanel : {};
    const bool = (v, fallback) => typeof v === 'boolean' ? v : fallback;
    const validColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : null;
    const st = {
      phone: bool(saved.phone, true),
      rrn: bool(saved.rrn, true),
      email: bool(saved.email, true),
      car: bool(saved.car, true),
      account: bool(saved.account, true),
      identity: bool(saved.identity, true),
      literal: bool(saved.literal, false),
      maskRange: saved.maskRange === 'partial' ? 'partial' : 'all',
      color: validColor(saved.color) || validColor(t.maskColor) || '#000000',
      shape: saved.shape === 'text' ? 'text' : 'fill',
      texts: maskTexts.get(t) || []
    };
    if (st.color !== (t.maskColor || '').toLowerCase()) {
      t.maskColor = st.color;
      t.saveToolSetting('mask', { mode: t.maskMode, color: t.maskColor });
    }
    const savePrefs = () => t.app.saveSetting('maskPanel', {
      phone: st.phone, rrn: st.rrn, email: st.email, car: st.car, account: st.account, identity: st.identity,
      literal: st.literal, maskRange: st.maskRange, color: st.color, shape: st.shape
    });

    let typeFind = null, typeBrowse = null;
    const clearTypeHighlight = () => {
      typeBrowse = null;
      if (typeFind && t.find === typeFind) {
        typeFind = null;
        t.find = null;
        t.emit('find');
        return true;
      }
      typeFind = null;
      return false;
    };

    const counts = {};
    const row = (key, extra) => {
      const label = key === 'rrn' ? '주민등록번호 (외국인등록번호도)' : PATTERN_LABELS[key];
      const c = checkbox(label, st[key], v => {
        clearTypeHighlight();
        st[key] = v;
        if (key === 'literal' && v) lit.focus();
        savePrefs();
        refreshPreview();
        recount();
      });
      const numText = h('span', { class: 'bm-n' });
      const numBtn = h('button', {
        type: 'button', class: 'bm-n bm-n-btn', title: '위치 보기', 'aria-label': '위치 보기', hidden: true,
        onclick: () => stepTypeHighlight(key)
      });
      counts[key] = { text: numText, btn: numBtn };
      return { c, el: h('div', { class: `bm-row${extra ? ' bm-literal' : ''}` }, c.el, extra || null, numText, numBtn) };
    };
    const lit = h('input', { class: 'inp inp-sm', type: 'text', placeholder: '가릴 문구', spellcheck: false,
      autocomplete: 'off', 'aria-label': '가릴 문구' });
    const chips = h('div', { class: 'bm-chips' }, lit);
    const rows = {
      phone: row('phone'),
      rrn: row('rrn'),
      email: row('email'),
      car: row('car'),
      account: row('account'),
      identity: row('identity'),
      literal: row('literal', chips)
    };
    const renderChips = () => {
      chips.querySelectorAll('.bm-chip').forEach(el => el.remove());
      for (const value of st.texts) {
        chips.insertBefore(h('span', { class: 'bm-chip' }, h('span', { title: value }, value),
          iconButton('dismiss16', `${value} 삭제`, () => {
            setTexts(st.texts.filter(text => text !== value));
            lit.focus();
          }, '', 12)), lit);
      }
    };
    const setTexts = list => {
      if (list.length === st.texts.length && list.every((text, i) => text === st.texts[i])) return;
      maskTexts.set(t, st.texts = list);
      renderChips();
      rescan();
    };
    const addTexts = parts => {
      const values = parts.map(text => text.trim()).filter(Boolean);
      if (!values.length) return;
      if (!st.literal) {
        rows.literal.c.input.checked = true;
        st.literal = true;
        savePrefs();
      }
      setTexts([...new Set([...st.texts, ...values])]);
      refreshPreview();
      recount();
    };
    const splitInput = () => {
      if (!lit.value.includes(',')) return;
      const parts = lit.value.split(',');
      lit.value = parts.pop();
      addTexts(parts);
    };
    lit.addEventListener('input', e => { if (!e.isComposing) splitInput(); });
    lit.addEventListener('compositionend', splitInput);
    lit.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      addTexts(lit.value.split(','));
      lit.value = '';
    });
    lit.addEventListener('paste', e => {
      const value = e.clipboardData.getData('text/plain');
      if (!/[,\r\n]/.test(value)) return;
      e.preventDefault();
      const text = lit.value.slice(0, lit.selectionStart) + value + lit.value.slice(lit.selectionEnd);
      lit.value = '';
      addTexts(text.split(/[,\r\n]+/));
    });
    renderChips();

    const range = segmented([{ value: 'all', label: '전부 가리기' }, { value: 'partial', label: '일부 남기기' }],
      st.maskRange, value => applyRange(value), { cls: 'bm-shapes' });
    range.el.setAttribute('aria-label', '얼마나 가릴까');
    arrowNav(range.el, '.seg-b', false);
    const panelColors = maskColors(t.app, '가리는 색', color => applyColor(color));
    const panelShape = maskShapes(st.shape, value => applyShape(value));
    const optionRow = (label, ...controls) => h('div', { class: 'bm-style-row' },
      h('span', { class: 'bm-style-l' }, label), ...controls);
    const examples = h('div', { class: 'bm-examples' });
    const preview = h('div', { class: 'bm-preview' });
    const previewValue = (text, kind) => maskCharacters(text, kind, st.maskRange, st.shape).map(c =>
      c.masked && st.shape === 'fill'
        ? h('span', { class: 'bm-preview-fill', 'aria-label': c.glyph, style: { backgroundColor: st.color } }, c.char)
        : c.glyph);
    const refreshPreview = () => {
      const parts = st.maskRange === 'partial' ? MASK_EXAMPLES.filter(([key]) => st[key]) : [];
      examples.hidden = !parts.length;
      examples.replaceChildren(...parts.flatMap(([key, label, value, kind], i) => [
        i ? ' · ' : '', h('span', null, label + ' ', maskCharacters(value, kind || key, 'partial', 'text').map(c => c.glyph).join(''))
      ]));
      preview.replaceChildren('미리 보기: 홍길동 → ', ...previewValue('홍길동', 'literal'));
    };

    const status = h('div', { class: 'bm-status', 'aria-live': 'polite' });
    const allBtn = button('모두 가리기', { kind: 'primary', icon: 'mask', onClick: () => maskAll() });
    const revBtn = button('하나씩 검토', { onClick: () => startReview() });
    const review = h('div', { class: 'bm-review', hidden: true });
    const batch = h('div', { class: 'bm' },
      h('div', { class: 'bm-sec-t' }, '찾을 정보'),
      rows.phone.el, rows.rrn.el, rows.email.el, rows.car.el, rows.account.el, rows.identity.el, rows.literal.el,
      h('hr', { class: 'bm-sep' }),
      optionRow('얼마나 가릴까', range.el),
      examples,
      h('hr', { class: 'bm-sep' }),
      optionRow('가리는 모양', panelShape.el, panelColors.el),
      preview,
      h('hr', { class: 'bm-sep' }),
      h('div', { class: 'bm-acts' }, allBtn, revBtn),
      review,
      status,
      h('p', { class: 'bm-warn-line' }, '저장하면 가린 글자는 파일에서 지워져 되살릴 수 없어요.'));
    body.appendChild(batch);

    // 훑기: 화면 그리기를 방해하지 않도록 엔진이 쉴 때 한 쪽씩
    const cache = new Map();
    let token = 0, scanned = 0, scanning = false, rev = null, scanKeys;
    const spec = () => {
      const s = { phone: true, rrn: true, email: true, car: true,
        account: true, identity: true, maskRuns: true };
      if (st.texts.length) s.literal = { texts: st.texts, caseSensitive: false };
      return s;
    };
    const geometry = hit => hit.mask[st.maskRange];
    const maskRects = hit => {
      const g = geometry(hit);
      return st.shape === 'text' && g.replacement.length ? g.textRects : g.fillRects;
    };
    const isMasked = (p, hit) => {
      const rects = maskRects(hit);
      return !rects.length || p.marks.some(m => m.type === 'mask' && rects.every(r => m.rects.some(q => coversMaskRect(q, r))));
    };
    const targets = () => {
      const out = [];
      t.model.pages.forEach((p, pi) => {
        const hs = cache.get(p.src + ':' + p.idx);
        if (!hs) return;
        for (const x of hs) if (st[x.type] && !isMasked(p, x)) out.push({ pi, p, hit: x });
      });
      return out;
    };
    const typeHits = key => {
      const out = [];
      t.model.pages.forEach((p, pi) => {
        const hs = cache.get(p.src + ':' + p.idx);
        if (!hs) return;
        for (const x of hs) if (x.type === key && !isMasked(p, x)) out.push({ pi, p, hit: x });
      });
      return out;
    };
    const stepTypeHighlight = key => {
      if (t.finder.isOpen) t.finder.close();
      if (rev) endReview();
      if (recent?.review) endBatchReview(false);
      const list = typeHits(key);
      if (!list.length) { clearTypeHighlight(); return; }
      const pos = typeBrowse && typeBrowse.type === key ? (typeBrowse.pos + 1) % list.length : 0;
      typeBrowse = { type: key, pos };
      const r = list[pos];
      const hits = new Map();
      for (const item of list) {
        if (!hits.has(item.p.id)) hits.set(item.p.id, []);
        hits.get(item.p.id).push(item.hit.rects);
      }
      if (t.cur !== r.pi) t.setCur(r.pi);
      t.find = typeFind = { hits, cur: { pageId: r.p.id, rects: r.hit.rects } };
      t.emit('find');
      requestAnimationFrame(() => { if (typeFind && t.find === typeFind) t.viewer.reveal(r.p, r.hit.rects[0]); });
    };
    const recount = () => {
      const list = targets();
      const all = Object.fromEntries(Object.keys(counts).map(key => [key, 0]));
      t.model.pages.forEach(p => { const hs = cache.get(p.src + ':' + p.idx); if (hs) for (const x of hs) if (!isMasked(p, x)) all[x.type]++; });
      for (const k in counts) {
        const { text, btn } = counts[k];
        if (!scanned) {
          text.textContent = '';
          text.hidden = false;
          btn.hidden = true;
        } else if (all[k] >= 1) {
          btn.textContent = String(all[k]) + (scanning ? '+' : '');
          btn.hidden = false;
          text.hidden = true;
        } else {
          text.textContent = '0';
          text.hidden = false;
          btn.hidden = true;
        }
      }
      const n = list.length, total = t.model.pages.length;
      allBtn.querySelector('.btn-l').textContent = n ? `모두 가리기 (${n}곳)` : '모두 가리기';
      allBtn.disabled = revBtn.disabled = !n || !!rev;
      status.textContent = scanning ? `문서를 훑는 중… ${scanned}/${total}페이지` : !n ? (scanned ? '가릴 대상을 찾지 못했습니다.' : '') : `${n}곳을 찾았습니다.`;
    };
    const idle = () => new Promise(res => {
      const wait = () => (t.engine.busy ? setTimeout(wait, 40) : res());
      wait();
    });
    const rescan = async () => {
      clearTypeHighlight();
      const tk = ++token;
      cache.clear();
      scanned = 0;
      scanning = true;
      recount();
      const sp = spec();
      const pages = t.model.pages;
      scanKeys = new Set(pages.map(p => p.src + ':' + p.idx));
      for (let i = 0; i < pages.length; i++) {
        await idle();
        if (tk !== token) return;
        const p = pages[i];
        const key = p.src + ':' + p.idx;
        if (!cache.has(key)) {
          let hs = [];
          try { hs = await t.findOnPage(p, sp); } catch (e) { hs = []; }
          if (tk !== token) return;
          cache.set(key, hs);
        }
        scanned = i + 1;
        if ((i & 7) === 7) recount();
      }
      scanning = false;
      recount();
    };
    let rsT = 0;
    const rescanSoon = () => { clearTimeout(rsT); rsT = setTimeout(rescan, 260); };

    const maskMark = (hit, colors = null) => {
      const { fillRects, textRects, replacement } = geometry(hit);
      const shape = replacement.length ? st.shape : 'fill';
      return {
        type: 'mask', rects: shape === 'text' ? textRects : fillRects, color: hexToRgb(t.maskColor),
        shape, fillRects, textRects, replacement, fullRects: hit.mask.all.fillRects,
        ...(colors ? { bg: colors.bg, textColor: colors.textColor } : {})
      };
    };

    let disposed = false, masking = false;
    const resolveColors = async list => {
      const byKey = new Map();
      for (const r of list) {
        const key = r.p.src + ':' + r.p.idx;
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(r);
      }
      const out = new Map();
      await Promise.all([...byKey].map(async ([, items]) => {
        const p = items[0].p;
        try {
          const res = await t.engine.call('maskColors', {
            src: p.src, idx: p.idx,
            items: items.map(({ hit }) => ({ rects: hit.rects, mrects: hit.mrects, maskSample: geometry(hit).sample }))
          });
          items.forEach((item, i) => { if (res?.[i]) out.set(item.hit, res[i]); });
        } catch (e) { /* 색을 구하지 못하면 기본 흰 바탕·검정 글자를 쓴다 */ }
      }));
      return out;
    };

    const updateMasks = (patch, label) => t.commit(model => {
      let changed = false;
      const pages = model.pages.map(p => {
        let pageChanged = false;
        const marks = p.marks.flatMap(m => {
          const next = m.type === 'mask' ? patch(m) : m;
          if (next !== m) changed = pageChanged = true;
          return next ? [next] : [];
        });
        return pageChanged ? { ...p, marks } : p;
      });
      return changed ? { ...model, pages } : model;
    }, false, label);

    const refreshStyle = () => {
      const masks = t.model.pages.flatMap(p => p.marks.filter(m => m.type === 'mask'));
      const fills = masks.filter(m => m.shape !== 'text');
      let hideColors;
      if (!masks.length) {
        panelColors.set(st.color);
        panelShape.set(st.shape);
        hideColors = st.shape === 'text';
      } else {
        if (!fills.length) {
          panelColors.set(st.color);
        } else {
          const first = rgbToHex(fills[0].color || [0, 0, 0]);
          panelColors.set(fills.every(m => rgbToHex(m.color || [0, 0, 0]) === first) ? first : null);
        }
        const allText = masks.every(m => m.shape === 'text');
        const allFill = masks.every(m => m.shape !== 'text');
        panelShape.set(allText ? 'text' : allFill ? 'fill' : null);
        hideColors = allText;
      }
      panelColors.el.hidden = hideColors;
      if (hideColors && popoverOpenFor(panelColors.custom)) closePopover();
      refreshPreview();
    };

    const applyColor = color => {
      clearTypeHighlight();
      const hex = color.toLowerCase();
      st.color = hex;
      if ((t.maskColor || '').toLowerCase() !== hex) {
        t.maskColor = hex;
        t.saveToolSetting('mask', { mode: t.maskMode, color: hex });
      }
      savePrefs();
      if (updateMasks(m => m.shape === 'text' || rgbToHex(m.color || [0, 0, 0]) === hex ? m : { ...m, color: hexToRgb(hex) },
        '마스킹 색 변경')) panel.markApplied('mask');
      refreshStyle();
      if (rev) showReview();
    };

    const applyShape = value => {
      clearTypeHighlight();
      st.shape = value === 'text' ? 'text' : 'fill';
      savePrefs();
      if (updateMasks(m => {
        const nextShape = st.shape === 'text' && m.replacement?.length ? 'text' : 'fill';
        if ((m.shape || 'fill') === nextShape) return m;
        return { ...m, shape: nextShape, rects: (nextShape === 'text' ? m.textRects : m.fillRects) || m.rects };
      }, '마스킹 모양 변경')) panel.markApplied('mask');
      refreshStyle();
      if (rev) showReview();
    };

    let recent = null, editingBatch = false, batchFind = null;
    const barCount = h('span', { class: 'bm-bar-count', role: 'status' });
    const browse = button('하나씩 보기', { onClick: () => startBatchReview() });
    const revert = button('되돌리기', { onClick: () => revertBatch() });
    const next = button('다음', { onClick: () => showBatchHit() });
    const unmask = button('가리기 풀기', { onClick: () => {
      const id = recent?.review?.id;
      if (id) editBatch(() => updateMasks(m => m.id === id ? null : m, '마스킹 해제'));
      showBatchHit();
    } });
    const stop = button('그만', { onClick: () => endBatchReview(true) });
    const closeBar = iconButton('dismiss16', '닫기', () => closeBatch(true));
    const batchActions = h('div', { class: 'bm-bar-group' }, browse, revert);
    const batchReview = h('div', { class: 'bm-bar-group', hidden: true }, unmask, next, stop);
    const bar = h('div', { class: 'bm-bar', hidden: true, role: 'group', 'aria-label': '개인정보 삭제' },
      h('div', { class: 'bm-bar-group' }, barCount),
      h('div', { class: 'bm-bar-group' }, batchActions, batchReview, closeBar));
    t.viewer.bar.before(bar);

    const batchMarks = () => t.model.pages.flatMap(p => p.marks.filter(m => m.batch === recent?.id && m.type === 'mask')
      .map(mark => ({ pageId: p.id, mark })));
    const refreshBatch = () => {
      if (!recent) return;
      const list = batchMarks();
      if (!list.length && !recent.models.get(t.model)?.suppressed.length) { closeBatch(true); return; }
      browse.disabled = !list.length;
      barCount.textContent = `${list.length}곳을 가렸어요`;
    };
    const editBatch = (run, snapshot = recent?.models.get(t.model)) => {
      const state = recent;
      editingBatch = true;
      try { run(); } finally { editingBatch = false; }
      if (!state || recent !== state) return;
      state.models.set(t.model, snapshot);
      refreshBatch();
    };
    const applyRange = value => {
      if (value === st.maskRange || t.saving) { range.set(st.maskRange); return; }
      clearTypeHighlight();
      st.maskRange = value;
      savePrefs();
      if (recent) {
        const snapshot = recent.models.get(t.model);
        const byPage = new Map(), suppressed = [];
        const entries = [...batchMarks().map(({ mark }) => mark.id), ...snapshot.suppressed];
        for (const id of entries) {
          const { pageId, hit, colors } = recent.entries.get(id);
          const mark = maskMark(hit, colors);
          if (!mark.rects.length) { suppressed.push(id); continue; }
          if (!byPage.has(pageId)) byPage.set(pageId, new Map());
          byPage.get(pageId).set(id, { id, batch: recent.id, ...mark });
        }
        if (recent.review) endBatchReview(false);
        editBatch(() => t.commit(model => ({ ...model, pages: model.pages.map(p => {
          const next = byPage.get(p.id);
          const marks = p.marks.flatMap(m => {
            if (m.type !== 'mask' || m.batch !== recent.id) return [m];
            const replacement = next?.get(m.id);
            next?.delete(m.id);
            return replacement ? [replacement] : [];
          });
          if (next) marks.push(...next.values());
          return next || marks.length !== p.marks.length ? { ...p, marks } : p;
        }) }), false, '마스킹 범위 변경'), { range: value, suppressed });
      }
      refreshPreview();
      if (rev) showReview();
      else recount();
    };
    const clearBatchHighlight = () => {
      if (batchFind && t.find === batchFind) { t.find = null; t.emit('find'); }
      batchFind = null;
    };
    const endBatchReview = focus => {
      if (recent) recent.review = null;
      clearBatchHighlight();
      batchActions.hidden = false;
      batchReview.hidden = true;
      if (focus) browse.focus({ preventScroll: true });
    };
    const closeBatch = (focus = false) => {
      if (!recent) return false;
      const restore = focus && bar.contains(document.activeElement);
      endBatchReview(false);
      recent = null;
      bar.hidden = true;
      if (restore) t.viewer.scroller.focus({ preventScroll: true });
      return true;
    };
    const revertBatch = () => {
      if (t.saving || !recent) return;
      const { before, id } = recent;
      closeBatch(true);
      if (t.undoStack.includes(before)) t.jumpHistory(before);
      else updateMasks(m => m.batch === id ? null : m, '마스킹 해제');
    };
    const startBatchReview = () => {
      if (!recent) return;
      clearTypeHighlight();
      t.finder.close();
      const list = batchMarks();
      recent.review = { entries: list.map(({ pageId, mark }) => ({ pageId, id: mark.id })), pos: 0 };
      batchActions.hidden = true;
      batchReview.hidden = false;
      showBatchHit();
      if (!batchReview.hidden) next.focus({ preventScroll: true });
    };
    const showBatchHit = () => {
      const review = recent?.review;
      if (!review) return;
      while (review.pos < review.entries.length) {
        const { pageId, id } = review.entries[review.pos++];
        const p = t.pageById(pageId), mark = p?.marks.find(m => m.id === id);
        if (!mark) continue;
        review.id = id;
        t.setCur(t.indexOf(pageId));
        t.find = batchFind = { hits: null, cur: { pageId, rects: mark.rects, mask: true } };
        t.emit('find');
        requestAnimationFrame(() => { if (recent?.review?.id === id) t.viewer.reveal(p, mark.rects[0]); });
        return;
      }
      endBatchReview(true);
    };
    const maskAll = async () => {
      clearTypeHighlight();
      if (masking || t.saving) return;
      const list = targets();
      if (!list.length) return;
      masking = true;
      try {
        const colors = await resolveColors(list);
        if (disposed || t.saving) return;
        const fresh = targets();
        if (!fresh.length) return;
        closeBatch();
        const before = t.model, id = uid('batch');
        const by = new Map(), entries = new Map();
        for (const { p, hit } of fresh) {
          if (!by.has(p.id)) by.set(p.id, []);
          const markId = uid('m'), color = colors.get(hit);
          by.get(p.id).push({ id: markId, batch: id, ...maskMark(hit, color) });
          entries.set(markId, { pageId: p.id, hit, colors: color });
        }
        if (!t.commit(m => ({ ...m, pages: m.pages.map(p => by.has(p.id)
          ? { ...p, marks: [...p.marks, ...by.get(p.id)] } : p)
        }), false, '개인정보 삭제')) return;
        telemetry?.metric('use', 'mask.mode.find');
        panel.markApplied('mask');
        recent = { id, before, entries, models: new WeakMap([[t.model, { range: st.maskRange, suppressed: [] }]]), review: null };
        bar.hidden = false;
        refreshBatch();
        if (!bar.contains(document.activeElement) && document.body.classList.contains('kbd')) browse.focus({ preventScroll: true });
      } finally {
        masking = false;
      }
    };

    // 하나씩 검토: 현재 쪽부터 문서 끝, 다시 처음부터 현재 쪽 앞까지
    const startReview = () => {
      clearTypeHighlight();
      const list = targets();
      if (!list.length) return;
      closeBatch();
      const c = t.cur;
      const order = [...list.filter(r => r.pi >= c), ...list.filter(r => r.pi < c)];
      rev = { list: order, i: 0, done: 0 };
      showReview();
    };
    const endReview = msg => {
      rev = null;
      review.hidden = true;
      t.find = null;
      t.emit('find');
      recount();
      if (msg) toast(msg, { kind: 'plain' });
    };
    const showReview = () => {
      if (!rev) return;
      while (rev.i < rev.list.length) {
        const r = rev.list[rev.i];
        if (t.indexOf(r.p.id) >= 0 && (!maskRects(r.hit).length || !isMasked(t.pageById(r.p.id), r.hit))) break;
        rev.i++;
      }
      if (rev.i >= rev.list.length) { endReview(`검토를 마쳤습니다 · ${rev.done}곳을 가렸습니다`); return; }
      const r = rev.list[rev.i];
      const pi = t.indexOf(r.p.id), rects = maskRects(r.hit);
      clear(review);
      review.hidden = false;
      review.append(
        h('div', { class: 'bm-rv-t' }, `${rev.i + 1} / ${rev.list.length}`, h('span', null, ` · ${pi + 1}페이지 · ${PATTERN_LABELS[r.hit.type]}`)),
        h('div', { class: 'bm-rv-v', title: r.hit.text }, r.hit.text),
        h('div', { class: 'bm-preview' }, '미리 보기: ', ...previewValue(r.hit.text, r.hit.kind)),
        h('div', { class: 'bm-acts' },
          button('가리기', { kind: 'primary', disabled: !rects.length, onClick: async () => {
            if (t.saving || masking) return;
            masking = true;
            try {
              const colors = await resolveColors([r]);
              if (disposed || t.saving || rev?.list[rev.i] !== r || t.indexOf(r.p.id) < 0 || isMasked(t.pageById(r.p.id), r.hit)) return;
              t.addMark(r.p.id, maskMark(r.hit, colors.get(r.hit)));
              telemetry?.metric('use', 'mask.mode.auto');
              panel.markApplied('mask');
              rev.done++; rev.i++; showReview();
            } finally {
              masking = false;
            }
          } }),
          button('건너뛰기', { onClick: () => { rev.i++; showReview(); } }),
          button('그만', { onClick: () => endReview() })));
      t.find = { hits: null, cur: { pageId: r.p.id, rects: rects.length ? rects : r.hit.rects, mask: !!rects.length } };
      if (t.cur !== pi) t.setCur(pi);
      t.emit('find');
      requestAnimationFrame(() => t.viewer.reveal(t.pageById(r.p.id), r.hit.rects[0]));
      recount();
    };

    const count = h('span', { class: 'rp-count' });
    const reset = button('초기화', { icon: 'eraser', title: '마스킹 영역을 모두 해제합니다', onClick: () => { clearTypeHighlight(); if (t.maskCount() > 0) panel.markApplied('mask'); t.clearMasks(); } });
    const upd = () => {
      clearTypeHighlight();
      if (recent && !editingBatch) {
        const snapshot = recent.models.get(t.model);
        if (snapshot) {
          if (st.maskRange !== snapshot.range) {
            range.set(st.maskRange = snapshot.range);
            savePrefs();
          }
          if (recent.review) endBatchReview(false);
          refreshBatch();
        } else closeBatch(true);
      }
      const n = t.maskCount();
      count.textContent = `가린 곳 ${n}곳`;
      reset.disabled = n === 0;
      refreshStyle();
      recount();
      if (scanKeys && t.model.pages.some(p => !scanKeys.has(p.src + ':' + p.idx))) rescanSoon();
    };
    const onViewerDown = () => clearTypeHighlight();
    t.viewer.content.addEventListener('pointerdown', onViewerDown, true);
    const offs = [
      t.on('model', upd),
      t.on('ocr', () => { clearTypeHighlight(); rescan(); }),
      t.on('tool', ev => {
        clearTypeHighlight();
        if (ev === 'settings') {
          const hex = (t.maskColor || '#000000').toLowerCase();
          if (st.color !== hex) { st.color = hex; savePrefs(); refreshStyle(); }
        } else closeBatch();
      }),
      t.on('mode', () => { clearTypeHighlight(); closeBatch(); }),
      t.on('find', () => { if (typeFind && t.find !== typeFind) { typeFind = null; typeBrowse = null; } })
    ];
    upd();
    foot.appendChild(h('div', { class: 'rp-row bm-foot' }, count, reset));
    rescan();
    t.offerOcr();
    return {
      focusBatch() { batch.scrollIntoView({ block: 'nearest' }); rows.phone.c.input.focus(); },
      closeBatch,
      clearTypeHighlight,
      dispose() {
        disposed = true;
        token++;
        clearTimeout(rsT);
        t.viewer.content.removeEventListener('pointerdown', onViewerDown, true);
        offs.forEach(f => f());
        clearTypeHighlight();
        closeBatch();
        if (popoverOpenFor(panelColors.custom)) closePopover();
        bar.remove();
        if (rev) endReview();
      }
    };
  },

  // ───────────── 워터마크 ─────────────
  watermark(panel, body, foot) {
    const t = panel.tab;
    const st = Object.assign({ text: '대외비', color: '#c42b1c', size: 54, opacity: 30, angle: 45, layout: 'center', scope: 'all' }, t.app.settings.wm || {});
    st.scope = 'all';
    const push = () => {
      const m = measureWm(st.text, st.size);
      t.setDraft(st.text.trim() ? { type: 'wm', scope: st.scope, spec: { text: st.text, color: st.color, size: st.size, opacity: st.opacity / 100, angle: st.angle, layout: st.layout, w: m.w, h: m.h } } : null);
      const { scope, ...keep } = st;
      t.app.saveSetting('wm', keep);
      updBtns();
    };
    const text = h('input', { class: 'inp', type: 'text', value: st.text, placeholder: '워터마크 글자', spellcheck: false, maxLength: 80 });
    text.addEventListener('input', () => { st.text = text.value; push(); });
    const color = colorButton(t.app, st.color, c => { st.color = c; push(); });
    body.appendChild(field('글자', text));
    body.appendChild(field('색상', color));
    body.appendChild(numField({ label: '크기', min: 8, max: 200, value: st.size, unit: 'pt', onInput: v => { st.size = v; push(); } }).el);
    body.appendChild(numField({ label: '불투명도', min: 5, max: 100, value: st.opacity, unit: '%', onInput: v => { st.opacity = v; push(); } }).el);
    body.appendChild(numField({ label: '각도', min: -90, max: 90, value: st.angle, unit: '°', onInput: v => { st.angle = v; push(); } }).el);
    body.appendChild(field('배치', segmented([{ value: 'center', label: '가운데' }, { value: 'tile', label: '바둑판' }], st.layout, v => { st.layout = v; push(); }).el));
    const sc = scopeControl(t, st.scope, v => { st.scope = v; push(); });
    body.appendChild(field('적용 범위', sc.el));
    const info = h('div', { class: 'pf-h' });
    body.appendChild(info);
    body.appendChild(h('div', { class: 'pf-h' }, '워터마크는 실제 글자로 들어가며, 저장할 때 파일에 반영됩니다.'));
    const applyBtn = button('적용', { kind: 'primary', onClick: () => apply() });
    const resetBtn = button('초기화', { title: '적용한 워터마크를 모두 지웁니다', onClick: () => {
      if (t.model.wm.length) {
        telemetry?.metric('use', 'annot.watermark.remove');
        panel.markApplied('watermark');
        t.commit(m => Object.assign({}, m, { wm: [] }), false, '워터마크 삭제');
        t.undoToast('워터마크를 지웠습니다');
      }
      push();
    } });
    const updBtns = () => {
      const n = t.model.wm.length;
      info.textContent = n ? `적용된 워터마크 ${n}개` : '';
      applyBtn.disabled = !(t.draft && t.draft.type === 'wm');
      resetBtn.disabled = !n;
    };
    const apply = () => {
      const d = t.draft;
      if (!d || d.type !== 'wm') return;
      const ids = t.scopeIds(st.scope);
      if (!ids.length) { alertBox('적용할 페이지가 없습니다', '적용 범위를 확인해 주세요.'); return; }
      const had = t.model.wm.length > 0;
      const spec = Object.assign({ id: uid('w') }, d.spec, { pages: st.scope === 'all' ? 'all' : ids });
      t.setDraft(null);
      t.commit(m => Object.assign({}, m, { wm: [...m.wm, spec] }), false, '워터마크 추가');
      telemetry?.metric('use', 'annot.watermark.' + (had ? 'change' : 'apply'));
      panel.markApplied('watermark');
      updBtns();
    };
    const off = t.on('model', updBtns);
    foot.appendChild(footRow(applyBtn, resetBtn));
    push();
    return { dispose() { if (popoverOpenFor(color)) closePopover(); off(); sc.dispose(); } };
  },

  // ───────────── 자르기 ─────────────
  crop(panel, body, foot) {
    const t = panel.tab;
    const st = { scope: 'cur', ratio: null, m: { t: 0, r: 0, b: 0, l: 0 } };
    t.setActiveTool('crop');
    const push = () => { t.setDraft({ type: 'crop', scope: st.scope, ratio: st.ratio, m: Object.assign({}, st.m) }); upd(); };
    const mk = (label, key) => numField({ label, min: 0, max: 200, step: 1, value: 0, unit: 'mm', onInput: v => { st.m[key] = v * MM; push(); } });
    const f = { t: mk('위', 't'), b: mk('아래', 'b'), l: mk('왼쪽', 'l'), r: mk('오른쪽', 'r') };
    body.appendChild(h('div', { class: 'pf-h' }, '페이지 위를 끌어 남길 범위를 그리고, 모서리·변을 끌어 맞추세요. Shift를 누른 채 모서리를 끌면 비율이 그대로입니다. 상자 안을 끌면 옮겨지고, 두 번 누르거나 Enter를 누르면 적용됩니다. 어둡게 표시된 부분이 잘립니다.'));
    const fitBtn = button('내용에 맞추기', { icon: 'crop', title: '글자·그림이 있는 곳만 남기도록 여백을 찾습니다', onClick: () => fitContent() });
    body.appendChild(h('div', { class: 'crop-fit' }, fitBtn));
    // 비율: 고르면 지금 상자 안에서 그 비율로 가장 크게 맞추고, 끌어도 비율이 그대로
    const fitRatio = () => {
      const p = t.model.pages[t.cur];
      if (!p || !st.ratio) return;
      const [W, H] = dispSize(p);
      const x0 = clamp(st.m.l, 0, W - 20), y0 = clamp(st.m.t, 0, H - 20);
      const x1 = clamp(W - st.m.r, x0 + 20, W), y1 = clamp(H - st.m.b, y0 + 20, H);
      const w = x1 - x0, hh = y1 - y0;
      const R = st.ratio === 'page' ? W / H : (w >= hh ? 297 / 210 : 210 / 297);
      const nw = w / hh > R ? hh * R : w, nh = w / hh > R ? hh : w / R;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      st.m = { l: cx - nw / 2, t: cy - nh / 2, r: W - cx - nw / 2, b: H - cy - nh / 2 };
    };
    const ratioSeg = segmented([
      { value: null, label: '자유' },
      { value: 'page', label: '원래 쪽', title: '페이지와 같은 가로세로 비율' },
      { value: 'a4', label: 'A4', title: 'A4 비율(상자 모양에 따라 세로·가로)' }
    ], st.ratio, v => { st.ratio = v; fitRatio(); push(); });
    body.appendChild(field('비율', ratioSeg.el));
    for (const k of ['t', 'b', 'l', 'r']) body.appendChild(f[k].el);
    const sizeInfo = h('div', { class: 'pf-h crop-size' });
    body.appendChild(sizeInfo);
    const markWarn = h('div', { class: 'pf-h crop-mark-warn', hidden: true }, '그려 넣은 표시 일부가 자르기 상자 밖에 있어요');
    body.appendChild(markWarn);
    const sc = scopeControl(t, st.scope, v => { st.scope = v; push(); });
    body.appendChild(field('적용 범위', sc.el));
    const cropped = h('div', { class: 'pf-h' });
    body.appendChild(cropped);
    const offs = [t.on('draft', () => {
      const d = t.draft;
      if (!d || d.type !== 'crop') return;
      st.m = Object.assign({}, d.m);
      for (const k of ['t', 'b', 'l', 'r']) f[k].set(Math.round(st.m[k] / MM));
      upd();
    })];
    const has = () => st.m.t + st.m.r + st.m.b + st.m.l > 0.5;
    const applyBtn = button('적용', { kind: 'primary', onClick: () => apply() });
    const resetBtn = button('초기화', { title: '자른 페이지를 원래 크기로 되돌립니다', onClick: () => {
      st.m = { t: 0, r: 0, b: 0, l: 0 };
      const ids = t.model.pages.filter(p => p.crop).map(p => p.id);
      if (ids.length) { panel.markApplied('crop'); t.mapPages(ids, p => Object.assign({}, p, { crop: null }), '페이지 자르기 해제'); t.undoToast(`${ids.length}페이지의 자르기를 되돌렸습니다`); }
      push();
    } });
    const upd = () => {
      const n = t.model.pages.filter(p => p.crop).length;
      cropped.textContent = n ? `자른 페이지 ${n}페이지` : '';
      applyBtn.disabled = !has();
      resetBtn.disabled = !n && !has();
      // 지금 보는 쪽 기준으로 자른 뒤 크기(mm)와 가까운 용지 이름
      const p = t.model.pages[t.cur];
      if (p) {
        const [W, H] = dispSize(p);
        const w = Math.max(0, W - st.m.l - st.m.r) / MM, hh = Math.max(0, H - st.m.t - st.m.b) / MM;
        const paper = paperName(w, hh);
        sizeInfo.textContent = `${has() ? '자른 뒤' : '지금'} 크기 ${Math.round(w)} × ${Math.round(hh)}mm${paper ? ` (${paper})` : ''}`;
      }
      let outside = false;
      if (has()) {
        const scopeIds = new Set(t.scopeIds(st.scope));
        for (const pg of t.model.pages) {
          if (!scopeIds.has(pg.id) || !pg.marks?.length) continue;
          const [W, H] = dispSize(pg);
          const cx0 = clamp(st.m.l, 0, W - 20), cy0 = clamp(st.m.t, 0, H - 20);
          const cx1 = clamp(W - st.m.r, cx0 + 20, W), cy1 = clamp(H - st.m.b, cy0 + 20, H);
          for (const mk of pg.marks) {
            const b = markBounds(mk);
            if (!Number.isFinite(b[0]) || !Number.isFinite(b[1]) || !Number.isFinite(b[2]) || !Number.isFinite(b[3])) continue;
            const [dx0, dy0, dx1, dy1] = rectToDisp(pg, b);
            if (dx0 < cx0 - 0.5 || dy0 < cy0 - 0.5 || dx1 > cx1 + 0.5 || dy1 > cy1 + 0.5) {
              outside = true;
              break;
            }
          }
          if (outside) break;
        }
      }
      markWarn.hidden = !outside;
    };
    offs.push(t.on('model', upd), t.on('cur', upd));
    offs.push(t.on('cropapply', () => apply()));
    // 내용에 맞추기: 고른 범위의 쪽을 작게 그려 흰 바탕이 아닌 곳을 찾고, 모든 쪽의 내용이 들어가는 같은 여백으로
    let fitting = false;
    const fitContent = async () => {
      if (fitting) return;
      const ids = new Set(t.scopeIds(st.scope));
      const pages = t.model.pages.filter(p => ids.has(p.id));
      if (!pages.length) { alertBox('적용할 페이지가 없습니다', '적용 범위를 확인해 주세요.'); return; }
      fitting = true;
      fitBtn.disabled = true;
      const label = fitBtn.querySelector('.btn-l');
      const PAD = 2 * MM;
      let found = null;
      try {
        for (let i = 0; i < pages.length; i++) {
          if (pages.length > 3) label.textContent = `찾는 중… ${i + 1}/${pages.length}`;
          const box = await inkBox(t, pages[i]);
          if (!box) continue;
          const [W, H] = dispSize(pages[i]);
          const m = { l: Math.max(0, box[0] - PAD), t: Math.max(0, box[1] - PAD), r: Math.max(0, W - box[2] - PAD), b: Math.max(0, H - box[3] - PAD) };
          found = found ? { l: Math.min(found.l, m.l), t: Math.min(found.t, m.t), r: Math.min(found.r, m.r), b: Math.min(found.b, m.b) } : m;
        }
      } catch (e) {
        if (e?.code !== 'CANCELED') toastError('내용을 찾지 못했습니다');
      } finally {
        fitting = false;
        fitBtn.disabled = false;
        label.textContent = '내용에 맞추기';
      }
      if (!found) { toast('글자나 그림을 찾지 못했습니다', { kind: 'plain' }); return; }
      st.m = found;
      push();
    };
    const apply = () => {
      if (!has()) return;
      const ids = t.scopeIds(st.scope);
      if (!ids.length) { alertBox('적용할 페이지가 없습니다', '적용 범위를 확인해 주세요.'); return; }
      const m = st.m;
      t.mapPages(ids, p => {
        const [W, H] = dispSize(p);
        const x0 = clamp(m.l, 0, W - 20), y0 = clamp(m.t, 0, H - 20);
        const x1 = clamp(W - m.r, x0 + 20, W), y1 = clamp(H - m.b, y0 + 20, H);
        return Object.assign({}, p, { crop: rectFromDisp(p, [x0, y0, x1, y1]) });
      }, '페이지 자르기');
      st.m = { t: 0, r: 0, b: 0, l: 0 };
      panel.markApplied('crop');
      push();
    };
    foot.appendChild(footRow(applyBtn, resetBtn));
    push();
    return { dispose() { offs.forEach(o => o()); sc.dispose(); } };
  },

  // ───────────── 페이지 번호·머리글 ─────────────
  pnum(panel, body, foot) {
    const t = panel.tab;
    const cur = t.model.pnum;
    const st = Object.assign({ on: true, pos: 'bc', fmt: 'n', start: 1, from: 1, size: 10, margin: 10, color: t.model.hf?.color || '#000000' }, cur ? Object.assign({}, cur, { margin: Math.round(cur.margin / MM) }) : {});
    if (!cur && t.model.hf) st.on = false;
    const hfCur = t.model.hf;
    const hf = { size: hfCur ? hfCur.size : 9, items: {} };
    for (const p of ['tl', 'tc', 'tr', 'bl', 'bc', 'br']) hf.items[p] = '';
    if (hfCur) for (const it of hfCur.items) hf.items[it.pos] = it.text;
    const hfSpec = () => {
      const items = Object.entries(hf.items).filter(([, v]) => v.trim()).map(([pos, text]) => ({ pos, text }));
      return items.length ? { size: hf.size, margin: st.margin * MM, color: st.color, items } : null;
    };
    const pnSpec = () => st.on ? Object.assign({}, st, { margin: st.margin * MM, on: undefined }) : null;
    const push = () => { t.setDraft({ type: 'pnum', scope: 'all', spec: pnSpec(), hf: hfSpec() }); upd(); };
    const posBtns = {};
    const names = { tl: '위 왼쪽', tc: '위 가운데', tr: '위 오른쪽', bl: '아래 왼쪽', bc: '아래 가운데', br: '아래 오른쪽' };
    const posGrid = h('div', { class: 'posgrid' }, ['tl', 'tc', 'tr', 'bl', 'bc', 'br'].map(p => {
      const b = h('button', { type: 'button', class: 'pos pos-' + p, title: names[p], 'aria-label': names[p], onclick: () => { st.pos = p; paint(); push(); } }, h('i'));
      posBtns[p] = b;
      return b;
    }));
    const paint = () => { for (const k in posBtns) posBtns[k].classList.toggle('on', k === st.pos); };
    paint();
    const opts = h('div', { class: 'pn-opts' });
    body.appendChild(checkbox('페이지 번호 넣기', st.on, v => { st.on = v; opts.hidden = !v; push(); }).el);
    opts.hidden = !st.on;
    body.appendChild(opts);
    opts.appendChild(field('위치', posGrid));
    opts.appendChild(field('형식', select(PNUM_FORMATS.map(f => ({ value: f.id, label: f.label })), st.fmt, v => { st.fmt = v; push(); })));
    const n = t.model.pages.length;
    const num = (val, min, max, on) => {
      const el = h('input', { type: 'number', class: 'inp inp-s', min, max, value: val });
      el.addEventListener('input', () => { const v = parseInt(el.value, 10); if (Number.isFinite(v)) { on(clamp(v, min, max)); push(); } });
      return el;
    };
    opts.appendChild(h('div', { class: 'pf pf-2' },
      h('label', null, h('div', { class: 'pf-l' }, '시작 번호'), num(st.start, 0, 99999, v => { st.start = v; })),
      h('label', null, h('div', { class: 'pf-l' }, '시작 페이지'), num(st.from, 1, n, v => { st.from = v; }))));
    opts.appendChild(numField({ label: '크기', min: 6, max: 36, value: st.size, unit: 'pt', onInput: v => { st.size = v; push(); } }).el);
    body.appendChild(numField({ label: '여백', min: 3, max: 60, value: st.margin, unit: 'mm', onInput: v => { st.margin = v; push(); } }).el);
    const color = colorButton(t.app, st.color, c => { st.color = c; push(); });
    body.appendChild(field('색상', color));
    // 머리글·바닥글
    const hfBox = h('div', { class: 'hf' });
    const hfIn = p => {
      const el = h('input', { class: 'inp inp-sm', type: 'text', value: hf.items[p], placeholder: names[p], spellcheck: false, maxLength: 120, 'aria-label': names[p] });
      el.addEventListener('input', () => { hf.items[p] = el.value; push(); fold.setSummary(hfSum(), !!hfSpec()); });
      return el;
    };
    hfBox.append(h('div', { class: 'pf-l' }, '머리글'), h('div', { class: 'hf-row' }, hfIn('tl'), hfIn('tc'), hfIn('tr')),
      h('div', { class: 'pf-l' }, '바닥글'), h('div', { class: 'hf-row' }, hfIn('bl'), hfIn('bc'), hfIn('br')),
      numField({ label: '글자 크기', min: 6, max: 24, value: hf.size, unit: 'pt', onInput: v => { hf.size = v; push(); } }).el,
      h('div', { class: 'pf-h' }, '페이지 번호와 같은 자리에 문구를 넣으면 겹칠 수 있습니다.'));
    const hfSum = () => { const s = hfSpec(); return s ? s.items.length + '곳' : '없음'; };
    const fold = collapsible('머리글·바닥글 문구', hfBox, { summary: hfSum(), open: !!hfCur });
    fold.setSummary(hfSum(), !!hfSpec());
    body.appendChild(fold.el);
    const state = h('div', { class: 'pf-h' });
    body.appendChild(state);
    const applyBtn = button('적용', { kind: 'primary', onClick: () => {
      const d = t.draft;
      if (!d || d.type !== 'pnum') return;
      const had = !!(t.model.pnum || t.model.hf);
      t.setDraft(null);
      t.commit(m => Object.assign({}, m, { pnum: d.spec, hf: d.hf }), false, '페이지 번호·머리글 적용');
      telemetry?.metric('use', 'annot.pnum.' + (!d.spec && !d.hf ? 'remove' : had ? 'change' : 'apply'));
      panel.markApplied('pnum');
      upd();
    } });
    const resetBtn = button('초기화', { title: '적용한 페이지 번호와 머리글·바닥글을 지웁니다', onClick: () => {
      if (t.model.pnum || t.model.hf) {
        telemetry?.metric('use', 'annot.pnum.remove');
        panel.markApplied('pnum');
        t.commit(m => Object.assign({}, m, { pnum: null, hf: null }), false, '페이지 번호·머리글 삭제');
        t.undoToast('페이지 번호를 지웠습니다');
      }
      push();
    } });
    const upd = () => {
      const m = t.model;
      state.textContent = m.pnum || m.hf ? '적용됨: ' + [m.pnum ? '페이지 번호' : '', m.hf ? '머리글·바닥글' : ''].filter(Boolean).join(', ') : '';
      applyBtn.disabled = !(t.draft && t.draft.type === 'pnum') || (!t.draft.spec && !t.draft.hf && !m.pnum && !m.hf);
      resetBtn.disabled = !m.pnum && !m.hf;
    };
    const off = t.on('model', upd);
    foot.appendChild(footRow(applyBtn, resetBtn));
    push();
    return { dispose() { if (popoverOpenFor(color)) closePopover(); off(); } };
  },

  scanClean(panel, body, foot) {
    return buildScanCleanPanel(panel.tab, body, foot, field, scopeControl);
  },

  // ───────────── 글자 인식 (OCR) ─────────────
  // 스캔 쪽 수·인식한 쪽 수, 범위(전체/현재/선택), 다시 인식, 인식 결과 표시, 쪽별 결과 목록
  ocr(panel, body, foot) {
    const t = panel.tab;
    let scope = 'all', force = false, disposed = false, token = 0;
    const key = p => p.src + ':' + p.idx;
    const status = h('div', { class: 'pf-h ocr-status', 'aria-live': 'polite' }, '페이지를 확인하는 중…');
    const bar = h('div', { class: 'ocr-bar' });
    const prog = h('div', { class: 'ocr-prog', hidden: true }, h('div', { class: 'ocr-track' }, bar), h('span', { class: 'ocr-prog-l' }));
    const sc = scopeControl(t, scope, v => { scope = v; });
    const forceBox = checkbox('글자가 있는 페이지도 다시 인식', false, v => { force = v; });
    forceBox.el.title = '이미 인식한 페이지나, 복사하면 이상한 글자가 나오는 PDF도 새로 인식합니다';
    const redrawAll = () => { for (const id of t.viewer.views.keys()) t.viewer.an.redrawPage(id); };
    const show = checkbox('인식 결과 표시', !!t.ocrOverlay, v => { t.ocrOverlay = v; redrawAll(); });
    show.el.title = '인식한 낱말 자리를 연한 상자로 보여 줍니다';
    const list = h('div', { class: 'ocr-list' });
    body.append(status, field('범위', sc.el), h('div', { class: 'ocr-opts' }, forceBox.el, show.el), prog,
      h('div', { class: 'pf-l ocr-list-h' }, '페이지별 결과'), list);
    const startBtn = button('인식 시작', { kind: 'primary', icon: 'docText', onClick: () => start() });
    const stopBtn = button('중지', { onClick: () => t.stopOcr() });
    foot.append(footRow(startBtn, stopBtn));
    const pagesInScope = () => scope === 'cur' ? [t.model.pages[t.cur]].filter(Boolean)
      : scope === 'sel' ? t.model.pages.filter(p => t.sel.has(p.id)) : t.model.pages;
    const start = () => {
      const pages = pagesInScope();
      if (!pages.length) return;
      panel.markApplied('ocr');
      t.recognizePages(pages, force);
      paintBusy();
    };
    const paintBusy = () => {
      const busy = !!t.ocrTask;
      startBtn.disabled = busy;
      stopBtn.hidden = !busy;
      prog.hidden = !busy;
    };
    const onProgress = (i, n) => {
      paintBusy();
      if (!n) return;
      bar.style.width = Math.round(i / n * 100) + '%';
      prog.lastChild.textContent = `${i} / ${n}페이지 인식 중`;
    };
    // 쪽 상태: done(인식함) · empty(인식했지만 글자 없음) · scan(아직) · text(글자 있음)
    const refresh = async () => {
      const my = ++token, pages = t.model.pages, rows = [];
      let scans = 0, done = 0, texts = 0;
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i], o = t.ocrPages.get(key(p));
        let state;
        if (o) state = o.data ? 'done' : 'empty';
        else {
          let scan = t.scanPages.get(key(p));
          if (scan === undefined) {
            try { scan = await t.isScanPage(p); } catch (e) { scan = false; }
            if (my !== token || disposed) return;
            if ((i & 31) === 31) status.textContent = `페이지를 확인하는 중… ${i + 1}/${pages.length}`;
          }
          state = scan ? 'scan' : 'text';
        }
        if (state === 'done' || state === 'empty') done++;
        if (state !== 'text' || o) scans++;
        if (state === 'text') { texts++; continue; }
        rows.push({ i, p, state, words: o?.data ? o.data.lines.reduce((n, l) => n + l.length, 0) : 0 });
      }
      if (my !== token || disposed) return;
      status.textContent = !scans ? `스캔한 페이지가 없습니다 · 모든 페이지(${pages.length}페이지)에 글자가 있습니다`
        : `스캔한 ${scans}페이지 중 ${done}페이지 인식함` + (texts ? ` · 글자 있는 ${texts}페이지` : '');
      const label = { done: '인식함', empty: '글자를 찾지 못함', scan: '아직 인식하지 않음' };
      list.replaceChildren(...rows.slice(0, 500).map(r => h('div', { class: 'ocr-row ' + r.state, role: 'button', tabIndex: 0,
        title: '눌러서 그 페이지로 이동', onclick: () => t.jump(t.indexOf(r.p.id)) },
        h('b', null, (r.i + 1) + '페이지'),
        h('span', null, label[r.state] + (r.words ? ` · 낱말 ${r.words}개` : '')),
        iconButton('refresh', '이 페이지 다시 인식', e => { e.stopPropagation(); panel.markApplied('ocr'); t.recognizePages([r.p], true); paintBusy(); }),
        r.state === 'done' || r.state === 'empty' ? iconButton('delete', '인식 결과 지우기', e => { e.stopPropagation(); t.clearOcr(r.p); }) : null)),
        ...(rows.length > 500 ? [h('div', { class: 'pf-h' }, `처음 500페이지만 보입니다`)] : []));
      if (!rows.length) list.replaceChildren(h('div', { class: 'pf-h' }, '스캔한 페이지가 없습니다.'));
      paintBusy();
    };
    const refreshSoon = rafThrottle(() => refresh());
    const offs = [t.on('ocr', refreshSoon), t.on('info', refreshSoon), t.on('model', refreshSoon), t.on('ocrprogress', onProgress)];
    refresh();
    paintBusy();
    return { dispose() { disposed = true; token++; sc.dispose(); offs.forEach(off => off()); } };
  },

  // ───────────── 문서 내 이미지 ─────────────
  images(panel, body, foot) {
    const t = panel.tab;
    const items = [];
    const urls = [];
    let job = null;
    const listEl = h('div', { class: 'imgs' });
    const status = h('div', { class: 'pf-h', 'aria-live': 'polite' }, '문서에서 이미지를 찾는 중…');
    const all = checkbox('모두 선택', true, v => { for (const it of items) { it.on = v; it.chk.checked = v; it.el.classList.toggle('on', v); } upd(); });
    body.append(h('div', { class: 'rp-row' }, all.el, status), listEl);
    const saveBtn = button('저장', { kind: 'primary wide', icon: 'save', onClick: () => {
      const keys = items.filter(i => i.on).map(i => i.key);
      if (keys.length) { panel.markApplied('images'); saver.extractImages(t, saveBtn, keys); }
    } });
    const upd = () => {
      const n = items.filter(i => i.on).length;
      saveBtn.querySelector('.btn-l').textContent = n ? `선택한 이미지 ${n}개 저장` : '저장';
      saveBtn.disabled = !n;
      all.input.checked = items.length > 0 && n === items.length;
      all.input.indeterminate = n > 0 && n < items.length;
    };
    // 원본 이미지(복사·끌어내기·크게 보기): 필요할 때 그 이미지만 꺼내고 기억한다.
    const full = new Map();
    const fullImage = key => {
      if (!full.has(key)) {
        full.set(key, (async () => {
          const spec = await t.buildSpec(t.model.pages, { only: [key] });
          delete spec.font;
          let got = null;
          await runJob('images', spec, { onPart: part => { got = got || { bytes: part.bytes, ext: part.meta.ext, meta: part.meta }; } }).promise;
          if (!got) throw new Error('이미지를 꺼내지 못했습니다.');
          return got;
        })());
        full.get(key).catch(() => full.delete(key));
      }
      return full.get(key);
    };
    const asPng = async img => {
      if (img.ext === 'png') return img.bytes;
      const bmp = await createImageBitmap(new Blob([img.bytes], { type: 'image/jpeg' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d').drawImage(bmp, 0, 0);
      bmp.close();
      return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    };
    const copyImage = async it => {
      telemetry?.metric('use', 'images.act.copy1');
      panel.markApplied('images');
      try {
        const ok = await window.native.copyImage(await asPng(await fullImage(it.key)));
        telemetry?.metric('use', ok ? 'images.res.done' : 'images.res.fail');
        if (ok) toast('이미지를 복사했습니다');
        else toastError('이미지를 복사하지 못했습니다');
      } catch (e) {
        telemetry?.metric('use', 'images.res.fail');
        if (e.code !== 'ENGINE_TIMEOUT') toastError('이미지를 복사하지 못했습니다');
      }
    };
    const preview = async it => {
      try {
        const img = await fullImage(it.key);
        const url = URL.createObjectURL(new Blob([img.bytes], { type: img.ext === 'png' ? 'image/png' : 'image/jpeg' }));
        const dlg = openDialog({ cls: 'img-preview', title: `${it.page}페이지 이미지 · ${it.w} × ${it.h}px`,
          content: h('img', { src: url, alt: `${it.page}페이지 이미지` }),
          buttons: [{ label: '닫기', value: null, kind: 'primary' }, { label: '복사', value: 'copy' }] });
        dlg.result.then(v => { URL.revokeObjectURL(url); if (v === 'copy') copyImage(it); });
      } catch (e) { if (e.code !== 'ENGINE_TIMEOUT') toastError('이미지를 열지 못했습니다'); }
    };
    const add = (bytes, meta) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      urls.push(url);
      const chk = h('input', { type: 'checkbox', checked: true, 'aria-label': `${meta.page}페이지 이미지 선택` });
      const it = { key: meta.key, pageId: meta.pageId, page: meta.page, w: meta.w, h: meta.h, thumb: bytes, on: true, chk };
      const el = h('div', { class: 'img-it on', draggable: true,
        title: `${meta.page}페이지 · ${meta.w} × ${meta.h}px\n누르면 그 페이지로 이동 · 두 번 누르면 크게 보기 · 끌어서 바탕화면에 저장` },
        h('div', { class: 'img-th' }, h('img', { src: url, alt: '', draggable: false }), h('label', { class: 'img-ck' }, chk)),
        h('div', { class: 'img-cap' }, h('b', null, meta.page + '페이지'), h('span', null, `${meta.w}×${meta.h}`)));
      it.el = el;
      chk.addEventListener('click', e => e.stopPropagation());
      chk.addEventListener('change', () => { it.on = chk.checked; el.classList.toggle('on', it.on); upd(); });
      el.addEventListener('click', () => { const i = t.indexOf(it.pageId); if (i >= 0) t.jump(i); });
      el.addEventListener('dblclick', () => preview(it));
      el.addEventListener('contextmenu', e => {
        e.preventDefault();
        showMenu([
          { label: '이미지 복사', icon: 'copy', onClick: () => copyImage(it) },
          { label: '크게 보기', icon: 'zoomIn', onClick: () => preview(it) },
          '-',
          { label: '이 이미지 저장…', icon: 'save', onClick: () => { panel.markApplied('images'); saver.extractImages(t, saveBtn, [it.key]); } }
        ], { x: e.clientX, y: e.clientY });
      });
      el.addEventListener('dragstart', async e => {
        e.preventDefault();
        try {
          const image = await fullImage(it.key);
          const name = `${stripExt(t.name)}_p${String(it.page).padStart(3, '0')}_${image.meta.n}.${image.ext}`;
          await window.native.dragImage(name, image.bytes, it.thumb);
        } catch (e) { if (e.code !== 'ENGINE_TIMEOUT') toastError('이미지를 끌어내지 못했습니다'); }
      });
      items.push(it);
      listEl.appendChild(el);
      upd();
    };
    (async () => {
      try {
        const spec = await t.buildSpec(t.model.pages, {});
        delete spec.font;
        job = runJob('imageList', spec, {
          onProgress: p => { status.textContent = `찾는 중… ${Math.round(p * 100)}% · ${items.length}개`; },
          onPart: part => add(part.bytes, part.meta)
        });
        t.jobBegin();
        await job.promise.finally(() => t.jobEnd());
        status.textContent = items.length ? `이미지 ${items.length}개` : '이 문서에는 이미지가 없습니다.';
      } catch (e) {
        if (e.code !== 'CANCELED') status.textContent = '이미지를 찾지 못했습니다.';
      }
    })();
    foot.appendChild(saveBtn);
    upd();
    return { dispose() { if (job) job.cancel(); for (const u of urls) URL.revokeObjectURL(u); } };
  },

  // ───────────── 저장 ─────────────
  save(panel, body, foot) {
    const t = panel.tab;
    const main = t.sources.get(t.mainSrc);
    const enc = !!(main && main.encrypted);
    const st = { level: 'none', jobs: [], model: null, sec: enc ? 'keep' : 'none', flatten: false, strip: false };
    const change = h('div', { class: 'chg-box' });
    const paintChange = () => {
      const s = t.changeSummary();
      clear(change);
      change.append(icon(s.length ? 'docText' : 'checkCircle', 16), h('span', null, s.length ? s.join(' · ') : '바뀐 내용이 없습니다'));
    };
    body.appendChild(change);

    // 압축
    const cards = {};
    const defs = [
      { id: 'none', title: '압축 안 함', desc: '이미지를 그대로 둡니다.' },
      { id: 'basic', title: '기본 압축', desc: '화질을 거의 유지합니다. 이미지를 150dpi로 맞춰 화면과 일반 인쇄에 알맞습니다.' },
      { id: 'strong', title: '강력 압축', desc: '용량을 가장 작게 줄입니다. 이미지를 96dpi로 낮춰 사진이 흐려질 수 있습니다.' }
    ];
    const cbox = h('div');
    const orig = h('div', { class: 'pf-h' });
    cbox.appendChild(orig);
    for (const d of defs) {
      const est = h('div', { class: 'cc-est' });
      const el = h('button', { type: 'button', class: 'ccard', role: 'radio', onclick: () => { st.level = d.id; paintC(); } },
        h('span', { class: 'cc-radio' }), h('span', { class: 'cc-main' }, h('b', null, d.title), h('small', null, d.desc), est));
      cards[d.id] = { el, est };
      cbox.appendChild(el);
    }
    const levelName = { none: '안 함', basic: '기본', strong: '강력' };
    const paintC = () => {
      for (const k in cards) { cards[k].el.classList.toggle('on', k === st.level); cards[k].el.setAttribute('aria-checked', String(k === st.level)); }
      cFold.setSummary(levelName[st.level], st.level !== 'none');
    };
    let estToken = 0, disposed = false;
    const cancelEst = () => { estToken++; for (const j of st.jobs) j.cancel(); st.jobs = []; };
    const estimate = async () => {
      cancelEst();
      const token = estToken;
      st.model = t.model;
      const size = t.fileSize || 0;
      orig.textContent = '현재 파일 ' + fmtBytes(size) + (t.dirty ? ' (편집 내용 반영 전)' : '');
      for (const d of defs) {
        if (d.id === 'none') continue;
        cards[d.id].est.textContent = '예상 용량 계산 중…';
        cards[d.id].est.classList.remove('good');
      }
      for (const d of defs) {
        if (d.id === 'none') continue;
        if (disposed || token !== estToken || st.model !== t.model) return;
        let counted = false;
        try {
          const spec = await t.buildSpec(t.model.pages, { compress: d.id });
          if (disposed || token !== estToken || st.model !== t.model) return;
          const job = runJob('save', spec, {});
          st.jobs.push(job);
          t.jobBegin();
          counted = true;
          const r = await job.promise;
          if (disposed || token !== estToken || st.model !== t.model) return;
          const n = r.bytes.length;
          const pct = size ? Math.round((1 - n / size) * 100) : 0;
          cards[d.id].est.textContent = `예상 ${fmtBytes(n)}` + (size ? (pct > 0 ? ` (${pct}% 감소)` : ' (줄어들지 않음)') : '');
          cards[d.id].est.classList.toggle('good', pct > 0);
        } catch (e) {
          if (e.code !== 'CANCELED' && !disposed && token === estToken) cards[d.id].est.textContent = '예상 용량을 계산하지 못했습니다';
        } finally {
          if (counted) t.jobEnd();
        }
      }
    };
    const cFold = collapsible('PDF 압축', cbox, {
      summary: '안 함',
      onToggle: open => {
        if (open) { if (st.model !== t.model) estimate(); }
        else if (st.jobs.length) { cancelEst(); st.model = null; }
      }
    });
    body.appendChild(cFold.el);
    paintC();

    // 암호
    const pw1 = h('input', { class: 'inp', type: 'password', placeholder: '열기 암호', autocomplete: 'new-password', 'aria-label': '열기 암호' });
    const pw2 = h('input', { class: 'inp', type: 'password', placeholder: '암호 확인', autocomplete: 'new-password', 'aria-label': '암호 확인' });
    const own = h('input', { class: 'inp', type: 'password', placeholder: '권한 암호(제한을 풀 때 쓰는 암호)', autocomplete: 'new-password', 'aria-label': '권한 암호' });
    const show = checkbox('암호 표시', false, v => { pw1.type = pw2.type = own.type = v ? 'text' : 'password'; });
    const perm = { print: false, copy: false, edit: false };
    const permBox = h('div', { class: 'pf-stack' }, own,
      h('div', { class: 'pf-l' }, '허용할 작업'),
      checkbox('인쇄', false, v => { perm.print = v; }).el, checkbox('글자 복사', false, v => { perm.copy = v; }).el, checkbox('편집·주석', false, v => { perm.edit = v; }).el,
      h('div', { class: 'pf-h' }, '제한은 표준을 따르는 PDF 프로그램에서만 지켜집니다. 내용을 숨기려면 열기 암호를 쓰세요.'));
    const setBox = h('div', { class: 'pf-stack' }, pw1, pw2);
    const err = h('div', { class: 'form-err', hidden: true });
    const secOpts = enc
      ? [{ value: 'keep', label: '그대로' }, { value: 'set', label: '변경' }, { value: 'perm', label: '권한만' }, { value: 'remove', label: '해제' }]
      : [{ value: 'none', label: '없음' }, { value: 'set', label: '열기 암호' }, { value: 'perm', label: '권한 제한' }];
    const secName = { keep: '그대로', none: '없음', set: '열기 암호', perm: '권한 제한', remove: '해제' };
    const paintS = () => {
      setBox.hidden = st.sec !== 'set';
      permBox.hidden = st.sec !== 'perm';
      show.el.hidden = st.sec !== 'set' && st.sec !== 'perm';
      err.hidden = true;
      sFold.setSummary(secName[st.sec], st.sec !== 'keep' && st.sec !== 'none');
    };
    const sbox = h('div', null,
      h('div', { class: 'note' }, icon(enc ? 'lock' : 'unlock', 16), h('span', null, enc ? '이 문서는 암호로 보호되어 있습니다.' : '이 문서에는 암호가 없습니다.')),
      segmented(secOpts, st.sec, v => { st.sec = v; paintS(); }, { cls: 'seg-fill' }).el,
      setBox, permBox, show.el, err,
      h('div', { class: 'pf-h' }, 'AES-256으로 암호화합니다. 암호를 잊으면 문서를 열 수 없으니 따로 보관하세요.'));
    const sFold = collapsible('파일 암호 설정', sbox, { summary: secName[st.sec] });
    body.appendChild(sFold.el);
    paintS();

    // 제출용 정리
    const clBox = h('div', { class: 'pf-stack' },
      checkbox('주석을 본문에 합치기', false, v => { st.flatten = v; paintCl(); }).el,
      h('div', { class: 'pf-h' }, '펜·형광펜·도형·메모·텍스트가 페이지 그림의 일부가 되어 다른 프로그램에서도 지우거나 고칠 수 없습니다.'),
      checkbox('숨은 정보 제거', false, v => { st.strip = v; paintCl(); }).el,
      h('div', { class: 'pf-h' }, '제목·작성자 같은 문서 속성, XMP 정보, 첨부 파일, 스크립트를 지웁니다.'));
    const paintCl = () => clFold.setSummary(st.flatten || st.strip ? [st.flatten ? '주석 합침' : '', st.strip ? '정보 제거' : ''].filter(Boolean).join(', ') : '안 함', st.flatten || st.strip);
    const clFold = collapsible('제출용 정리', clBox, { summary: '안 함' });
    body.appendChild(clFold.el);
    paintCl();

    body.appendChild(h('div', { class: 'pf' }, button('페이지를 이미지로 저장…', { icon: 'image', kind: 'wide left', onClick: () => { panel.markApplied('save'); saver.exportImages(t, null); } })));

    const extra = () => {
      err.hidden = true;
      const ex = {};
      if (st.level !== 'none') {
        ex.compress = st.level;
      }
      const fail = msg => { err.textContent = msg; err.hidden = false; sFold.setOpen(true); return false; };
      const bad = s => /[,\s]/.test(s) ? '암호에 쉼표와 공백은 쓸 수 없습니다.' : s.length > 60 ? '암호는 60자 이하로 입력해 주세요.' : '';
      if (st.sec === 'remove') ex.security = { mode: 'remove' };
      else if (st.sec === 'set') {
        const a = pw1.value, b = pw2.value;
        if (!a) return fail('암호를 입력해 주세요.');
        if (a !== b) return fail('두 암호가 서로 다릅니다.');
        if (bad(a)) return fail(bad(a));
        ex.security = { mode: 'set', user: a };
      } else if (st.sec === 'perm') {
        const o = own.value;
        if (!o) return fail('권한 암호를 입력해 주세요.');
        if (bad(o)) return fail(bad(o));
        ex.security = { mode: 'set', user: '', owner: o, perms: Object.assign({}, perm) };
      }
      if (st.flatten || st.strip) ex.clean = { flatten: st.flatten, strip: st.strip };
      return ex;
    };
    const overBtn = button('기존 파일에 저장', { title: '지금 파일에 덮어씁니다 (Ctrl+Shift+S)', onClick: () => { const ex = extra(); if (ex !== false) { panel.markApplied('save'); saver.saveOverwrite(t, overBtn, ex); } } });
    const asBtn = button('다른 이름으로 저장', { kind: 'primary', icon: 'save', title: '새 이름과 위치를 고릅니다 (Alt+V)', onClick: () => { const ex = extra(); if (ex !== false) { panel.markApplied('save'); saver.saveAs(t, asBtn, ex); } } });
    foot.appendChild(footRow(asBtn, overBtn));
    foot.appendChild(button('한글(HWPX)로 저장…', { kind: 'wide', icon: 'doc',
      onClick: () => { panel.markApplied('save'); saver.saveHwpx(t, t.saveBtn.main); } }));
    const off = t.on('model', () => { paintChange(); if (cFold.open && st.model !== t.model && !t.loading) estimate(); });
    paintChange();
    return { extra, dispose() { disposed = true; off(); cancelEst(); } };
  },

  // ───────────── 모아 찍기·포스터 인쇄 ─────────────
  printNup(panel, body, foot) { return buildPrintPanel(panel, body, foot, 'nup'); },
  printTile(panel, body, foot) { return buildPrintPanel(panel, body, foot, 'tile'); },

  // ───────────── 분할 ─────────────
  split(panel, body, foot) {
    const t = panel.tab;
    const listEl = h('div', { class: 'parts' });
    let parts = [];
    const every = h('input', { type: 'number', class: 'inp inp-s', min: 1, max: 9999, value: 1, 'aria-label': '몇 페이지마다' });
    const setEvery = () => {
      const k = clamp(parseInt(every.value, 10) || 1, 1, 9999);
      t.split.cuts.clear();
      t.model.pages.forEach((p, i) => { if ((i + 1) % k === 0 && i < t.model.pages.length - 1) t.split.cuts.add(p.id); });
      t.split.dirty = t.split.cuts.size > 0;
      t.emit('split');
    };
    body.appendChild(h('div', { class: 'pf-h' }, '전체보기에서 페이지 사이의 가위를 눌러 나눌 위치를 정합니다.'));
    body.appendChild(h('div', { class: 'pf pf-inline' }, every, h('span', null, '페이지마다'), button('나누기', { onClick: setEvery }),
      button('지우기', { onClick: () => { t.split.cuts.clear(); t.split.dirty = false; t.emit('split'); } })));
    body.appendChild(h('div', { class: 'pf-l' }, '저장할 파일'));
    body.appendChild(listEl);
    const saveBtn = button('저장', { kind: 'primary wide', icon: 'save', onClick: () => {
      const chosen = parts.filter(p => p.on);
      if (!chosen.length) return alertBox('저장할 파일이 없습니다', '목록에서 저장할 파일을 하나 이상 선택하세요.');
      saver.splitSave(t, chosen.map(p => ({ name: p.name, ids: p.ids })), saveBtn);
    } });
    const rebuild = () => {
      const pages = t.model.pages, stem = stripExt(t.name);
      parts = [];
      let cur = [];
      pages.forEach((p, i) => {
        cur.push(p.id);
        if (t.split.cuts.has(p.id) || i === pages.length - 1) {
          const a = i - cur.length + 2, b = i + 1;
          parts.push({ ids: cur, on: true, range: a === b ? `${a}페이지` : `${a}–${b}페이지 (${cur.length}페이지)` });
          cur = [];
        }
      });
      const w = Math.max(2, String(parts.length).length);
      parts.forEach((p, k) => { p.name = `${stem}_${String(k + 1).padStart(w, '0')}.pdf`; });
      clear(listEl);
      if (parts.length < 2) {
        listEl.appendChild(h('div', { class: 'parts-empty' }, '아직 나눌 위치가 없습니다.'));
      } else {
        parts.forEach(p => {
          const c = checkbox('', true, v => { p.on = v; updBtn(); });
          listEl.appendChild(h('label', { class: 'part' }, c.input, h('span', { class: 'part-n', title: p.name }, p.name), h('span', { class: 'part-r' }, p.range)));
        });
      }
      updBtn();
    };
    const updBtn = () => {
      const n = parts.length < 2 ? 0 : parts.filter(p => p.on).length;
      saveBtn.querySelector('.btn-l').textContent = n ? `파일 ${n}개 저장` : '저장';
      saveBtn.disabled = n === 0;
      saveBtn.title = n ? '' : '먼저 페이지 사이를 잘라 나눌 위치를 정하세요';
    };
    const offs = [t.on('split', rebuild), t.on('model', rebuild)];
    rebuild();
    foot.appendChild(saveBtn);
    return { dispose() { offs.forEach(f => f()); } };
  },

  // ───────────── 추출 ─────────────
  extract(panel, body, foot) {
    const t = panel.tab;
    const st = { separate: false };
    const info = h('div', { class: 'note' });
    body.appendChild(h('div', { class: 'pf-h' }, '전체보기에서 추출할 페이지를 고르세요. 썸네일을 누르면 한 페이지만, 체크 표시를 누르면 여러 페이지를 고릅니다. 위쪽 범위 칸에 1-3, 7처럼 입력해도 됩니다.'));
    body.appendChild(info);
    body.appendChild(checkbox('페이지마다 따로 저장', false, v => { st.separate = v; }).el);
    const saveBtn = button('추출하여 저장', { kind: 'primary wide', icon: 'docArrow', onClick: () => {
      const ids = t.scopeIds('sel');
      if (!ids.length) return;
      if (st.separate && ids.length > 1) {
        const stem = stripExt(t.name), w = String(t.model.pages.length).length;
        saver.splitSave(t, ids.map(id => ({ ids: [id], name: `${stem}_p${String(t.indexOf(id) + 1).padStart(w, '0')}.pdf` })), saveBtn);
      } else saver.exportPdf(t, ids, saveBtn);
    } });
    const upd = () => {
      const n = t.sel.size;
      clear(info);
      info.appendChild(icon('docMulti', 16));
      info.appendChild(h('span', null, n ? `${n}페이지 선택됨` : '선택한 페이지가 없습니다'));
      saveBtn.disabled = n === 0;
      saveBtn.title = n ? '' : '추출할 페이지를 먼저 선택하세요';
    };
    const offs = [t.on('sel', upd), t.on('model', upd)];
    upd();
    foot.appendChild(saveBtn);
    return { dispose() { offs.forEach(f => f()); } };
  }
};

function buildPrintPanel(panel, body, foot, mode) {
  const t = panel.tab;
  const n = t.model.pages.length;
  const st = Object.assign({ range: 'all', dpi: 200, nup: 2, order: 'h', border: true, tile: '2x2', overlap: 5, paper: 'a4', orient: 'auto' }, t.app.settings.print || {});
  st.range = 'all';
  st.layout = mode;
  const remember = () => { const { range, layout, ...keep } = st; t.app.saveSetting('print', keep); };
  const custom = h('input', { class: 'inp inp-sm', type: 'text', placeholder: '예: 1-3, 5', spellcheck: false, 'aria-label': '인쇄할 페이지' });
  const err = h('div', { class: 'form-err', hidden: true }, '페이지 범위를 확인해 주세요.');
  const name = 'pr' + mode + t.id;
  const radios = {
    all: checkbox(`전체 (${n}페이지)`, true, () => { st.range = 'all'; }, { radio: true, name }),
    cur: checkbox(`현재 페이지 (${t.cur + 1}페이지)`, false, () => { st.range = 'cur'; }, { radio: true, name }),
    sel: checkbox(`선택한 페이지 (${t.sel.size}페이지)`, false, () => { st.range = 'sel'; }, { radio: true, name, disabled: t.sel.size === 0 }),
    custom: checkbox('직접 입력', false, () => { st.range = 'custom'; custom.focus(); }, { radio: true, name })
  };
  custom.addEventListener('focus', () => { radios.custom.input.checked = true; st.range = 'custom'; });
  body.appendChild(field('인쇄 범위', h('div', { class: 'form-col' }, radios.all.el, radios.cur.el, radios.sel.el, h('div', { class: 'form-inline' }, radios.custom.el, custom), err)));

  const diagram = h('div', { class: 'pr-dia', 'aria-hidden': 'true' });
  if (mode === 'nup') {
    body.appendChild(h('div', null,
      field('한 장에', select([2, 4, 6, 9, 16].map(v => ({ value: v, label: v + '페이지' })), st.nup, v => { st.nup = Number(v); paint(); })),
      field('순서', segmented([{ value: 'h', label: '가로 먼저' }, { value: 'v', label: '세로 먼저' }], st.order, v => { st.order = v; paint(); }).el),
      checkbox('페이지 테두리', st.border, v => { st.border = v; paint(); }).el));
  } else {
    body.appendChild(h('div', null,
      field('나눌 장 수', select([{ value: '1x2', label: '2장 (1×2)' }, { value: '2x2', label: '4장 (2×2)' }, { value: '3x3', label: '9장 (3×3)' }], st.tile, v => { st.tile = v; paint(); })),
      field('겹침', segmented([{ value: 0, label: '없음' }, { value: 5, label: '5mm' }, { value: 10, label: '10mm' }], st.overlap, v => { st.overlap = v; paint(); }).el,
        '이어 붙일 때 풀칠할 수 있도록 장 사이를 겹쳐 찍습니다.')));
  }
  body.appendChild(h('div', { class: 'pf pf-2' },
    h('label', null, h('div', { class: 'pf-l' }, '용지'), select([{ value: 'a4', label: 'A4' }, { value: 'a3', label: 'A3' }, { value: 'letter', label: 'Letter' }], st.paper, v => { st.paper = v; paint(); })),
    h('label', null, h('div', { class: 'pf-l' }, '방향'), select([{ value: 'auto', label: '자동' }, { value: 'portrait', label: '세로' }, { value: 'landscape', label: '가로' }], st.orient, v => { st.orient = v; paint(); }))));
  body.appendChild(diagram);
  body.appendChild(field('품질', select([{ value: 150, label: '보통 (150 dpi)' }, { value: 200, label: '선명 (200 dpi)' }, { value: 300, label: '고품질 (300 dpi)' }], st.dpi, v => { st.dpi = Number(v); remember(); })));
  body.appendChild(h('div', { class: 'pf-h' }, '편집한 내용(마스킹·주석 포함)이 그대로 인쇄됩니다. 다음 단계의 Windows 인쇄 창에서 프린터와 매수를 고릅니다.'));

  const paint = () => {
    const p = t.model.pages[t.cur];
    if (p) {
      const plan = saver.printPlan(st, [dispSize(p)]);
      const sheet = plan.sheet, k = 112 / Math.max(sheet[0], sheet[1]);
      const sw = sheet[0] * k, sh = sheet[1] * k;
      let inner = '';
      if (mode === 'nup') {
        plan.cells.forEach((c, i) => {
          inner += `<rect x="${c.x * k}" y="${c.y * k}" width="${c.w * k}" height="${c.h * k}" class="d-cell"/><text x="${(c.x + c.w / 2) * k}" y="${(c.y + c.h / 2) * k + 4}" class="d-num">${i + 1}</text>`;
        });
        inner = `<rect x="0" y="0" width="${sw}" height="${sh}" class="d-sheet"/>` + inner;
        diagram.innerHTML = `<svg viewBox="-2 -2 ${sw + 4} ${sh + 4}" width="${sw + 4}" height="${sh + 4}">${inner}</svg><span>용지 1장에 ${st.nup}페이지 · ${sheet[0] > sheet[1] ? '가로' : '세로'}</span>`;
      } else {
        const [c, r] = plan.grid;
        const gap = 4, total = Math.max(c * sw + (c - 1) * gap, r * sh + (r - 1) * gap), s2 = 150 / total;
        let x = 0;
        for (let j = 0; j < r; j++) for (let i = 0; i < c; i++) {
          x++;
          inner += `<rect x="${i * (sw + gap) * s2}" y="${j * (sh + gap) * s2}" width="${sw * s2}" height="${sh * s2}" class="d-sheet"/><text x="${(i * (sw + gap) + sw / 2) * s2}" y="${(j * (sh + gap) + sh / 2) * s2 + 4}" class="d-num">${x}</text>`;
        }
        const W = c * sw + (c - 1) * gap, H = r * sh + (r - 1) * gap;
        diagram.innerHTML = `<svg viewBox="-2 -2 ${W * s2 + 4} ${H * s2 + 4}" width="${W * s2 + 4}" height="${H * s2 + 4}">${inner}</svg><span>한 페이지를 용지 ${c * r}장에 크게</span>`;
      }
    }
    remember();
  };
  paint();
  const printBtn = button('인쇄…', { kind: 'primary wide', icon: 'print', onClick: () => {
    let idxs;
    err.hidden = true;
    if (st.range === 'all') idxs = t.model.pages.map((p, i) => i);
    else if (st.range === 'cur') idxs = [t.cur];
    else if (st.range === 'sel') idxs = t.model.pages.map((p, i) => t.sel.has(p.id) ? i : -1).filter(i => i >= 0);
    else idxs = saver.parseRange(custom.value, t.model.pages.length);
    if (!idxs || !idxs.length) { err.hidden = false; return; }
    panel.markApplied(mode === 'nup' ? 'printNup' : 'printTile');
    saver.printRun(t, { idxs, dpi: st.dpi, layout: Object.assign({}, st, { layout: mode }) }, printBtn);
  } });
  foot.appendChild(printBtn);
  const off = t.on('sel', () => {
    radios.sel.el.querySelector('span').textContent = `선택한 페이지 (${t.sel.size}페이지)`;
    radios.sel.input.disabled = t.sel.size === 0;
    if (!t.sel.size && st.range === 'sel') { radios.all.input.checked = true; st.range = 'all'; }
  });
  const off2 = t.on('cur', () => { radios.cur.el.querySelector('span').textContent = `현재 페이지 (${t.cur + 1}페이지)`; paint(); });
  return { dispose() { off(); off2(); } };
}
