import * as api from './api.js';
import {
  appendParts,
  createFileIcon, applySysIcon,
  extFromName,
  getStatusBadge,
  formatSize,
  formatDate,
  kindLabelOf,
  familyOfExt,
  createSvgUse,
  showToast,
} from './util.js';

const LS_ENABLED_KEY = 'pf.previewEnabled'; // + '.card' / '.list' (보기별로 따로 기억)
const LS_FONT_KEY = 'pf.previewFont';
const NARROW_PX = 1000; // 창 폭이 이보다 좁으면 미리보기를 저절로 접는다
const FONT_MIN = 11;
const FONT_MAX = 22;
const FONT_DEF = 14;
const LS_WIDTH_KEY = 'pf.previewWidthPct';
const LS_PDF_MODE_KEY = 'pf.pdfView'; // 'page' (쪽 그림, 기본) | 'text'
const PDF_PAGE_STATUSES = new Set(['ok', 'pending_ocr', 'no_text']);
const DEFAULT_WIDTH_PCT = 40;
const MIN_WIDTH_PCT = 25;
const MAX_WIDTH_PCT = 60;

const UNREADABLE_EXTRA = {
  pending: '본문을 아직 읽지 않았습니다',
  pending_large: '본문을 아직 읽지 않았습니다',
  skipped: '크기가 커서 본문을 읽지 않았습니다',
  name_only: '미리보기를 지원하지 않는 파일입니다',
};

// 6-2차: 그때그때 만들어도 가벼운 것만 미리보기 (그림·zip 목록). 나머지는 안내만.
const IMAGE_VIEW = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' };
// 본문을 읽는 형식. 그 밖(「찾을 파일 형식」으로 더 찾는 것 포함)은 이름으로만 찾아 미리보기가 없다
// 속 목록을 보여 주는 압축 (zip은 직접, 나머지는 Windows 기본 압축 도구로 읽음)
const ARCHIVE_VIEW = new Set(['zip', '7z', 'rar', 'iso', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'lzh']);
const CONTENT_EXTS = new Set(['hwp', 'hwpx', 'pdf', 'docx', 'xlsx', 'xls', 'csv', 'pptx', 'txt', 'tif', 'tiff']);
const isNoPreview = (ext) => !!ext && !CONTENT_EXTS.has(ext);

function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

function loadEnabled(view) {
  try {
    let raw = localStorage.getItem(`${LS_ENABLED_KEY}.${view}`);
    if (raw === null && view === 'card') raw = localStorage.getItem(LS_ENABLED_KEY);
    return raw !== '0';
  } catch {
    return true;
  }
}

function saveEnabled(view, on) {
  try {
    localStorage.setItem(`${LS_ENABLED_KEY}.${view}`, on ? '1' : '0');
  } catch {
    // 저장 불가 환경 무시
  }
}

function loadFont() {
  try {
    const v = parseFloat(localStorage.getItem(LS_FONT_KEY));
    if (Number.isFinite(v)) return Math.min(FONT_MAX, Math.max(FONT_MIN, v));
  } catch {
    // 무시
  }
  return FONT_DEF;
}

function loadWidthPct() {
  try {
    const raw = parseFloat(localStorage.getItem(LS_WIDTH_KEY));
    if (Number.isFinite(raw)) {
      return Math.min(MAX_WIDTH_PCT, Math.max(MIN_WIDTH_PCT, raw));
    }
  } catch {
    // 무시
  }
  return DEFAULT_WIDTH_PCT;
}

function saveWidthPct(pct) {
  try {
    localStorage.setItem(LS_WIDTH_KEY, pct.toFixed(2));
  } catch {
    // 무시
  }
}

