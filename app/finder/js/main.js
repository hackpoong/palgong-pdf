import * as api from './api.js';
import { SORT_KEYS, createFilterController, findClosestChipSuggestion, setEnabledExtra, sortLabel } from './filters.js';
import { renderHome } from './home.js';
import { createContextMenuController, createSearchPopupController } from './popups.js';
import { createPreviewController } from './preview.js';
import { formatSize,
  dateEdgesNow,
  appendResults,
  collectVisibleResultRows,
  renderResults,
  setGroupOpen,
  buildPathCell,
  markCutPaths,
  markPinned,
} from './results.js';
import { flashStatusMessage, renderStatus, setupStatusPause } from './status.js';
import { applyTheme, createSettingsController } from './settings.js';
import { createSvgUse, familyOfExt, setOcrAvailable, showToast } from './util.js';
import { createFileInfoController } from './fileinfo.js';
import { choiceDialog } from './choice.js';
import { setupAutoscroll } from './autoscroll.js';

const searchBox = document.getElementById('search-box');
const searchInput = document.getElementById('search-input');
const settingsBtn = document.getElementById('btn-settings');
const ghostLayer = document.getElementById('ghost-layer');
const ghostPrefix = document.getElementById('ghost-prefix');
const ghostRest = document.getElementById('ghost-rest');
const ghostKbd = document.getElementById('ghost-kbd');
const clearBtn = document.getElementById('btn-clear');
const filtersBar = document.getElementById('filters-bar');
const resultsCount = document.getElementById('results-count');
const listScroll = document.getElementById('list-scroll');
const homeView = document.getElementById('home-view');
const resultsView = document.getElementById('results-view');
const selbarEl = document.getElementById('selbar');

const PAGE_SIZE = 100;

// ===== 보기 단계 (6차): Ctrl+휠로 3줄 카드 ↔ 2줄 카드 ↔ 한 줄 목록 ↔ 작은 한 줄 목록 =====
const VIEW_LEVELS = ['card3', 'card2', 'list', 'listsm'];
const LS_VIEW_KEY = 'pf.viewLevel';
const LS_HOTKEY_TIP = 'pf.hotkeyTipShown';

/** 6-9차: 빈 검색이면 날짜 머리글 구간별 건수를 함께 받음 (handlers.dateHeaderMode와 같은 기준) */
function dateEdgeParams(query) {
  if ((query || '').trim()) return {};
  const ss = filterCtrl.getSearchParams().sortState;
  let mode = null;
  if (!ss || ss.key === 'rec') mode = 'recent';
  else if (ss.key === 'mtime' && ss.desc) mode = 'mtime';
  if (!mode) return {};
  return { dateEdges: dateEdgesNow(), dateByMtime: mode === 'mtime' };
}

/** 6-9차: 처음 한 번만 「단축키로 언제든 부를 수 있어요」 */
let hotkeyTipBusy = false;
async function maybeShowHotkeyTip() {
  if (hotkeyTipBusy || lsGet(LS_HOTKEY_TIP, '')) return;
  hotkeyTipBusy = true;
  try {
    const st = await api.getSettingsState();
    const hk = st?.settings?.hotkey;
    if (hk && hk.enabled !== false && hk.keys) {
      showToast(`${hk.keys.split('+').join(' + ')} 를 누르면 언제든 팔공Finder를 부를 수 있어요`, 7000);
      lsSet(LS_HOTKEY_TIP, '1');
    }
  } catch {
    // 무시
  }
  hotkeyTipBusy = false;
}
/** 단축키 알림: 단축키 말고 다른 길(아이콘·트레이·팔공PDF)로 잇달아 10번 열면, 10번마다 한 번 알린다 */
const LS_NO_HOTKEY = 'pf.openNoHotkey';
const LS_NO_HOTKEY_OFF = 'pf.hotkeyNagOff';
let showViaBusy = false;
async function noteShowVia() {
  if (showViaBusy) return;
  showViaBusy = true;
  try {
    const via = await api.takeShowVia();
    if (via === 'hotkey') {
      lsSet(LS_NO_HOTKEY, '0');
    } else if (via === 'other') {
      const n = (parseInt(lsGet(LS_NO_HOTKEY, '0'), 10) || 0) + 1;
      lsSet(LS_NO_HOTKEY, String(n));
      if (n % 10 === 0 && !lsGet(LS_NO_HOTKEY_OFF, '')) {
        const st = await api.getSettingsState();
        const hk = st?.settings?.hotkey;
        if (hk && hk.enabled !== false && hk.keys) {
          showUndoBar(`${hk.keys.split('+').join(' + ')} 를 누르면 어디서든 바로 열려요`, () => {
            lsSet(LS_NO_HOTKEY_OFF, '1');
          }, { label: '다시 보지 않기', ms: 6000 });
        }
      }
    }
  } catch {
    // 무시
  }
  showViaBusy = false;
}
const LS_LAST_CARD = 'pf.viewLastCard';
const LS_LAST_LIST = 'pf.viewLastList';
function lsGet(k, def) {
  try {
    return localStorage.getItem(k) || def;
  } catch {
    return def;
  }
}
function lsSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    // 무시
  }
}
let viewLevel = VIEW_LEVELS.includes(lsGet(LS_VIEW_KEY, '')) ? lsGet(LS_VIEW_KEY, '') : 'card2';
const isListLevel = (lv) => lv === 'list' || lv === 'listsm';
const viewCardBtn = document.getElementById('btn-view-card');
const viewListBtn = document.getElementById('btn-view-list');

const state = {
  pinnedPaths: new Set(), // 즐겨찾기에 고정한 경로 (소문자)
  autoFavPaths: new Set(), // 자주 열어 즐겨찾기에 올라온 경로 (소문자)
  favEditing: false, // 첫 화면 즐겨찾기 편집 중
  query: '',
  activeQuery: '',
  noConvert: false,
  isResults: false,
  status: { stage: 'priority', current: '', found: 0, total: 0, paused: false },
  specialFolders: [],
  resultEntries: [],
  listNav: false, // ↑↓·클릭으로 목록을 움직인 뒤면 Home/End·Delete·Ctrl+A가 목록에 작동
  anchorIndex: -1, // Shift 범위 선택의 기준 줄
  rows: [],
  selectedIndex: -1,
  selectedPath: null,
  selectedRowEl: null,
  multiSelected: new Map(), // path -> item
  total: 0,
  loadedCount: 0,
  loadingMore: false,
  hasMore: false,
  searchTimer: null,
  searchSeq: 0,
  recentPollTimer: null,
  recentDismissedOnHome: false,
  hideRecent: false,
};

let ghostTimer = null;
let ghostSeq = 0;
let ghostText = null;
let isDeleting = false;

let dragCandidate = null;
let suppressNextClick = false;

function getActionQuery() {
  if (!state.isResults) return null;
  const q = (state.activeQuery || state.query || '').trim();
  return q || null;
}

function scrollRowIntoViewInstant(row) {
  if (!row || !listScroll) return;
  const listRect = listScroll.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  // 한 줄 목록은 머리줄이 위에 붙어 있으므로 그만큼 아래에서 잰다
  const head = state.isResults && isListLevel(viewLevel) ? 28 : 0;
  if (rowRect.top < listRect.top + head) {
    listScroll.scrollTop -= listRect.top + head - rowRect.top;
  } else if (rowRect.bottom > listRect.bottom) {
    listScroll.scrollTop += rowRect.bottom - listRect.bottom;
  }
}

function renderSelbar() {
  // 6-8차: 고름 띠는 쓰지 않음 (아래 상태줄의 「N개 선택함」과 겹침)
  if (!selbarEl) return;
  selbarEl.hidden = true;
  selbarEl.replaceChildren();
}

// 6-5차: 아래 상태줄에 탐색기처럼 「N개 선택함 · 크기」
function updateSelInfo() {
  const el = document.getElementById('sel-info');
  if (!el) return;
  let items = [];
  if (state.isResults) {
    if (state.multiSelected.size > 0) items = [...state.multiSelected.values()];
    else if (state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
      items = [state.rows[state.selectedIndex].item];
    }
  }
  if (items.length === 0) {
    el.hidden = true;
    return;
  }
  const files = items.filter((it) => it.kind !== 'folder');
  const total = files.reduce((s, it) => s + (it.size || 0), 0);
  el.textContent =
    `${items.length.toLocaleString('ko-KR')}개 선택함` + (files.length ? ` · ${formatSize(total)}` : '');
  el.hidden = false;
}

function paintRowSelection() {
  updateSelInfo();
  const hasMulti = state.multiSelected.size > 0;
  for (let i = 0; i < state.rows.length; i++) {
    const r = state.rows[i];
    if (hasMulti) {
      r.row.classList.remove('sel');
      r.row.classList.toggle('msel', state.multiSelected.has(r.item.path));
    } else {
      r.row.classList.remove('msel');
      r.row.classList.toggle('sel', i === state.selectedIndex);
    }
  }
}

function clearMultiSelect() {
  if (state.multiSelected.size === 0) return;
  state.multiSelected.clear();
  paintRowSelection();
  renderSelbar();
}

/** Shift 범위 선택: 기준 줄부터 idx까지 고름 (add면 이미 고른 것에 더함) */
function selectRangeTo(idx, { add = false, scroll = true } = {}) {
  if (state.rows.length === 0) return;
  const to = Math.max(0, Math.min(idx, state.rows.length - 1));
  let from = state.anchorIndex;
  if (from < 0 || from >= state.rows.length) from = state.selectedIndex >= 0 ? state.selectedIndex : to;
  state.anchorIndex = from;
  if (!add) state.multiSelected.clear();
  const [a, b] = from <= to ? [from, to] : [to, from];
  for (let i = a; i <= b; i++) {
    const it = state.rows[i].item;
    state.multiSelected.set(it.path, it);
  }
  setSelection(to, { scroll, keepAnchor: true });
  renderSelbar();
}

function selectAllRows() {
  if (state.rows.length === 0) return;
  state.multiSelected.clear();
  for (const r of state.rows) state.multiSelected.set(r.item.path, r.item);
  paintRowSelection();
  renderSelbar();
  flashStatusMessage(`불러온 ${state.rows.length.toLocaleString('ko-KR')}개를 모두 골랐습니다`, 2000);
}

function updatePreviewForSelection({ immediate = false } = {}) {
  if (!state.isResults) {
    previewCtrl.hide();
    return;
  }
  if (state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
    const item = state.rows[state.selectedIndex].item;
    previewCtrl.showForItem(item, state.activeQuery || state.query.trim(), { immediate });
  } else {
    idleOrHidePreview();
  }
}

// 첫 화면(빈 검색·조건 없음)에서는 맨 위 문서를 저절로 고르지 않는다.
// 미리보기 칸은 열어 두고 연한 로고만 (켤 때마다 미리보기 작업 프로세스가 뜨지 않게)
function idleOrHidePreview() {
  if (state.isResults && state.rows.length > 0 && isOnPureHome()) previewCtrl.showIdle();
  else previewCtrl.hide();
}

