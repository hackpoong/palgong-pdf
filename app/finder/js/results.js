import {
  KIND_LABELS,
  appendParts,
  createCard,
  extFromName,
  familyOfExt,
  formatDate,
  getStatusBadge,
  kindFamily,
  formatSize,
  applySysIcon,
  createSvgUse,
} from './util.js';

// ===== 종류별 보기 (6-2차): 종류마다 머리글, 머리글을 누르면 접고 펼침 =====
// 접은 종류는 앱을 끌 때까지 기억한다
const collapsedKinds = new Set();
let groupCounts = new Map();
let lastGroupKind = null;

// ===== 이름/내용 나누기 (6-4차): 카드 보기에서만. 접은 것은 새로 검색하면 다시 펼침 =====
const SECTION_LABELS = { 'sec-name': '이름으로 찾음', 'sec-content': '내용에서 찾음' };

function createKindHeader(kind, handlers) {
  const h = document.createElement('div');
  h.className = 'kgrp-h' + (collapsedKinds.has(kind) ? ' closed' : '');
  h.dataset.kind = kind;
  const chev = document.createElement('i');
  chev.className = 'kchev';
  chev.textContent = '▾';
  const lbl = document.createElement('b');
  lbl.textContent = SECTION_LABELS[kind] || KIND_LABELS[kind] || kind;
  const cnt = document.createElement('span');
  const countKey = kind.startsWith('sec-') ? kind.slice(4) : kind;
  cnt.textContent = `${(groupCounts.get(countKey) || 0).toLocaleString('ko-KR')}건`;
  h.append(chev, lbl, cnt);
  h.addEventListener('mousedown', (e) => e.preventDefault());
  h.addEventListener('click', () => {
    if (collapsedKinds.has(kind)) collapsedKinds.delete(kind);
    else collapsedKinds.add(kind);
    const closed = collapsedKinds.has(kind);
    const container = h.parentElement;
    h.classList.toggle('closed', closed);
    container?.querySelectorAll(`[data-kgrp="${kind}"]`).forEach((el) => {
      el.hidden = closed;
    });
    handlers.onKindToggle?.();
  });
  return h;
}

// ===== 날짜 머리글 (6-3차): 빈 검색에서 추천순·수정한 날짜순(최신)일 때 =====
let lastDateKey = null;
const DATE_KEYS = ['오늘', '어제', '이번 주', '이번 달', '이전'];
let dateCounts = []; // 6-9차: 구간별 전체 건수 (백엔드가 셈)

/** 6-9차: 날짜 머리글 구간 경계 (ms, 최신→과거) — dateBucket과 같은 기준 */
export function dateEdgesNow() {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dow = now.getDay() === 0 ? 6 : now.getDay() - 1;
  const week = today - dow * 86400000;
  const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return [today, today - 86400000, week, month];
}

function dateBucket(t) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dow = now.getDay() === 0 ? 6 : now.getDay() - 1;
  const week = today - dow * 86400000;
  const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  if (t >= today) return '오늘';
  if (t >= today - 86400000) return '어제';
  if (t >= week) return '이번 주';
  if (t >= month) return '이번 달';
  return '이전';
}

function placeDateHeader(container, item, handlers) {
  const mode = handlers.dateHeaderMode?.();
  if (!mode) return;
  const t = mode === 'recent' ? Math.max(item.mtime || 0, item.opened || 0) : item.mtime || 0;
  const key = dateBucket(t);
  if (key === lastDateKey) return;
  lastDateKey = key;
  const h = document.createElement('div');
  h.className = 'dgrp-h';
  h.textContent = key;
  const n = dateCounts[DATE_KEYS.indexOf(key)];
  if (n > 0) {
    const c = document.createElement('span');
    c.className = 'dc';
    c.textContent = n.toLocaleString('ko-KR');
    h.appendChild(c);
  }
  container.appendChild(h);
}

