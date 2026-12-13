import * as api from './api.js';
import { ETC_ORDER, createSvgUse, extsOfFamily, familyOfExt } from './util.js';

export const KIND_OPTIONS = [
  { value: null, label: '전체' },
  { value: 'hwp', label: '한글' },
  { value: 'pdf', label: 'PDF' },
  { value: 'xlsx', label: '엑셀' },
  { value: 'docx', label: '워드' },
  { value: 'pptx', label: '피피티' },
  { value: 'img', label: '그림' },
  { value: 'zip', label: '압축' },
  { value: 'media', label: '미디어' },
  { value: 'txt', label: '텍스트' },
  { value: 'dir', label: '폴더' },
];

// 「자세히」: 형식 묶음별 확장자 (색인하는 확장자만).
// 늘 찾는 형식 + 설정 › 「찾을 파일 형식」에서 켜진 형식(setEnabledExtra로 받는다)
const BASE_EXTS = new Set([
  'hwp', 'hwpx', 'hwt', 'pdf', 'xlsx', 'xls', 'csv', 'cell', 'docx', 'doc', 'pptx', 'ppt', 'show',
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'svg', 'tif', 'tiff', 'ai', 'psd', 'eps',
  'zip', '7z', 'txt',
]);
const GROUP_DEFS = [
  ['hwp', '한글'], ['pdf', 'PDF'], ['xlsx', '엑셀'], ['docx', '워드'], ['pptx', '피피티'],
  ['img', '그림'], ['zip', '압축'], ['media', '미디어'], ['txt', '텍스트'],
];
let enabledExtra = [];
let EXT_GROUPS = [];
let EXT_ORDER = [];
function buildExtGroups() {
  const on = (e) => BASE_EXTS.has(e) || enabledExtra.includes(e);
  EXT_GROUPS = GROUP_DEFS.map(([kind, label]) => ({ kind, label, exts: extsOfFamily(kind).filter(on) }));
  const etc = enabledExtra.filter((e) => familyOfExt(e) === 'etc');
  const rank = (e) => (ETC_ORDER.includes(e) ? ETC_ORDER.indexOf(e) : 999);
  EXT_GROUPS.push({ kind: null, label: '기타', exts: etc.sort((a, b) => rank(a) - rank(b)) });
  EXT_GROUPS = EXT_GROUPS.filter((g) => g.exts.length > 0);
  EXT_ORDER = EXT_GROUPS.flatMap((g) => g.exts);
}
buildExtGroups();
/** 설정의 「찾을 파일 형식」에서 켜진 형식(더 찾는 형식만) */
export function setEnabledExtra(list) {
  enabledExtra = Array.isArray(list) ? list.map((e) => String(e).toLowerCase()) : [];
  extCountsAt = 0; // 형식이 바뀌었으니 다음에 열 때 개수를 새로 센다
  buildExtGroups();
}

// 형식 조건: null(모두) | { value: 'hwp', label } (묶음 하나) |
// { value: 'exts', kinds: ['hwp','pdf',…], exts: ['rtf',…], label } (여러 묶음·낱 확장자)
const FAM_LABEL = { hwp: '한글', pdf: 'PDF', xlsx: '엑셀', docx: '워드', pptx: '피피티', img: '그림', zip: '압축', media: '미디어', txt: '텍스트', dir: '폴더' };
const FAM_ORDER = ['hwp', 'pdf', 'xlsx', 'docx', 'pptx', 'img', 'zip', 'media', 'txt', 'dir'];
// 「자세히」에서 확장자별 파일 수 (0개는 숨김). 열 때마다 1분이 지났으면 새로 센다
let extCounts = null;
let extCountsAt = 0;