function setSelectionBase(idx, opts) {
  setSelection(idx, opts);
}

function setSelection(idx, { scroll = true, immediatePreview = false, keepAnchor = false } = {}) {
  if (state.rows.length === 0) {
    state.selectedIndex = -1;
    state.selectedPath = null;
    state.selectedRowEl = null;
    previewCtrl.hide();
    return;
  }
  const clamped = Math.max(0, Math.min(idx, state.rows.length - 1));
  state.selectedIndex = clamped;
  if (!keepAnchor) state.anchorIndex = clamped;
  state.selectedRowEl = state.rows[clamped].row;
  state.selectedPath = state.rows[clamped].item.path;
  paintRowSelection();
  if (scroll) {
    scrollRowIntoViewInstant(state.selectedRowEl);
  }
  updatePreviewForSelection({ immediate: immediatePreview });
}

function syncSelectionAfterLayout() {
  state.rows = collectVisibleResultRows(state.resultEntries);
  if (state.selectedRowEl) {
    const idx = state.rows.findIndex((r) => r.row === state.selectedRowEl);
    if (idx !== -1) {
      state.selectedIndex = idx;
      paintRowSelection();
      updatePreviewForSelection();
      return;
    }
  }
  if (state.rows.length > 0 && !isOnPureHome()) {
    setSelection(0, { scroll: false });
  } else {
    state.selectedIndex = -1;
    state.selectedRowEl = null;
    state.selectedPath = null;
    paintRowSelection();
    idleOrHidePreview();
  }
}

async function handleOpenItem(item, page = null) {
  if (!item) return;
  try {
    if (item.archiveId != null) {
      const how = await api.zipOpen(
        item.archiveId,
        item.archiveEntryIndex ?? 0,
        item.archiveEntryPath || item.name,
      );
      if (how === 'fallback') {
        showToast('바로 열지 못해 압축 프로그램으로 엽니다');
      }
      return;
    }
    const fid = item.kind === 'folder' ? null : item.id;
    const pg = page ?? (fid ? previewCtrl.viewedPdfPage(fid) : null);
    // 내용에서 찾은 파일만 팔공PDF에서 검색어를 찾아 칠한다(이름으로 찾은 것은 그냥 연다)
    await api.openPath(item.path, getActionQuery(), fid, pg, !item.nameHit);
  } catch (err) {
    showToast(typeof err === 'string' ? err : err?.message || '파일을 열 수 없습니다.');
  }
}

async function handleRevealItem(item) {
  if (!item) return;
  try {
    const fid = item.kind === 'folder' ? null : (item.archiveId != null ? item.archiveId : item.id);
    await api.revealPath(item.path, getActionQuery(), fid);
  } catch (err) {
    showToast(typeof err === 'string' ? err : err?.message || '폴더를 열 수 없습니다.');
  }
}

async function handleCopyFiles(items, { cut = false } = {}) {
  if (!items || items.length === 0) return;
  try {
    await api.copyFiles(
      items.map((it) => it.path),
      getActionQuery(),
      cut,
    );
    if (cut) {
      flashStatusMessage(
        `${items.length > 1 ? `${items.length}개를 ` : ''}잘라냈습니다 — 탐색기에 붙여넣으면 옮겨집니다`,
        3000,
      );
      return;
    }
    const msg =
      items.length === 1
        ? items[0].kind === 'folder'
          ? '폴더를 복사했습니다'
          : '파일을 복사했습니다'
        : `파일 ${items.length}개를 복사했습니다`;
    flashStatusMessage(msg, 2000);
  } catch (err) {
    showToast(typeof err === 'string' ? err : err?.message || '파일을 복사할 수 없습니다.');
  }
}

async function handleCopyPaths(items) {
  if (!items || items.length === 0) return;
  try {
    const text = items.map((it) => it.path).join('\n');
    await api.copyText(text, getActionQuery());
    flashStatusMessage('경로를 복사했습니다', 2000);
  } catch (err) {
    showToast(typeof err === 'string' ? err : err?.message || '경로를 복사할 수 없습니다.');
  }
}

function getSelectedTargets() {
  if (state.multiSelected.size > 0) {
    const ordered = [];
    for (const r of state.rows) {
      if (state.multiSelected.has(r.item.path)) {
        ordered.push(r.item);
      }
    }
    if (ordered.length > 0) return ordered;
    return [...state.multiSelected.values()];
  }
  if (state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
    return [state.rows[state.selectedIndex].item];
  }
  return [];
}

function handleSelectRow(rowEl, item, ev) {
  if (suppressNextClick) {
    suppressNextClick = false;
    return;
  }
  filterCtrl.closePopup();
  ctxMenu.close();
  if (searchPopup.getMode() === 'recent') {
    searchPopup.close();
  }

  const idx = state.rows.findIndex((r) => r.row === rowEl);

  if (ev && ev.shiftKey && state.isResults && idx !== -1) {
    state.listNav = true;
    selectRangeTo(idx, { add: ev.ctrlKey, scroll: false });
    return;
  }

  if (ev && ev.ctrlKey && state.isResults) {
    if (
      state.multiSelected.size === 0 &&
      state.selectedIndex >= 0 &&
      state.selectedIndex < state.rows.length
    ) {
      const prevItem = state.rows[state.selectedIndex].item;
      if (prevItem.path !== item.path) {
        state.multiSelected.set(prevItem.path, prevItem);
      }
    }

    if (state.multiSelected.has(item.path)) {
      state.multiSelected.delete(item.path);
    } else {
      state.multiSelected.set(item.path, item);
    }

    if (idx !== -1) {
      state.selectedIndex = idx;
      state.anchorIndex = idx;
      state.selectedRowEl = rowEl;
      state.selectedPath = item.path;
    }
    state.listNav = true;
    paintRowSelection();
    renderSelbar();
    updatePreviewForSelection();
    return;
  }

  clearMultiSelect();
  state.listNav = true;
  if (idx !== -1) {
    setSelection(idx, { scroll: false });
  } else {
    state.selectedRowEl = rowEl;
    state.selectedPath = item.path;
  }
}

// 형식 칩이 있으면 그 형식이 아닌 파일명은 자동완성으로 보여 주지 않는다.
function suggestFitsKind(res) {
  if (res.from !== 'name') return true;
  const kinds = filterCtrl.getSearchParams().kinds;
  if (!kinds || kinds.length === 0) return true;
  const ext = (res.text.split('.').pop() || '').toLowerCase();
  return kinds.some((k) => (k.startsWith('ext:') ? k.slice(4) === ext : k !== 'dir' && familyOfExt(ext) === k));
}