/** 종류별 보기면 종류가 바뀌는 곳에 머리글을 넣고, 항목에 종류 표시 */
function placeGroupHeader(container, el, entry, item, handlers) {
  if (!handlers.isGrouped?.()) {
    if (!handlers.isSplit?.()) {
      placeDateHeader(container, item, handlers);
      return;
    }
    const sec = item.nameHit ? 'sec-name' : 'sec-content';
    entry.kind = sec;
    el.dataset.kgrp = sec;
    if (item.nameHit) el.classList.add('nm-only'); // 이름으로 찾은 것은 본문 요약 없이
    if (sec !== lastGroupKind) {
      container.appendChild(createKindHeader(sec, handlers));
      lastGroupKind = sec;
    }
    if (collapsedKinds.has(sec)) el.hidden = true;
    return;
  }
  const kind = kindFamily(item);
  entry.kind = kind;
  el.dataset.kgrp = kind;
  if (kind !== lastGroupKind) {
    container.appendChild(createKindHeader(kind, handlers));
    lastGroupKind = kind;
  }
  if (collapsedKinds.has(kind)) el.hidden = true;
}

const INITIAL_COPY_LIMIT = 5;

function createCopyCard(copy, repItem, handlers) {
  const copyExt = extFromName(copy.name) || repItem.ext;
  const copyItem = {
    id: copy.id,
    kind: 'file',
    path: copy.path,
    dir: copy.dir,
    name: copy.name,
    ext: copyExt,
    mtime: copy.mtime,
    status: 'ok',
  };
  const nameParts =
    copy.nameParts && copy.nameParts.length > 0
      ? copy.nameParts
      : copy.name === repItem.name
        ? repItem.nameParts
        : null;
  const { card } = createCard(copyItem, {
    isHome: false,
    nameParts,
    snippet: repItem.snippet,
    sheet: repItem.sheet,
    status: 'ok',
    onSelect: (el, it, ev) => handlers.onSelect(el, it, ev),
    onOpen: (it) => handlers.onOpen(it),
    onContextMenu: (ev, el, it) => handlers.onContextMenu?.(ev, el, it),
    onPointerDown: (ev, el, it) => handlers.onPointerDown?.(ev, el, it),
  });
  return { row: card, item: copyItem };
}

function populateGroupCopies(groupObj, handlers) {
  if (groupObj.populated) return;
  groupObj.populated = true;

  const copies = groupObj.repItem.copies;
  const initialCount = groupObj.showAll
    ? copies.length
    : Math.min(INITIAL_COPY_LIMIT, copies.length);

  for (let i = 0; i < initialCount; i++) {
    const entry = createCopyCard(copies[i], groupObj.repItem, handlers);
    groupObj.copiesInner.appendChild(entry.row);
    groupObj.copyRows.push({ row: entry.row, item: entry.item, group: groupObj });
  }

  const remaining = copies.length - initialCount;
  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.tabIndex = -1;
    moreBtn.className = 'cgrp-more';
    moreBtn.textContent = `나머지 ${remaining}개 더 보기`;
    moreBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      groupObj.showAll = true;
      moreBtn.remove();
      groupObj.moreBtn = null;
      for (let i = INITIAL_COPY_LIMIT; i < copies.length; i++) {
        const entry = createCopyCard(copies[i], groupObj.repItem, handlers);
        groupObj.copiesInner.appendChild(entry.row);
        groupObj.copyRows.push({ row: entry.row, item: entry.item, group: groupObj });
      }
      if (handlers.onLayoutChange) {
        handlers.onLayoutChange();
      }
    });
    groupObj.copiesInner.appendChild(moreBtn);
    groupObj.moreBtn = moreBtn;
  }
}

export function setGroupOpen(groupObj, open, handlers) {
  if (groupObj.isOpen === open) return false;
  if (open) {
    populateGroupCopies(groupObj, handlers);
  }
  groupObj.isOpen = open;
  groupObj.el.classList.toggle('is-open', open);
  groupObj.sameBtn.classList.toggle('open', open);
  if (groupObj.sameIconUse) {
    groupObj.sameIconUse.setAttribute('href', open ? '#up' : '#chev');
  }
  if (handlers.onGroupToggle) {
    handlers.onGroupToggle(groupObj, open);
  }
  return true;
}