export function createPreviewController({ onOpenItem, onRevealItem }) {
  const mainBody = document.getElementById('main-body');
  const splitEl = document.getElementById('pv-split');
  const paneEl = document.getElementById('pv-pane');
  const iconEl = document.getElementById('pv-icon');
  const nameEl = document.getElementById('pv-name');
  const closeBtn = document.getElementById('btn-pv-close');
  const findBox = document.getElementById('pv-find');
  const findText = document.getElementById('pv-find-text');
  const prevBtn = document.getElementById('btn-pv-prev');
  const nextBtn = document.getElementById('btn-pv-next');
  const bodyEl = document.getElementById('pv-body');
  const ocrNoticeEl = document.getElementById('pv-ocr-notice');
  const pathBdi = document.querySelector('#pv-loc bdi');
  const locBtn = document.getElementById('pv-loc');
  const infoEl = document.getElementById('pv-info');
  let infoParts = [];
  const toggleBtn = document.getElementById('btn-preview-toggle');
  const modeBtn = document.getElementById('btn-pv-mode');

  let viewKind = 'card';
  let enabled = loadEnabled(viewKind);
  let narrow = window.innerWidth < NARROW_PX;
  let idle = false; // 첫 화면: 고른 문서 없이 칸만 열어 둔 상태
  let overlayOpen = false;
  let fontPx = loadFont();
  let widthPct = loadWidthPct();
  let currentItem = null;
  let currentQuery = '';
  let lastLoadedKey = null;
  let debounceTimer = null;
  let seq = 0;
  let hitMarks = [];
  let activeHitIdx = -1;
  let pdfMode = (() => {
    try {
      return localStorage.getItem(LS_PDF_MODE_KEY) === 'text' ? 'text' : 'page';
    } catch {
      return 'page';
    }
  })();
  let lastRes = null;
  let lastResItem = null;
  let pdfObserver = null;
  let pdfUrls = [];
  // 6-9차: 쪽 그림 확대(%)·쪽 번호 띄우기·보던 쪽에서 열기
  const LS_PDF_ZOOM_KEY = 'pf.pdfZoom';
  const PDF_ZOOMS = [100, 125, 150, 200, 250, 300];
  let pdfZoom = (() => {
    const v = Number(localStorage.getItem(LS_PDF_ZOOM_KEY));
    return PDF_ZOOMS.includes(v) ? v : 100;
  })();
  let pdfPageEls = [];
  let pdfRequeue = null; // 확대 뒤 흐린 쪽을 다시 그리기
  let pdfUserMoved = false; // 사용자가 직접 넘겨 본 경우에만 그 쪽에서 열기
  let pindTimer = null;
  let pindHoldUntil = 0; // 확대 비율을 보여 주는 동안은 쪽 번호로 덮지 않음
  const pindEl = document.createElement('div');
  pindEl.className = 'pv-pind';
  pindEl.hidden = true;
  paneEl?.appendChild(pindEl);

  function applyWidth() {
    paneEl.style.width = `${widthPct}%`;
  }

  // 넓은 창: 사용자가 켠 상태(enabled)를 따른다. 좁은 창: 단추로 겹쳐 띄운 동안만 보인다.
  function isShown() {
    return narrow ? overlayOpen : enabled;
  }

  function paintToggleBtn() {
    if (!toggleBtn) return;
    toggleBtn.classList.toggle('on', isShown());
    toggleBtn.title = narrow
      ? '미리보기 띄우기 (창이 좁아 접혀 있음)'
      : enabled
        ? '미리보기 끄기'
        : '미리보기 켜기';
  }

  function setPaneVisible(visible) {
    paneEl.classList.toggle('overlay', narrow);
    splitEl.hidden = !visible || narrow;
    paneEl.hidden = !visible;
  }

  function applyFont() {
    bodyEl.style.fontSize = `${fontPx}px`;
  }

  function setActiveHit(idx, { scroll = true } = {}) {
    if (hitMarks.length === 0) {
      activeHitIdx = -1;
      findBox.hidden = true;
      return;
    }
    const total = hitMarks.length;
    const nextIdx = ((idx % total) + total) % total;
    if (activeHitIdx >= 0 && activeHitIdx < total) {
      hitMarks[activeHitIdx].classList.remove('cur');
    }
    activeHitIdx = nextIdx;
    const mark = hitMarks[activeHitIdx];
    mark.classList.add('cur');
    findText.textContent = `문서 내 찾기 ${activeHitIdx + 1}/${total}`;
    findBox.hidden = false;

    if (scroll) {
      mark.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    }
  }

  function renderHeaderMeta(item, displayName, displayExt) {
    const ext = displayExt || item.ext || extFromName(displayName || item.name);
    const freshIcon = createFileIcon(item.kind, ext);
    iconEl.className = freshIcon.className;
    iconEl.replaceChildren(...freshIcon.childNodes);
    applySysIcon(iconEl, item.kind, (ext || '').toLowerCase(), item.path, 32);
    nameEl.textContent = displayName || item.name || '';
    // 6-8차: 이름 아래 간단한 정보 (종류 · 크기 · 고친 날짜 · 쪽/글자 수 등)
    infoParts = [kindLabelOf(item.kind, ext)];
    if (item.kind !== 'folder' && Number.isFinite(item.size)) infoParts.push(formatSize(item.size));
    if (item.mtime) infoParts.push(`수정 ${formatDate(item.mtime)}`);
    paintInfo();
  }

  function paintInfo() {
    if (infoEl) infoEl.textContent = infoParts.filter(Boolean).join(' · ');
  }

  function addInfo(text) {
    if (!text || infoParts.includes(text)) return;
    infoParts.push(text);
    paintInfo();
  }

  function setOcrNotice(ocr) {
    if (!ocrNoticeEl) return;
    if (!ocr) {
      ocrNoticeEl.hidden = true;
      ocrNoticeEl.textContent = '';
      return;
    }
    ocrNoticeEl.textContent = ocr.partial
      ? '스캔본을 글자 인식으로 읽었습니다. 틀린 글자가 있을 수 있습니다. (앞 30쪽)'
      : '스캔본을 글자 인식으로 읽었습니다. 틀린 글자가 있을 수 있습니다.';
    ocrNoticeEl.hidden = false;
  }

  let objUrl = null;
  function dropObjUrl() {
    if (objUrl) {
      URL.revokeObjectURL(objUrl);
      objUrl = null;
    }
    if (pdfObserver) {
      pdfObserver.disconnect();
      pdfObserver = null;
    }
    pdfPageEls = [];
    pdfRequeue = null;
    pdfUserMoved = false;
    pindEl.hidden = true;
    for (const u of pdfUrls) URL.revokeObjectURL(u);
    pdfUrls = [];
  }

  function paintModeBtn(show) {
    if (!modeBtn) return;
    modeBtn.hidden = !show;
    const lbl = modeBtn.querySelector('span');
    if (lbl) lbl.textContent = pdfMode === 'page' ? '글자로 보기' : '쪽 그림으로 보기';
    modeBtn.title = pdfMode === 'page' ? '뽑아낸 글자로 보기 (복사하기 좋음)' : '원래 쪽 모양 그대로 보기';
  }

  /** 미리보기 글의 찾은 곳이 있는 쪽 (1부터, 차례대로) */
  function hitPagesOf(res) {
    const pages = [];
    let page = 0;
    for (const b of res.blocks || []) {
      if (b.kind === 'sep') {
        const m = /^(\d+)쪽/.exec(b.label || '');
        page = m ? Number(m[1]) : 0;
      } else if (b.kind === 'text' && b.hit && b.hit.length > 0 && page > 0) {
        if (pages[pages.length - 1] !== page) pages.push(page);
      }
    }
    return pages;
  }

  /** PDF 쪽 그림 미리보기 (6-6차): 보이는 쪽만 그때그때 그림, 찾은 낱말 자리에 색 상자 */
  async function renderPdfPages(res, item) {
    const mySeq = seq;
    let info;
    try {
      info = await api.pdfInfo(item.id);
    } catch {
      info = null;
    }
    if (mySeq !== seq || !currentItem) return;
    if (!info || !info.pages || info.pages.length === 0) {
      renderTextBlocks(res, item);
      return;
    }
    addInfo(`${info.pages.length.toLocaleString('ko-KR')}쪽`);
    dropObjUrl();
    bodyEl.replaceChildren();
    bodyEl.scrollTop = 0;
    hitMarks = [];
    activeHitIdx = -1;
    findBox.hidden = true;
    setOcrNotice(res.ocr);

    const wrap = document.createElement('div');
    wrap.className = 'pv-pages';
    wrap.style.width = `${pdfZoom}%`;
    const pageEls = info.pages.map(([w, h], i) => {
      const pg = document.createElement('div');
      pg.className = 'pv-page';
      pg.style.aspectRatio = `${w} / ${h}`;
      pg.dataset.i = String(i);
      pg.dataset.state = '';
      const no = document.createElement('div');
      no.className = 'pv-pno';
      no.textContent = `${i + 1} / ${info.pages.length}`;
      const box = document.createElement('div');
      box.className = 'pv-pbox';
      box.append(pg, no);
      wrap.appendChild(box);
      return pg;
    });
    bodyEl.appendChild(wrap);
    pdfPageEls = pageEls;

    // 한 번에 한 쪽씩 (그리는 쪽은 Rust 스레드 하나)
    const queue = [];
    let busy = false;
    const near = new Set();
    const pump = async () => {
      if (busy) return;
      busy = true;
      while (queue.length > 0 && mySeq === seq) {
        const pg = queue.shift();
        if (!near.has(pg) || pg.dataset.state === 'done') {
          if (pg.dataset.state === 'queued') pg.dataset.state = '';
          continue;
        }
        const i = Number(pg.dataset.i);
        const dpr = window.devicePixelRatio || 1;
        const want = Math.ceil((pg.clientWidth * dpr) / 160) * 160;
        try {
          const buf = await api.pdfPageImage(item.id, i, Math.max(480, Math.min(2400, want)));
          if (mySeq !== seq) break;
          const url = URL.createObjectURL(new Blob([buf], { type: 'image/png' }));
          pdfUrls.push(url);
          const img = document.createElement('img');
          img.className = 'pv-pimg';
          img.draggable = false;
          img.alt = '';
          img.src = url;
          pg.querySelector('.pv-pimg')?.remove();
          pg.prepend(img);
          pg.dataset.state = 'done';
          pg.dataset.w = String(pg.clientWidth);
        } catch {
          if (mySeq !== seq) break;
          pg.dataset.state = 'done';
          const fail = document.createElement('div');
          fail.className = 'pv-pfail';
          fail.textContent = '이 쪽을 그리지 못했습니다';
          pg.prepend(fail);
        }
      }
      busy = false;
    };
    pdfObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            near.add(e.target);
            if (e.target.dataset.state === '') {
              e.target.dataset.state = 'queued';
              queue.push(e.target);
            }
          } else {
            near.delete(e.target);
          }
        }
        // 화면 위쪽 쪽부터
        queue.sort((a, b) => Number(a.dataset.i) - Number(b.dataset.i));
        pump();
      },
      { root: bodyEl, rootMargin: '400px 0px' },
    );
    for (const pg of pageEls) pdfObserver.observe(pg);
    pdfRequeue = () => {
      for (const pg of near) {
        if (pg.dataset.state === 'done' && pg.querySelector('.pv-pimg') && pg.clientWidth > Number(pg.dataset.w || 0) * 1.2) {
          pg.dataset.state = 'queued';
          queue.push(pg);
        }
      }
      queue.sort((a, b) => Number(a.dataset.i) - Number(b.dataset.i));
      pump();
    };

    // 찾은 낱말 자리
    const hitPages = currentQuery ? hitPagesOf(res) : [];
    if (hitPages.length === 0) return;
    let boxesByPage = new Map();
    try {
      const hits = await api.pdfHits(item.id, hitPages.slice(0, 40), currentQuery);
      if (mySeq !== seq) return;
      for (const h of hits || []) boxesByPage.set(h.page, h.boxes || []);
    } catch {
      if (mySeq !== seq) return;
      boxesByPage = new Map();
    }
    for (const p of hitPages) {
      const pg = pageEls[p - 1];
      if (!pg) continue;
      const boxes = boxesByPage.get(p) || [];
      if (boxes.length === 0) {
        // 자리를 모르는 쪽 (글자 인식 쪽 등): 쪽 전체를 찾은 곳으로
        const m = document.createElement('div');
        m.className = 'pv-hit whole';
        pg.appendChild(m);
        hitMarks.push(m);
        continue;
      }
      for (const [x, y, w, h] of boxes) {
        const m = document.createElement('div');
        m.className = 'pv-hit';
        m.style.left = `${(x * 100).toFixed(3)}%`;
        m.style.top = `${(y * 100).toFixed(3)}%`;
        m.style.width = `${(w * 100).toFixed(3)}%`;
        m.style.height = `${(h * 100).toFixed(3)}%`;
        pg.appendChild(m);
        hitMarks.push(m);
      }
    }
    if (hitMarks.length > 0) setActiveHit(0, { scroll: true });
  }

  function resetBody() {
    dropObjUrl();
    setOcrNotice(null);
    bodyEl.replaceChildren();
    bodyEl.scrollTop = 0;
    hitMarks = [];
    activeHitIdx = -1;
    findBox.hidden = true;
  }

  async function renderImagePreview(item, requestSeq) {
    const ext = (item.ext || extFromName(item.name)).toLowerCase();
    const buf = await api.readImage(item.id);
    if (requestSeq !== seq || !isShown() || !currentItem) return;
    resetBody();
    objUrl = URL.createObjectURL(new Blob([buf], { type: IMAGE_VIEW[ext] || 'image/*' }));
    const img = document.createElement('img');
    img.className = 'pv-img';
    img.alt = item.name;
    img.draggable = false;
    img.addEventListener('load', () => {
      if (img.naturalWidth && requestSeq === seq) addInfo(`${img.naturalWidth} × ${img.naturalHeight}`);
    });
    img.addEventListener('error', () => {
      if (requestSeq === seq) renderCenteredMessage('그림을 표시하지 못했습니다', item);
    });
    img.src = objUrl;
    bodyEl.append(img);
  }

  async function renderZipPreview(item, requestSeq) {
    const res = await api.zipList(item.id);
    if (requestSeq !== seq || !isShown() || !currentItem) return;
    resetBody();
    const wrap = document.createElement('div');
    wrap.className = 'pv-list pv-zip';
    const head = document.createElement('div');
    head.className = 'zh';
    const files = res.entries.filter((e) => !e.dir);
    head.textContent =
      res.total > res.entries.length
        ? `들어 있는 항목 ${res.total.toLocaleString('ko-KR')}개 (앞 ${res.entries.length.toLocaleString('ko-KR')}개만 보임)`
        : `들어 있는 파일 ${files.length.toLocaleString('ko-KR')}개`;
    wrap.appendChild(head);
    for (const e of files) {
      const r = listRow({ name: e.name, ext: extFromName(e.name), sizeText: fmtBytes(e.size) });
      r.dataset.i = String(e.index ?? '');
      r.dataset.n = e.name;
      wrap.appendChild(r);
    }
    wrap.addEventListener('click', (ev) => selectRow(wrap, ev.target.closest('.pr')));
    // 두 번 누르면: 팔공Finder가 다루는 형식은 그 파일만 풀어 열고, 그 밖은 압축 프로그램으로
    wrap.addEventListener('dblclick', async (ev) => {
      const r = ev.target.closest('.pr');
      if (!r || r.dataset.i === '') return;
      try {
        const how = await api.zipOpen(item.id, Number(r.dataset.i), r.dataset.n);
        if (how === 'fallback') showToast('바로 열지 못해 압축 프로그램으로 엽니다');
      } catch (err) {
        showToast(typeof err === 'string' ? err : '파일을 열 수 없습니다.');
      }
    });
    bodyEl.appendChild(wrap);
  }

  // ── 폴더·zip 안 목록 한 줄 ──
  function listRow({ name, ext, dir = false, path = null, sizeText = '', mtime = null }) {
    const r = document.createElement('div');
    r.className = 'pr';
    const tag = document.createElement('i');
    const lower = (ext || '').toLowerCase();
    const fam = familyOfExt(lower);
    tag.className = `ltag ${dir ? 'dir' : fam === 'etc' ? 'txt' : fam}`;
    tag.textContent = dir ? '' : (lower || 'file').toUpperCase().slice(0, 4);
    if (path) applySysIcon(tag, dir ? 'folder' : 'file', lower, path, 16);
    const nb = document.createElement('b');
    nb.textContent = name;
    const sz = document.createElement('span');
    sz.className = 's';
    sz.textContent = sizeText;
    const dt = document.createElement('span');
    dt.className = 'd';
    dt.textContent = mtime ? formatDate(mtime) : '';
    r.append(tag, nb, sz, dt);
    return r;
  }

  function selectRow(wrap, r) {
    if (!r || r.classList.contains('up')) return;
    wrap.querySelector('.pr.sel')?.classList.remove('sel');
    r.classList.add('sel');
  }

  // ── 폴더 미리보기: 안에 든 항목. 하위 폴더는 두 번 눌러 들어가고, 「상위 폴더로」로 나온다
  //    (처음 고른 폴더보다 위로는 가지 않음) ──
  let folderNav = null; // { item, base, cur }

  function parentOf(p) {
    const s = p.replace(/[\\/]+$/, '');
    const i = s.lastIndexOf('\\');
    if (i < 0) return p;
    const up = s.slice(0, i);
    return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
  }

  function baseName(p) {
    const s = p.replace(/[\\/]+$/, '');
    return s.slice(s.lastIndexOf('\\') + 1) || s;
  }

  function goFolder(path) {
    if (!folderNav) return;
    loadFolder(path, ++seq);
  }

  async function loadFolder(path, requestSeq) {
    bodyEl.classList.add('loading');
    let res;
    try {
      res = await api.folderList(path);
    } catch (err) {
      if (requestSeq !== seq) return;
      bodyEl.classList.remove('loading');
      renderCenteredMessage(typeof err === 'string' ? err : '폴더를 읽지 못했습니다', folderNav?.item);
      return;
    }
    if (requestSeq !== seq || !isShown() || !currentItem || !folderNav) return;
    bodyEl.classList.remove('loading');
    if (folderNav.base === null) folderNav.base = res.path;
    folderNav.cur = res.path;
    const atBase = folderNav.cur === folderNav.base;
    if (atBase) renderHeaderMeta(folderNav.item, folderNav.item.name, '');
    else renderHeaderMeta({ kind: 'folder', path: res.path, name: baseName(res.path) }, baseName(res.path), '');
    pathBdi.textContent = res.path;

    resetBody();
    const wrap = document.createElement('div');
    wrap.className = 'pv-list pv-folder';
    const head = document.createElement('div');
    head.className = 'zh';
    const n = res.total.toLocaleString('ko-KR');
    head.textContent =
      res.total === 0
        ? '빈 폴더입니다'
        : res.total > res.entries.length
          ? `항목 ${n}개 (앞 ${res.entries.length.toLocaleString('ko-KR')}개만 보임)`
          : `항목 ${n}개`;
    wrap.appendChild(head);
    if (!atBase) {
      const up = document.createElement('div');
      up.className = 'pr up';
      up.title = '상위 폴더로';
      const ic = document.createElement('i');
      ic.className = 'pr-up';
      ic.appendChild(createSvgUse('up'));
      const b = document.createElement('b');
      b.textContent = '상위 폴더로';
      up.append(ic, b);
      wrap.appendChild(up);
    }
    res.entries.forEach((e, i) => {
      const r = listRow({
        name: e.name,
        ext: e.ext,
        dir: e.dir,
        path: e.path,
        sizeText: e.dir ? '' : formatSize(e.size),
        mtime: e.mtime,
      });
      r.dataset.i = String(i);
      wrap.appendChild(r);
    });
    wrap.addEventListener('click', (ev) => {
      const r = ev.target.closest('.pr');
      if (r?.classList.contains('up')) {
        goFolder(parentOf(folderNav.cur));
        return;
      }
      selectRow(wrap, r);
    });
    wrap.addEventListener('dblclick', (ev) => {
      const r = ev.target.closest('.pr');
      if (!r || r.classList.contains('up')) return;
      const e = res.entries[Number(r.dataset.i)];
      if (!e) return;
      if (e.dir) goFolder(e.path);
      else if (onOpenItem) {
        onOpenItem({ kind: 'file', id: null, path: e.path, name: e.name, ext: e.ext, size: e.size, mtime: e.mtime });
      }
    });
    bodyEl.appendChild(wrap);
  }

  function renderCenteredMessage(message, item) {
    dropObjUrl();
    if (!lastRes || lastResItem !== item) paintModeBtn(false);
    setOcrNotice(null);
    bodyEl.replaceChildren();
    hitMarks = [];
    activeHitIdx = -1;
    findBox.hidden = true;

    const wrap = document.createElement('div');
    wrap.className = 'pv-center';

    const msg = document.createElement('div');
    msg.textContent = message;
    wrap.appendChild(msg);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.className = 'btn pri';
    const svg = document.querySelector('#btn-pv-close svg').cloneNode(true);
    svg.querySelector('use')?.setAttribute('href', '#open');
    btn.appendChild(svg);
    const lbl = document.createElement('span');
    lbl.textContent = '열기';
    btn.appendChild(lbl);
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      if (item && onOpenItem) onOpenItem(item);
    });
    wrap.appendChild(btn);

    bodyEl.appendChild(wrap);
  }

  function renderPreviewResponse(res, item) {
    renderHeaderMeta(item, res.name, res.ext);
    pathBdi.textContent = res.path || item.path || '';
    if (res.chars > 0) addInfo(`${Number(res.chars).toLocaleString('ko-KR')}자`);

    const isPdf = (res.ext || '').toLowerCase() === 'pdf';
    lastRes = res;
    lastResItem = item;
    paintModeBtn(isPdf && PDF_PAGE_STATUSES.has(res.status));
    if (isPdf && pdfMode === 'page' && PDF_PAGE_STATUSES.has(res.status)) {
      renderPdfPages(res, item);
      return;
    }

    // 6-8차: 글자가 하나도 없는 문서(빈 파일 등)는 회색으로 「(내용이 없는 문서)」
    if (res.status === 'no_text' && !isPdf) {
      renderEmptyDoc();
      return;
    }

    if (res.status !== 'ok') {
      const msg =
        getStatusBadge(res.status) ||
        UNREADABLE_EXTRA[res.status] ||
        '미리볼 수 없는 파일입니다';
      renderCenteredMessage(msg, item);
      return;
    }

    renderTextBlocks(res, item);
  }

  function renderEmptyDoc() {
    dropObjUrl();
    setOcrNotice(null);
    bodyEl.replaceChildren();
    hitMarks = [];
    activeHitIdx = -1;
    findBox.hidden = true;
    const wrap = document.createElement('div');
    wrap.className = 'pv-center pv-empty';
    wrap.textContent = '(내용이 없는 문서)';
    bodyEl.appendChild(wrap);
  }

  function renderTextBlocks(res, item) {
    const blocks = res.blocks || [];
    if (blocks.length === 0) {
      renderEmptyDoc();
      return;
    }
    dropObjUrl();
    setOcrNotice(res.ocr);
    bodyEl.replaceChildren();
    bodyEl.scrollTop = 0;
    hitMarks = [];
    activeHitIdx = -1;

    const collectMark = (parent, parts) => {
      if (!parts || parts.length === 0) return;
      for (const [seg, isMark] of parts) {
        if (!seg) continue;
        if (isMark) {
          const mark = document.createElement('mark');
          mark.textContent = seg;
          parent.appendChild(mark);
          hitMarks.push(mark);
        } else {
          parent.appendChild(document.createTextNode(seg));
        }
      }
    };

    for (const block of blocks) {
      if (block.kind === 'sep') {
        const pg = document.createElement('div');
        pg.className = 'pg';
        pg.textContent = `— ${block.label} —`;
        bodyEl.appendChild(pg);
      } else if (block.kind === 'text') {
        const div = document.createElement('div');
        div.className = 'pv-text';
        collectMark(div, block.parts);
        bodyEl.appendChild(div);
      } else if (block.kind === 'grid') {
        // 한글·HWPX 표 (6-6차): 원래 행·칸·병합대로
        const wrap = document.createElement('div');
        wrap.className = 'pv-grid-wrap';
        const table = document.createElement('table');
        table.className = 'pv-grid';
        for (const row of block.rows || []) {
          const tr = document.createElement('tr');
          for (const cell of row) {
            const td = document.createElement('td');
            if (cell.cs > 1) td.colSpan = cell.cs;
            if (cell.rs > 1) td.rowSpan = cell.rs;
            collectMark(td, cell.parts);
            tr.appendChild(td);
          }
          table.appendChild(tr);
        }
        wrap.appendChild(table);
        bodyEl.appendChild(wrap);
      } else if (block.kind === 'table') {
        const wrap = document.createElement('div');
        wrap.className = 'pv-table-wrap';
        const table = document.createElement('table');
        table.className = 'mini';

        if (block.header && block.header.length > 0) {
          const tr = document.createElement('tr');
          const rowTh = document.createElement('th');
          rowTh.className = 'rownum';
          tr.appendChild(rowTh);
          for (const h of block.header) {
            const th = document.createElement('th');
            th.textContent = h;
            tr.appendChild(th);
          }
          table.appendChild(tr);
        }

        for (const r of block.rows || []) {
          const tr = document.createElement('tr');
          const numTd = document.createElement('td');
          numTd.className = 'rownum';
          numTd.textContent = String(r.row);
          tr.appendChild(numTd);
          for (const cellParts of r.cells || []) {
            const td = document.createElement('td');
            collectMark(td, cellParts);
            tr.appendChild(td);
          }
          table.appendChild(tr);
        }

        wrap.appendChild(table);
        bodyEl.appendChild(wrap);
      }
    }

    if (res.truncated) {
      const trunc = document.createElement('div');
      trunc.className = 'pv-trunc';
      trunc.textContent = '앞부분 20만 자만 보여 줍니다';
      bodyEl.appendChild(trunc);
    }

    if (hitMarks.length > 0) {
      setActiveHit(0, { scroll: true });
    } else {
      findBox.hidden = true;
    }
  }

  function renderFolderPreview(item) {
    lastRes = null;
    paintModeBtn(false);
    renderHeaderMeta(item, item.name, '');
    pathBdi.textContent = item.path || '';
    folderNav = { item, base: null, cur: null };
    loadFolder(item.path, seq);
  }

  async function fetchPreview(item, q, requestSeq) {
    const fetchStart = performance.now();
    bodyEl.classList.add('loading');
    if (item.archiveId != null) {
      lastRes = null;
      paintModeBtn(false);
      lastLoadedKey = `${item.kind}:${item.id}:${q}`;
      const archExt = extFromName(item.archiveName || item.path || '');
      renderHeaderMeta(item, item.name, extFromName(item.name));
      pathBdi.textContent = `${item.archiveName || ''} 속 (${item.path || ''})`;
      try {
        if (ARCHIVE_VIEW.has(archExt)) {
          await renderZipPreview({ ...item, id: item.archiveId, name: item.archiveName || item.name }, requestSeq);
        } else {
          renderCenteredMessage('미리보기를 지원하지 않는 파일입니다', item);
        }
      } catch (err) {
        if (requestSeq === seq) {
          renderCenteredMessage(typeof err === 'string' ? err : '미리보기를 만들지 못했습니다', item);
        }
      }
      if (requestSeq === seq) bodyEl.classList.remove('loading');
      return;
    }
    const ext = (item.ext || extFromName(item.name)).toLowerCase();
    if (IMAGE_VIEW[ext] || ARCHIVE_VIEW.has(ext) || isNoPreview(ext)) {
      lastRes = null;
      paintModeBtn(false);
      lastLoadedKey = `${item.kind}:${item.id}:${q}`;
      renderHeaderMeta(item, item.name, ext);
      pathBdi.textContent = item.path || '';
        try {
        if (IMAGE_VIEW[ext]) await renderImagePreview(item, requestSeq);
        else if (ARCHIVE_VIEW.has(ext)) await renderZipPreview(item, requestSeq);
        else renderCenteredMessage('미리보기를 지원하지 않는 파일입니다', item);
      } catch (err) {
        if (requestSeq === seq) {
          renderCenteredMessage(typeof err === 'string' ? err : '미리보기를 만들지 못했습니다', item);
        }
      }
      if (requestSeq === seq) bodyEl.classList.remove('loading');
      return;
    }
    try {
      const res = await api.getPreview(item.id, q);
      if (requestSeq !== seq || !isShown() || !currentItem) return;
      bodyEl.classList.remove('loading');
      lastLoadedKey = `${item.kind}:${item.id}:${q}`;
      renderPreviewResponse(res, item);
      window.__pfOnPreviewDone?.({
        mode: 'text',
        item,
        res,
        elapsedMs: Number((performance.now() - fetchStart).toFixed(1)),
      });
    } catch (err) {
      if (requestSeq !== seq || !isShown() || !currentItem) return;
      bodyEl.classList.remove('loading');
      renderHeaderMeta(item, item.name, item.ext);
      pathBdi.textContent = item.path || '';
        renderCenteredMessage(
        typeof err === 'string' ? err : '미리보기를 불러오지 못했습니다',
        item,
      );
    }
  }

  function showForItem(item, q, { immediate = false } = {}) {
    idle = false;
    paneEl.classList.remove('idle');
    currentItem = item || null;
    currentQuery = q || '';

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    if (!isShown() || !item) {
      seq++;
      bodyEl.classList.remove('loading');
      setPaneVisible(false);
      return;
    }

    setPaneVisible(true);

    if (item.kind === 'folder') {
      // 같은 폴더를 다시 부르면(목록 새로 고침 등) 들어가 있던 하위 폴더를 그대로 둔다
      const fkey = `folder:${item.id}:${currentQuery}`;
      if (fkey === lastLoadedKey && folderNav?.item?.path === item.path) return;
      seq++;
      lastLoadedKey = fkey;
      renderFolderPreview(item);
      return;
    }

    const key = `${item.kind}:${item.id}:${currentQuery}`;
    if (key === lastLoadedKey && !bodyEl.classList.contains('loading')) {
      return;
    }

    const requestSeq = ++seq;
    bodyEl.classList.add('loading');
    if (immediate) {
      fetchPreview(item, currentQuery, requestSeq);
    } else {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        fetchPreview(item, currentQuery, requestSeq);
      }, 80);
    }
  }

  function hide() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    seq++;
    currentItem = null;
    lastLoadedKey = null;
    idle = false;
    paneEl.classList.remove('idle');
    setOcrNotice(null);
    bodyEl.classList.remove('loading');
    setPaneVisible(false);
  }

  /** 첫 화면처럼 고른 문서가 없을 때: 칸은 열어 두고 가운데에 연한 회색 로고·이름 (좁은 창에선 안 띄움) */
  function showIdle() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    seq++;
    currentItem = null;
    lastLoadedKey = null;
    idle = true;
    bodyEl.classList.remove('loading');
    if (!enabled || narrow) {
      setPaneVisible(false);
      return;
    }
    resetBody();
    const wrap = document.createElement('div');
    wrap.className = 'pv-idle';
    const img = document.createElement('img');
    img.src = 'assets/logo.png';
    img.alt = '';
    img.draggable = false;
    const name = document.createElement('span');
    const em = document.createElement('em');
    em.textContent = 'Finder';
    name.append('팔공', em);
    wrap.append(img, name);
    bodyEl.append(wrap);
    paneEl.classList.add('idle');
    setPaneVisible(true);
  }

  function refreshVisibility() {
    paintToggleBtn();
    if (!isShown()) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      seq++;
      bodyEl.classList.remove('loading');
      setPaneVisible(false);
    } else if (currentItem) {
      lastLoadedKey = null;
      showForItem(currentItem, currentQuery, { immediate: true });
    } else if (idle) {
      showIdle();
    }
  }

  function setEnabled(on) {
    enabled = !!on;
    saveEnabled(viewKind, enabled);
    refreshVisibility();
  }

  function setOverlay(open) {
    overlayOpen = !!open;
    refreshVisibility();
  }

  /** 겹쳐 뜬 미리보기가 있으면 닫고 참 (Esc·바깥 클릭) */
  function closeOverlay() {
    if (!narrow || !overlayOpen) return false;
    setOverlay(false);
    return true;
  }

  /** 카드·목록 보기마다 켬/끔을 따로 기억 */
  function setView(kind) {
    if (kind === viewKind) return;
    viewKind = kind;
    enabled = loadEnabled(viewKind);
    refreshVisibility();
  }

  function onResize() {
    const next = window.innerWidth < NARROW_PX;
    if (next === narrow) return;
    narrow = next;
    overlayOpen = false;
    refreshVisibility();
  }

  /** 화면 가운데에 걸친 쪽 (1부터) */
  function pageAtCenter() {
    if (pdfPageEls.length === 0) return null;
    const r = bodyEl.getBoundingClientRect();
    const mid = r.top + r.height / 2;
    let best = 1;
    for (const pg of pdfPageEls) {
      const b = pg.getBoundingClientRect();
      if (b.top <= mid) best = Number(pg.dataset.i) + 1;
      else break;
    }
    return best;
  }

  function showPageIndicator() {
    const p = pageAtCenter();
    if (!p) return;
    pindEl.textContent = `${p} / ${pdfPageEls.length}쪽`;
    pindEl.hidden = false;
    if (pindTimer) clearTimeout(pindTimer);
    pindTimer = setTimeout(() => {
      pindEl.hidden = true;
    }, 1200);
  }

  /** 쪽 그림 확대·축소 (Ctrl+휠) — 가운데 보던 자리를 지킴 */
  function zoomPages(dir) {
    const wrap = bodyEl.querySelector('.pv-pages');
    if (!wrap) return false;
    const i = PDF_ZOOMS.indexOf(pdfZoom);
    const next = PDF_ZOOMS[Math.min(PDF_ZOOMS.length - 1, Math.max(0, i + dir))];
    if (next === pdfZoom) return true;
    const fy = (bodyEl.scrollTop + bodyEl.clientHeight / 2) / Math.max(1, bodyEl.scrollHeight);
    const fx = (bodyEl.scrollLeft + bodyEl.clientWidth / 2) / Math.max(1, bodyEl.scrollWidth);
    pdfZoom = next;
    wrap.style.width = `${pdfZoom}%`;
    bodyEl.scrollTop = fy * bodyEl.scrollHeight - bodyEl.clientHeight / 2;
    bodyEl.scrollLeft = fx * bodyEl.scrollWidth - bodyEl.clientWidth / 2;
    try {
      localStorage.setItem(LS_PDF_ZOOM_KEY, String(pdfZoom));
    } catch {
      // 무시
    }
    pindHoldUntil = performance.now() + 900;
    pindEl.textContent = `${pdfZoom}%`;
    pindEl.hidden = false;
    if (pindTimer) clearTimeout(pindTimer);
    pindTimer = setTimeout(() => {
      pindEl.hidden = true;
    }, 1200);
    clearTimeout(zoomPages.t);
    zoomPages.t = setTimeout(() => pdfRequeue?.(), 250);
    return true;
  }

  /** Ctrl+휠: 미리보기 글자 크기 (쪽 그림이면 확대) */
  function zoomFont(dir) {
    if (zoomPages(dir)) return;
    const next = Math.min(FONT_MAX, Math.max(FONT_MIN, fontPx + dir));
    if (next === fontPx) return;
    fontPx = next;
    applyFont();
    try {
      localStorage.setItem(LS_FONT_KEY, String(fontPx));
    } catch {
      // 무시
    }
  }

  // 버튼·경계선 이벤트 연결 (모든 버튼은 포커스를 가져가지 않음)
  for (const ev of ['wheel', 'pointerdown', 'keydown']) {
    bodyEl.addEventListener(ev, () => {
      if (pdfPageEls.length > 0) pdfUserMoved = true;
    }, { passive: true });
  }
  bodyEl.addEventListener('scroll', () => {
    if (pdfPageEls.length > 0 && pdfUserMoved && performance.now() > pindHoldUntil) showPageIndicator();
  }, { passive: true });
  // 쪽 그림을 두 번 누르면 그 쪽에서 열기
  bodyEl.addEventListener('dblclick', (e) => {
    const pg = e.target.closest?.('.pv-page');
    if (!pg || !currentItem || !onOpenItem) return;
    onOpenItem(currentItem, Number(pg.dataset.i) + 1);
  });
  locBtn?.addEventListener('mousedown', (e) => e.preventDefault());
  locBtn?.addEventListener('click', () => {
    if (!currentItem || !onRevealItem) return;
    // 폴더 미리보기에서 하위 폴더로 들어가 있으면 그 폴더를
    if (currentItem.kind === 'folder' && folderNav?.item === currentItem && folderNav.cur && folderNav.cur !== folderNav.base) {
      onRevealItem({ kind: 'folder', id: null, path: folderNav.cur, name: baseName(folderNav.cur) });
      return;
    }
    onRevealItem(currentItem);
  });

  modeBtn?.addEventListener('click', () => {
    pdfMode = pdfMode === 'page' ? 'text' : 'page';
    try {
      localStorage.setItem(LS_PDF_MODE_KEY, pdfMode);
    } catch {
      // 무시
    }
    if (lastRes && lastResItem && lastResItem === currentItem) {
      seq++;
      renderPreviewResponse(lastRes, lastResItem);
    }
  });

  for (const btn of [closeBtn, prevBtn, nextBtn, toggleBtn, modeBtn]) {
    btn?.addEventListener('mousedown', (e) => e.preventDefault());
  }

  closeBtn?.addEventListener('click', () => (narrow ? setOverlay(false) : setEnabled(false)));
  toggleBtn?.addEventListener('click', () => (narrow ? setOverlay(!overlayOpen) : setEnabled(!enabled)));
  window.addEventListener('resize', onResize);
  prevBtn?.addEventListener('click', () => {
    if (hitMarks.length > 0) setActiveHit(activeHitIdx - 1);
  });
  nextBtn?.addEventListener('click', () => {
    if (hitMarks.length > 0) setActiveHit(activeHitIdx + 1);
  });

  // 경계선 끌기 폭 조절 (25~60%)
  let draggingSplit = false;
  splitEl?.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    draggingSplit = true;
    splitEl.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!draggingSplit || !mainBody) return;
    const rect = mainBody.getBoundingClientRect();
    if (rect.width <= 0) return;
    const rawPct = ((rect.right - e.clientX) / rect.width) * 100;
    widthPct = Math.min(MAX_WIDTH_PCT, Math.max(MIN_WIDTH_PCT, rawPct));
    applyWidth();
  });
  window.addEventListener('mouseup', () => {
    if (!draggingSplit) return;
    draggingSplit = false;
    splitEl.classList.remove('dragging');
    saveWidthPct(widthPct);
  });

  applyWidth();
  applyFont();
  paintToggleBtn();

  return {
    showForItem,
    hide,
    showIdle,
    isEnabled: () => enabled,
    setEnabled,
    setView,
    closeOverlay,
    zoomFont,
    /** 사용자가 이 PDF를 넘겨 보던 쪽 (아니면 null) */
    viewedPdfPage: (id) => (pdfUserMoved && currentItem && currentItem.id === id ? pageAtCenter() : null),
    isOverlayOpen: () => narrow && overlayOpen,
    setCurrentTarget: (item, q) => {
      currentItem = item || null;
      currentQuery = q || '';
    },
  };
}