function handleContextMenu(ev, rowEl, item) {
  filterCtrl.closePopup();
  if (searchPopup.getMode() === 'recent') {
    searchPopup.close();
  }

  const idx = state.rows.findIndex((r) => r.row === rowEl);
  if (state.multiSelected.size > 0 && !state.multiSelected.has(item.path)) {
    clearMultiSelect();
  }
  if (idx !== -1) {
    state.selectedIndex = idx;
    state.selectedRowEl = rowEl;
    state.selectedPath = item.path;
    paintRowSelection();
    updatePreviewForSelection();
  }

  const copyTargets =
    state.multiSelected.size > 0 && state.multiSelected.has(item.path)
      ? getSelectedTargets()
      : [item];

  const extOf = (it) => (it.path.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase();
  const pdfs = copyTargets.filter((it) => it.kind !== 'folder' && extOf(it) === 'pdf');
  const hwps = copyTargets.filter((it) => it.kind !== 'folder' && (extOf(it) === 'hwp' || extOf(it) === 'hwpx'));

  ctxMenu.open(ev.clientX, ev.clientY, item, {
    onMerge: pdfs.length >= 2 ? () => handleMergePdfs(pdfs) : null,
    mergeCount: pdfs.length,
    onToPdf: hwps.length ? () => handleHwpToPdf(hwps) : null,
    toPdfCount: hwps.length,
    onOpen: () => handleOpenItem(item),
    onReveal: () => handleRevealItem(item),
    onCopyFiles: () => handleCopyFiles(copyTargets),
    onCopyPath: () => handleCopyPaths(copyTargets),
    onCut: () => handleCopyFiles(copyTargets, { cut: true }),
    onRename: copyTargets.length === 1 ? () => startRename(rowEl, item) : null,
    onMoveTo: () => handleMoveTo(copyTargets, false),
    onCopyTo: () => handleMoveTo(copyTargets, true),
    onDelete: () => handleDelete(copyTargets),
    onInfo: () => infoCtrl.open(item),
    isPinned: state.pinnedPaths.has(item.path.toLowerCase()),
    isAutoFav: state.autoFavPaths.has(item.path.toLowerCase()),
    onPin: (on) => handlePin(copyTargets, on),
    onExclude: () => handleExclude(copyTargets),
  });
}

/** 고른 PDF 여러 개를 팔공PDF 「PDF 합치기」로 넘긴다(목록 순서 그대로) */
async function handleMergePdfs(items) {
  try {
    await api.mergeInSuite(items.map((it) => it.path));
  } catch (err) {
    showToast(errText(err, '팔공PDF로 넘기지 못했습니다'));
  }
}

let hwpConverting = false;
/** 한글 파일을 같은 폴더에 PDF로 (한글 프로그램으로 바꾼다) */
async function handleHwpToPdf(items) {
  if (hwpConverting) { showToast('PDF로 바꾸는 중입니다. 끝나면 다시 해 주세요'); return; }
  hwpConverting = true;
  showToast(items.length > 1 ? `PDF로 바꾸는 중… (${items.length}개)` : 'PDF로 바꾸는 중…', 60000);
  try {
    const res = await api.hwpToPdf(items.map((it) => it.path));
    showToast(res?.message || 'PDF로 바꿨습니다', res?.failed ? 6000 : 3000);
  } catch (err) {
    showToast(errText(err, 'PDF로 바꾸지 못했습니다'), 6000);
  } finally {
    hwpConverting = false;
  }
}

/** 즐겨찾기에 고정하기·빼기 (뺀 것은 자주 열어도 다시 올라오지 않음) */
async function handlePin(items, on) {
  try {
    const list = await api.setPinned(items.map((it) => it.path), on);
    setPinnedList(list);
    showToast(on ? '즐겨찾기에 고정했습니다' : '즐겨찾기에서 뺐습니다');
    if (isOnPureHome()) loadHome();
    else repaintPinMarks();
  } catch (err) {
    showToast(errText(err, on ? '즐겨찾기에 고정하지 못했습니다' : '즐겨찾기에서 빼지 못했습니다'));
  }
}

function setPinnedList(list) {
  state.pinnedPaths = new Set((list || []).map((p) => p.toLowerCase()));
}

/** 검색 결과에서 고정한 문서 이름 옆 핀을 다시 칠한다 */
function repaintPinMarks() {
  for (const r of state.resultEntries) {
    const rows = r.type === 'single' ? [[r.row, r.item]] : [[r.group.repRow, r.group.repItem], ...r.group.copyRows.map((c) => [c.row, c.item])];
    for (const [row, item] of rows) markPinned(row, item, resultHandlers);
  }
}

/** Ctrl+D: 고른 문서를 즐겨찾기에 고정(모두 고정돼 있으면 빼기) */
function togglePinSelected() {
  const targets = getSelectedTargets();
  if (targets.length === 0) return false;
  const allPinned = targets.every((t) => state.pinnedPaths.has(t.path.toLowerCase()));
  handlePin(targets, !allPinned);
  return true;
}

// 첫 화면 즐겨찾기 편집: 순서 바꾸기(자동 항목을 옮기면 고정으로)·빼기
async function handleFavOrder(paths, moved) {
  const pinnedNow = (p) => state.pinnedPaths.has(p.toLowerCase()) || p === moved;
  let last = -1;
  paths.forEach((p, i) => { if (pinnedNow(p)) last = i; });
  try {
    setPinnedList(await api.setPinOrder(paths.slice(0, last + 1)));
  } catch (err) {
    showToast(errText(err, '순서를 바꾸지 못했습니다'));
  }
  loadHome();
}

async function handleFavRemove(path) {
  try {
    setPinnedList(await api.removeFavorite(path));
  } catch (err) {
    showToast(errText(err, '즐겨찾기에서 빼지 못했습니다'));
  }
  loadHome();
}

// ===== 파일 관리 (6-3차) =====
function errText(err, fallback) {
  return typeof err === 'string' ? err : err?.message || fallback;
}

/** 목록에서 경로가 같은 줄을 빼고(지운 파일·옮겨 간 파일) 선택을 가까운 줄로 */
function removeRowsByPath(paths) {
  if (!paths || paths.length === 0) return;
  const gone = new Set(paths.map((p) => p.toLowerCase()));
  let needRefresh = false;
  const prevIdx = state.selectedIndex;
  for (let i = state.resultEntries.length - 1; i >= 0; i--) {
    const e = state.resultEntries[i];
    if (e.type === 'single') {
      if (gone.has(e.item.path.toLowerCase())) {
        e.row.remove();
        state.resultEntries.splice(i, 1);
        state.total = Math.max(0, state.total - 1);
      }
    } else if (e.group) {
      const all = [e.group.repItem, ...e.group.copyRows.map((c) => c.item)];
      if (all.some((it) => gone.has(it.path.toLowerCase()))) needRefresh = true;
    }
  }
  for (const p of paths) state.multiSelected.delete(p);
  state.rows = collectVisibleResultRows(state.resultEntries);
  resultsCount.textContent = resultsCount.textContent.replace(/^[\d,]+건/, `${state.total.toLocaleString('ko-KR')}건`);
  renderSelbar();
  if (needRefresh) {
    setTimeout(refreshView, 800);
    return;
  }
  if (state.rows.length === 0) {
    setSelection(-1);
  } else {
    setSelection(Math.min(Math.max(prevIdx, 0), state.rows.length - 1), { scroll: false });
  }
}

/** 이름 바꾸기·이동 뒤: 줄의 경로·이름을 새것으로 */
function applyMovedPaths(moved) {
  const unknown = [];
  for (const m of moved || []) {
    if (!m.to) {
      unknown.push(m.from);
      continue;
    }
    const e = state.resultEntries.find((x) => x.type === 'single' && x.item.path === m.from);
    if (!e) continue;
    const it = e.item;
    const name = m.to.split('\\').pop();
    const dir = m.to.slice(0, m.to.length - name.length - 1);
    it.path = m.to;
    it.name = name;
    it.dir = dir;
    it.nameParts = null;
    const nm = e.row.querySelector('.c-name b, .nm');
    if (nm) nm.textContent = name;
    const cell = e.row.querySelector('.c-path');
    if (cell) {
      cell.replaceWith(buildPathCell(dir));
      markCutPaths(e.row);
    }
    const pth = e.row.querySelector('.pth bdi');
    if (pth) pth.textContent = dir;
    if (state.selectedPath === m.from) state.selectedPath = m.to;
    if (state.multiSelected.has(m.from)) {
      state.multiSelected.delete(m.from);
      state.multiSelected.set(m.to, it);
    }
  }
  if (unknown.length) removeRowsByPath(unknown);
  updatePreviewForSelection({ immediate: true });
}

async function handleMoveTo(items, copy) {
  if (!items || items.length === 0) return;
  let dest = null;
  try {
    dest = await api.pickFolder(copy ? '복사해 넣을 폴더 고르기' : '옮길 폴더 고르기');
  } catch (err) {
    showToast(errText(err, '폴더를 고르지 못했습니다.'));
    return;
  }
  if (!dest) return;
  try {
    const res = await api.fileMove(items.map((it) => it.path), dest, copy);
    if (copy) {
      flashStatusMessage(`${res.done.length.toLocaleString('ko-KR')}개를 복사했습니다`, 2500);
    } else {
      applyMovedPaths(res.moved);
      if (res.moved.length > 0) {
        flashStatusMessage(`${res.moved.length.toLocaleString('ko-KR')}개를 옮겼습니다`, 2500);
      }
    }
    if (res.aborted) flashStatusMessage('일부 파일은 옮기지 않았습니다', 2500);
  } catch (err) {
    showToast(errText(err, '파일을 옮기지 못했습니다.'));
  }
}

let undoTimer = 0;
function showUndoBar(text, onUndo, { label = '되돌리기', ms = 8000 } = {}) {
  const bar = document.getElementById('undo-bar');
  if (!bar) return;
  clearTimeout(undoTimer);
  bar.replaceChildren();
  const t = document.createElement('span');
  t.textContent = text;
  const b = document.createElement('button');
  b.type = 'button';
  b.tabIndex = -1;
  b.textContent = label;
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    bar.hidden = true;
    onUndo();
  });
  bar.append(t, b);
  bar.hidden = false;
  undoTimer = setTimeout(() => {
    bar.hidden = true;
  }, ms);
}

// ── 검색에서 제외: 파일 하나(또는 고른 것들)나 그것이 든 폴더를 「제외」 목록에 넣는다. 설정에서 되살린다.
const isDriveRoot = (p) => /^[A-Za-z]:\\?$/.test(p);
function parentDir(p) {
  const i = p.lastIndexOf('\\');
  if (i < 0) return '';
  const d = p.slice(0, i);
  return /^[A-Za-z]:$/.test(d) ? d + '\\' : d;
}
const baseOf = (p) => p.split('\\').filter(Boolean).pop() || p;
const underAny = (path, dirs) => {
  const lp = path.toLowerCase();
  return dirs.some((d) => {
    const ld = d.toLowerCase();
    return lp === ld || lp.startsWith(ld.endsWith('\\') ? ld : ld + '\\');
  });
};

async function handleExclude(items) {
  if (!items || items.length === 0) return;
  const one = items.length === 1 ? items[0] : null;
  const allFolders = items.every((it) => it.kind === 'folder');
  let message;
  let choices;
  if (one && one.kind === 'folder') {
    message = `‘${one.name || baseOf(one.path)}’ 폴더와 그 안의 파일을 검색 결과에서 뺍니다.`;
    choices = [{ label: '이 폴더', value: 'self', primary: true }];
  } else if (one) {
    message = `‘${one.name || baseOf(one.path)}’을(를) 검색 결과에서 뺍니다. 무엇을 뺄까요?`;
    choices = [
      { label: '이 파일만', value: 'self', primary: true },
      { label: '이 파일이 속한 폴더', value: 'parent', title: parentDir(one.path) },
    ];
  } else {
    message = `고른 ${items.length.toLocaleString('ko-KR')}개를 검색 결과에서 뺍니다. 무엇을 뺄까요?`;
    choices = [{ label: `고른 ${items.length.toLocaleString('ko-KR')}개만`, value: 'self', primary: true }];
    if (!allFolders) choices.push({ label: '속한 폴더', value: 'parent' });
  }
  const pick = await choiceDialog({ title: '검색에서 제외', message, choices });
  if (!pick) return;
  const raw = items.map((it) => (pick === 'parent' && it.kind !== 'folder' ? parentDir(it.path) : it.path)).filter(Boolean);
  const targets = [...new Map(raw.map((p) => [p.toLowerCase(), p])).values()];
  if (targets.some(isDriveRoot)) {
    showToast('드라이브 전체는 뺄 수 없습니다. 설정 › 색인에서 찾을 범위를 바꿔 주세요.', 5000);
    return;
  }
  let before;
  try {
    before = (await api.getSettingsState()).settings.excludes || [];
    const have = new Set(before.map((p) => p.toLowerCase()));
    await api.setExcludes([...before, ...targets.filter((p) => !have.has(p.toLowerCase()))]);
  } catch (err) {
    showToast(errText(err, '검색에서 빼지 못했습니다.'));
    return;
  }
  // 지금 보이는 목록에서 바로 지운다(폴더를 뺐으면 그 아래 것도)
  const gone = [];
  for (const e of state.resultEntries) {
    const its = e.type === 'single' ? [e.item] : e.group ? [e.group.repItem, ...e.group.copyRows.map((c) => c.item)] : [];
    for (const it of its) if (it && underAny(it.path, targets)) gone.push(it.path);
  }
  removeRowsByPath(gone);
  const what = targets.length === 1 ? `‘${baseOf(targets[0])}’${pick === 'parent' || items[0].kind === 'folder' ? ' 폴더' : ''}을(를)` : `${targets.length}개를`;
  showUndoBar(`${what} 검색에서 뺐습니다 · 설정에서 되살릴 수 있습니다`, async () => {
    try {
      await api.setExcludes(before);
      flashStatusMessage('다시 검색에 넣었습니다', 2500);
      setTimeout(refreshView, 700);
    } catch (err) {
      showToast(errText(err, '되돌리지 못했습니다. 설정에서 되살려 주세요.'));
    }
  });
}

async function handleDelete(items) {
  if (!items || items.length === 0) return;
  try {
    const res = await api.fileRecycle(items.map((it) => it.path));
    removeRowsByPath(res.done);
    if (res.done.length > 0) {
      const what = res.done.length === 1 ? `‘${res.done[0].split('\\').pop()}’을(를)` : `${res.done.length}개를`;
      showUndoBar(`${what} 휴지통으로 옮겼습니다`, async () => {
        try {
          const r = await api.fileRestore(res.done);
          flashStatusMessage(`${r.done.length.toLocaleString('ko-KR')}개를 되살렸습니다`, 2500);
          setTimeout(refreshView, 700);
        } catch (err) {
          showToast(errText(err, '되살리지 못했습니다. 휴지통에서 직접 되살려 주세요.'));
        }
      });
    }
  } catch (err) {
    showToast(errText(err, '파일을 지우지 못했습니다.'));
  }
}