// ===== 한 줄 목록 (Everything 식) =====
const LIST_COLS = [
  { key: 'name', label: '이름', def: 250, min: 120 },
  { key: 'path', label: '경로', def: 170, min: 80 },
  { key: 'size', label: '크기', def: 64, min: 50, right: true },
  { key: 'mtime', label: '수정한 날짜', def: 128, min: 90 },
];
const LS_COLS_KEY = 'pf.listCols';
// 6-5차: 머리줄 우클릭으로 숨긴 열 (이름은 늘 보임)
const LS_HIDDEN_KEY = 'pf.listHidden';
const HIDEABLE = [
  { key: 'path', label: '경로', cell: 'c-path' },
  { key: 'size', label: '크기', cell: 'c-size' },
  { key: 'mtime', label: '수정한 날짜', cell: 'c-date' },
  { key: 'body', label: '본문', cell: 'c-body' },
];
const CELL_OF = { name: 'c-name', path: 'c-path', size: 'c-size', mtime: 'c-date' };

function loadHidden() {
  try {
    return new Set(JSON.parse(localStorage.getItem(LS_HIDDEN_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function loadColWidths() {
  try {
    const v = JSON.parse(localStorage.getItem(LS_COLS_KEY) || 'null');
    if (Array.isArray(v) && v.length === LIST_COLS.length) {
      return v.map((w, i) => Math.max(LIST_COLS[i].min, Number(w) || LIST_COLS[i].def));
    }
  } catch {
    // 무시
  }
  return LIST_COLS.map((c) => c.def);
}

export function applyColWidths(container) {
  const ws = loadColWidths();
  const hidden = loadHidden();
  LIST_COLS.forEach((c, i) =>
    container.style.setProperty(`--c-${c.key}`, hidden.has(c.key) ? '0px' : `${ws[i]}px`),
  );
  for (const h of HIDEABLE) container.classList.toggle(`hide-${h.key}`, hidden.has(h.key));
}

function toggleHidden(key, container) {
  const hidden = loadHidden();
  if (hidden.has(key)) hidden.delete(key);
  else hidden.add(key);
  try {
    localStorage.setItem(LS_HIDDEN_KEY, JSON.stringify([...hidden]));
  } catch {
    // 무시
  }
  if (container) applyColWidths(container);
}

/** 열 경계 두 번 누르기: 보이는 줄 중 가장 긴 내용에 너비를 맞춤 */
function autoFitColumn(idx, container) {
  if (!container) return;
  const col = LIST_COLS[idx];
  let w = col.min;
  const head = container.querySelector(`.lhead .lh[data-k="${col.key}"]`);
  if (head) w = Math.max(w, head.scrollWidth + 4);
  container.querySelectorAll(`.lrow .${CELL_OF[col.key]}`).forEach((el) => {
    if (col.key === 'path') {
      // 경로 칸은 조각이 줄을 넘겨 숨으므로 한 줄로 늘어놓은 너비로 잰다
      el.classList.add('fit');
      w = Math.max(w, (el.firstElementChild?.offsetWidth || 0) + (el.lastElementChild?.scrollWidth || 0) + 18);
      el.classList.remove('fit');
    } else w = Math.max(w, el.scrollWidth + 2);
  });
  w = Math.min(800, Math.round(w));
  const ws = loadColWidths();
  ws[idx] = w;
  container.style.setProperty(`--c-${col.key}`, `${w}px`);
  if (col.key === 'path') markCutPaths(container);
  try {
    localStorage.setItem(LS_COLS_KEY, JSON.stringify(ws));
  } catch {
    // 무시
  }
}

export { formatSize };

function createListHeader(handlers) {
  const hd = document.createElement('div');
  hd.className = 'lhead';
  const sort = handlers.getSortState?.() || { key: 'mtime', desc: true };
  const cols = [...LIST_COLS, { key: 'body', label: '본문' }];
  cols.forEach((c, i) => {
    const cell = document.createElement('span');
    cell.className = 'lh' + (c.right ? ' r' : '') + (c.key === 'body' ? ' nosort' : '');
    cell.dataset.k = c.key;
    const lbl = document.createElement('span');
    lbl.textContent = c.label;
    cell.appendChild(lbl);
    if (sort.key === c.key) {
      const arr = document.createElement('i');
      arr.className = 'sort-arr';
      arr.textContent = sort.desc ? '▼' : '▲';
      cell.appendChild(arr);
    }
    cell.addEventListener('mousedown', (e) => e.preventDefault());
    if (c.key !== 'body') {
      cell.addEventListener('click', () => handlers.onSortColumn?.(c.key));
    }
    if (i < LIST_COLS.length) {
      const grip = document.createElement('span');
      grip.className = 'lgrip';
      grip.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        startColResize(e, i, hd.parentElement);
      });
      grip.addEventListener('click', (e) => e.stopPropagation());
      grip.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        autoFitColumn(i, hd.parentElement);
      });
      cell.appendChild(grip);
    }
    hd.appendChild(cell);
  });
  // 머리줄 우클릭: 보일 열 고르기 (탐색기처럼)
  hd.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const hidden = loadHidden();
    const defs = [
      { label: '이름', checked: true, disabled: true, fn: () => {} },
      ...HIDEABLE.map((h) => ({
        label: h.label,
        checked: !hidden.has(h.key),
        fn: () => toggleHidden(h.key, hd.parentElement),
      })),
    ];
    handlers.onHeaderMenu?.(e.clientX, e.clientY, defs);
  });
  return hd;
}

