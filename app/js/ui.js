// 공용 UI 도우미: 요소 생성, 아이콘, 메뉴, 대화상자, 알림 바, 값 입력 컨트롤.
import { ICONS } from './icons.js';
import { hexToRgb, rgbToHex } from './engine/shared.js';
import { canReport, telemetry } from './telemetry.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function icon(name, size) {
  const def = ICONS[name] || ICONS.doc;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${def[0]} ${def[0]}`);
  svg.setAttribute('width', size || def[0]);
  svg.setAttribute('height', size || def[0]);
  svg.setAttribute('aria-hidden', 'true');
  // 아이콘 경로에는 색이 없으므로 글자색을 따르게 한다(파란 버튼 위에서는 흰색).
  svg.setAttribute('fill', 'currentColor');
  svg.classList.add('ic');
  svg.innerHTML = def[1];
  return svg;
}

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && k !== 'list' && k !== 'form') { try { el[k] = v; } catch (e) { el.setAttribute(k, v); } }
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, kids);
  return el;
}

export function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.appendChild(typeof k === 'object' ? k : document.createTextNode(String(k)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

let _uid = 0;
export const uid = (p = 'u') => p + (++_uid).toString(36) + Math.floor(Math.random() * 1e6).toString(36);

export function debounce(fn, ms) {
  let t = 0;
  const f = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  f.cancel = () => clearTimeout(t);
  f.flush = (...a) => { clearTimeout(t); fn(...a); };
  return f;
}

export function rafThrottle(fn) {
  let id = 0, last = null;
  return (...a) => {
    last = a;
    if (id) return;
    id = requestAnimationFrame(() => { id = 0; fn(...last); });
  };
}

export class Emitter {
  constructor() { this._l = new Map(); }
  on(ev, fn) {
    if (!this._l.has(ev)) this._l.set(ev, new Set());
    this._l.get(ev).add(fn);
    return () => this._l.get(ev).delete(fn);
  }
  emit(ev, ...a) {
    const s = this._l.get(ev);
    if (s) for (const fn of [...s]) fn(...a);
  }
}

export function fmtBytes(n) {
  if (n == null || isNaN(n)) return '';
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + 'KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + 'MB';
  return (n / 1073741824).toFixed(2) + 'GB';
}

export function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const p = n => String(n).padStart(2, '0');
  const time = p(d.getHours()) + ':' + p(d.getMinutes());
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= day0) return '오늘 ' + time;
  if (ms >= day0 - 86400000) return '어제 ' + time;
  if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '월 ' + d.getDate() + '일';
  return d.getFullYear() + '. ' + (d.getMonth() + 1) + '. ' + d.getDate() + '.';
}

export function pdfDate(s) {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(s || '');
  if (!m) return s || '';
  return `${m[1]}-${m[2] || '01'}-${m[3] || '01'} ${m[4] || '00'}:${m[5] || '00'}`;
}

export function baseName(p) {
  return String(p || '').replace(/^.*[\\/]/, '');
}
export function dirName(p) {
  const m = /^(.*)[\\/][^\\/]*$/.exec(String(p || ''));
  return m ? m[1] : '';
}
export function stripExt(n) {
  return String(n || '').replace(/\.[^.\\/]+$/, '');
}
export function extOf(n) {
  const m = /\.([^.\\/]+)$/.exec(String(n || ''));
  return m ? m[1].toLowerCase() : '';
}
export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp'];
export const isImagePath = p => IMAGE_EXTS.includes(extOf(p));
export const isPdfPath = p => extOf(p) === 'pdf';
export const HWP_EXTS = ['hwp', 'hwpx'];
export const HWP_FILTER = { name: '한글 문서', extensions: HWP_EXTS };
export const isHwpPath = p => HWP_EXTS.includes(extOf(p));
export const FILE_TOO_LARGE_MESSAGE = '파일이 너무 커서 열 수 없어요(1GB 넘음).';
export const HWP_ERRORS = {
  nohwp: '한글(한컴오피스)이 설치되어 있지 않아 변환할 수 없습니다',
  open: '한글 문서를 열 수 없습니다.',
  save: 'PDF를 저장할 수 없습니다.',
  'timeout-init': '한글을 시작하지 못했습니다. 한글을 모두 닫고 다시 해 보세요.',
  'timeout-open': '한글에서 문서를 여는 데 너무 오래 걸립니다. 암호·배포용 문서인지, 한글에 확인 창이 떠 있는지 보세요.',
  'timeout-save': 'PDF로 저장하는 데 너무 오래 걸립니다.',
  timeout: '한글에서 응답하지 않습니다.',
  'file-too-large': FILE_TOO_LARGE_MESSAGE,
  'write-path': '저장할 수 없는 위치예요. 다시 골라 주세요.',
  'helper-changed': '한글 변환 보조 파일이 바뀌어 실행하지 않았어요.',
  canceled: '변환을 취소했습니다.',
  worker: '한글 변환을 실행하지 못했습니다.'
};

export function startHwpConversion(file, { beside = false, count = '' } = {}) {
  const api = window.native.hwp;
  const request = crypto.randomUUID();
  const label = '한글 문서를 PDF로 바꾸는 중…' + count;
  const cancel = () => { api.cancel?.(request).catch(() => {}); };
  const progress = progressToast(label, cancel, label);
  let accessStart = 0;
  const finishAccess = () => {
    if (!accessStart) return;
    telemetry?.metric('use', 'hwp.access_wait');
    telemetry?.ms('hwpAccess', performance.now() - accessStart);
    accessStart = 0;
  };
  const update = status => {
    if (status.access && !accessStart) accessStart = performance.now();
    else if (!status.access && accessStart) finishAccess();
    progress.set(0, status.access ? '한글 창에서 [접근 허용]을 눌러 주세요' : label);
  };
  const finish = telemetry?.begin('hwp2pdf');
  telemetry?.via('hwp2pdf', 'ui');
  telemetry?.metric('use', /\.hwpx$/i.test(file) ? 'hwp.ext.hwpx' : 'hwp.ext.hwp');
  const promise = (beside ? api.toPdfBeside(file, request, update) : api.toPdf(file, request, update)).then(result => {
    finishAccess();
    finish?.(result.ok ? 'done' : result.error === 'canceled' ? 'cancel' : 'fail');
    if (beside) telemetry?.metric('use', result.ok ? 'hwp.beside.done' : 'hwp.beside.fail');
    if (!result.ok) {
      if (result.error === 'nohwp') telemetry?.errCode('HWP_MISSING');
      else if (result.error === 'canceled') telemetry?.errCode('HWP_CANCELED');
    }
    return result;
  }, error => {
    finishAccess();
    finish?.('fail');
    if (beside) telemetry?.metric('use', 'hwp.beside.fail');
    throw error;
  }).finally(() => progress.done());
  return { cancel, promise };
}

export function isTextTarget(t) {
  if (!t || !t.tagName) return false;
  const tag = t.tagName;
  if (tag === 'TEXTAREA' || t.isContentEditable) return true;
  if (tag === 'INPUT') {
    const ty = (t.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'color', 'file', 'submit'].includes(ty);
  }
  return tag === 'SELECT';
}

// 포인터 끌기 도우미
export function dragTrack(ev, { move, end, cursor, threshold = 0 }) {
  const sx = ev.clientX, sy = ev.clientY;
  let started = threshold === 0;
  const prevCursor = document.body.style.cursor;
  const onMove = e => {
    if (!started) {
      if (Math.hypot(e.clientX - sx, e.clientY - sy) < threshold) return;
      started = true;
    }
    if (cursor) document.body.style.cursor = cursor;
    document.body.classList.add('dragging');
    if (move) move(e, e.clientX - sx, e.clientY - sy);
  };
  const onUp = e => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
    document.body.style.cursor = prevCursor;
    document.body.classList.remove('dragging');
    if (end) end(e, started, e.clientX - sx, e.clientY - sy);
  };
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);
}

// ───────────── 버튼 ─────────────
export function button(label, opts = {}) {
  const b = h('button', { class: 'btn ' + (opts.kind || ''), type: 'button', title: opts.title, disabled: opts.disabled, onclick: opts.onClick },
    opts.icon ? icon(opts.icon, opts.iconSize || 16) : null, label ? h('span', { class: 'btn-l' }, label) : null);
  return b;
}

export function iconButton(name, title, onClick, cls = '', size = 16) {
  return h('button', { class: ('ibtn ' + cls).trim(), type: 'button', title, 'aria-label': title, onclick: onClick }, icon(name, size));
}

// 슬라이더 + 숫자 입력(도구 전반에서 같은 조작 방식)
export function numField(o) {
  const range = h('input', { type: 'range', min: o.min, max: o.max, step: o.step || 1, value: o.value, class: 'nf-range' });
  const numInput = h('input', { type: 'number', min: o.min, max: o.max, step: o.step || 1, value: o.value, class: 'nf-num' });
  const set = (v, fire) => {
    v = clamp(Number(v), o.min, o.max);
    if (!Number.isFinite(v)) return;
    range.value = v;
    numInput.value = v;
    paint();
    if (fire && o.onInput) o.onInput(v);
  };
  const paint = () => {
    const p = (Number(range.value) - o.min) / (o.max - o.min) * 100;
    range.style.setProperty('--p', p + '%');
  };
  range.addEventListener('input', () => set(range.value, true));
  numInput.addEventListener('change', () => set(numInput.value, true));
  numInput.addEventListener('keydown', e => { if (e.key === 'Enter') { set(numInput.value, true); numInput.blur(); } });
  paint();
  const el = h('label', { class: 'nf' },
    h('span', { class: 'nf-label' }, o.label),
    range,
    h('span', { class: 'nf-box' }, numInput, o.unit ? h('span', { class: 'nf-unit' }, o.unit) : null));
  return { el, get value() { return Number(numInput.value); }, set: v => set(v, false) };
}

// 묶음 토글. o.toggle이면 켜진 항목을 다시 눌러 끌 수 있다(값 null).
export function segmented(options, value, onChange, o = {}) {
  const el = h('div', { class: 'seg ' + (o.cls || ''), role: 'tablist' });
  let cur = value;
  const btns = options.map(opt => {
    const b = h('button', { type: 'button', class: 'seg-b', title: opt.title, role: 'tab', 'aria-label': opt.title || opt.label, onclick: () => {
      const v = o.toggle && cur === opt.value ? null : opt.value;
      if (!o.manual) set(v);
      onChange(v);
    } }, opt.icon ? icon(opt.icon, o.iconSize || 16) : null, opt.label ? h('span', { class: 'seg-l' }, opt.label) : null);
    el.appendChild(b);
    return b;
  });
  const set = v => { cur = v; btns.forEach((b, i) => { const on = options[i].value === v; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); }); };
  set(value);
  return { el, set, btns };
}

// 접었다 펴는 구역(저장 패널 등). summary: 접힌 상태에서 오른쪽에 보이는 현재 값
export function collapsible(title, body, o = {}) {
  const sum = h('span', { class: 'fold-sum' }, o.summary || '');
  const head = h('button', { type: 'button', class: 'fold-head', 'aria-expanded': 'false' },
    icon('chevRight', 16), h('span', { class: 'fold-t' }, title), sum);
  const wrap = h('div', { class: 'fold-body', hidden: true }, body);
  const el = h('div', { class: 'fold' }, head, wrap);
  let open = false;
  const setOpen = v => {
    open = !!v;
    wrap.hidden = !open;
    el.classList.toggle('open', open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (o.onToggle) o.onToggle(open);
  };
  head.addEventListener('click', () => setOpen(!open));
  if (o.open) setOpen(true);
  return { el, setOpen, get open() { return open; }, setSummary: (t, on) => { sum.textContent = t; sum.classList.toggle('on', !!on); } };
}

const HEX = /^#[0-9a-f]{6}$/i;
const USER_COLOR_LIMIT = 3;
export const MAIN_COLORS = ['#000000', '#e81224', '#0f6cbd', '#16c60c'].map(color => [null, color]);

export function migrateUserColors(settings) {
  if (!Object.hasOwn(settings, 'customColor')) return false;
  const groups = { ...settings.userColors }, migrated = { main: [], hl: [], mask: [] };
  for (const [tool, value] of Object.entries(settings.customColor || {})) {
    if (!HEX.test(value)) continue;
    const color = value.toLowerCase();
    const slots = migrated[tool === 'hl' || tool === 'mask' ? tool : 'main'];
    if (!slots.some(slot => slot.color === color)) slots.push({ color, used: 0 });
  }
  for (const [group, slots] of Object.entries(migrated)) {
    if (!slots.length) continue;
    groups[group] = [...slots, ...(groups[group] || []).filter(slot => !slots.some(s => s.color === slot.color))]
      .slice(0, USER_COLOR_LIMIT);
  }
  settings.userColors = groups;
  delete settings.customColor;
  return true;
}

export function paintSwatch(btn, on) {
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
}

export function colorSwatch(value, label, on, onPick) {
  const btn = h('button', {
    type: 'button', class: 'cdot', title: label || value, 'aria-label': label || '색 ' + value,
    dataset: { color: value }, style: { background: value }, onclick: onPick
  });
  paintSwatch(btn, on);
  return btn;
}

// 사용자 색은 칸 순서를 유지하고 마지막 사용 시각만 갱신한다.
export function colorRow(app, { colors = MAIN_COLORS, group = 'main', cls = '', label = '색', value, pick,
  initial = value, preview } = {}) {
  const slots = () => app.settings.userColors?.[group] || [];
  const save = next => app.saveSetting('userColors', { ...app.settings.userColors, [group]: next });
  const use = (color, index) => {
    const next = slots().slice();
    const used = Math.max(Date.now(), ...next.map(slot => slot.used + 1));
    if (index == null) {
      index = next.findIndex(slot => slot.color === color);
      if (index < 0) index = next.length < USER_COLOR_LIMIT ? next.length
        : next.reduce((oldest, slot, i) => slot.used < next[oldest].used ? i : oldest, 0);
    }
    next[index] = { color, used };
    save(next);
  };
  let picker, menu;
  const open = (anchor, index) => {
    if (picker?.anchor === anchor) { picker.close(); return; }
    picker?.close();
    const change = preview?.();
    picker = openColorPicker(anchor, index == null ? initial() : slots()[index].color, {
      onInput: change?.input,
      onCommit: color => {
        picker = null;
        use(color, index);
        if (change) change.commit(color);
        else pick(color);
        paint();
      },
      onCancel: () => { picker = null; change?.cancel(); paint(); }
    });
  };
  const fixed = colors.map(([name, color]) => colorSwatch(color, name, false, () => {
    pick(color);
    paint();
  }));
  const add = group && h('button', {
    type: 'button', class: 'cdot color-add', title: '색 추가', 'aria-label': '색 추가', 'aria-expanded': 'false',
    onclick: () => open(add)
  }, icon('add', 14));
  const el = h('div', { class: 'color-row ' + cls, role: 'group', 'aria-label': label }, fixed, add);
  const buttons = [];
  const userButton = index => {
    const btn = colorSwatch(slots()[index].color, null, false, () => {
      const color = slots()[index].color;
      use(color, index);
      pick(color);
      paint();
    });
    btn.classList.add('color-user');
    btn.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      menu = showMenu([
        { label: '이 색 바꾸기…', onClick: () => open(btn, index) },
        { label: '지우기', onClick: () => {
          save(slots().filter((slot, i) => i !== index));
          paint();
        } }
      ], { x: e.clientX, y: e.clientY }, { toggle: btn, onClose: () => { menu = null; } });
    });
    return btn;
  };
  const paint = () => {
    const current = value()?.toLowerCase();
    const user = group ? slots() : [];
    while (buttons.length > user.length) {
      const btn = buttons.pop();
      if (btn === document.activeElement) (buttons.at(-1) || add).focus({ preventScroll: true });
      btn.remove();
    }
    user.forEach(({ color }, i) => {
      const btn = buttons[i] || (buttons[i] = el.insertBefore(userButton(i), add));
      if (btn.dataset.color === color) return;
      btn.dataset.color = color;
      btn.title = btn.style.background = color;
      btn.setAttribute('aria-label', '색 ' + color);
    });
    const available = [...fixed, ...buttons];
    const selected = available.find(btn => btn.dataset.color === current);
    available.forEach(btn => paintSwatch(btn, btn === selected));
  };
  paint();
  return {
    el, paint, close() { menu?.close(); picker?.close(); }, place: () => picker?.place(),
    contains(target) {
      return !!((curPop && el.contains(curPop.anchor) && curPop.el.contains(target)) ||
        (curMenu && el.contains(curMenu.anchor) && curMenu.el.contains(target)));
    }
  };
}

export const MASK_COLORS = [['검정', '#000000'], ['회색', '#8a8a8a'], ['흰색', '#ffffff']];
export const MASK_SHAPES = [{ value: 'fill', label: '채움' }, { value: 'text', label: '○○○ 글자' }];
export const GRID_COLORS = [
  '#000000', '#ffffff', '#d2d2d2', '#a6a6a6', '#7f7f7f',
  '#b4145b', '#e81224', '#ff5a0a', '#ffaa00', '#ffce00', '#ffeb00',
  '#a4e61b', '#24e000', '#00805a', '#00aad0', '#0050e6', '#4600b4',
  '#6600cc', '#6b0080', '#f7d6c4', '#bc9263', '#8c5530', '#5e3a2c',
  '#ff80ff', '#ffc680', '#ffff80', '#80ff9e', '#80d8ff', '#bdb5ff'
];

export function colorGrid({ allowNone = false, value, onPick, noneDisabled } = {}) {
  const noneBtn = allowNone ? h('button', {
    type: 'button', class: 'cdot pp-none', title: '없음', 'aria-label': '없음',
    onclick: () => onPick(null)
  }, icon('prohibited', 15)) : null;
  const swatches = GRID_COLORS.map(c => colorSwatch(c, c, false, () => onPick(c)));
  const cells = noneBtn ? [noneBtn, ...swatches] : swatches;
  const el = h('div', { class: 'pp-grid', role: 'grid', 'aria-label': '색' }, cells);
  el.addEventListener('keydown', e => {
    const k = e.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(k)) return;
    e.preventDefault();
    e.stopPropagation();
    const cols = 6;
    const enabled = i => i >= 0 && i < cells.length && !cells[i].disabled;
    let i = cells.indexOf(document.activeElement);
    if (i < 0) i = cells.findIndex((_, idx) => enabled(idx));
    let next = i;
    if (k === 'Home') next = cells.findIndex((_, idx) => enabled(idx));
    else if (k === 'End') { for (let j = cells.length - 1; j >= 0; j--) if (enabled(j)) { next = j; break; } }
    else if (k === 'ArrowRight' || k === 'ArrowLeft') {
      const step = k === 'ArrowRight' ? 1 : -1;
      for (let s = 1; s <= cells.length; s++) {
        const cand = (i + step * s + cells.length) % cells.length;
        if (enabled(cand)) { next = cand; break; }
      }
    } else {
      const step = k === 'ArrowDown' ? cols : -cols;
      let cand = i + step;
      if (cand >= 0 && cand < cells.length) {
        if (enabled(cand)) next = cand;
        else if (cand === 0 && enabled(1)) next = 1;
      }
    }
    if (enabled(next)) cells[next].focus();
  });
  const paint = () => {
    const cur = value?.();
    if (noneBtn) {
      noneBtn.disabled = !!noneDisabled?.();
      paintSwatch(noneBtn, cur === null && !noneBtn.disabled);
    }
    const low = typeof cur === 'string' ? cur.toLowerCase() : null;
    for (const b of swatches) paintSwatch(b, !!low && b.dataset.color.toLowerCase() === low);
  };
  paint();
  return {
    el, paint,
    focusFirst: () => (el.querySelector('.cdot.on:not(:disabled)') || el.querySelector('.cdot:not(:disabled)'))?.focus()
  };
}

export function colorButton(app, value, onPick, { live = true } = {}) {
  const swatch = h('span', { style: { background: value } });
  const btn = h('button', { type: 'button', class: 'color color-button', title: '색상 선택', 'aria-label': '색상 선택', 'aria-expanded': 'false' }, swatch);
  const apply = color => {
    if (live && value === color) return;
    value = color;
    swatch.style.background = color;
    onPick(color);
  };
  btn.addEventListener('click', e => {
    if (popoverOpenFor(btn)) { closePopover(); return; }
    const finish = () => {
      pop.close();
      btn.focus({ preventScroll: true });
    };
    const grid = colorGrid({ allowNone: false, value: () => value, onPick: c => { apply(c); finish(); } });
    const row = colorRow(app, { value: () => value,
      pick: c => { apply(c); finish(); },
      preview: live ? () => {
        const initial = value;
        return { input: apply, commit: c => { apply(c); finish(); }, cancel: () => apply(initial) };
      } : undefined
    });
    const pop = showPopover({ anchor: btn }, h('div', { class: 'cb-pop' }, grid.el, row.el), {
      onClose: reason => {
        row.close();
        btn.setAttribute('aria-expanded', 'false');
        if (reason === 'escape') btn.focus({ preventScroll: true });
      }
    });
    btn.setAttribute('aria-expanded', 'true');
    if (e.detail === 0) (pop.el.querySelector('.cdot.on, .cdot'))?.focus();
  });
  return btn;
}

function hexToHsv(hex, hue = 0) {
  const [r, g, b] = hexToRgb(hex);
  const v = Math.max(r, g, b), d = v - Math.min(r, g, b);
  if (d) {
    const sector = v === r ? (g - b) / d : v === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue = (sector * 60 + 360) % 360;
  }
  return [hue, v ? d / v : 0, v];
}

function hsvToHex(hue, s, v) {
  return rgbToHex([5, 3, 1].map(n => {
    const k = (n + hue / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  }));
}

export function openColorPicker(anchor, initial, { onInput, onCommit, onCancel }) {
  const original = HEX.test(initial) ? initial.toLowerCase() : '#000000';
  let color = original, [hue, saturation, value] = hexToHsv(color);
  let eyedropper;
  const svCursor = h('span', { class: 'cp-sv-cursor' });
  const hueCursor = h('span', { class: 'cp-hue-cursor' });
  const sv = h('div', { class: 'cp-sv', tabIndex: 0, role: 'group', 'aria-label': '채도와 밝기' }, svCursor);
  const hueBar = h('div', {
    class: 'cp-hue', tabIndex: 0, role: 'slider', 'aria-label': '색조', 'aria-valuemin': '0', 'aria-valuemax': '359'
  }, hueCursor);
  const preview = h('span', { class: 'cp-preview', 'aria-hidden': 'true' });
  const hex = h('input', { class: 'inp', type: 'text', maxLength: 7, spellcheck: false, 'aria-label': 'HEX' });
  const channels = ['R', 'G', 'B'];
  const rgb = channels.map(name => h('input', {
    class: 'inp', type: 'number', min: 0, max: 255, step: 1, required: true, 'aria-label': name
  }));
  const eye = window.EyeDropper && iconButton('eyedropper', '화면에서 색 가져오기', async () => {
    if (eyedropper) return;
    const controller = eyedropper = new AbortController();
    try {
      const { sRGBHex } = await new window.EyeDropper().open({ signal: controller.signal });
      if (!controller.signal.aborted) setHex(sRGBHex);
    } catch (e) { /* 스포이트를 닫으면 현재 색 유지 */ }
    finally { eyedropper = null; }
  });
  eye?.setAttribute('aria-label', '화면에서 색 가져오기');
  const paint = (next, source) => {
    sv.style.setProperty('--hue', hue);
    svCursor.style.left = saturation * 100 + '%';
    svCursor.style.top = (1 - value) * 100 + '%';
    hueCursor.style.left = hue / 359 * 100 + '%';
    hueBar.setAttribute('aria-valuenow', String(Math.round(hue)));
    preview.style.background = next;
    if (source !== hex) hex.value = next.toUpperCase();
    hex.removeAttribute('aria-invalid');
    hexToRgb(next).forEach((n, i) => {
      if (source !== rgb[i]) rgb[i].value = Math.round(n * 255);
      rgb[i].removeAttribute('aria-invalid');
    });
    if (next === color) return;
    color = next;
    onInput?.(color);
  };
  const setHex = (next, source) => {
    [hue, saturation, value] = hexToHsv(next, hue);
    hue = Math.min(359, hue);
    paint(next.toLowerCase(), source);
  };
  hex.addEventListener('input', () => {
    if (HEX.test(hex.value)) setHex(hex.value, hex);
    else hex.removeAttribute('aria-invalid');
  });
  for (const input of rgb) input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    if (rgb.every(field => field.validity.valid)) setHex(rgbToHex(rgb.map(field => field.valueAsNumber / 255)), input);
  });
  const point = (e, el) => {
    const r = el.getBoundingClientRect(), x = clamp((e.clientX - r.left) / r.width, 0, 1);
    if (el === sv) {
      saturation = x;
      value = 1 - clamp((e.clientY - r.top) / r.height, 0, 1);
    } else hue = x * 359;
    paint(hsvToHex(hue, saturation, value));
  };
  for (const el of [sv, hueBar]) {
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.focus({ preventScroll: true });
      el.setPointerCapture(e.pointerId);
      point(e, el);
    });
    el.addEventListener('pointermove', e => { if (el.hasPointerCapture(e.pointerId)) point(e, el); });
    el.addEventListener('keydown', e => {
      const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft');
      const dy = Number(e.key === 'ArrowUp') - Number(e.key === 'ArrowDown');
      if (!dx && !dy) return;
      e.preventDefault();
      if (el === sv) {
        saturation = clamp(saturation + dx * .01, 0, 1);
        value = clamp(value + dy * .01, 0, 1);
      } else hue = clamp(hue + dx + dy, 0, 359);
      paint(hsvToHex(hue, saturation, value));
    });
  }
  const pop = showPopover({ anchor }, [sv, hueBar, h('div', { class: 'cp-fields' }, preview, hex, eye),
    h('div', { class: 'cp-fields cp-rgb' }, rgb.map((input, i) => h('label', null, channels[i], input)))], {
    cls: 'color-picker', nested: true,
    keepOnBlur: () => !!eyedropper,
    onClose: reason => {
      eyedropper?.abort();
      anchor.setAttribute('aria-expanded', 'false');
      if (reason === 'escape') onCancel?.(original);
      else onCommit?.(color);
      if (reason === 'escape' || reason === 'enter') anchor.focus({ preventScroll: true });
    }
  });
  pop.el.setAttribute('role', 'dialog');
  pop.el.setAttribute('aria-label', '다른 색');
  pop.el.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || e.target === eye) return;
    e.preventDefault();
    const invalid = !HEX.test(hex.value) ? hex : rgb.find(input => !input.validity.valid);
    if (!invalid) pop.close('enter');
    else { invalid.setAttribute('aria-invalid', 'true'); invalid.focus(); }
  });
  anchor.setAttribute('aria-expanded', 'true');
  setHex(original);
  sv.focus({ preventScroll: true });
  return pop;
}

export function checkbox(label, checked, onChange, opts = {}) {
  const input = h('input', { type: opts.radio ? 'radio' : 'checkbox', name: opts.name, checked: !!checked, disabled: opts.disabled });
  input.addEventListener('change', () => onChange && onChange(input.checked));
  const el = h('label', { class: 'chk' + (opts.cls ? ' ' + opts.cls : '') }, input, h('span', null, label));
  return { el, input };
}

export function select(options, value, onChange) {
  const el = h('select', { class: 'dropdown' }, options.map(o => h('option', { value: o.value, selected: String(o.value) === String(value) }, o.label)));
  el.addEventListener('change', () => onChange && onChange(el.value));
  return el;
}

// ───────────── 메뉴 ─────────────
let curMenu = null;

export function closeMenu() {
  if (curMenu) curMenu.close();
}

export function menuHandlesKey(e) {
  return !!curMenu && !e.altKey && !e.ctrlKey && !e.metaKey &&
    /^(Arrow(Up|Down|Left|Right)|Home|End|Escape|Enter|Tab| )$/.test(e.key);
}

// items: [{label, icon, hint, danger, disabled, checked, onClick, submenu} | '-' | {header}]
// pos: {x, y} 또는 {anchor: Element, align: 'left'|'right', up: bool}
export function showMenu(items, pos, opts = {}) {
  closeMenu();
  const levels = [];
  let hoverTimer;
  const cancelHover = () => clearTimeout(hoverTimer);
  const contains = target => levels.some(l => l.el.contains(target));
  const focusFirst = level => (level.rows.find(r => !r.disabled) || level.el).focus();

  function foldAfter(level) {
    while (levels.at(-1) !== level && levels.length) {
      const child = levels.pop();
      child.parent?.setAttribute('aria-expanded', 'false');
      child.el.remove();
    }
  }

  function follow(level, row, focus) {
    cancelHover();
    const child = levels[levels.indexOf(level) + 1];
    if (child?.parent === row) {
      if (focus) focusFirst(child);
      return;
    }
    if (contains(document.activeElement) && !level.el.contains(document.activeElement)) row.focus();
    foldAfter(level);
    const it = level.branches.get(row);
    if (!it) return;
    row.setAttribute('aria-expanded', 'true');
    const next = render(it.submenu, row, it.label, it.submenuClass);
    if (focus) focusFirst(next);
  }

  function render(list, parent, label, cls) {
    const classes = parent ? ['menu', 'menu-sub', cls] : ['menu', opts.cls];
    const el = h('div', { class: classes.filter(Boolean).join(' '), role: 'menu', tabIndex: -1, 'aria-label': label });
    const level = { el, parent, rows: [], branches: new Map() };
    const hasCheck = list.some(it => it && typeof it === 'object' && 'checked' in it);
    const hasIcon = list.some(it => it?.icon);
    for (const it of list) {
      if (!it) continue;
      if (it === '-') { el.appendChild(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
      if (it.content) {
        el.appendChild(it.content);
        level.rows.push(...it.content.querySelectorAll('button'));
        continue;
      }
      if (it.header) { el.appendChild(h('div', { class: 'menu-head' }, it.header)); continue; }
      const row = h('button', {
        type: 'button', class: 'menu-item' + (it.danger ? ' danger' : '') + (it.faded ? ' faded' : ''), disabled: it.disabled,
        'aria-label': it.faded ? it.label + ' (다시 실행 가능)' : null,
        role: it.checkable ? 'menuitemcheckbox' : 'menuitem', 'aria-checked': it.checkable ? String(!!it.checked) : null,
        tabIndex: -1, title: it.title, 'aria-haspopup': it.submenu ? 'menu' : null,
        'aria-expanded': it.submenu ? 'false' : null
      },
      hasCheck ? h('span', { class: 'menu-check' }, it.checked ? icon('check', 16) : null) : null,
      hasIcon ? h('span', { class: 'menu-ic' }, it.icon ? icon(it.icon, 16) : null) : null,
      it.swatch ? h('span', { class: 'menu-ic', 'aria-hidden': 'true' },
        h('span', { style: { background: it.swatch, width: '14px', height: '14px', borderRadius: '50%', border: '1px solid var(--stroke)' } })) : null,
      h('span', { class: 'menu-label' }, it.label),
      it.hint ? h('span', { class: 'menu-hint' }, it.hint) : null,
      it.submenu ? h('span', { class: 'menu-next' }, icon('chevRight', 14)) : null);
      if (it.submenu && !it.disabled) level.branches.set(row, it);
      row.addEventListener('click', e => {
        e.stopPropagation();
        if (it.submenu) return follow(level, row, true);
        api.close(true);
        if (it.onClick) it.onClick();
      });
      level.rows.push(row);
      el.appendChild(row);
    }
    if (level.branches.size) {
      for (const row of level.rows) row.addEventListener('pointerenter', () => {
        cancelHover();
        hoverTimer = setTimeout(() => follow(level, row, false), 150);
      });
    }
    el.addEventListener('pointerenter', cancelHover);
    el.addEventListener('pointerleave', cancelHover);
    document.body.appendChild(el);
    levels.push(level);
    place(el, parent);
    el.classList.add('show');
    return level;
  }

  function place(el, parent) {
    const r = (parent || pos.anchor)?.getBoundingClientRect();
    if (!parent && r && opts.minWidthAnchor) el.style.minWidth = r.width + 'px';
    const mw = el.offsetWidth, mh = el.offsetHeight;
    let x = pos.x, y = pos.y;
    if (parent) {
      x = r.right + 4;
      if (x + mw > window.innerWidth - 6) x = r.left - mw - 4;
      y = r.top - 4;
    } else if (r) {
      x = pos.align === 'right' ? r.right - mw : r.left;
      y = r.bottom + 4;
      if (pos.up || (y + mh > window.innerHeight - 6 && r.top - mh - 4 > 6)) y = r.top - mh - 4;
    } else if (y + mh > window.innerHeight - 6) y = Math.max(6, y - mh);
    el.style.left = clamp(x, 6, Math.max(6, window.innerWidth - mw - 6)) + 'px';
    el.style.top = clamp(y, 6, Math.max(6, window.innerHeight - mh - 6)) + 'px';
  }

  const root = render(items, null, opts.label);
  const onDown = e => { if (!contains(e.target) && !opts.toggle?.contains(e.target)) api.close(); };
  const onKey = e => {
    if (!menuHandlesKey(e)) return;
    const active = document.activeElement;
    const level = levels.find(l => l.el.contains(active)) || root;
    // Enter와 Space는 메뉴 버튼의 기본 클릭 동작을 사용한다.
    if ((e.key === 'Enter' || e.key === ' ') && level.rows.includes(active)) return;
    e.preventDefault();
    e.stopPropagation();
    cancelHover();
    if (e.key === 'Escape') { api.close(true); return; }
    if (e.key === 'ArrowRight' && level.branches.has(active)) { follow(level, active, true); return; }
    if (e.key === 'ArrowLeft' && level.parent) {
      foldAfter(levels[levels.indexOf(level) - 1]);
      level.parent.focus();
      return;
    }
    const en = level.rows.filter(r => !r.disabled);
    const i = en.indexOf(active);
    let next;
    if (e.key === 'ArrowDown') next = en[(i + 1) % en.length];
    if (e.key === 'ArrowUp') next = en[i <= 0 ? en.length - 1 : i - 1];
    if (e.key === 'Home') next = en[0];
    if (e.key === 'End') next = en.at(-1);
    if (next) { foldAfter(level); next.focus(); }
  };
  const onBlur = () => api.close();
  const api = {
    el: root.el, anchor: opts.toggle,
    close(restore) {
      if (curMenu !== api) return;
      curMenu = null;
      cancelHover();
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
      window.removeEventListener('wheel', onWheel, true);
      foldAfter(null);
      if (opts.onClose) opts.onClose();
      if (restore) opts.toggle?.focus();
    }
  };
  const onWheel = e => { if (!contains(e.target)) api.close(); };
  curMenu = api;
  if (opts.keepFocus) root.el.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
  if (opts.toggle || opts.focus) root.el.focus();
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onBlur);
  window.addEventListener('resize', onBlur);
  window.addEventListener('wheel', onWheel, true);
  return api;
}

// ───────────── 팝오버(자유 내용) ─────────────
let curPop = null;

export function closePopover() {
  while (curPop) curPop.close();
}

export function popoverOpenFor(anchor) {
  for (let pop = curPop; pop; pop = pop.parent) if (pop.anchor === anchor) return true;
  return false;
}

// pos: {anchor, align:'left'|'right'|'center', up} 또는 {x, y}
export function showPopover(pos, content, opts = {}) {
  const parent = opts.nested && curPop?.el.contains(pos.anchor) ? curPop : null;
  if (!parent) closePopover();
  closeMenu();
  const el = h('div', { class: 'pop ' + (opts.cls || ''), tabIndex: -1 }, content);
  document.body.appendChild(el);
  const place = () => {
    const mw = el.offsetWidth, mh = el.offsetHeight;
    let x, y;
    if (pos.anchor) {
      const r = pos.anchor.getBoundingClientRect();
      const edge = (pos.relativeTo || pos.anchor).getBoundingClientRect();
      x = pos.align === 'right' ? r.right - mw : pos.align === 'center' ? (r.left + r.right - mw) / 2 : r.left;
      if (pos.relativeTo) {
        const above = edge.top - 12, below = window.innerHeight - edge.bottom - 12;
        const up = pos.up || (el.scrollHeight > below && above > below);
        el.style.maxHeight = (up ? above : below) + 'px';
        y = up ? edge.top - el.offsetHeight - 6 : edge.bottom + 6;
      } else {
        y = pos.up ? edge.top - mh - 6 : edge.bottom + 6;
        if (!pos.up && y + mh > window.innerHeight - 6 && edge.top - mh - 6 > 6) y = edge.top - mh - 6;
      }
    } else { x = pos.x; y = pos.y; }
    el.style.left = clamp(x, 6, Math.max(6, window.innerWidth - mw - 6)) + 'px';
    el.style.top = clamp(y, 6, Math.max(6, window.innerHeight - mh - 6)) + 'px';
  };
  place();
  el.classList.add('show');
  const inside = t => el.contains(t) || (pos.anchor && pos.anchor.contains(t)) || (t.closest && t.closest('.menu'));
  const onDown = e => { if (curPop === api) api.dismissOutside(e.target); };
  const onKey = e => {
    if (curPop !== api || e.key !== 'Escape' || e.isComposing || opts.keepOnBlur?.()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    api.close('escape');
  };
  const onBlur = () => { if (curPop === api && !opts.keepOnBlur?.()) closePopover(); };
  const onResize = () => { if (curPop === api) closePopover(); };
  const api = {
    el, place, anchor: pos.anchor, parent,
    dismissOutside(target) {
      if (curPop !== api || inside(target)) return;
      api.close('outside');
      parent?.dismissOutside(target);
    },
    close(reason) {
      let pop = curPop;
      while (pop && pop !== api) pop = pop.parent;
      if (!pop) return;
      while (curPop !== api && curPop) {
        curPop.close();
        if (!el.isConnected) return;
      }
      if (curPop !== api) return;
      curPop = parent;
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onResize);
      el.remove();
      if (opts.onClose) opts.onClose(reason);
    }
  };
  curPop = api;
  setTimeout(() => {
    if (!el.isConnected) return;
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onResize);
  }, 0);
  return api;
}

// 키보드로 조작할 때만 포커스 테두리를 보인다(마우스로 누른 버튼에는 테두리가 남지 않는다).
export function initFocusRing() {
  const b = document.body;
  window.addEventListener('keydown', e => {
    if (e.key === 'Tab' || (e.key.startsWith('Arrow') && !isTextTarget(e.target))) b.classList.add('kbd');
  }, true);
  window.addEventListener('pointerdown', () => b.classList.remove('kbd'), true);
}

export function tripleClick(action) {
  const clicks = [];
  return event => {
    if (event.detail === 0) return;
    const now = event.timeStamp;
    while (clicks.length && now - clicks[0] > 1500) clicks.shift();
    clicks.push(now);
    if (clicks.length < 3) return;
    clicks.length = 0;
    action();
  };
}

// 묶음 안에서 방향키로 포커스를 옮긴다(레일·플로팅 바·목록).
export function arrowNav(el, selector, vertical) {
  el.addEventListener('keydown', e => {
    const prev = vertical ? 'ArrowUp' : 'ArrowLeft', next = vertical ? 'ArrowDown' : 'ArrowRight';
    if (e.key !== prev && e.key !== next && e.key !== 'Home' && e.key !== 'End') return;
    if (isTextTarget(e.target)) return;
    const items = [...el.querySelectorAll(selector)].filter(n => !n.disabled && n.offsetParent !== null);
    if (!items.length) return;
    let i = items.indexOf(document.activeElement);
    if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = items.length - 1;
    else i = (i + (e.key === next ? 1 : -1) + items.length) % items.length;
    e.preventDefault();
    e.stopPropagation();
    items[i].focus();
  });
}

// ───────────── 대화상자 ─────────────
const dialogStack = [];

export function dialogOpen() {
  return dialogStack.length > 0;
}

export function closeDialogs() {
  for (const dialog of [...dialogStack].reverse()) dialog.cancel();
}

// buttons: [{label, value, kind:'primary'|'danger'|'', before?: () => bool|Promise<bool>}]
// 대화상자 제목 줄을 끌어 창을 옮긴다(결재란·글자 도장 등 미리 보기를 문서와 함께 볼 때).
export function makeDialogDraggable(dialog) {
  const box = dialog.el, title = box.querySelector('.dlg-title');
  if (!title) return;
  title.classList.add('dlg-drag');
  title.title = '끌어서 옮기기';
  let dx = 0, dy = 0;
  title.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX - dx, sy = e.clientY - dy, r = box.getBoundingClientRect();
    const baseL = r.left - dx, baseT = r.top - dy;
    const move = ev => {
      dx = clamp(ev.clientX - sx, -baseL - r.width + 80, window.innerWidth - baseL - 80);
      dy = clamp(ev.clientY - sy, -baseT, window.innerHeight - baseT - 40);
      box.style.translate = `${dx}px ${dy}px`;
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

export function openDialog(o) {
  const prevFocus = document.activeElement;
  const body = h('div', { class: 'dlg-body' });
  if (typeof o.content === 'string') body.appendChild(h('p', { class: 'dlg-text' }, o.content));
  else if (o.content) append(body, [o.content]);
  const foot = h('div', { class: 'dlg-foot' });
  const titleId = o.title ? uid('dlg-t') : null;
  const box = h('div', { class: 'dlg ' + (o.cls || ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': o.ariaLabel, 'aria-labelledby': o.ariaLabel ? null : titleId, style: o.width ? { width: o.width + 'px' } : null },
    o.title ? h('div', { id: titleId, class: 'dlg-title' }, o.title) : null, body, foot);
  const back = h('div', { class: 'dlg-back' }, box);
  let done = false, resolve;
  const result = new Promise(r => { resolve = r; });
  const api = {
    el: box, body, result,
    cancel() { api.close(o.cancelValue === undefined ? null : o.cancelValue); },
    close(value) {
      if (done) return;
      done = true;
      const i = dialogStack.indexOf(api);
      if (i >= 0) dialogStack.splice(i, 1);
      back.classList.remove('show');
      window.removeEventListener('keydown', onKey, true);
      setTimeout(() => back.remove(), 120);
      try { if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus(); } catch (e) { /* 무시 */ }
      resolve(value === undefined ? null : value);
    }
  };
  let primary = null;
  if (o.closeButton) {
    const close = iconButton('dismiss16', '닫기', () => api.cancel());
    close.classList.add('dlg-close');
    box.querySelector('.dlg-title')?.append(close);
  }
  for (const b of o.buttons || [{ label: '확인', value: true, kind: 'primary' }]) {
    const el = h('button', { type: 'button', class: 'btn ' + (b.kind || '') }, b.label);
    el.addEventListener('click', async () => {
      if (b.before) {
        const okv = await b.before();
        if (okv === false) return;
        if (okv !== true && okv !== undefined) return api.close(okv);
      }
      api.close(b.value);
    });
    if (b.kind === 'primary' || b.kind === 'danger') primary = primary || el;
    foot.appendChild(el);
    b.el = el;
  }
  const onKey = e => {
    if (dialogStack[dialogStack.length - 1] !== api) return;
    if (menuHandlesKey(e)) return;
    for (let pop = curPop; pop; pop = pop.parent) {
      if (box.contains(pop.anchor) && (e.key === 'Escape' || curPop.el.contains(e.target))) return;
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (o.dismissable !== false) api.cancel();
    } else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      if (o.enterSubmit === false) return;
      const t = e.target;
      if (t && (t.tagName === 'TEXTAREA' || (t.tagName === 'BUTTON' && box.contains(t)))) return;
      if (t?.matches?.('[role="combobox"][aria-expanded="true"][aria-activedescendant]') && box.contains(t)) return;
      if (primary && !primary.disabled) { e.preventDefault(); e.stopPropagation(); primary.click(); }
    } else if (e.key === 'Tab') {
      const f = [...box.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')].filter(n => !n.disabled && n.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    }
  };
  window.addEventListener('keydown', onKey, true);
  back.addEventListener('pointerdown', e => { if (e.target === back) box.classList.add('nudge'); });
  box.addEventListener('animationend', () => box.classList.remove('nudge'));
  closeMenu();
  document.body.appendChild(back);
  dialogStack.push(api);
  requestAnimationFrame(() => {
    back.classList.add('show');
    const auto = box.querySelector('[autofocus]') || box.querySelector('.dlg-body input, .dlg-body textarea, .dlg-body select') || primary || foot.querySelector('button');
    if (auto) { auto.focus(); if (auto.select && auto.tagName === 'INPUT' && auto.type !== 'checkbox' && auto.type !== 'radio') auto.select(); }
  });
  return api;
}

export function alertBox(title, text) {
  return openDialog({ title, content: text, buttons: [{ label: '확인', value: true, kind: 'primary' }], width: 400 }).result;
}

export function errorBox(title, error, { text = error?.message ?? String(error), content, literals, unhandled } = {}) {
  if (error?.code === 'ENGINE_TIMEOUT') return Promise.resolve();
  if (error?.code === 'FILE_TOO_LARGE' || error?.code === 'file-too-large') {
    toastError(text);
    return Promise.resolve();
  }
  const body = content || h('p', { class: 'dlg-text' }, text);
  if (!canReport(error)) return openDialog({ title, content: body, width: 440 }).result;
  const client = telemetry;
  if (!client) return openDialog({ title, content: body, width: 440 }).result;
  client.recordIssueError(error, title);
  if (!client.canReportError?.()) return openDialog({ title, content: body, width: 440 }).result;
  const diagnostic = client.diagnostic(error, text, literals);
  if (unhandled) {
    if (client.seen.has(diagnostic.key)) return;
    client.seen.add(diagnostic.key);
  }
  if (client.sent.has(diagnostic.key)) return openDialog({ title, content: body, width: 440 }).result;
  const label = '한마디(선택) · 이름이나 문서 내용은 적지 마세요';
  const note = h('input', { type: 'text', class: 'inp', 'aria-label': label, placeholder: label,
    autocomplete: 'off', spellcheck: false, maxLength: 500 });
  const preview = h('pre', { class: 'error-preview', hidden: true, tabIndex: 0 });
  const update = () => { preview.textContent = JSON.stringify(diagnostic.payload(note.value), null, 2); };
  const more = button('보낼 내용 보기', { kind: 'text', onClick: () => {
    preview.hidden = !preview.hidden;
    more.setAttribute('aria-expanded', String(!preview.hidden));
    if (!preview.hidden) update();
  } });
  more.classList.add('error-preview-btn');
  more.setAttribute('aria-expanded', 'false');
  note.addEventListener('input', () => { if (!preview.hidden) update(); });
  const details = h('div', { class: 'error-details', hidden: !client.reportChecked }, note, more, preview);
  const check = checkbox('이 오류를 개발자에게도 알려주기(개선에 큰 힘이 됩니다!)', client.reportChecked, checked => {
    client.saveSetting('telemetryErrors', checked);
    details.hidden = !checked;
  });
  let sending = false;
  return openDialog({
    title, width: 440, closeButton: true,
    content: [body, h('div', { class: 'error-report' }, check.el, details)]
  }).result.then(async confirmed => {
    if (confirmed !== true || !check.input.checked || client.sent.has(diagnostic.key) || sending) return;
    sending = true;
    try {
      if (await client.post(diagnostic.payload(note.value))) client.sent.add(diagnostic.key);
    } finally { sending = false; }
  });
}

export function confirmBox(title, text, okLabel = '확인', opts = {}) {
  return openDialog({
    title, content: text, width: opts.width || 420,
    buttons: [{ label: okLabel, value: true, kind: opts.danger ? 'danger' : 'primary' }, { label: '취소', value: false }]
  }).result.then(v => v === true);
}

export async function passwordPrompt(name, wrong) {
  const input = h('input', { type: 'password', class: 'inp', placeholder: '문서 암호', autofocus: true, autocomplete: 'off' });
  const d = openDialog({
    title: '암호 입력', width: 400,
    content: h('div', { class: 'form' },
      h('p', { class: 'dlg-text' }, h('b', null, name), ' 문서는 암호로 보호되어 있습니다.'),
      input,
      wrong ? h('p', { class: 'form-err' }, '암호가 올바르지 않습니다. 다시 입력해 주세요.') : null),
    buttons: [{ label: '열기', value: 'ok', kind: 'primary' }, { label: '취소', value: null }]
  });
  const v = await d.result;
  return v === 'ok' ? input.value : null;
}

export function pdfPasswordForm() {
  const password = h('input', { class: 'inp', type: 'password', placeholder: '새 암호', autocomplete: 'new-password', 'aria-label': '새 암호' });
  const confirm = h('input', { class: 'inp', type: 'password', placeholder: '암호 확인', autocomplete: 'new-password', 'aria-label': '암호 확인' });
  const error = h('p', { class: 'form-err', hidden: true });
  const show = checkbox('암호 표시', false, v => { password.type = confirm.type = v ? 'text' : 'password'; });
  return {
    password, confirm, show: show.el, error,
    read() {
      const value = password.value;
      const msg = !value ? '암호를 입력해 주세요.' : value !== confirm.value ? '두 암호가 서로 다릅니다.'
        : /[,\s]/.test(value) ? '암호에 쉼표와 공백은 쓸 수 없습니다.' : value.length > 60 ? '암호는 60자 이하로 입력해 주세요.' : '';
      error.textContent = msg;
      error.hidden = !msg;
      return msg ? false : { mode: 'set', user: value };
    }
  };
}

// ───────────── 하단 알림 바 ─────────────
let toastEl = null, toastTimer = 0;

export function hideToast() {
  clearTimeout(toastTimer);
  if (!toastEl) return;
  const el = toastEl;
  toastEl = null;
  el.classList.remove('show');
  setTimeout(() => el.remove(), 180);
}

// actions: [{label, onClick}]
export function toast(text, o = {}) {
  if (!o.persistent) hideToast();
  const notes = o.notes?.length;
  const el = h('div', { class: 'toast ' + (o.kind || '') + (notes ? ' toast-with-notes' : '') + (o.persistent ? ' toast-persistent' : ''),
    title: notes ? o.title : null, role: 'status' },
    o.kind === 'error' ? icon('error', 16) : o.kind === 'plain' ? null : icon('checkCircle', 16),
    h('span', { class: 'toast-text', title: notes ? null : o.title || text }, notes
      ? [h('span', null, text), ...o.notes.map(note => h('span', null, note))]
      : text),
    (o.actions || []).map(a => h('button', { type: 'button', class: 'toast-btn', onclick: () => { a.onClick(); if (!a.keep) el.dismiss(); } }, a.label)),
    h('button', { type: 'button', class: 'toast-x', title: '닫기', 'aria-label': '닫기', onclick: () => el.dismiss() }, icon('dismiss16', 14)));
  el.dismiss = o.persistent ? () => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 180);
  } : hideToast;
  document.body.appendChild(el);
  if (!o.persistent) toastEl = el;
  requestAnimationFrame(() => el.classList.add('show'));
  const ms = o.timeout === undefined ? ((o.actions && o.actions.length) ? 9000 : 4000) : o.timeout;
  if (!o.persistent && ms > 0) {
    const arm = () => { clearTimeout(toastTimer); toastTimer = setTimeout(() => { if (toastEl === el) hideToast(); }, ms); };
    el.addEventListener('mouseenter', () => clearTimeout(toastTimer));
    el.addEventListener('mouseleave', arm);
    arm();
  }
  return el;
}

export function toastError(text, o = {}) {
  return toast(text, { ...o, kind: 'error' });
}

let progToastEl = null;

export function hideProgressToast() {
  if (!progToastEl) return;
  const el = progToastEl;
  progToastEl = null;
  el.classList.remove('show');
  setTimeout(() => el.remove(), 180);
}

export function progressToast(title, onCancel, initialText = title + ' 0%') {
  hideProgressToast();
  const textEl = h('span', { class: 'toast-text', title: initialText }, initialText);
  const cancel = onCancel ? h('button', { type: 'button', class: 'toast-btn', onclick: () => onCancel() }, '취소') : null;
  const el = h('div', { class: 'toast progress-toast plain', role: 'status' },
    textEl, cancel);
  document.body.appendChild(el);
  progToastEl = el;
  requestAnimationFrame(() => el.classList.add('show'));
  return {
    setCancelable(value) { if (cancel) cancel.disabled = !value; },
    set(p, customText) {
      if (progToastEl !== el) return;
      const msg = customText || (title + ' ' + Math.round(p * 100) + '%');
      textEl.textContent = msg;
      textEl.title = msg;
    },
    done() {
      if (progToastEl === el) hideProgressToast();
    }
  };
}

// ───────────── 진행률 버튼 ─────────────
// 저장 버튼을 왼쪽부터 채우고 백분율을 표시한다. 누르면 취소.
export function progressOn(btn, onCancel) {
  if (btn._prog) btn._prog.done();
  const label = btn.querySelector('.btn-l') || btn;
  const idle = h('span', { class: 'btn-idle-label', 'aria-hidden': 'true' }, ...label.childNodes);
  const status = h('span', { class: 'btn-progress-label' });
  label.append(idle, status);
  const origTitle = btn.title;
  const origDisabled = btn.disabled;
  btn.classList.add('progress');
  btn.style.setProperty('--p', '0%');
  btn.title = '눌러서 취소';
  let pct = 0, hover = btn.matches(':hover'), cancelable = true;
  const paint = () => { status.textContent = (hover || btn.matches(':focus-visible')) && cancelable ? '취소' : pct + '%'; };
  const enter = () => { hover = true; paint(); };
  const leave = () => { hover = false; paint(); };
  const click = e => { e.preventDefault(); e.stopImmediatePropagation(); if (cancelable) onCancel(); };
  btn.addEventListener('mouseenter', enter);
  btn.addEventListener('mouseleave', leave);
  btn.addEventListener('focus', paint);
  btn.addEventListener('blur', paint);
  btn.addEventListener('click', click, true);
  paint();
  const api = {
    setCancelable(value) {
      cancelable = value;
      btn.disabled = !value || origDisabled;
      btn.title = value ? '눌러서 취소' : origTitle;
      paint();
    },
    set(p) {
      pct = clamp(Math.round(p * 100), 0, 100);
      btn.style.setProperty('--p', pct + '%');
      paint();
    },
    done() {
      if (btn._prog !== api) return;
      btn._prog = null;
      btn.classList.remove('progress');
      btn.style.removeProperty('--p');
      btn.title = origTitle;
      btn.disabled = origDisabled;
      label.replaceChildren(...idle.childNodes);
      btn.removeEventListener('mouseenter', enter);
      btn.removeEventListener('mouseleave', leave);
      btn.removeEventListener('focus', paint);
      btn.removeEventListener('blur', paint);
      btn.removeEventListener('click', click, true);
    }
  };
  btn._prog = api;
  return api;
}

// 저장▼ 형태의 분할 버튼
export function splitButton(label, o) {
  const cls = o.kind === undefined ? 'btn primary' : (o.kind ? 'btn ' + o.kind : 'btn');
  const main = h('button', { type: 'button', class: cls + ' split-main', title: o.title, onclick: o.onClick },
    o.icon ? icon(o.icon, o.iconSize || 16) : null, h('span', { class: 'btn-l' }, label));
  const arrow = h('button', { type: 'button', class: cls + ' split-arrow', title: o.menuTitle || '저장 옵션', 'aria-label': o.menuTitle || '저장 옵션', onclick: () => {
    if (o.onArrow) o.onArrow();
    else showMenu(o.menu(), { anchor: el, align: 'right', up: o.up });
  } }, icon('chevDown16', 12));
  const el = h('div', { class: 'split' + (o.cls ? ' ' + o.cls : '') }, main, arrow);
  return { el, main, arrow };
}