function famsOf(kind) {
  if (!kind) return [];
  return kind.value === 'exts' ? kind.kinds || [] : [kind.value];
}
function loneExtsOf(kind) {
  return kind?.value === 'exts' ? kind.exts || [] : [];
}
/** 「자세히」에서 보이는 묶음 확장자 (파일이 0개면 숨김) */
function visibleExts(g, keep = []) {
  if (!extCounts) return g.exts;
  return g.exts.filter((e) => (extCounts[e] || 0) > 0 || keep.includes(e));
}
/** 형식 상태 → 고른 확장자 목록 (묶음이면 그 묶음 전부) */
function extsOfKind(kind) {
  const s = new Set(loneExtsOf(kind));
  for (const f of famsOf(kind)) for (const e of EXT_GROUPS.find((g) => g.kind === f)?.exts || []) s.add(e);
  return [...s];
}
/** 묶음·낱 확장자로 형식 조건을 만든다. 한 묶음(보이는 것)을 다 고르면 그 묶음으로 바꾼다 */
function makeKind(fams, exts) {
  let F = [...new Set(fams)];
  let E = [...new Set(exts)];
  for (const g of EXT_GROUPS) {
    if (!g.kind) continue;
    if (F.includes(g.kind)) {
      E = E.filter((e) => !g.exts.includes(e));
      continue;
    }
    const vis = visibleExts(g);
    if (vis.length > 0 && vis.every((e) => E.includes(e))) {
      F.push(g.kind);
      E = E.filter((e) => !g.exts.includes(e));
    }
  }
  F = FAM_ORDER.filter((k) => F.includes(k));
  E = [...EXT_ORDER.filter((e) => E.includes(e)), ...E.filter((e) => !EXT_ORDER.includes(e))];
  if (F.length === 0 && E.length === 0) return null;
  if (F.length === 1 && E.length === 0) return { value: F[0], label: FAM_LABEL[F[0]] || F[0] };
  const names = [...F.map((f) => FAM_LABEL[f] || f), ...E];
  const label = names.length <= 3 ? names.join('·') : `${names.slice(0, 2).join('·')} 외 ${names.length - 2}개`;
  return { value: 'exts', kinds: F, exts: E, label };
}

export const PERIOD_OPTIONS = [
  { key: null, label: '전체 기간', btnLabel: '전체' },
  { key: 'today', label: '오늘', btnLabel: '오늘' },
  { key: 'this_week', label: '이번 주', btnLabel: '이번 주' },
  { key: 'this_month', label: '이번 달', btnLabel: '이번 달' },
  { key: 'this_year', label: '올해', btnLabel: '올해' },
];

// 정렬(6-2차, 사용자 결정 2026-12-09): 추천순 / 이름순 / 크기순 / 수정한 날짜순 + 종류별 보기.
// 메뉴에서 이미 고른 항목을 다시 누르면 거꾸로. 경로는 한 줄 목록 머리줄에서만 고른다.
export const SORT_KEYS = [
  { key: 'rec', label: '추천순' },
  { key: 'name', label: '이름순', asc: '이름순', desc: '이름 역순', defDesc: false },
  { key: 'size', label: '크기순', asc: '크기순 (작은 것부터)', desc: '크기순 (큰 것부터)', defDesc: true },
  { key: 'mtime', label: '수정한 날짜순', asc: '수정한 날짜순 (오래된 것부터)', desc: '수정한 날짜순', defDesc: true },
];
const PATH_SORT = { key: 'path', label: '경로순', asc: '경로순', desc: '경로 역순', defDesc: false };
const DEFAULT_SORT = { key: 'rec', desc: false };
const LS_SORT_KEY = 'pf.sort2';
const LS_GROUP_KEY = 'pf.groupKind';

export function sortDef(key) {
  return SORT_KEYS.find((k) => k.key === key) || (key === 'path' ? PATH_SORT : SORT_KEYS[0]);
}

function loadSort() {
  try {
    const v = JSON.parse(localStorage.getItem(LS_SORT_KEY) || 'null');
    if (v && typeof v.key === 'string' && sortDef(v.key).key === v.key) {
      return { key: v.key, desc: !!v.desc };
    }
  } catch {
    // 무시
  }
  return { ...DEFAULT_SORT };
}

function saveSort(sort) {
  try {
    localStorage.setItem(LS_SORT_KEY, JSON.stringify(sort));
  } catch {
    // 무시
  }
}

function loadGroup() {
  try {
    return localStorage.getItem(LS_GROUP_KEY) === '1';
  } catch {
    return false;
  }
}

export function sortLabel(sort) {
  const d = sortDef(sort.key);
  if (d.key === 'rec') return d.label;
  return sort.desc ? d.desc : d.asc;
}

const KIND_WORD_MAP = {
  한글: { value: 'hwp', label: '한글' },
  hwp: { value: 'hwp', label: '한글' },
  hwpx: { value: 'hwp', label: '한글' },
  pdf: { value: 'pdf', label: 'PDF' },
  엑셀: { value: 'xlsx', label: '엑셀' },
  xlsx: { value: 'xlsx', label: '엑셀' },
  xls: { value: 'xlsx', label: '엑셀' },
  워드: { value: 'docx', label: '워드' },
  docx: { value: 'docx', label: '워드' },
  피피티: { value: 'pptx', label: '피피티' },
  ppt: { value: 'pptx', label: '피피티' },
  pptx: { value: 'pptx', label: '피피티' },
  텍스트: { value: 'txt', label: '텍스트' },
  txt: { value: 'txt', label: '텍스트' },
  hwt: { value: 'hwp', label: '한글' },
  csv: { value: 'xlsx', label: '엑셀' },
  doc: { value: 'docx', label: '워드' },
  그림: { value: 'img', label: '그림' },
  사진: { value: 'img', label: '그림' },
  이미지: { value: 'img', label: '그림' },
  jpg: { value: 'img', label: '그림' },
  jpeg: { value: 'img', label: '그림' },
  png: { value: 'img', label: '그림' },
  gif: { value: 'img', label: '그림' },
  압축: { value: 'zip', label: '압축' },
  zip: { value: 'zip', label: '압축' },
  미디어: { value: 'media', label: '미디어' },
  동영상: { value: 'media', label: '미디어' },
  영상: { value: 'media', label: '미디어' },
  음악: { value: 'media', label: '미디어' },
  녹음: { value: 'media', label: '미디어' },
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toInputDateStr(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function startOfDaySec(d) {
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime() / 1000);
}

function endOfDaySec(d) {
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime() / 1000);
}