function startColResize(e, idx, container) {
  if (!container) return;
  const ws = loadColWidths();
  const startX = e.clientX;
  const startW = ws[idx];
  document.body.classList.add('col-resizing');
  let marking = false;
  const move = (ev) => {
    ws[idx] = Math.max(LIST_COLS[idx].min, Math.round(startW + ev.clientX - startX));
    container.style.setProperty(`--c-${LIST_COLS[idx].key}`, `${ws[idx]}px`);
    if (LIST_COLS[idx].key === 'path' && !marking) {
      marking = true;
      requestAnimationFrame(() => { marking = false; markCutPaths(container); });
    }
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.classList.remove('col-resizing');
    try {
      localStorage.setItem(LS_COLS_KEY, JSON.stringify(ws));
    } catch {
      // 무시
    }
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

// 목록 「본문」 칸은 좁아서, 앞 문맥이 길면 찾은 글자가 「…」 뒤로 잘려 노란 칸만 비친다.
// 미리보기를 켜면 칸이 열 글자 남짓이라, 첫 강조 앞 글자는 6자만 남긴다.
function leadTrim(parts, keep = 6) {
  const i = parts.findIndex(([, m]) => m);
  if (i <= 0) return parts;
  const lead = parts.slice(0, i).map(([s]) => s).join('');
  if (lead.length <= keep) return parts;
  return [['…' + lead.slice(-keep).trimStart(), false], ...parts.slice(i)];
}

function createListRow(item, handlers) {
  const row = document.createElement('div');
  row.className = 'lrow';
  row.dataset.path = item.path;

  const ext = item.kind === 'folder' ? '' : item.ext || extFromName(item.name);
  const n = document.createElement('span');
  n.className = 'c-name';
  const tag = document.createElement('i');
  const lower = (ext || '').toLowerCase();
  const fam = familyOfExt(lower);
  const cls = item.kind === 'folder' ? 'dir' : fam === 'etc' ? 'txt' : fam;
  tag.className = `ltag ${cls}`;
  tag.textContent = item.kind === 'folder' ? '' : (lower || 'file').toUpperCase().slice(0, 4);
  n.appendChild(tag);
  applySysIcon(tag, item.kind, lower, item.path, 16);
  const nb = document.createElement('b');
  if (item.nameParts && item.nameParts.length > 0) appendParts(nb, item.nameParts);
  else nb.textContent = item.name || '';
  n.appendChild(nb);
  row.appendChild(n);

  row.appendChild(buildPathCell(item.archiveName ? `${item.archiveName} 속` : (item.dir || '')));

  const sz = document.createElement('span');
  sz.className = 'c-size';
  sz.textContent = item.kind === 'folder' ? '' : formatSize(item.size);
  row.appendChild(sz);

  const dt = document.createElement('span');
  dt.className = 'c-date';
  dt.textContent = formatDate(item.mtime);
  row.appendChild(dt);

  const body = document.createElement('span');
  body.className = 'c-body';
  if (item.sheet && item.sheet.row && item.sheet.row.length > 0) {
    const flat = [];
    item.sheet.row.forEach((cellParts, i) => {
      if (i > 0) flat.push([' · ', false]);
      flat.push(...(cellParts || []));
    });
    appendParts(body, leadTrim(flat));
  } else if (item.snippet && item.snippet.parts && item.snippet.parts.length > 0) {
    appendParts(body, leadTrim(item.snippet.parts));
  } else {
    const warn = getStatusBadge(item.status, ext);
    if (warn) {
      const w = document.createElement('span');
      w.className = 'warn';
      w.textContent = warn;
      body.appendChild(w);
    }
  }
  row.appendChild(body);

  row.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (e.button === 0) handlers.onPointerDown?.(e, row, item);
  });
  row.addEventListener('click', (e) => handlers.onSelect(row, item, e));
  row.addEventListener('dblclick', () => handlers.onOpen(item));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    handlers.onContextMenu?.(e, row, item);
  });
  return row;
}