function fileExtLower(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

/** F2: 줄 안에서 이름 바꾸기 (확장자 앞까지 골라 둠) */
function startRename(rowEl, item) {
  if (!rowEl || !item) return;
  const nm = rowEl.querySelector('.c-name b, .nm');
  if (!nm || rowEl.querySelector('.ren-input')) return;
  const oldHtml = [...nm.childNodes];
  const input = document.createElement('input');
  input.className = 'ren-input';
  input.type = 'text';
  input.value = item.name;
  input.spellcheck = false;
  nm.replaceChildren(input);
  input.focus();
  const dot = item.kind === 'folder' ? -1 : item.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : item.name.length);
  let done = false;
  // 탐색기처럼 다른 곳을 누르면 바꾼 이름 그대로 저장 (Esc만 취소)
  const outside = (ev) => {
    if (ev.target !== input) finish(true);
  };
  document.addEventListener('mousedown', outside, true);
  const finish = async (commit) => {
    if (done) return;
    done = true;
    document.removeEventListener('mousedown', outside, true);
    const next = input.value.trim();
    if (!commit || !next || next === item.name) {
      nm.replaceChildren(...oldHtml);
      searchInput.focus();
      return;
    }
    const oldExt = item.kind === 'folder' ? '' : fileExtLower(item.name);
    if (oldExt && fileExtLower(next) !== oldExt) {
      nm.replaceChildren(...oldHtml);
      const ans = await choiceDialog({
        message: '확장자를 바꾸면 파일이 열리지 않을 수 있어요. 바꿀까요?',
        choices: [{ label: '바꾸기', value: 'ok', primary: true }],
        cancelLabel: '취소',
      });
      if (ans !== 'ok') {
        searchInput.focus();
        return;
      }
    }
    nm.textContent = next;
    searchInput.focus();
    try {
      const res = await api.fileRename(item.path, next);
      if (res.moved.length > 0) {
        applyMovedPaths(res.moved);
      } else {
        nm.replaceChildren(...oldHtml);
      }
    } catch (err) {
      nm.replaceChildren(...oldHtml);
      showToast(errText(err, '이름을 바꾸지 못했습니다.'));
    }
  };
  for (const ev of ['mousedown', 'click', 'dblclick', 'contextmenu']) {
    input.addEventListener(ev, (e) => e.stopPropagation());
  }
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

/** 끌어 놓기 뒤: 받는 쪽이 옮겼으면 그 줄을 뺀다 (탐색기 이동은 조금 늦게 끝날 수 있어 두 번 본다) */
function checkMovedAfterDrag(paths) {
  const check = async () => {
    try {
      const gone = await api.missingPaths(paths);
      if (gone.length > 0) {
        removeRowsByPath(gone);
        flashStatusMessage(`${gone.length.toLocaleString('ko-KR')}개를 옮겼습니다`, 2500);
        paths = paths.filter((p) => !gone.includes(p));
      }
    } catch {
      // 무시
    }
  };
  setTimeout(check, 600);
  setTimeout(check, 2500);
}

async function handleShowProperties(item) {
  if (!item) return;
  try {
    await api.showProperties(item.path);
  } catch (err) {
    showToast(typeof err === 'string' ? err : err?.message || '속성 창을 열 수 없습니다.');
  }
}

function handleCardPointerDown(ev, _rowEl, item) {
  dragCandidate = {
    startX: ev.clientX,
    startY: ev.clientY,
    item,
    started: false,
  };
}

const previewCtrl = createPreviewController({
  onOpenItem: handleOpenItem,
  onRevealItem: handleRevealItem,
});

const filterCtrl = createFilterController({
  onBeforeOpenPopup: () => {
    ctxMenu.close();
    if (searchPopup.getMode() === 'recent') {
      searchPopup.close();
    }
  },
  onChange: () => {
    state.noConvert = false;
    triggerImmediateSearch();
  },
});

const ctxMenu = createContextMenuController();

const infoCtrl = createFileInfoController({
  onReveal: (item) => handleRevealItem(item),
  onAfterClose: () => searchInput.focus(),
});

const settingsCtrl = createSettingsController({
  // 제외 목록이 바뀌면 설정을 닫은 뒤 보일 결과도 새로
  onExcludesChange: () => setTimeout(refreshView, 700),
  // 찾을 파일 형식이 바뀌면 「자세히」 목록과 결과를 새로
  onExtsChange: (list) => {
    setEnabledExtra(list);
    setTimeout(refreshView, 700);
  },
  onHideRecentChange: (next) => {
    state.hideRecent = !!next;
    if (state.hideRecent && searchPopup.getMode() === 'recent') {
      searchPopup.close();
    }
    if (isOnPureHome()) {
      loadHome();
    } else {
      runSearch(state.query.trim());
    }
  },
  onSpecialFoldersChange: async () => {
    try {
      state.specialFolders = (await api.specialFolders()) || [];
    } catch {
      // 무시
    }
  },
  onIndexRebuilt: () => {
    if (isOnPureHome()) {
      loadHome();
    } else {
      runSearch(state.query.trim());
    }
  },
  onAfterClose: () => {
    searchInput.focus();
  },
});

const searchPopup = createSearchPopupController({
  onAcceptChip: (sug) => acceptChipSuggestion(sug),
  onPickRecent: (q) => {
    searchInput.value = q;
    state.query = q;
    state.noConvert = false;
    state.recentDismissedOnHome = false;
    clearBtn.hidden = q.length === 0;
    searchPopup.close();
    clearGhost();
    triggerImmediateSearch();
    searchInput.focus();
  },
  onDeleteRecent: async (q) => {
    try {
      await api.deleteQuery(q);
      searchPopup.removeRecentItem(q);
    } catch {
      // 무시
    }
  },
});

const resultHandlers = {
  onSelect: handleSelectRow,
  onOpen: handleOpenItem,
  onContextMenu: handleContextMenu,
  onPointerDown: handleCardPointerDown,
  onRetryNoConvert: () => {
    state.noConvert = true;
    runSearch(state.query.trim(), { noConvert: true });
  },
  // 0건인데 형식·기간·폴더 조건이 걸려 있으면 「필터 풀고 다시 찾기」
  hasFilters: () => filterCtrl.hasAnyChip(),
  onClearFilters: () => filterCtrl.clearAll(),
  onGroupToggle: (groupObj, isOpen) => {
    if (!isOpen && state.selectedRowEl) {
      const wasCopy = groupObj.copyRows.some((cr) => cr.row === state.selectedRowEl);
      if (wasCopy) {
        state.selectedRowEl = groupObj.repRow;
        state.selectedPath = groupObj.repItem.path;
      }
    }
    syncSelectionAfterLayout();
    if (state.selectedRowEl) {
      scrollRowIntoViewInstant(state.selectedRowEl);
    }
  },
  onLayoutChange: () => {
    syncSelectionAfterLayout();
  },
  isListView: () => isListLevel(viewLevel),
  isPinned: (path) => state.pinnedPaths.has(path.toLowerCase()),
  isFavEditing: () => state.favEditing,
  onFavEdit: (on) => {
    state.favEditing = on;
    loadHome();
  },
  onFavOrder: handleFavOrder,
  onFavRemove: handleFavRemove,
  isGrouped: () => filterCtrl.getSearchParams().group,
  // 카드 보기 + 검색어 있음 + 종류별 아님 → 「이름으로 찾음 / 내용에서 찾음」 (6-4차)
  isSplit: () =>
    !isListLevel(viewLevel) && !filterCtrl.getSearchParams().group && !!(state.activeQuery || '').trim(),
  // 빈 검색에서 날짜로 줄 세울 때만 날짜 머리글 (6-3차)
  dateHeaderMode: () => {
    if ((state.activeQuery || '').trim()) return null;
    const ss = filterCtrl.getSearchParams().sortState;
    if (!ss || ss.key === 'rec') return 'recent';
    if (ss.key === 'mtime' && ss.desc) return 'mtime';
    return null;
  },
  browseEmptyText: () => {
    if ((state.activeQuery || '').trim()) return null;
    if (filterCtrl.hasAnyChip()) return null;
    return state.status.stage !== 'done' ? '파일 목록을 만드는 중입니다…' : '아직 고친 문서가 없습니다';
  },
  onKindToggle: () => {
    syncSelectionAfterLayout();
    fillIfShort();
  },
  getSortState: () => filterCtrl.getSearchParams().sortState,
  onHeaderMenu: (x, y, defs) => ctxMenu.openItems(x, y, defs),
  onSortColumn: (key) => filterCtrl.toggleSortByColumn(key),
};

/** 종류를 접어 목록이 짧아지면 다음 쪽을 미리 불러온다 */
function fillIfShort() {
  if (state.isResults && state.hasMore && !state.loadingMore &&
      listScroll.scrollHeight <= listScroll.clientHeight + 120) {
    loadMoreResults();
  }
}

/** 새로 고침(F5·빈 곳 우클릭): 홈은 최근 문서를, 결과는 같은 검색을 다시 */
function refreshView() {
  if (isOnPureHome()) {
    loadHome();
  } else {
    runSearch(state.query.trim(), { keepSelection: true });
  }
}

function applyViewClasses() {
  const list = isListLevel(viewLevel);
  // 홈(최근 문서)은 늘 카드: 목록 보기일 때는 2줄 카드로 보인다
  const cardLv = list ? 'card2' : viewLevel;
  listScroll.classList.toggle('v-card2', cardLv === 'card2');
  listScroll.classList.toggle('is-listview', list && state.isResults);
  resultsView.classList.toggle('v-list', list);
  resultsView.classList.toggle('v-list-sm', viewLevel === 'listsm');
  viewCardBtn?.classList.toggle('on', !list);
  viewListBtn?.classList.toggle('on', list);
}

function setViewLevel(next) {
  if (!VIEW_LEVELS.includes(next) || next === viewLevel) return;
  const wasList = isListLevel(viewLevel);
  viewLevel = next;
  lsSet(LS_VIEW_KEY, next);
  lsSet(isListLevel(next) ? LS_LAST_LIST : LS_LAST_CARD, next);
  applyViewClasses();
  previewCtrl.setView(isListLevel(next) ? 'list' : 'card');
  if (wasList !== isListLevel(next) && state.isResults && !isHiddenHome()) {
    // 카드 ↔ 목록: 똑같은 파일을 묶을지(카드) 따로 줄로 볼지(목록)가 달라 다시 검색
    runSearch(state.query.trim(), { keepSelection: true });
  } else if (state.selectedRowEl) {
    scrollRowIntoViewInstant(state.selectedRowEl);
  }
}

function stepViewLevel(dir) {
  const i = VIEW_LEVELS.indexOf(viewLevel);
  const j = Math.min(VIEW_LEVELS.length - 1, Math.max(0, i + dir));
  setViewLevel(VIEW_LEVELS[j]);
}

function clearGhost() {
  if (ghostTimer) {
    clearTimeout(ghostTimer);
    ghostTimer = null;
  }
  ghostSeq++;
  ghostText = null;
  if (ghostPrefix) ghostPrefix.textContent = '';
  if (ghostRest) ghostRest.textContent = '';
  if (ghostKbd) ghostKbd.hidden = true;
}

function isCursorAtEnd() {
  const len = searchInput.value.length;
  return (
    document.activeElement === searchInput &&
    searchInput.selectionStart === len &&
    searchInput.selectionEnd === len
  );
}

function syncGhostScroll() {
  if (ghostLayer) {
    ghostLayer.scrollLeft = searchInput.scrollLeft;
  }
}

function scheduleSuggest() {
  if (ghostTimer) {
    clearTimeout(ghostTimer);
    ghostTimer = null;
  }
  const val = searchInput.value;
  if (isDeleting || !isCursorAtEnd() || val.trim() === '') {
    clearGhost();
    return;
  }
  const reqSeq = ++ghostSeq;
  ghostTimer = setTimeout(async () => {
    ghostTimer = null;
    if (reqSeq !== ghostSeq || isDeleting || !isCursorAtEnd()) return;
    if (searchInput.value !== val) return;
    try {
      const res = await api.suggest(val);
      if (reqSeq !== ghostSeq || isDeleting || !isCursorAtEnd()) return;
      if (searchInput.value !== val) return;
      if (
        res &&
        res.text &&
        res.text.toLowerCase().startsWith(val.toLowerCase()) &&
        res.text.length > val.length &&
        suggestFitsKind(res)
      ) {
        ghostText = res.text;
        ghostPrefix.textContent = val;
        ghostRest.textContent = res.text.slice(val.length);
        ghostKbd.hidden = false;
        syncGhostScroll();
      } else {
        clearGhost();
      }
    } catch {
      if (reqSeq === ghostSeq) clearGhost();
    }
  }, 80);
}

function updateChipSuggestion() {
  const val = searchInput.value;
  if (val.trim() === '') {
    if (searchPopup.getMode() === 'chip') {
      searchPopup.close();
    }
    return;
  }
  const sug = findClosestChipSuggestion(
    val,
    searchInput.selectionStart,
    state.specialFolders,
  );
  searchPopup.showChipSuggestion(sug);
}

function acceptChipSuggestion(sug) {
  if (!sug) return;
  const val = searchInput.value;
  const before = val.slice(0, sug.start).trimEnd();
  const after = val.slice(sug.end).trimStart();
  const nextVal = before && after ? `${before} ${after}` : before || after;

  searchInput.value = nextVal;
  state.query = nextVal;
  state.noConvert = false;
  clearBtn.hidden = nextVal.length === 0;
  api.setLastQuery(nextVal).catch(() => {});
  filterCtrl.applyChip(sug);
  clearGhost();
  searchPopup.close();
  triggerImmediateSearch();
  searchInput.focus();
}

/** 검색창이 비었고 「문서 목록 숨기기」를 켜서 안내 글만 보이는 상태 */
function isHiddenHome() {
  return state.hideRecent && isOnPureHome();
}

function isOnPureHome() {
  return searchInput.value.trim() === '' && !filterCtrl.hasAnyChip();
}

async function openRecentQueriesPopup() {
  if (state.hideRecent || !isOnPureHome()) return false;
  try {
    const queries = await api.recentQueries(8);
    if (state.hideRecent || !isOnPureHome()) return false;
    return searchPopup.showRecentQueries(queries);
  } catch {
    return false;
  }
}

/** 6-3차: 따로 된 홈 없이, 검색창이 비면 「사람이 고친 문서」 둘러보기(빈 검색) */
async function loadHome() {
  if (!isOnPureHome()) return;
  if (!state.hideRecent) {
    switchMode(true);
    await runSearch('', { keepSelection: true });
    return;
  }
  // 「검색창이 비었을 때 문서 목록 숨기기」를 켰으면 안내 글만
  switchMode(false);
  try {
    const items = [];
    const isScanning = state.status.stage !== 'done';
    state.rows = renderHome(homeView, items, isScanning, {
      hideRecent: state.hideRecent,
      getSelectedPath: () => state.selectedPath,
      onSelect: handleSelectRow,
      onOpen: handleOpenItem,
      onContextMenu: handleContextMenu,
      onPointerDown: handleCardPointerDown,
    });
    if (state.selectedPath) {
      const idx = state.rows.findIndex((r) => r.item.path === state.selectedPath);
      state.selectedIndex = idx;
      state.selectedRowEl = idx !== -1 ? state.rows[idx].row : null;
    } else {
      state.selectedIndex = -1;
      state.selectedRowEl = null;
    }
    paintRowSelection();
  } catch (err) {
    showToast(typeof err === 'string' ? err : '최근 문서를 불러오지 못했습니다.');
  }
}

async function runSearch(query, { noConvert = state.noConvert, keepSelection = false } = {}) {
  const seq = ++state.searchSeq;
  const keepPath = keepSelection ? state.selectedPath : null;
  state.loadingMore = false;
  state.hasMore = false;
  clearMultiSelect();

  const fp = filterCtrl.getSearchParams();
  // 첫 화면(빈 검색·조건 없음)이면 즐겨찾기 묶음을 맨 위에
  const onHome = !query.trim() && isOnPureHome();
  if (!onHome) state.favEditing = false;
  const favP = onHome ? api.favorites().catch(() => null) : null;
  try {
    const res = await api.search({
      q: query,
      sort: fp.sort,
      offset: 0,
      limit: PAGE_SIZE,
      kinds: fp.kinds,
      dateFrom: fp.dateFrom,
      dateTo: fp.dateTo,
      under: fp.under,
      noConvert,
      flat: isListLevel(viewLevel),
      group: fp.group,
      split: !isListLevel(viewLevel) && !fp.group,
      ...dateEdgeParams(query),
    });
    if (favP) {
      const fav = await favP;
      const pinned = fav?.pinned?.items || [];
      const auto = fav?.auto?.items || [];
      state.autoFavPaths = new Set(auto.map((it) => it.path.toLowerCase()));
      if (res && (pinned.length || auto.length)) res.favorites = { pinned, auto };
      else state.favEditing = false;
    }
    if (seq !== state.searchSeq || isHiddenHome()) return;

    listScroll.scrollTop = 0;
    applyViewClasses();
    state.activeQuery = res?.converted ? res.converted.to : query;
    state.total = res?.total || 0;
    const batchLen = res?.items?.length || 0;
    state.loadedCount = batchLen;
    state.hasMore = state.loadedCount < state.total && batchLen > 0;

    state.rows = renderResults(
      resultsView,
      resultsCount,
      query,
      res,
      state.resultEntries,
      resultHandlers,
    );
    // 찾기 전 첫 화면(최근 문서)에는 「N건」을 보이지 않는다
    resultsCount.hidden = isOnPureHome();

    const keepIdx = keepPath ? state.rows.findIndex((r) => r.item.path === keepPath) : -1;
    if (keepIdx >= 0) {
      setSelection(keepIdx, { scroll: keepIdx > 0, immediatePreview: true });
    } else if (state.rows.length > 0 && !isOnPureHome()) {
      setSelection(0, { scroll: false, immediatePreview: true });
    } else {
      state.selectedIndex = -1;
      state.selectedRowEl = null;
      state.selectedPath = null;
      // 결과가 없거나 첫 화면이면 아래 상태줄의 「N개 선택함」도 지운다
      paintRowSelection();
      idleOrHidePreview();
    }
    setTimeout(fillIfShort, 0);
  } catch (err) {
    if (seq !== state.searchSeq) return;
    showToast(typeof err === 'string' ? err : '검색 중 오류가 발생했습니다.');
  }
}

async function loadMoreResults() {
  if (isHiddenHome() || !state.isResults || state.loadingMore || !state.hasMore) return;

  state.loadingMore = true;
  const seq = state.searchSeq;
  const offset = state.loadedCount;
  const trimmed = state.query.trim();
  const fp = filterCtrl.getSearchParams();
  try {
    const res = await api.search({
      q: trimmed,
      sort: fp.sort,
      offset,
      limit: PAGE_SIZE,
      kinds: fp.kinds,
      dateFrom: fp.dateFrom,
      dateTo: fp.dateTo,
      under: fp.under,
      noConvert: state.noConvert,
      flat: isListLevel(viewLevel),
      group: fp.group,
      split: !isListLevel(viewLevel) && !fp.group,
      ...dateEdgeParams(trimmed),
    });
    if (seq !== state.searchSeq || isHiddenHome()) return;

    const batchLen = res?.items?.length || 0;
    state.loadedCount += batchLen;
    state.hasMore = state.loadedCount < state.total && batchLen > 0;

    state.rows = appendResults(resultsView, res, state.resultEntries, resultHandlers);
    if (state.selectedRowEl) {
      const idx = state.rows.findIndex((r) => r.row === state.selectedRowEl);
      state.selectedIndex = idx;
    }
    paintRowSelection();
    setTimeout(fillIfShort, 0);
  } catch {
    state.hasMore = false;
  } finally {
    if (seq === state.searchSeq) {
      state.loadingMore = false;
    }
  }
}

function switchMode(isResults) {
  state.isResults = isResults;
  filtersBar.hidden = !isResults;
  listScroll.classList.toggle('is-results', isResults);
  applyViewClasses();
  homeView.hidden = isResults;
  resultsView.hidden = !isResults;
  if (!isResults) {
    previewCtrl.hide();
    clearMultiSelect();
  }
}

function resetToHome() {
  state.searchSeq++;
  state.activeQuery = '';
  state.noConvert = false;
  state.resultEntries.length = 0;
  state.total = 0;
  state.loadedCount = 0;
  state.loadingMore = false;
  state.hasMore = false;
  state.selectedIndex = -1;
  state.selectedPath = null;
  state.selectedRowEl = null;
  resultsCount.textContent = '';
  listScroll.scrollTop = 0;
  loadHome();
}

function clearSearch() {
  state.query = '';
  searchInput.value = '';
  clearBtn.hidden = true;
  api.setLastQuery('').catch(() => {});
  state.recentDismissedOnHome = false;
  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  clearGhost();
  searchPopup.close();

  if (filterCtrl.hasAnyChip()) {
    switchMode(true);
    runSearch('');
  } else {
    resetToHome();
  }
  searchInput.focus();
}

function triggerImmediateSearch() {
  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  if (isOnPureHome()) {
    resetToHome();
    return;
  }
  switchMode(true);
  runSearch(state.query.trim());
}

function stopRecentPoll() {
  if (state.recentPollTimer) {
    clearInterval(state.recentPollTimer);
    state.recentPollTimer = null;
  }
}

function startRecentPoll() {
  if (state.recentPollTimer || state.status.stage === 'done') return;
  state.recentPollTimer = setInterval(() => {
    if (state.status.stage === 'done') {
      stopRecentPoll();
      return;
    }
    // 목록을 만드는 동안 빈 검색 목록을 새로: 맨 위를 보고 있고 여러 개 고르지 않았을 때만
    if (isOnPureHome() && !state.hideRecent && listScroll.scrollTop < 40 && state.multiSelected.size === 0) {
      loadHome();
    }
  }, 2500);
}

function applyStatus(status) {
  const prevStage = state.status.stage;
  state.status = status;
  setOcrAvailable(status?.ocrAvailable !== false);
  renderStatus(status);
  if (status.stage === 'done') {
    stopRecentPoll();
    if (prevStage !== 'done' && isOnPureHome()) {
      loadHome();
    }
  } else {
    startRecentPoll();
  }
}

function handleSearchInput(ev) {
  if (ev?.inputType && ev.inputType.startsWith('delete')) {
    isDeleting = true;
  } else if (ev?.inputType) {
    isDeleting = false;
  }

  const val = searchInput.value;
  state.query = val;
  state.noConvert = false;
  state.recentDismissedOnHome = false;
  state.listNav = false;
  clearBtn.hidden = val.length === 0;
  api.setLastQuery(val).catch(() => {});

  if (searchPopup.getMode() === 'recent' && val.length > 0) {
    searchPopup.close();
  }

  updateChipSuggestion();
  scheduleSuggest();

  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }

  if (isOnPureHome()) {
    resetToHome();
    return;
  }

  switchMode(true);
  const trimmed = val.trim();
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    runSearch(trimmed);
  }, 150);
}