function parseInputDateStartSec(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

function parseInputDateEndSec(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  return Math.floor(d.getTime() / 1000);
}

export function computeDateRange(key, labelOverride = null) {
  const now = new Date();
  let startDate;
  let endDate;
  let label = labelOverride;

  if (key === 'today') {
    startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    endDate = new Date(startDate);
    label = label || '오늘';
  } else if (key === 'yesterday') {
    startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    endDate = new Date(startDate);
    label = label || '어제';
  } else if (key === 'this_week') {
    const day = now.getDay();
    const diff = day === 0 ? 6 : day - 1;
    startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff);
    endDate = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + 6);
    label = label || '이번 주';
  } else if (key === 'last_week') {
    const day = now.getDay();
    const diff = day === 0 ? 6 : day - 1;
    startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff - 7);
    endDate = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + 6);
    label = label || '지난주';
  } else if (key === 'this_month') {
    startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    label = label || '이번 달';
  } else if (key === 'last_month') {
    startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    endDate = new Date(now.getFullYear(), now.getMonth(), 0);
    label = label || '지난달';
  } else if (key === 'this_year') {
    startDate = new Date(now.getFullYear(), 0, 1);
    endDate = new Date(now.getFullYear(), 11, 31);
    label = label || '올해';
  } else if (key === 'last_year') {
    startDate = new Date(now.getFullYear() - 1, 0, 1);
    endDate = new Date(now.getFullYear() - 1, 11, 31);
    label = label || '작년';
  } else {
    return null;
  }

  return {
    key,
    label,
    dateFrom: startOfDaySec(startDate),
    dateTo: endOfDaySec(endDate),
    fromInput: toInputDateStr(startDate),
    toInput: toInputDateStr(endDate),
  };
}

function makeYearMonthRange(year, month, label) {
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0);
  return {
    key: `ym:${year}-${month}`,
    label,
    dateFrom: startOfDaySec(startDate),
    dateTo: endOfDaySec(endDate),
    fromInput: toInputDateStr(startDate),
    toInput: toInputDateStr(endDate),
  };
}

function makeYearRange(year, label) {
  const startDate = new Date(year, 0, 1);
  const endDate = new Date(year, 11, 31);
  return {
    key: `y:${year}`,
    label,
    dateFrom: startOfDaySec(startDate),
    dateTo: endOfDaySec(endDate),
    fromInput: toInputDateStr(startDate),
    toInput: toInputDateStr(endDate),
  };
}

function matchDatePhrase(text) {
  if (text === '오늘') return computeDateRange('today');
  if (text === '어제') return computeDateRange('yesterday');
  if (text === '이번 주') return computeDateRange('this_week');
  if (text === '지난주') return computeDateRange('last_week');
  if (text === '이번 달') return computeDateRange('this_month');
  if (text === '지난달') return computeDateRange('last_month');
  if (text === '올해') return computeDateRange('this_year');
  if (text === '작년') return computeDateRange('last_year');

  const ym = /^(\d{4})년\s+(\d{1,2})월$/.exec(text);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (year >= 1990 && year <= 2099 && month >= 1 && month <= 12) {
      return makeYearMonthRange(year, month, `${year}년 ${month}월`);
    }
  }
  const yOnly = /^(\d{4})년$/.exec(text);
  if (yOnly) {
    const year = Number(yOnly[1]);
    if (year >= 1990 && year <= 2099) {
      return makeYearRange(year, `${year}년`);
    }
  }
  const mOnly = /^(\d{1,2})월$/.exec(text);
  if (mOnly) {
    const month = Number(mOnly[1]);
    if (month >= 1 && month <= 12) {
      const year = new Date().getFullYear();
      return makeYearMonthRange(year, month, `${month}월`);
    }
  }
  return null;
}