/** 즐겨찾기에 고정한 문서는 이름 옆에 작은 핀 */
export function markPinned(row, item, handlers) {
  if (!row || !item) return;
  const name = row.querySelector('.c-name b, .nm');
  if (!name) return;
  const on = !!handlers.isPinned?.(item.path);
  const mk = name.parentElement.querySelector(':scope > .pin-mk') || name.querySelector('.pin-mk');
  if (on && !mk) {
    const svg = createSvgUse('pin');
    svg.classList.add('pin-mk');
    svg.setAttribute('aria-label', '즐겨찾기에 고정함');
    if (name.tagName === 'B') name.after(svg);
    else name.appendChild(svg);
  } else if (!on && mk) {
    mk.remove();
  }
}

function buildResultNode(item, handlers) {
  const out = buildResultNodeRaw(item, handlers);
  const rep = out.entry.type === 'single' ? out.entry.row : out.entry.group?.repRow;
  markPinned(rep, item, handlers);
  return out;
}

function buildResultNodeRaw(item, handlers) {
  if (handlers.isListView?.()) {
    const row = createListRow(item, handlers);
    return { el: row, entry: { type: 'single', row, item, group: null } };
  }
  const copyCount = item.copies ? item.copies.length : 0;
  if (copyCount === 0) {
    const { card } = createCard(item, {
      isHome: false,
      nameParts: item.nameParts,
      snippet: item.snippet,
      sheet: item.sheet,
      status: item.status,
      onSelect: (el, it, ev) => handlers.onSelect(el, it, ev),
      onOpen: (it) => handlers.onOpen(it),
      onContextMenu: (ev, el, it) => handlers.onContextMenu?.(ev, el, it),
      onPointerDown: (ev, el, it) => handlers.onPointerDown?.(ev, el, it),
    });
    return {
      el: card,
      entry: { type: 'single', row: card, item, group: null },
    };
  }

  const cgrp = document.createElement('div');
  cgrp.className = 'cgrp';

  const groupObj = {
    el: cgrp,
    repItem: item,
    repRow: null,
    sameBtn: null,
    sameIconUse: null,
    copiesWrap: null,
    copiesInner: null,
    copyRows: [],
    moreBtn: null,
    isOpen: false,
    populated: false,
    showAll: false,
  };

  const { card, sameBtn, sameIconUse } = createCard(item, {
    isHome: false,
    nameParts: item.nameParts,
    snippet: item.snippet,
    sheet: item.sheet,
    status: item.status,
    copyCount,
    isGroupOpen: false,
    onSelect: (el, it, ev) => handlers.onSelect(el, it, ev),
    onOpen: (it) => handlers.onOpen(it),
    onToggleCopies: () => setGroupOpen(groupObj, !groupObj.isOpen, handlers),
    onContextMenu: (ev, el, it) => handlers.onContextMenu?.(ev, el, it),
    onPointerDown: (ev, el, it) => handlers.onPointerDown?.(ev, el, it),
  });

  groupObj.repRow = card;
  groupObj.sameBtn = sameBtn;
  groupObj.sameIconUse = sameIconUse;

  const copiesWrap = document.createElement('div');
  copiesWrap.className = 'cgrp-copies';
  const copiesInner = document.createElement('div');
  copiesInner.className = 'cgrp-copies-inner';
  copiesWrap.appendChild(copiesInner);

  groupObj.copiesWrap = copiesWrap;
  groupObj.copiesInner = copiesInner;

  cgrp.appendChild(card);
  cgrp.appendChild(copiesWrap);

  return {
    el: cgrp,
    entry: { type: 'group', group: groupObj },
  };
}