function jumpPage(direction, extend = false) {
  if (state.rows.length === 0) return;
  const setSelection = (i) => {
    if (extend) {
      selectRangeTo(i);
    } else {
      clearMultiSelect();
      setSelectionBase(i);
    }
  };
  const cur = state.selectedIndex >= 0 ? state.selectedIndex : 0;
  const viewH = listScroll.clientHeight || 400;
  const curTop = state.rows[cur].row.offsetTop;

  if (direction > 0) {
    const targetTop = curTop + viewH;
    let next = Math.min(cur + 1, state.rows.length - 1);
    while (next + 1 < state.rows.length && state.rows[next + 1].row.offsetTop <= targetTop) {
      next++;
    }
    setSelection(next);
  } else {
    const targetTop = curTop - viewH;
    let next = Math.max(cur - 1, 0);
    while (next - 1 >= 0 && state.rows[next - 1].row.offsetTop >= targetTop) {
      next--;
    }
    setSelection(next);
  }
}

function setupCaptionButtons() {
  const minBtn = document.getElementById('btn-win-min');
  const maxBtn = document.getElementById('btn-win-max');
  const maxIconUse = document.querySelector('#win-max-icon use');
  const closeBtn = document.getElementById('btn-win-close');

  for (const btn of [minBtn, maxBtn, closeBtn]) {
    btn?.addEventListener('mousedown', (e) => e.preventDefault());
  }
  minBtn?.addEventListener('click', () => api.winMinimize());
  maxBtn?.addEventListener('click', () => api.winToggleMaximize());
  closeBtn?.addEventListener('click', () => api.winClose());

  const paintMax = (on) => {
    if (!maxBtn || !maxIconUse) return;
    maxIconUse.setAttribute('href', on ? '#wrestore' : '#wmax');
    maxBtn.title = on ? '이전 크기로 복원' : '최대화';
    maxBtn.setAttribute('aria-label', maxBtn.title);
    document.body.classList.toggle('maximized', on);
  };

  api.winIsMaximized().then(paintMax).catch(() => {});
  api.listen('pf:win-state', (e) => paintMax(!!e?.payload?.maximized)).catch(() => {});

  // Windows 11: 최대화 버튼에 0.5초 마우스를 올리면 스냅 배치 메뉴
  let snapTimer = 0;
  maxBtn?.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'mouse') {
      snapTimer = setTimeout(() => api.winSnapLayouts(), 500);
    }
  });
  maxBtn?.addEventListener('pointerleave', () => clearTimeout(snapTimer));
  maxBtn?.addEventListener('pointerdown', () => clearTimeout(snapTimer));
}