/** 한국어 조사 로/으로 선택 */
export function particleRo(label) {
  if (!label) return '로';
  const last = label.charCodeAt(label.length - 1);
  if (last >= 0xac00 && last <= 0xd7a3) {
    const jong = (last - 0xac00) % 28;
    if (jong === 0 || jong === 8) {
      return '로';
    }
    return '으로';
  }
  return '로';
}

export function findClosestChipSuggestion(text, cursorPos, specialFolders) {
  if (!text) return null;
  const tokens = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  if (tokens.length === 0) return null;

  const folderMap = new Map();
  for (const sf of specialFolders || []) {
    if (sf?.label && sf?.path) {
      folderMap.set(sf.label.toLowerCase(), sf);
    }
  }

  const candidates = [];

  for (let i = 0; i + 1 < tokens.length; i++) {
    const pairText = `${tokens[i].text} ${tokens[i + 1].text}`;
    const range = matchDatePhrase(pairText);
    if (range) {
      candidates.push({
        category: 'period',
        raw: text.slice(tokens[i].start, tokens[i + 1].end),
        start: tokens[i].start,
        end: tokens[i + 1].end,
        chipText: `날짜: ${range.label}`,
        payload: range,
      });
    }
  }

  for (const tok of tokens) {
    const dateRange = matchDatePhrase(tok.text);
    if (dateRange) {
      candidates.push({
        category: 'period',
        raw: tok.text,
        start: tok.start,
        end: tok.end,
        chipText: `날짜: ${dateRange.label}`,
        payload: dateRange,
      });
      continue;
    }

    const lower = tok.text.toLowerCase();
    const kindObj = KIND_WORD_MAP[lower];
    if (kindObj) {
      candidates.push({
        category: 'kind',
        raw: tok.text,
        start: tok.start,
        end: tok.end,
        chipText: `형식: ${kindObj.label}`,
        payload: kindObj,
      });
      continue;
    }

    const folderObj = folderMap.get(lower);
    if (folderObj) {
      candidates.push({
        category: 'folder',
        raw: tok.text,
        start: tok.start,
        end: tok.end,
        chipText: `폴더: ${folderObj.label}`,
        payload: folderObj,
      });
    }
  }

  if (candidates.length === 0) return null;

  const pos = typeof cursorPos === 'number' ? cursorPos : text.length;
  const distOf = (c) => {
    if (pos >= c.start && pos <= c.end) return 0;
    return Math.min(Math.abs(pos - c.start), Math.abs(pos - c.end));
  };

  candidates.sort((a, b) => {
    const da = distOf(a);
    const db = distOf(b);
    if (da !== db) return da - db;
    const la = a.end - a.start;
    const lb = b.end - b.start;
    if (la !== lb) return lb - la;
    return b.start - a.start;
  });

  return candidates[0];
}