export function collectVisibleResultRows(entries) {
  const rows = [];
  for (const e of entries) {
    if (e.kind && collapsedKinds.has(e.kind)) continue;
    if (e.type === 'single') {
      rows.push({ row: e.row, item: e.item, group: null });
    } else {
      const g = e.group;
      rows.push({ row: g.repRow, item: g.repItem, group: g });
      if (g.isOpen) {
        for (const cr of g.copyRows) {
          rows.push(cr);
        }
      }
    }
  }
  return rows;
}

export function renderResults(container, countEl, query, result, entries, handlers) {
  container.replaceChildren();
  entries.length = 0;
  lastGroupKind = null;
  lastDateKey = null;
  collapsedKinds.delete('sec-name');
  collapsedKinds.delete('sec-content');
  groupCounts = new Map((result?.kindCounts || []).map((k) => [k.kind, k.count]));

  dateCounts = result?.dateCounts || [];
  const items = result?.items || [];
  const total = result?.total || 0;
  const elapsedSec = ((result?.elapsedMs || 0) / 1000).toFixed(2);
  const unread = result?.unread || 0;

  if (countEl) {
    countEl.textContent = `${total.toLocaleString('ko-KR')}건`;
    countEl.title = `${elapsedSec}초`;
  }

  if (result?.converted) {
    const notice = document.createElement('div');
    notice.className = 'notice';
    notice.appendChild(document.createTextNode('‘'));
    const b = document.createElement('b');
    b.textContent = result.converted.to;
    notice.appendChild(b);
    notice.appendChild(document.createTextNode('’으로 검색했습니다 · '));
    const lnk = document.createElement('a');
    lnk.href = '#';
    lnk.tabIndex = -1;
    lnk.textContent = `원래 검색어 ${result.converted.from}로 검색`;
    lnk.addEventListener('mousedown', (e) => e.preventDefault());
    lnk.addEventListener('click', (e) => {
      e.preventDefault();
      handlers.onRetryNoConvert?.();
    });
    notice.appendChild(lnk);
    container.appendChild(notice);
  }

  if (total === 0 || items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = query
      ? `‘${query}’와 일치하는 파일이 없습니다`
      : handlers.browseEmptyText?.() || '조건과 일치하는 파일이 없습니다';
    if (handlers.hasFilters?.()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.className = 'btn empty-btn';
      btn.textContent = '필터 풀고 다시 찾기';
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        handlers.onClearFilters?.();
      });
      empty.appendChild(btn);
    }
    container.appendChild(empty);
    return [];
  }

  if (unread > 0) {
    const note = document.createElement('div');
    note.className = 'unread-note';
    note.textContent = `아직 읽지 않은 문서 ${unread.toLocaleString('ko-KR')}개 — 파일명으로는 검색됩니다`;
    container.appendChild(note);
  }

  if (handlers.isListView?.()) {
    applyColWidths(container);
    container.appendChild(createListHeader(handlers));
  }

  // 첫 화면 즐겨찾기: 고정한 것(정한 순서) 다음에 자주 연 문서
  if (result?.favorites) renderFavorites(container, result.favorites, entries, handlers);

  for (const item of items) {
    const { el, entry } = buildResultNode(item, handlers);
    placeGroupHeader(container, el, entry, item, handlers);
    container.appendChild(el);
    entries.push(entry);
  }

  if (handlers.isListView?.()) markCutPathsSoon(container);
  return collectVisibleResultRows(entries);
}

// ===== 즐겨찾기 묶음 =====
const FAV_CLOSED_KEY = 'pf.favClosed';