searchInput.addEventListener('input', handleSearchInput);
searchInput.addEventListener('compositionupdate', () => {
  isDeleting = false;
  queueMicrotask(() => {
    if (searchInput.value !== state.query) {
      handleSearchInput(null);
    } else {
      scheduleSuggest();
    }
  });
});

searchInput.addEventListener('scroll', syncGhostScroll);

searchInput.addEventListener('click', () => {
  state.listNav = false;
  if (!isCursorAtEnd()) clearGhost();
  updateChipSuggestion();
  if (isOnPureHome()) {
    state.recentDismissedOnHome = false;
    openRecentQueriesPopup();
  }
});

searchBox.addEventListener('mousedown', (e) => {
  if (e.target !== searchInput && !e.target.closest('button')) {
    e.preventDefault();
    searchInput.focus();
    if (isOnPureHome()) {
      state.recentDismissedOnHome = false;
      openRecentQueriesPopup();
    }
  }
});

searchInput.addEventListener('keyup', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
    if (!isCursorAtEnd()) clearGhost();
    updateChipSuggestion();
  }
});

clearBtn.addEventListener('mousedown', (e) => e.preventDefault());
clearBtn.addEventListener('click', clearSearch);

settingsBtn?.addEventListener('mousedown', (e) => e.preventDefault());
settingsBtn?.addEventListener('click', () => {
  ctxMenu.close();
  filterCtrl.closePopup();
  searchPopup.close();
  settingsCtrl.open('general');
});

listScroll.addEventListener('mousedown', (e) => {
  if (settingsCtrl.isOpen()) return;
  if (!e.target.closest('button') && !e.target.closest('input')) {
    e.preventDefault();
  }
  if (e.button === 0) startRubberBand(e);
});

// ===== 빈 곳에서 끌어 여러 개 고르기 (6-3차) =====
function startRubberBand(e) {
  if (!state.isResults || state.rows.length === 0) return;
  if (e.target.closest('.card, .cgrp, .lrow, .lhead, .kgrp-h, .dgrp-h, button, input, a')) return;
  const add = e.ctrlKey;
  const base = add ? new Map(state.multiSelected) : new Map();
  const box = listScroll.getBoundingClientRect();
  const sx = e.clientX;
  const sy = e.clientY + listScroll.scrollTop; // 내용 기준
  let band = null;
  let lastY = e.clientY;
  let lastX = e.clientX;
  let raf = 0;
  const update = () => {
    const top = Math.min(sy, lastY + listScroll.scrollTop) - listScroll.scrollTop;
    const bottom = Math.max(sy, lastY + listScroll.scrollTop) - listScroll.scrollTop;
    const left = Math.min(sx, lastX);
    const right = Math.max(sx, lastX);
    if (!band) {
      if (Math.abs(lastY + listScroll.scrollTop - sy) < 4 && Math.abs(lastX - sx) < 4) return;
      band = document.createElement('div');
      band.className = 'rubber';
      document.body.appendChild(band);
    }
    const vt = Math.max(top, box.top);
    const vb = Math.min(bottom, box.bottom);
    band.style.left = `${left}px`;
    band.style.top = `${vt}px`;
    band.style.width = `${right - left}px`;
    band.style.height = `${Math.max(0, vb - vt)}px`;
    state.multiSelected = new Map(base);
    let last = -1;
    state.rows.forEach((r, i) => {
      const rc = r.row.getBoundingClientRect();
      if (rc.bottom >= top && rc.top <= bottom && rc.right >= left && rc.left <= right) {
        state.multiSelected.set(r.item.path, r.item);
        last = i;
      }
    });
    if (last >= 0) {
      state.selectedIndex = last;
      state.selectedRowEl = state.rows[last].row;
      state.selectedPath = state.rows[last].item.path;
    }
    paintRowSelection();
    renderSelbar();
  };
  const tick = () => {
    // 위·아래 끝에 닿으면 저절로 스크롤
    if (lastY < box.top + 4) listScroll.scrollTop -= 14;
    else if (lastY > box.bottom - 4) listScroll.scrollTop += 14;
    update();
    raf = requestAnimationFrame(tick);
  };
  const move = (ev) => {
    lastX = ev.clientX;
    lastY = ev.clientY;
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    cancelAnimationFrame(raf);
    if (band) {
      band.remove();
      state.listNav = true;
      updatePreviewForSelection();
      suppressNextClick = true;
      setTimeout(() => {
        suppressNextClick = false;
      }, 0);
    } else if (!add) {
      clearMultiSelect(); // 빈 곳을 누르기만 하면 여러 개 고른 것을 푼다
    }
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
  raf = requestAnimationFrame(tick);
}

listScroll.addEventListener('scroll', () => {
  if (!state.isResults || state.loadingMore || !state.hasMore) return;
  if (listScroll.scrollTop + listScroll.clientHeight >= listScroll.scrollHeight - 120) {
    loadMoreResults();
  }
});

// 전역 바깥 클릭 시 메뉴·펼침 목록 닫기
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#ctx-menu')) {
    ctxMenu.close();
  }
  if (
    previewCtrl.isOverlayOpen() &&
    !e.target.closest('#pv-pane') &&
    !e.target.closest('#btn-preview-toggle') &&
    !e.target.closest('#ctx-menu')
  ) {
    previewCtrl.closeOverlay();
  }
  if (!e.target.closest('#filter-pop') && !e.target.closest('.fbtn') && !e.target.closest('.kq-more')) {
    filterCtrl.closePopup();
  }
  if (
    searchPopup.getMode() === 'recent' &&
    !e.target.closest('#search-pop') &&
    !e.target.closest('#search-box')
  ) {
    searchPopup.close();
  }
});

window.addEventListener('mousemove', (e) => {
  if (!dragCandidate || dragCandidate.started) return;
  if ((e.buttons & 1) === 0) {
    dragCandidate = null;
    return;
  }
  const dist = Math.hypot(e.clientX - dragCandidate.startX, e.clientY - dragCandidate.startY);
  if (dist > 6) {
    dragCandidate.started = true;
    suppressNextClick = true;
    const item = dragCandidate.item;
    const paths =
      state.multiSelected.has(item.path) && state.multiSelected.size > 0
        ? getSelectedTargets().map((it) => it.path)
        : [item.path];
    dragActive = true;
    api
      .startDrag(paths, getActionQuery())
      .then(() => checkMovedAfterDrag(paths))
      .catch(() => {})
      .finally(() => {
        dragActive = false;
        dragEndAt = Date.now();
      });
  }
});

window.addEventListener('mouseup', () => {
  dragCandidate = null;
  if (suppressNextClick) {
    setTimeout(() => {
      suppressNextClick = false;
    }, 0);
  }
});