export function createFilterController({ onChange, onBeforeOpenPopup }) {
  const chipsContainer = document.getElementById('search-chips');
  const searchInput = document.getElementById('search-input');
  const kindBtn = document.getElementById('btn-filter-kind');
  const periodBtn = document.getElementById('btn-filter-period');
  const sortBtn = document.getElementById('btn-filter-sort');
  const quickEl = document.getElementById('kind-quick');
  const popEl = document.getElementById('filter-pop');

  const filterState = {
    kind: null, // { value, label }
    period: null, // { key, label, dateFrom, dateTo, fromInput, toInput }
    folder: null, // { label, path }
    sort: loadSort(), // { key, desc }
    group: loadGroup(), // 종류별 보기
    chipOrder: [], // ['kind', 'period', 'folder'] 표시 순서
  };

  let openMenu = null; // 'kind' | 'period' | 'sort' | null
  let menuHighlightIdx = -1;
  let menuItems = [];

  function syncPlaceholder() {
    // 검색창 안에는 폴더 조건만 보인다(형식은 칩 줄, 기간은 기간 단추에)
    const hasChip = !!filterState.folder;
    searchInput.placeholder = hasChip
      ? ''
      : '문서 내용이나 파일명으로 검색 — 예: 회의록 지난주 pdf';
  }

  function renderChips() {
    chipsContainer.replaceChildren();
    const activeMap = {
      kind: null,
      period: null,
      folder: filterState.folder ? `폴더: ${filterState.folder.label}` : null,
    };

    filterState.chipOrder = filterState.chipOrder.filter((cat) => activeMap[cat] !== null);
    for (const cat of ['kind', 'period', 'folder']) {
      if (activeMap[cat] && !filterState.chipOrder.includes(cat)) {
        filterState.chipOrder.push(cat);
      }
    }

    for (const cat of filterState.chipOrder) {
      const text = activeMap[cat];
      if (!text) continue;
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.appendChild(document.createTextNode(text));

      const xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.tabIndex = -1;
      xBtn.className = 'chip-x';
      xBtn.setAttribute('aria-label', `${text} 제거`);
      xBtn.appendChild(createSvgUse('x'));
      xBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      xBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeCategory(cat);
      });
      chip.appendChild(xBtn);
      chipsContainer.appendChild(chip);
    }
    syncPlaceholder();
  }

  function setBtnContent(btn, prefix, valueLabel, isOn, isOpen) {
    if (!btn) return;
    btn.classList.toggle('on', isOn);
    btn.replaceChildren();
    btn.appendChild(document.createTextNode(`${prefix} `));
    const b = document.createElement('b');
    b.textContent = valueLabel;
    btn.appendChild(b);
    btn.appendChild(document.createTextNode(' '));
    btn.appendChild(createSvgUse(isOpen ? 'up' : 'chev'));
  }

  function renderButtons() {
    quickEl?.querySelectorAll('button').forEach((b) => {
      const fams = famsOf(filterState.kind);
      if (b.dataset.more !== undefined) {
        // 빠른 칩에 없는 묶음이나 낱 확장자를 골랐으면 「더보기」가 켜진 모양
        const quick = [...quickEl.querySelectorAll('button[data-kind]')].map((x) => x.dataset.kind);
        const extra = loneExtsOf(filterState.kind).length > 0 || fams.some((f) => !quick.includes(f));
        b.classList.toggle('on', extra || openMenu === 'exts');
        b.setAttribute('aria-expanded', openMenu === 'exts' ? 'true' : 'false');
      } else if (b.dataset.kind === '') {
        b.classList.toggle('on', !filterState.kind);
      } else {
        b.classList.toggle('on', fams.includes(b.dataset.kind));
      }
    });
    const kindLabel = filterState.kind ? filterState.kind.label : '모두';
    setBtnContent(kindBtn, '형식', kindLabel, !!filterState.kind, openMenu === 'exts');

    const periodLabel = filterState.period ? filterState.period.label : '전체';
    setBtnContent(periodBtn, '기간', periodLabel, !!filterState.period, openMenu === 'period');

    setBtnContent(
      sortBtn,
      '정렬',
      sortLabel(filterState.sort) + (filterState.group ? ' · 종류별' : ''),
      false,
      openMenu === 'sort',
    );
  }

  function closePopup({ restoreFocus = false } = {}) {
    if (!openMenu) return;
    openMenu = null;
    menuHighlightIdx = -1;
    menuItems = [];
    popEl.hidden = true;
    popEl.replaceChildren();
    popEl.classList.remove('is-period', 'is-exts');
    renderButtons();
    if (restoreFocus) {
      searchInput.focus();
    }
  }

  function applyCustomDateInputs(fromStr, toStr) {
    if (!fromStr && !toStr) {
      filterState.period = null;
    } else {
      const fLabel = fromStr ? fromStr.replace(/-/g, '.') : '';
      const tLabel = toStr ? toStr.replace(/-/g, '.') : '';
      filterState.period = {
        key: 'custom',
        label: `${fLabel}~${tLabel}`,
        dateFrom: fromStr ? parseInputDateStartSec(fromStr) : null,
        dateTo: toStr ? parseInputDateEndSec(toStr) : null,
        fromInput: fromStr || '',
        toInput: toStr || '',
      };
    }
    renderChips();
    renderButtons();
    onChange?.();
  }

  function paintHighlight() {
    for (let i = 0; i < menuItems.length; i++) {
      menuItems[i].el.classList.toggle('on', i === menuHighlightIdx);
    }
  }

  function openDropdown(type, anchorBtn) {
    if (openMenu === type) {
      closePopup();
      return;
    }
    onBeforeOpenPopup?.();
    openMenu = type;
    menuHighlightIdx = -1;
    menuItems = [];
    popEl.replaceChildren();
    popEl.classList.toggle('is-period', type === 'period');

    const makeOptionRow = (label, isActive, onPick) => {
      const it = document.createElement('div');
      it.className = 'it';
      const lbl = document.createElement('span');
      lbl.className = 'pop-lbl';
      lbl.textContent = label;
      it.appendChild(lbl);

      if (isActive) {
        const chk = document.createElement('span');
        chk.className = 'chk-mark';
        chk.appendChild(createSvgUse('check'));
        it.appendChild(chk);
      }

      const idx = menuItems.length;
      menuItems.push({ el: it, onPick });
      if (isActive) {
        menuHighlightIdx = idx;
      }

      it.addEventListener('mousedown', (e) => e.preventDefault());
      it.addEventListener('mouseenter', () => {
        menuHighlightIdx = idx;
        paintHighlight();
      });
      it.addEventListener('click', (e) => {
        e.stopPropagation();
        onPick();
        closePopup();
      });
      return it;
    };

    if (type === 'exts') {
      fillExts();
    } else if (type === 'kind') {
      const curVal = filterState.kind ? filterState.kind.value : null;
      for (const opt of KIND_OPTIONS) {
        popEl.appendChild(
          makeOptionRow(opt.label, opt.value === curVal, () => {
            filterState.kind = opt.value ? { value: opt.value, label: opt.label } : null;
            renderChips();
            renderButtons();
            onChange?.();
          }),
        );
      }
    } else if (type === 'period') {
      const curKey = filterState.period ? filterState.period.key : null;
      for (const opt of PERIOD_OPTIONS) {
        popEl.appendChild(
          makeOptionRow(opt.label, opt.key === curKey, () => {
            filterState.period = opt.key ? computeDateRange(opt.key, opt.btnLabel) : null;
            renderChips();
            renderButtons();
            onChange?.();
          }),
        );
      }

      const datesRow = document.createElement('div');
      datesRow.className = 'dates';
      const fromInput = document.createElement('input');
      fromInput.type = 'date';
      fromInput.value = filterState.period?.fromInput || '';
      fromInput.setAttribute('aria-label', '시작 날짜');

      const tilde = document.createElement('span');
      tilde.textContent = '~';

      const toInput = document.createElement('input');
      toInput.type = 'date';
      toInput.value = filterState.period?.toInput || '';
      toInput.setAttribute('aria-label', '끝 날짜');

      const onDateChange = () => {
        applyCustomDateInputs(fromInput.value, toInput.value);
      };
      fromInput.addEventListener('change', onDateChange);
      toInput.addEventListener('change', onDateChange);
      // 날짜 입력 칸 누를 때 바깥 닫기 핸들러로 닫히지 않게 막는다
      datesRow.addEventListener('mousedown', (e) => e.stopPropagation());

      datesRow.appendChild(fromInput);
      datesRow.appendChild(tilde);
      datesRow.appendChild(toInput);
      popEl.appendChild(datesRow);
    } else if (type === 'sort') {
      const cur = filterState.sort;
      for (const def of SORT_KEYS) {
        const active = def.key === cur.key;
        const row = makeOptionRow(active ? sortLabel(cur) : def.label, active, () => {
          // 고른 항목을 다시 누르면 거꾸로 (추천순은 방향 없음)
          if (!active) setSort(def.key);
          else if (def.key !== 'rec') setSort(def.key, !cur.desc);
        });
        if (def.key !== 'rec') row.title = '다시 누르면 거꾸로';
        popEl.appendChild(row);
      }
      const sep = document.createElement('div');
      sep.className = 'sep';
      popEl.appendChild(sep);
      const grp = makeOptionRow('종류별 보기', filterState.group, () => setGroup(!filterState.group));
      grp.classList.add('chkrow');
      popEl.appendChild(grp);
    }

    paintHighlight();
    renderButtons();

    popEl.hidden = false;
    const btnRect = anchorBtn.getBoundingClientRect();
    const popRect = popEl.getBoundingClientRect();
    const left = Math.min(btnRect.left, Math.max(8, window.innerWidth - popRect.width - 8));
    popEl.style.left = `${left}px`;
    popEl.style.top = `${btnRect.bottom + 6}px`;
  }

  // 「자세히」: 확장자를 묶음별로 여러 개 고른다. 한 묶음을 다 고르면 그 형식(예: 한글)으로 바뀐다.
  // 폴더 칩은 「자세히」에 없으므로 그대로 둔다.
  function setExts(list) {
    const keepDir = famsOf(filterState.kind).includes('dir') ? ['dir'] : [];
    filterState.kind = makeKind(keepDir, list);
    renderChips();
    renderButtons();
    onChange?.();
  }

  function refreshExtCounts() {
    if (extCounts && Date.now() - extCountsAt < 60_000) return;
    extCountsAt = Date.now();
    api
      .extCounts()
      .then((m) => {
        extCounts = m || {};
        if (openMenu === 'exts') fillExts();
      })
      .catch(() => {});
  }

  function fillExts() {
    refreshExtCounts();
    popEl.replaceChildren();
    popEl.classList.add('is-exts');
    const cur = extsOfKind(filterState.kind);
    const wrap = document.createElement('div');
    wrap.className = 'ext-grid';
    for (const g of EXT_GROUPS) {
      // 파일이 0개인 확장자는 숨긴다(낱으로 직접 고른 것만 남김)
      const vis = visibleExts(g, loneExtsOf(filterState.kind));
      if (vis.length === 0) continue;
      const n = vis.filter((e) => cur.includes(e)).length;
      const fam = document.createElement('label');
      fam.className = 'ext-fam';
      const fcb = document.createElement('input');
      fcb.type = 'checkbox';
      fcb.tabIndex = -1;
      fcb.checked = n === vis.length;
      fcb.indeterminate = n > 0 && n < vis.length;
      fam.title = fcb.checked ? `${g.label} 모두 빼기` : `${g.label} 모두 고르기`;
      fcb.addEventListener('change', () => {
        setExts(n === vis.length ? cur.filter((x) => !g.exts.includes(x)) : [...cur, ...vis]);
        fillExts();
      });
      fam.append(fcb, document.createTextNode(g.label));
      const row = document.createElement('div');
      row.className = 'ext-row';
      for (const ext of vis) {
        const lb = document.createElement('label');
        lb.className = 'ext-ck';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.tabIndex = -1;
        cb.checked = cur.includes(ext);
        cb.addEventListener('change', () => {
          setExts(cb.checked ? [...cur, ext] : cur.filter((x) => x !== ext));
          fillExts();
        });
        const nm = document.createElement('span');
        nm.className = 'ext-nm';
        nm.textContent = ext;
        lb.append(cb, nm);
        if (extCounts) {
          const c = document.createElement('span');
          c.className = 'ext-n';
          c.textContent = (extCounts[ext] || 0).toLocaleString('ko-KR');
          lb.appendChild(c);
        }
        row.appendChild(lb);
      }
      wrap.append(fam, row);
    }
    // 폴더(창이 좁아 칩 줄이 접혔을 때도 여기서 고른다)
    {
      const on = famsOf(filterState.kind).includes('dir');
      const fam = document.createElement('label');
      fam.className = 'ext-fam';
      const fcb = document.createElement('input');
      fcb.type = 'checkbox';
      fcb.tabIndex = -1;
      fcb.checked = on;
      fcb.addEventListener('change', () => {
        const fams = famsOf(filterState.kind).filter((f) => f !== 'dir');
        filterState.kind = makeKind(on ? fams : [...fams, 'dir'], loneExtsOf(filterState.kind));
        renderChips();
        renderButtons();
        onChange?.();
        fillExts();
      });
      fam.append(fcb, document.createTextNode('폴더'));
      wrap.append(fam, document.createElement('div'));
    }
    if (wrap.childElementCount <= 2) {
      const empty = document.createElement('div');
      empty.className = 'ext-empty';
      empty.textContent = '아직 찾은 파일이 없습니다';
      wrap.appendChild(empty);
    }
    popEl.appendChild(wrap);
    const foot = document.createElement('div');
    foot.className = 'ext-foot';
    const tip = document.createElement('span');
    tip.textContent = '여러 개를 고를 수 있습니다';
    const clr = document.createElement('button');
    clr.type = 'button';
    clr.tabIndex = -1;
    clr.className = 'btn sm';
    clr.textContent = '모두 해제';
    clr.disabled = cur.length === 0;
    clr.addEventListener('click', (e) => {
      e.stopPropagation();
      setExts([]);
      fillExts();
    });
    foot.append(tip, clr);
    popEl.appendChild(foot);
  }

  function removeCategory(cat) {
    if (cat === 'kind') filterState.kind = null;
    else if (cat === 'period') filterState.period = null;
    else if (cat === 'folder') filterState.folder = null;
    renderChips();
    renderButtons();
    onChange?.();
  }

  function applyChip(suggestion) {
    if (!suggestion) return;
    if (suggestion.category === 'kind') {
      // 치면 그 칩이 켜진다(이미 고른 형식에 더함)
      const k = suggestion.payload?.value;
      const fams = famsOf(filterState.kind);
      const lone = loneExtsOf(filterState.kind);
      const own = EXT_GROUPS.find((g) => g.kind === k)?.exts || [];
      filterState.kind = k ? makeKind([...fams, k], lone.filter((x) => !own.includes(x))) : suggestion.payload;
    } else if (suggestion.category === 'period') {
      filterState.period = suggestion.payload;
    } else if (suggestion.category === 'folder') {
      filterState.folder = suggestion.payload;
    }
    if (!filterState.chipOrder.includes(suggestion.category)) {
      filterState.chipOrder.push(suggestion.category);
    }
    renderChips();
    renderButtons();
  }

  /** 형식·기간·폴더 조건을 모두 풀고 다시 찾기 (0건 안내의 「필터 풀고 다시 찾기」) */
  function clearAll() {
    if (!hasAnyChip()) return false;
    filterState.kind = null;
    filterState.period = null;
    filterState.folder = null;
    renderChips();
    renderButtons();
    onChange?.();
    return true;
  }

  function removeLastChip() {
    if (filterState.chipOrder.length === 0) return false;
    const lastCat = filterState.chipOrder[filterState.chipOrder.length - 1];
    removeCategory(lastCat);
    return true;
  }

  function hasAnyChip() {
    return !!(filterState.kind || filterState.period || filterState.folder);
  }

  /** 정렬 바꾸기. desc를 안 주면 그 기준의 기본 방향 */
  function setSort(key, desc) {
    const def = sortDef(key);
    filterState.sort = { key: def.key, desc: desc === undefined ? !!def.defDesc : !!desc };
    saveSort(filterState.sort);
    renderButtons();
    onChange?.();
  }

  function setGroup(on) {
    filterState.group = !!on;
    try {
      localStorage.setItem(LS_GROUP_KEY, filterState.group ? '1' : '0');
    } catch {
      // 무시
    }
    renderButtons();
    onChange?.();
  }

  /** 한 줄 목록 머리줄 누르기: 기본 방향 → 거꾸로 → 추천순으로 돌아감 */
  function toggleSortByColumn(key) {
    const cur = filterState.sort;
    const def = sortDef(key);
    if (cur.key !== key) setSort(key);
    else if (cur.desc === !!def.defDesc) setSort(key, !cur.desc);
    else setSort('rec');
  }

  function getSearchParams() {
    const srt = filterState.sort;
    return {
      sort: srt.key === 'rec' ? 'rel' : `${srt.key}:${srt.desc ? 'desc' : 'asc'}`,
      sortState: { ...srt },
      group: filterState.group,
      // 「자세히」로 고른 확장자는 'ext:hwpx'처럼 넘긴다
      kinds: filterState.kind
        ? filterState.kind.value === 'exts'
          ? [...(filterState.kind.kinds || []), ...filterState.kind.exts.map((e) => `ext:${e}`)]
          : [filterState.kind.value]
        : null,
      dateFrom: filterState.period ? filterState.period.dateFrom : null,
      dateTo: filterState.period ? filterState.period.dateTo : null,
      under: filterState.folder ? [filterState.folder.path] : null,
    };
  }

  function handleKeyDown(e) {
    if (!openMenu) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      closePopup({ restoreFocus: true });
      return true;
    }
    if (e.key === 'ArrowDown') {
      if (menuItems.length === 0) return true;
      e.preventDefault();
      menuHighlightIdx = (menuHighlightIdx + 1) % menuItems.length;
      paintHighlight();
      return true;
    }
    if (e.key === 'ArrowUp') {
      if (menuItems.length === 0) return true;
      e.preventDefault();
      menuHighlightIdx =
        menuHighlightIdx <= 0 ? menuItems.length - 1 : menuHighlightIdx - 1;
      paintHighlight();
      return true;
    }
    if (e.key === 'Enter') {
      if (menuHighlightIdx >= 0 && menuHighlightIdx < menuItems.length) {
        e.preventDefault();
        menuItems[menuHighlightIdx].onPick();
        closePopup({ restoreFocus: true });
        return true;
      }
    }
    return false;
  }

  for (const [btn, type] of [
    [kindBtn, 'exts'],
    [periodBtn, 'period'],
    [sortBtn, 'sort'],
  ]) {
    btn?.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn?.addEventListener('click', (e) => {
      e.stopPropagation();
      openDropdown(type, btn);
    });
  }

  // 6-9차: 종류 빠른 단추 — 누르면 그 종류만, 다시 누르면 전체
  quickEl?.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });
  quickEl?.addEventListener('click', (e) => {
    const more = e.target.closest('button[data-more]');
    if (more) {
      e.stopPropagation();
      openDropdown('exts', more);
      return;
    }
    const b = e.target.closest('button[data-kind]');
    if (!b) return;
    e.stopPropagation();
    closePopup();
    // 「모두」는 형식 조건을 다 풀고, 나머지는 누르는 대로 여러 개 (다시 누르면 그것만 빠짐)
    const k = b.dataset.kind;
    if (!k) {
      filterState.kind = null;
    } else {
      const fams = famsOf(filterState.kind);
      const lone = loneExtsOf(filterState.kind);
      if (fams.includes(k)) {
        filterState.kind = makeKind(fams.filter((f) => f !== k), lone);
      } else {
        const own = EXT_GROUPS.find((g) => g.kind === k)?.exts || [];
        filterState.kind = makeKind([...fams, k], lone.filter((x) => !own.includes(x)));
      }
    }
    renderChips();
    renderButtons();
    onChange?.();
  });

  popEl?.addEventListener('mousedown', (e) => {
    if (!e.target.closest('input')) {
      e.preventDefault();
    }
    e.stopPropagation();
  });

  renderChips();
  renderButtons();

  return {
    applyChip,
    removeLastChip,
    hasTokenChip: () => !!filterState.folder,
    clearAll,
    hasAnyChip,
    getSearchParams,
    setSort,
    setGroup,
    toggleSortByColumn,
    closePopup,
    isOpen: () => !!openMenu,
    handleKeyDown,
  };
}