function renderFavorites(container, fav, entries, handlers) {
  const list = [...fav.pinned, ...fav.auto];
  const editing = !!handlers.isFavEditing?.();
  let closed = !editing && localStorage.getItem(FAV_CLOSED_KEY) === '1';
  if (closed) collapsedKinds.add('fav');
  else collapsedKinds.delete('fav');

  const h = document.createElement('div');
  h.className = 'dgrp-h fav-h' + (closed ? ' closed' : '') + (editing ? ' editing' : '');
  const chev = document.createElement('i');
  chev.className = 'kchev';
  chev.textContent = '▾';
  const star = createSvgUse('star');
  star.classList.add('fav-star');
  const lbl = document.createElement('b');
  lbl.textContent = '즐겨찾기';
  const cnt = document.createElement('span');
  cnt.className = 'dc';
  cnt.textContent = String(list.length);
  const eb = document.createElement('button');
  eb.type = 'button';
  eb.className = 'fav-eb';
  eb.textContent = editing ? '완료' : '편집';
  eb.title = editing ? '편집 마치기' : '순서 바꾸기·빼기';
  eb.addEventListener('mousedown', (e) => e.preventDefault());
  eb.addEventListener('click', (e) => {
    e.stopPropagation();
    handlers.onFavEdit?.(!editing);
  });
  h.append(chev, star, lbl, cnt, eb);
  h.addEventListener('mousedown', (e) => e.preventDefault());
  if (!editing) {
    h.title = '눌러서 접기·펴기';
    h.addEventListener('click', () => {
      closed = !closed;
      localStorage.setItem(FAV_CLOSED_KEY, closed ? '1' : '0');
      if (closed) collapsedKinds.add('fav');
      else collapsedKinds.delete('fav');
      h.classList.toggle('closed', closed);
      container.querySelectorAll('[data-kgrp="fav"]').forEach((el) => { el.hidden = closed; });
      handlers.onKindToggle?.();
    });
  }
  container.appendChild(h);

  if (editing) {
    container.appendChild(buildFavEditor(list, handlers));
    return;
  }
  for (const item of list) {
    const { el, entry } = buildResultNode(item, handlers);
    el.classList.add('fav-row');
    el.dataset.kgrp = 'fav';
    entry.kind = 'fav';
    if (closed) el.hidden = true;
    container.appendChild(el);
    entries.push(entry);
  }
}

/** 편집: 줄을 끌거나 ▲▼로 순서 바꾸기, ✕로 빼기 */
function buildFavEditor(list, handlers) {
  const box = document.createElement('div');
  box.className = 'fav-edit';
  const paths = list.map((it) => it.path);
  const move = (from, to, moved) => {
    if (from === to || to < 0 || to >= paths.length) return;
    const next = paths.slice();
    const [p] = next.splice(from, 1);
    next.splice(to, 0, p);
    handlers.onFavOrder?.(next, moved);
  };
  list.forEach((item, i) => {
    const line = document.createElement('div');
    line.className = 'fav-line';
    line.dataset.path = item.path;
    const grip = document.createElement('span');
    grip.className = 'fav-grip';
    grip.title = '끌어서 순서 바꾸기';
    grip.textContent = '⋮⋮';
    const ext = item.kind === 'folder' ? '' : (item.ext || extFromName(item.name) || '').toLowerCase();
    const fam = familyOfExt(ext);
    const tag = document.createElement('i');
    tag.className = `ltag ${item.kind === 'folder' ? 'dir' : fam === 'etc' ? 'txt' : fam}`;
    tag.textContent = item.kind === 'folder' ? '' : (ext || 'file').toUpperCase().slice(0, 4);
    applySysIcon(tag, item.kind, ext, item.path, 16);
    const nm = document.createElement('b');
    nm.textContent = item.name || '';
    nm.title = item.path;
    line.append(grip, tag, nm);
    if (handlers.isPinned?.(item.path)) {
      const pin = createSvgUse('pin');
      pin.classList.add('pin-mk');
      line.appendChild(pin);
    } else {
      const auto = document.createElement('small');
      auto.className = 'fav-auto';
      auto.textContent = '자주 엶';
      auto.title = '최근 30일에 3번 이상 열어서 저절로 올라왔습니다';
      line.appendChild(auto);
    }
    const btn = (text, title, disabled, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fav-b';
      b.textContent = text;
      b.title = title;
      b.disabled = disabled;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', fn);
      return b;
    };
    line.append(
      btn('▲', '위로', i === 0, () => move(i, i - 1, item.path)),
      btn('▼', '아래로', i === list.length - 1, () => move(i, i + 1, item.path)),
      btn('✕', '즐겨찾기에서 빼기', false, () => handlers.onFavRemove?.(item.path)),
    );
    line.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      line.setPointerCapture(e.pointerId);
      line.classList.add('dragging');
      const onMove = (ev) => {
        const lines = [...box.children];
        for (const other of lines) {
          if (other === line) continue;
          const r = other.getBoundingClientRect();
          const mid = r.top + r.height / 2;
          const idx = lines.indexOf(other), mine = lines.indexOf(line);
          if (idx < mine && ev.clientY < mid) { box.insertBefore(line, other); break; }
          if (idx > mine && ev.clientY > mid) { box.insertBefore(line, other.nextSibling); break; }
        }
      };
      const onUp = () => {
        line.removeEventListener('pointermove', onMove);
        line.removeEventListener('pointerup', onUp);
        line.removeEventListener('pointercancel', onUp);
        line.classList.remove('dragging');
        const to = [...box.children].indexOf(line);
        if (to !== i) {
          const next = [...box.children].map((el) => el.dataset.path);
          handlers.onFavOrder?.(next, item.path);
        }
      };
      line.addEventListener('pointermove', onMove);
      line.addEventListener('pointerup', onUp);
      line.addEventListener('pointercancel', onUp);
    });
    box.appendChild(line);
  });
  const tip = document.createElement('div');
  tip.className = 'fav-tip';
  tip.textContent = '자주 연 문서를 옮기면 그 자리에 고정됩니다. 뺀 문서는 다시 저절로 올라오지 않습니다.';
  const wrap = document.createElement('div');
  wrap.append(box, tip);
  return wrap;
}