// 브라우저 기능 키 막기 (새로 고침·인쇄·저장·뒤로·찾기 막대·확대)
function blockBrowserKey(e) {
  const k = e.key;
  const lower = k.length === 1 ? k.toLowerCase() : k;
  if (k === 'F5' || (e.ctrlKey && lower === 'r')) {
    e.preventDefault();
    if (!settingsCtrl.isOpen() && !infoCtrl.isOpen()) refreshView();
    return true;
  }
  if (k === 'BrowserBack' || k === 'BrowserForward' || k === 'BrowserRefresh' || k === 'F3' || k === 'F7' || k === 'F12') {
    e.preventDefault();
    return true;
  }
  if (e.altKey && !e.ctrlKey && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Home')) {
    e.preventDefault();
    return true;
  }
  if (e.ctrlKey && !e.altKey && ['p', 's', 'u', 'o', 'n', 't', 'w', 'h', 'j', 'g', '+', '=', '-', '0'].includes(lower)) {
    e.preventDefault();
    return true;
  }
  if (e.ctrlKey && !e.altKey && lower === 'f') {
    e.preventDefault();
    if (!settingsCtrl.isOpen() && !infoCtrl.isOpen()) {
      searchInput.focus();
      searchInput.select();
    }
    return true;
  }
  return false;
}

// 끌기 중·직후의 Esc는 끌기 취소에만 쓰고 창을 닫지 않는다
let dragActive = false;
let dragEndAt = 0;

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && (dragActive || Date.now() - dragEndAt < 700)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  if (document.activeElement?.classList?.contains('ren-input')) return; // 이름 바꾸는 중

  // 메뉴 키·Shift+F10: 목록을 움직이던 중이면 고른 파일의 우클릭 메뉴 (6-5차)
  if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && state.listNav) {
    const r = state.rows[state.selectedIndex];
    if (r) {
      e.preventDefault();
      kbdMenuAt = Date.now();
      const rc = r.row.getBoundingClientRect();
      handleContextMenu(
        { clientX: rc.left + 48, clientY: Math.min(rc.bottom, window.innerHeight - 8), preventDefault() {}, stopPropagation() {}, ctrlKey: false, shiftKey: false },
        r.row,
        r.item,
      );
      return;
    }
  }
  if (blockBrowserKey(e)) return;

  // 미리보기 글자를 고른 뒤 글자를 치면 검색창으로 (커서가 검색창을 떠난 경우)
  const ae = document.activeElement;
  if (
    !e.ctrlKey && !e.altKey && !e.metaKey &&
    (e.key.length === 1 || e.key === 'Process' || e.keyCode === 229) &&
    (!ae || ae === document.body || ae.closest?.('#pv-pane')) &&
    !settingsCtrl.isOpen() && !infoCtrl.isOpen()
  ) {
    searchInput.focus();
  }

  if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key === ',') {
    e.preventDefault();
    if (!settingsCtrl.isOpen()) {
      ctxMenu.close();
      filterCtrl.closePopup();
      searchPopup.close();
      settingsCtrl.open('general');
    }
    return;
  }

  if (settingsCtrl.handleKeyDown(e)) return;
  if (infoCtrl.handleKeyDown(e)) return;
  if (!document.getElementById('confirm-modal')?.hidden) return;

  if (e.key === 'Backspace') {
    isDeleting = true;
    clearGhost();
    if (
      !e.isComposing &&
      e.keyCode !== 229 &&
      searchInput.selectionStart === 0 &&
      searchInput.selectionEnd === 0 &&
      filterCtrl.hasTokenChip()
    ) {
      e.preventDefault();
      filterCtrl.removeLastChip();
      return;
    }
  } else if (e.key === 'Delete') {
    isDeleting = true;
    clearGhost();
  }

  // 우클릭 메뉴가 열려 있을 때 키 우선 처리
  if (ctxMenu.handleKeyDown(e)) return;

  // 조건 펼침 목록이 열려 있을 때 키 우선 처리
  if (filterCtrl.handleKeyDown(e)) return;

  // 최근 검색어 목록이 열려 있을 때 키 우선 처리
  const recentHandled = searchPopup.handleKeyDown(e);
  if (recentHandled === 'closed') {
    state.recentDismissedOnHome = true;
    return;
  }
  if (recentHandled) return;

  if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    const sug = searchPopup.getChipSuggestion();
    if (sug) {
      acceptChipSuggestion(sug);
    }
    return;
  }

  if (
    e.key === 'ArrowRight' &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    ghostText &&
    isCursorAtEnd()
  ) {
    e.preventDefault();
    searchInput.value = ghostText;
    state.query = ghostText;
    state.noConvert = false;
    clearBtn.hidden = false;
    api.setLastQuery(ghostText).catch(() => {});
    clearGhost();
    updateChipSuggestion();
    triggerImmediateSearch();
    return;
  }

  // 즐겨찾기에 고정·빼기
  if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'd' || e.key === 'D')) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    togglePinSelected();
    return;
  }

  // 파일 관리 키 (6-3차)
  if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'x' || e.key === 'X')) {
    if (e.isComposing || e.keyCode === 229) return;
    if (document.activeElement === searchInput && searchInput.selectionStart !== searchInput.selectionEnd) return;
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    e.preventDefault();
    handleCopyFiles(targets, { cut: true });
    return;
  }

  if (e.key === 'F2' && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    if (state.multiSelected.size <= 1 && state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
      const r = state.rows[state.selectedIndex];
      startRename(r.row, r.item);
    }
    return;
  }

  if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && state.listNav) {
    const targets = getSelectedTargets();
    if (targets.length > 0) {
      e.preventDefault();
      handleDelete(targets);
      return;
    }
  }

  if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A') && state.listNav) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    selectAllRows();
    return;
  }

  if (e.ctrlKey && !e.altKey && (e.key === 'c' || e.key === 'C')) {
    if (e.isComposing || e.keyCode === 229) return;
    const hasTextSel =
      document.activeElement === searchInput &&
      searchInput.selectionStart !== searchInput.selectionEnd;
    if (hasTextSel && !e.shiftKey) {
      return;
    }
    if (!e.shiftKey && previewSelectionText()) {
      return; // 미리보기에서 고른 글자는 보통 복사
    }
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    e.preventDefault();
    if (e.shiftKey) {
      handleCopyPaths(targets);
    } else {
      handleCopyFiles(targets);
    }
    return;
  }

  if (
    e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    (e.key === 'i' || e.key === 'I' || e.code === 'KeyI')
  ) {
    e.preventDefault();
    const t = getSelectedTargets();
    if (t.length > 0) infoCtrl.open(t[0]);
    return;
  }

  if (e.altKey && !e.ctrlKey && e.key === 'Enter') {
    e.preventDefault();
    const t = getSelectedTargets();
    if (t.length > 0) handleShowProperties(t[0]);
    return;
  }

  if (e.key === 'Escape') {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (previewCtrl.closeOverlay()) return;
    if (state.multiSelected.size > 0) {
      clearMultiSelect();
      return;
    }
    api.winEscape();
    return;
  }

  if (e.key === 'ArrowDown') {
    if (e.altKey) {
      if (state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
        const entry = state.rows[state.selectedIndex];
        if (entry.group && !entry.group.isOpen) {
          e.preventDefault();
          setGroupOpen(entry.group, true, resultHandlers);
        }
      }
      return;
    }
    if (
      isOnPureHome() &&
      !state.recentDismissedOnHome &&
      state.selectedIndex === -1
    ) {
      e.preventDefault();
      openRecentQueriesPopup().then((opened) => {
        if (!opened && state.rows.length > 0) {
          setSelection(0);
        }
      });
      return;
    }
    if (state.rows.length > 0) {
      e.preventDefault();
      state.listNav = true;
      if (e.shiftKey) {
        selectRangeTo(state.selectedIndex < 0 ? 0 : state.selectedIndex + 1, { add: e.ctrlKey });
        return;
      }
      clearMultiSelect();
      if (state.selectedIndex < 0) {
        setSelection(0);
      } else {
        setSelection(state.selectedIndex + 1);
      }
    }
    return;
  }

  if (e.key === 'ArrowUp') {
    if (e.altKey) {
      if (state.selectedIndex >= 0 && state.selectedIndex < state.rows.length) {
        const entry = state.rows[state.selectedIndex];
        if (entry.group && entry.group.isOpen) {
          e.preventDefault();
          setGroupOpen(entry.group, false, resultHandlers);
        }
      }
      return;
    }
    if (state.rows.length > 0 && state.selectedIndex >= 0) {
      e.preventDefault();
      state.listNav = true;
      if (e.shiftKey) {
        selectRangeTo(state.selectedIndex - 1, { add: e.ctrlKey });
        return;
      }
      clearMultiSelect();
      setSelection(state.selectedIndex - 1);
    }
    return;
  }

  if (
    (e.key === 'Home' || e.key === 'End') &&
    !e.ctrlKey && !e.altKey &&
    state.listNav && state.rows.length > 0
  ) {
    // ↑↓로 목록을 움직인 뒤(또는 목록을 누른 뒤)에만 목록 처음/끝. 글자를 치면 다시 검색창 동작
    e.preventDefault();
    const to = e.key === 'Home' ? 0 : state.rows.length - 1;
    if (e.shiftKey) {
      selectRangeTo(to);
    } else {
      clearMultiSelect();
      setSelection(to);
    }
    return;
  }

  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.altKey) {
    state.listNav = false;
  }

  if (e.key === 'PageDown' && state.rows.length > 0) {
    state.listNav = true;
    e.preventDefault();
    jumpPage(1, e.shiftKey);
    return;
  }

  if (e.key === 'PageUp' && state.rows.length > 0) {
    state.listNav = true;
    e.preventDefault();
    jumpPage(-1, e.shiftKey);
    return;
  }

  if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key === 'Home' && state.rows.length > 0) {
    e.preventDefault();
    setSelection(0);
    return;
  }

  if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key === 'End' && state.rows.length > 0) {
    e.preventDefault();
    setSelection(state.rows.length - 1);
    return;
  }

  if (
    e.key === 'Enter' &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    state.selectedIndex >= 0 &&
    state.selectedIndex < state.rows.length
  ) {
    e.preventDefault();
    const item = state.rows[state.selectedIndex].item;
    if (e.ctrlKey) {
      handleRevealItem(item);
    } else {
      handleOpenItem(item);
    }
  }
});

for (const b of [viewCardBtn, viewListBtn]) {
  b?.addEventListener('mousedown', (e) => e.preventDefault());
}
viewCardBtn?.addEventListener('click', () => {
  if (!isListLevel(viewLevel)) return;
  setViewLevel(lsGet(LS_LAST_CARD, 'card2') === 'card3' ? 'card3' : 'card2');
});
viewListBtn?.addEventListener('click', () => {
  if (isListLevel(viewLevel)) return;
  setViewLevel(lsGet(LS_LAST_LIST, 'list') === 'listsm' ? 'listsm' : 'list');
});