// 경로 칸: 「D:\…\fx\content」처럼 드라이브는 늘 보이고, 칸이 좁으면 앞쪽 폴더부터 통째로 숨긴다.
// 폴더 조각을 거꾸로 넣고 오른쪽부터 채워, 한 줄에 못 들어간 앞쪽 폴더는 숨은 둘째 줄로 넘어가게 한다.
export function buildPathCell(dir) {
  const pa = document.createElement('span');
  pa.className = 'c-path';
  if (dir) pa.title = dir;
  const m = /^(\\\\[^\\]+\\[^\\]+\\?|[A-Za-z]:\\?)/.exec(dir);
  const head = m ? m[0] : '';
  const segs = dir.slice(head.length).split('\\').filter(Boolean);
  const part = (cls, text) => {
    const el = document.createElement('i');
    el.className = cls;
    if (text) el.textContent = text;
    return el;
  };
  const box = part('pp-segs');
  for (let i = segs.length - 1; i >= 0; i--) box.appendChild(part('pp-seg', segs[i] + (i < segs.length - 1 ? '\\' : '')));
  pa.append(part('pp-drive', head), part('pp-cut', '…\\'), box);
  return pa;
}

/** 앞쪽 폴더가 숨은 경로 칸에만 「…\」를 보인다(목록을 그린 뒤·경로 열 너비를 바꾼 뒤) */
export function markCutPaths(root) {
  if (!root) return;
  const cells = [...root.querySelectorAll('.lrow .c-path')];
  const cut = cells.map((c) => {
    const box = c.lastElementChild;
    return !!box && box.scrollHeight > box.clientHeight + 1;
  });
  cells.forEach((c, i) => c.classList.toggle('cut', cut[i]));
}

function markCutPathsSoon(container) {
  requestAnimationFrame(() => markCutPaths(container));
}

export function appendResults(container, result, entries, handlers) {
  if (result?.dateCounts?.length) dateCounts = result.dateCounts;
  const items = result?.items || [];
  for (const item of items) {
    const { el, entry } = buildResultNode(item, handlers);
    placeGroupHeader(container, el, entry, item, handlers);
    container.appendChild(el);
    entries.push(entry);
  }
  if (handlers.isListView?.()) markCutPathsSoon(container);
  return collectVisibleResultRows(entries);
}