// Ctrl+휠: 목록 위에서는 보기 단계, 미리보기 위에서는 글자 크기 (화면 전체 확대는 막는다)
let wheelAcc = 0;
let wheelLock = 0;
window.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    if (settingsCtrl.isOpen() || infoCtrl.isOpen()) return;
    wheelAcc += e.deltaY;
    const now = performance.now();
    if (Math.abs(wheelAcc) < 40 || now < wheelLock) return;
    const dir = wheelAcc > 0 ? 1 : -1; // 아래로 굴리면 작게(촘촘히)
    wheelAcc = 0;
    if (e.target.closest?.('#pv-pane')) {
      previewCtrl.zoomFont(-dir);
      wheelLock = now + 60;
    } else {
      stepViewLevel(dir);
      wheelLock = now + 220;
    }
  },
  { passive: false },
);

setupAutoscroll([listScroll, document.getElementById('pv-body')], {
  onStart: () => {
    ctxMenu.close();
    filterCtrl.closePopup();
  },
});

// ===== 우클릭 (6-2차): 브라우저 메뉴는 어디서도 띄우지 않는다 =====
function previewSelectionText() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
  const pvBody = document.getElementById('pv-body');
  if (!pvBody || !pvBody.contains(sel.getRangeAt(0).commonAncestorContainer)) return '';
  return sel.toString();
}

function fireInput(el) {
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
}

function openTextFieldMenu(ev, el) {
  el.focus();
  const hasSel = el.selectionStart !== el.selectionEnd;
  const selText = () => el.value.slice(el.selectionStart, el.selectionEnd);
  const ro = el.readOnly || el.disabled;
  ctxMenu.openItems(ev.clientX, ev.clientY, [
    {
      label: '잘라내기',
      shortcut: 'Ctrl+X',
      disabled: !hasSel || ro,
      fn: async () => {
        try {
          await api.copyText(selText());
          el.setRangeText('', el.selectionStart, el.selectionEnd, 'end');
          fireInput(el);
        } catch {
          // 무시
        }
      },
    },
    {
      icon: 'copy',
      label: '복사',
      shortcut: 'Ctrl+C',
      disabled: !hasSel,
      fn: () => api.copyText(selText()).catch(() => {}),
    },
    {
      label: '붙여넣기',
      shortcut: 'Ctrl+V',
      disabled: ro,
      fn: async () => {
        try {
          const t = (await api.readClipboardText()) || '';
          if (!t) return;
          el.focus();
          el.setRangeText(el.type === 'search' || el.tagName === 'INPUT' ? t.replace(/\r?\n/g, ' ') : t,
            el.selectionStart, el.selectionEnd, 'end');
          fireInput(el);
        } catch {
          // 무시
        }
      },
    },
    { sep: true },
    { label: '모두 선택', shortcut: 'Ctrl+A', disabled: el.value.length === 0, fn: () => { el.focus(); el.select(); } },
  ]);
}

function openPreviewTextMenu(ev) {
  const t = previewSelectionText();
  const pvBody = document.getElementById('pv-body');
  ctxMenu.openItems(ev.clientX, ev.clientY, [
    { icon: 'copy', label: '복사', shortcut: 'Ctrl+C', disabled: !t, fn: () => api.copyText(t).catch(() => {}) },
    {
      label: '모두 선택',
      fn: () => {
        const r = document.createRange();
        r.selectNodeContents(pvBody);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      },
    },
    { sep: true },
    {
      icon: 'search',
      label: '고른 글자로 검색',
      disabled: !t.trim(),
      fn: () => {
        const q = t.replace(/\s+/g, ' ').trim().slice(0, 100);
        window.getSelection()?.removeAllRanges();
        searchInput.value = q;
        state.query = q;
        state.noConvert = false;
        clearBtn.hidden = q.length === 0;
        clearGhost();
        triggerImmediateSearch();
        searchInput.focus();
      },
    },
  ]);
}

function openBlankMenu(ev) {
  const list = isListLevel(viewLevel);
  const fp = filterCtrl.getSearchParams();
  const pvOn = document.getElementById('btn-preview-toggle')?.classList.contains('on');
  const defs = [
    { icon: 'refresh', label: '새로 고침', shortcut: 'F5', fn: refreshView },
    { sep: true },
    { label: '카드로 보기', checked: !list, fn: () => viewCardBtn?.click() },
    { label: '목록으로 보기', checked: list, fn: () => viewListBtn?.click() },
  ];
  if (state.isResults) {
    defs.push({ sep: true });
    for (const def of SORT_KEYS) {
      const active = fp.sortState.key === def.key;
      defs.push({
        label: active ? sortLabel(fp.sortState) : def.label,
        checked: active,
        fn: () => {
          if (!active) filterCtrl.setSort(def.key);
          else if (def.key !== 'rec') filterCtrl.setSort(def.key, !fp.sortState.desc);
        },
      });
    }
    defs.push({ label: '종류별 보기', checked: fp.group, fn: () => filterCtrl.setGroup(!fp.group) });
    defs.push({ sep: true });
    defs.push({
      label: '미리보기',
      checked: !!pvOn,
      fn: () => document.getElementById('btn-preview-toggle')?.click(),
    });
  }
  defs.push({ sep: true });
  defs.push({
    icon: 'gear',
    label: '설정',
    shortcut: 'Ctrl+,',
    fn: () => {
      filterCtrl.closePopup();
      searchPopup.close();
      settingsCtrl.open('general');
    },
  });
  ctxMenu.openItems(ev.clientX, ev.clientY, defs);
}

let kbdMenuAt = 0;
document.addEventListener('contextmenu', (e) => {
  if (Date.now() - kbdMenuAt < 600) {
    e.preventDefault(); // 메뉴 키로 이미 연 메뉴
    return;
  }
  if (e.defaultPrevented) return; // 파일 줄·카드는 자체 메뉴
  e.preventDefault();
  if (settingsCtrl.isOpen() || infoCtrl.isOpen()) {
    const f = e.target.closest?.('input[type="text"], input:not([type]), textarea');
    if (f) openTextFieldMenu(e, f);
    return;
  }
  filterCtrl.closePopup();
  if (searchPopup.getMode() === 'recent') searchPopup.close();
  const field = e.target.closest?.('input[type="text"], input[type="search"], input:not([type]), textarea');
  if (field) {
    openTextFieldMenu(e, field);
  } else if (e.target.closest?.('#pv-body')) {
    openPreviewTextMenu(e);
  } else if (e.target.closest?.('#list-scroll')) {
    openBlankMenu(e);
  } else {
    ctxMenu.close();
  }
});

async function init() {
  setupCaptionButtons();
  applyViewClasses();
  previewCtrl.setView(isListLevel(viewLevel) ? 'list' : 'card');
  setupStatusPause(async (paused) => {
    try {
      const next = await api.setPaused(paused);
      applyStatus(next);
    } catch {
      // 무시
    }
  });

  try {
    await api.listen('pf:shown', () => {
      noteShowVia();
    });
    // 8-5-1: 다시 부르면 이전 검색어가 전체 선택된 상태로 커서가 검색창에 간다
    await api.listen('pf:summon', () => {
      if (settingsCtrl.isOpen() || document.querySelector('.ren-input')) return;
      searchInput.focus();
      if (searchInput.value.length > 0) {
        searchInput.select();
      }
      maybeShowHotkeyTip();
    });
    // 팔공PDF 홈 「팔공Finder로 찾기」: 넘겨받은 말로 바로 찾는다
    await api.listen('pf:query', (event) => {
      const q = typeof event?.payload === 'string' ? event.payload : '';
      if (!q || settingsCtrl.isOpen() || document.querySelector('.ren-input')) return;
      searchInput.value = q;
      api.setLastQuery(q).catch(() => {});
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      searchInput.focus();
    });
    await api.listen('pf:win-focus', (event) => {
      if (event?.payload === true && !settingsCtrl.isOpen()) {
        state.recentDismissedOnHome = false;
        searchInput.focus();
        if (searchInput.value.length > 0) {
          searchInput.select();
        }
      }
    });
    // 6-7차: 빈 검색 목록이 뒤에서 새로 만들어지면 조용히 다시 불러옴 (맨 위를 보고 있을 때만)
    await api.listen('pf:browse-updated', () => {
      if (isOnPureHome() && !state.hideRecent && listScroll.scrollTop < 40 && state.multiSelected.size === 0 && !document.querySelector('.ren-input')) {
        loadHome();
      }
    });
    await api.listen('pf:index-status', (event) => {
      if (event?.payload) {
        applyStatus(event.payload);
      }
    });
    await api.listen('app:update-status', (event) => {
      if (event?.payload) settingsCtrl.setUpdateInfo(event.payload);
    });
    await api.listen('app:net-status', (event) => {
      if (event?.payload) settingsCtrl.setNetStatus(event.payload);
    });
    await api.listen('pf:fast-index-status', (event) => {
      if (event?.payload) {
        settingsCtrl.setFastIndex(event.payload);
      }
    });
    await api.listen('suite:components-changed', (event) => {
      if (event?.payload) {
        settingsCtrl.setComponents(event.payload);
      }
    });
    const [status, folders, sState] = await Promise.all([
      api.getStatus(),
      api.specialFolders().catch(() => []),
      api.getSettingsState().catch(() => null),
    ]);
    state.specialFolders = folders || [];
    setPinnedList(sState?.settings?.pinned);
    setEnabledExtra(sState?.extsEnabled);
    if (sState?.settings) {
      applyTheme(sState.settings.theme);
      state.hideRecent = !!sState.settings.hideRecent;
    }
    applyStatus(status);
  } catch {
    // 상태 조회 실패 시에도 화면은 띄운다
  }

  const [pendingQ, lastQ] = await api.takeInitialQuery().catch(() => [null, '']);
  const initQ = (typeof pendingQ === 'string' && pendingQ.trim())
    ? pendingQ.trim()
    : (typeof lastQ === 'string' ? lastQ : '');
  if (initQ) {
    searchInput.value = initQ;
    state.query = initQ;
    clearBtn.hidden = false;
    api.setLastQuery(initQ).catch(() => {});
    switchMode(true);
    await runSearch(initQ);
    searchInput.focus();
    if (!pendingQ) searchInput.select();
  } else {
    await loadHome();
    searchInput.focus();
  }
  document.body.classList.add('ready');
  if (document.hasFocus()) maybeShowHotkeyTip();
  noteShowVia();
}

init();

// ===== 6-5차: 창이 뒤로 가면 선택을 회색으로 · 잘린 이름 위에 전체 이름 풍선 =====
window.addEventListener('blur', () => document.body.classList.add('inactive'));
window.addEventListener('focus', () => document.body.classList.remove('inactive'));

listScroll.addEventListener('mouseover', (e) => {
  const el = e.target.closest?.('.nm, .pth, .c-name > b, .c-path, .c-body');
  // 목록 경로 칸은 그릴 때 전체 경로를 풍선으로 달아 둔다
  if (!el || el.classList.contains('c-path')) return;
  const box = el.classList.contains('pth') ? el : el;
  if (box.scrollWidth > box.clientWidth + 1) box.title = box.textContent;
  else box.removeAttribute('title');
});
