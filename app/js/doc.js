// 문서 탭: 편집 모델(저장할 때 반영), 실행 취소, 도구줄, 패널 구성.
import { Engine } from './engine/client.js';
import {
  h, icon, clear, clamp, uid, Emitter, showMenu, alertBox, errorBox, confirmBox, openDialog, passwordPrompt, toast, toastError, splitButton, segmented, button,
  closeMenu, closePopover, arrowNav, dialogOpen,
  baseName, dirName, stripExt, fmtBytes, pdfDate, dragTrack, isImagePath, isHwpPath, FILE_TOO_LARGE_MESSAGE
} from './ui.js';
import { dispSize, pageBox, pageKey, pnumFor, markHit, hexToRgb, rectFromDisp, rectToDisp } from './engine/shared.js';
import { findText, rangeRects } from './engine/textfind.js';
import { Viewer, indexInfo, HL_COLOR, NOTE_COLOR } from './viewer.js';
import { textMetrics } from './annot.js';
import { PageGrid } from './pagegrid.js';
import { ToolPanel } from './tools.js';
import { FindBar } from './find.js';
import { OptBar, SHAPES } from './optbar.js';
import { textEditFonts } from './textedit.js';
import { imageStamp, INSERT_FILTERS } from './imageins.js';
import { telemetry, bucketCount, bucketRatio } from './telemetry.js';
import { scanOcrChoice } from './engine/scan-clean.js';

const imageMime = path => /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.png$/i.test(path) ? 'image/png' : '';
import * as saver from './save.js';

const EMPTY = Object.freeze([]);
const THUMB_PX = 300;
// 스캔 문서를 열면 저절로: 방향 확인은 이 쪽수까지, 글자 인식은 30쪽까지
const AUTO_ORIENT_MAX = 100, AUTO_OCR_MAX = 30;
const sourceKey = p => p.src + ':' + p.idx;
const MARK_HISTORY = {
  hl: '형광펜 칠하기', ul: '밑줄 긋기', st: '취소선 긋기', note: '메모 추가',
  mask: '마스킹', shape: '도형 그리기', text: '글 상자 추가', textedit: '글자 수정', stamp: '도장 찍기'
};
const EDIT_FEATURES = new Map([
  ...Object.entries(MARK_HISTORY).map(([id, label]) => [label, id === 'text' ? 'textbox' : id]),
  ['이미지 삽입', 'imageins'],
  ['펜 그리기', 'pen'], ['메모 수정', 'note'], ['도장 수정', 'stamp'], ['주석 삭제', 'eraser'],
  ['워터마크 추가', 'watermark'], ['워터마크 삭제', 'watermark'], ['페이지 자르기', 'crop'], ['페이지 자르기 해제', 'crop'],
  ['페이지 번호·머리글 적용', 'pnum'], ['페이지 번호·머리글 삭제', 'pnum'],
  ...['페이지 회전', '페이지 삭제', '페이지 삽입', '페이지 복제', '페이지 이동'].map(label => [label, 'organize'])
]);

// 작업 내역: 작업 이름 → 아이콘
const HISTORY_ICONS = [
  ['형광펜', 'highlight'], ['밑줄', 'underline'], ['취소선', 'strike'], ['메모', 'note'], ['개인정보', 'mask'], ['마스킹', 'mask'],
  ['도형', 'shapes'], ['펜', 'pen'], ['글 상자', 'textbox'], ['글자', 'textedit'], ['텍스트', 'textedit'], ['도장', 'stamp'], ['서명', 'stamp'],
  ['워터마크', 'drop'], ['번호', 'pageNumber'], ['자르기', 'crop'], ['회전', 'rotateCw'], ['삽입', 'docAdd'], ['붙여넣기', 'paste'],
  ['복제', 'docCopy'], ['이동', 'reorder'], ['순서', 'reorder'], ['삭제', 'delete'], ['지우기', 'eraser'], ['페이지', 'doc']
];
function historyIcon(label) {
  return HISTORY_ICONS.find(([word]) => label.includes(word))?.[1] || 'history';
}

// 「방금」「10초 전」「3분 전」「2시간 전」「어제」「11월 3일」
function historyAgo(time, now = Date.now()) {
  if (!time) return '';
  const s = (now - time) / 1000;
  if (s < 10) return '방금';
  if (s < 60) return `${Math.floor(s / 10) * 10}초 전`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분 전`;
  const d = new Date(time), today = new Date(now);
  if (d.toDateString() === today.toDateString()) return `${Math.floor(m / 60)}시간 전`;
  if (d.toDateString() === new Date(now - 86400000).toDateString()) return '어제';
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}

// 밑줄·취소선은 글자색을 따른다: 고른 글자를 색이 같은 구간으로 나눠 [색, 사각형들] 목록을 만든다.
// 빈칸은 앞 글자의 색으로 본다. 색을 모르는 글자(화면에서 인식한 글자)는 검정이다.
function rectsByTextColor(info, lo, hi) {
  const groups = new Map();
  let start = lo, cur = null;
  const flush = end => {
    const rects = rangeRects(info, start, end);
    if (rects.length) groups.set(cur, [...(groups.get(cur) || []), ...rects]);
  };
  for (let i = lo; i < hi; i++) {
    if (!info.chars[i].trim()) continue;
    const color = info.colors[i] ?? 0;
    if (cur !== null && color !== cur) { flush(i); start = i; }
    cur = color;
  }
  if (cur !== null) flush(hi);
  return [...groups].map(([c, rects]) => [[c >>> 16 & 255, c >>> 8 & 255, c & 255].map(v => v / 255), rects]);
}

function mergeOcr(info, data) {
  let chars = info.chars;
  const rects = Array.from(info.rects), lines = Array.from(info.lines), lineOf = Array.from(info.lineOf);
  const add = (text, rect, line) => {
    chars += text;
    for (let i = 0; i < text.length; i++) { rects.push(...rect); lineOf.push(line); }
  };
  for (const words of data.lines) {
    const line = lines.length / 4;
    if (chars) add('\n', [0, 0, 0, 0], line - 1);
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    let prev = null;
    for (const { text, rect } of words) {
      const [x0, y0, x1, y1] = rect;
      if (prev) add(' ', rectFromDisp(data.page, [prev[2], y0, Math.max(x0, prev[2]), y1]), line);
      const letters = Array.from(text), width = (x1 - x0) / letters.length;
      letters.forEach((ch, i) => {
        const x = x0 + width * i;
        add(ch, rectFromDisp(data.page, [x, y0, x + width, y1]), line);
      });
      const r = rectFromDisp(data.page, rect);
      bounds[0] = Math.min(bounds[0], r[0]); bounds[1] = Math.min(bounds[1], r[1]);
      bounds[2] = Math.max(bounds[2], r[2]); bounds[3] = Math.max(bounds[3], r[3]);
      prev = rect;
    }
    lines.push(...bounds);
  }
  const merged = indexInfo({ ...info, chars, rects: new Float32Array(rects), lines: new Float32Array(lines),
    lineOf: new Int32Array(lineOf), maskOcrFrame: { ...data.page, angle: data.angle } });
  if (data.page.rot) {
    const display = a => new Float32Array(a.flatMap((x, i) => i % 4 ? [] : rectToDisp(data.page, a.slice(i, i + 4))));
    merged.ocrLayout = { ...merged, rects: display(rects), lines: display(lines), page: data.page };
  }
  return merged;
}

export const ANN_TOOLS = ['pen', 'hl', 'mask', 'eraser', 'shape', 'textedit', 'note'];
const TOOL_HINTS = {
  pen: '끌어서 그립니다 · Esc로 끝내기',
  shape: '끌어서 도형을 그립니다 · Shift로 정사각형·45° · Esc로 끝내기',
  hl: '글자 위에서는 글줄을 따라, 빈 곳에서는 끄는 대로 칠합니다 · Esc로 끝내기',
  mask: '마스킹펜 · 가릴 글자나 영역을 끄세요 · Esc로 끝내기',
  note: '메모를 붙일 자리를 누르세요 · Esc로 끝내기',
  eraser: {
    stroke: '지울 획 위를 끌거나 누르세요 · Esc로 끝내기',
    part: '끌어서 닿은 부분만 지웁니다 · Esc로 끝내기'
  }
};

export async function fetchFile(path) {
  if (!window.native.fileUrl) {
    const stat = await window.native.stat(path);
    if (fileTooLarge(stat?.size)) throw fileTooLargeError();
  }
  const url = window.native.fileUrl ? window.native.fileUrl(path) : 'app://onpdf/@local/' + encodeURIComponent(path);
  const resp = await fetch(url);
  if (resp.status === 413 || fileTooLarge(Number(resp.headers.get('content-length')))) throw fileTooLargeError();
  if (!resp.ok) throw Object.assign(new Error('파일을 읽을 수 없습니다: ' + baseName(path)), { code: 'READ' });
  return new Uint8Array(await resp.arrayBuffer());
}

export const fileTooLarge = size => size > 1024 ** 3;
const fileTooLargeError = () => Object.assign(new Error(FILE_TOO_LARGE_MESSAGE), { code: 'FILE_TOO_LARGE' });

async function readSourceFile(path) {
  const before = await window.native.stat(path);
  const bytes = await fetchFile(path);
  const after = await window.native.stat(path);
  const stamp = before.isFile && after.isFile && before.size === bytes.length &&
    before.size === after.size && before.mtime === after.mtime ? { size: before.size, mtime: before.mtime } : null;
  return { bytes, stamp };
}

class ThumbCache {
  constructor(tab) {
    this.tab = tab;
    this.map = new Map();
    this.jobs = new Map();
  }
  key(p, zoom = 1) { return pageKey(p) + (zoom > 1 ? '@' + zoom : ''); }
  peek(p, zoom) { return this.map.get(this.key(p, zoom)) || null; }
  get(p, prio = 6, zoom = 1) {
    const key = this.key(p, zoom);
    const b = this.map.get(key);
    if (b) return b;
    if (!this.jobs.has(key)) {
      const [dw, dh] = dispSize(p);
      const scale = Math.min(THUMB_PX / dw, THUMB_PX * 1.6 / dh) * zoom;
      const t = this.tab;
      const job = t.engine.render({ src: p.src, idx: p.idx, rot: p.rot || 0, box: pageBox(p), scale }, prio);
      this.jobs.set(key, job);
      t.busyChanged();
      job.promise.then(r => {
        if (this.jobs.get(key) !== job) { r.bitmap.close(); return; }
        this.jobs.delete(key);
        this.map.set(key, r.bitmap);
        while (this.map.size > 360) {
          const k = this.map.keys().next().value;
          const old = this.map.get(k);
          this.map.delete(k);
          try { old.close(); } catch (e) { /* 무시 */ }
        }
        t.emit('thumb', key);
        t.busyChanged();
      }, () => { if (this.jobs.get(key) === job) this.jobs.delete(key); t.busyChanged(); });
    }
    return null;
  }
  cancel(key) {
    const j = this.jobs.get(key);
    if (j) j.cancel();
  }
  clear() {
    for (const j of this.jobs.values()) j.cancel();
    this.jobs.clear();
    for (const b of this.map.values()) { try { b.close(); } catch (e) { /* 무시 */ } }
    this.map.clear();
  }
}

export class DocTab extends Emitter {
  constructor(app, path) {
    super();
    this.app = app;
    this.kind = 'doc';
    this.id = crypto.randomUUID();
    this.path = path;
    this.name = baseName(path);
    this.sources = new Map();
    this.srcSeq = 0;
    this.mainSrc = null;
    this.model = { pages: [], wm: [], pnum: null, hf: null, meta: null };
    this.saved = this.model;
    this.undoStack = [];
    this.redoStack = [];
    this.historyLabels = new WeakMap();
    this.historyMeta = new WeakMap(); // 작업 시각(작업 내역의 「방금·1분 전」)
    this.cur = 0;
    this.sel = new Set();
    const s = app.settings;
    this.view = { mode: s.fit || 'page', zoom: 1, two: !!s.two, cover: !!s.cover, cont: !!s.cont };
    this.mode = 'doc';
    this.gridMode = null;
    this.tool = 'select';
    this.noteShortcut = 'N';
    this.activeTool = null;
    this.maskMode = s.mask?.mode || 'auto';
    this.maskColor = s.mask?.color || '#000000';
    this.pen = { color: s.pen?.color ?? '#e81224', width: s.pen?.width ?? 2 };
    this.hlPen = Object.assign({ color: '#ffeb00', width: 12 }, s.hl || {});
    this.eraser = Object.assign({ size: 14, mode: 'stroke' }, s.eraser || {});
    const shapeOpacity = s.shape?.opacity ?? 1;
    this.shapeStyle = Object.assign({
      shape: 'rect', color: '#e81224', width: 2, fill: null,
      opacity: shapeOpacity,
      fillOpacity: s.shape?.fillOpacity ?? shapeOpacity,
      strokeOpacity: s.shape?.strokeOpacity ?? shapeOpacity,
      dash: false
    }, s.shape || {});
    if (!this.shapeStyle.color && !this.shapeStyle.fill) this.shapeStyle.color = '#e81224';
    this.draft = null;
    this.textSel = null;
    this.find = null;
    this.infos = new Map();
    this.infoPending = new Map();
    this.scanPages = new Map();
    this.ocrPages = new Map();
    this.ocrAuto = new Set();
    this.ocrTask = null;
    this.ocrDeclined = false;
    this.ocrUnavailable = false;
    this.active = false;
    this.loading = true;
    this.jobs = 0;
    this.split = { cuts: new Set(), dirty: false };
    this.focusArea = 'view';
    this.nav = { back: [], fwd: [] };
    this.outline = null;
    this.sideTab = 'thumbs';
    this.thumbs = new ThumbCache(this);
    this.build();
    this.attachEngine(app.takeEngine());
  }

  get title() { return this.name; }
  // 열 때 저절로 인식한 글자(ocrAuto)만으로는 고친 문서로 치지 않는다(저장하면 함께 들어감)
  get dirty() {
    return !!this.hwpSource || this.model !== this.saved || (this.ocrPages.size > 0 && this.model.pages.some(p => {
      const key = sourceKey(p);
      return this.ocrPages.get(key)?.data && !this.ocrAuto.has(key);
    }));
  }
  get icon() { return 'pdf'; }

  // ───────────── 화면 구성 ─────────────
  build() {
    const tb = (ic, label, title, onClick, cls = '') => h('button', { type: 'button', class: 'tbtn ' + cls, title, 'aria-label': label, onclick: onClick }, icon(ic, 18), h('span', { class: 'tb-l' }, label));
    const sep = () => h('span', { class: 'tb-sep' });
    this.segMode = segmented([
      { value: 'doc', icon: 'doc', label: '문서 보기', title: '문서 보기' },
      { value: 'grid', icon: 'grid', label: '전체보기', title: '전체보기 (페이지 삽입·추출·분할)' }
    ], 'doc', v => this.setMode(v), { cls: 'tb-seg', iconSize: 18, manual: true });
    const toggle = name => () => this.toggleTool(name);
    const annotButton = (name, ic, label, key, hasColor = false) => {
      const dot = hasColor ? h('i', { class: 'ts-dot' }) : null;
      const holder = h('span', { class: 'ts-ic' }, icon(ic, 18), dot);
      const el = h('button', { type: 'button', class: 'tbtn tb-ann', title: `${label} (${key})`, 'aria-label': label, onclick: toggle(name) }, holder, h('span', { class: 'tb-l' }, label));
      return { el, holder, dot };
    };
    this.btnSelect = tb('cursor', '선택', '선택 도구 (V) — 글자와 개체 선택', toggle('select'));
    this.btnHand = tb('hand', '손', '손 도구 (H) — 끌어서 이동. Space를 누르고 있는 동안에도 쓸 수 있습니다', toggle('hand'));
    this.btnPen = annotButton('pen', 'pen', '펜', 'P', true);
    this.btnHl = annotButton('hl', 'highlight', '형광펜', 'I', true);
    this.btnMask = annotButton('mask', 'mask', '마스킹펜', 'M', true);
    this.btnEraser = annotButton('eraser', 'eraser', '지우개', 'E');
    this.btnShape = annotButton('shape', 'square', '도형', 'U');
    this.btnNote = tb('note', '메모', `메모 (${this.noteShortcut})`, () => this.noteButton(), 'tb-ann');
    this.btnImage = tb('imageAdd', '이미지 넣기', '이미지 넣기 (Ctrl+V로 붙여넣거나 페이지 위로 끌어다 놓을 수도 있습니다)', () => this.pickImage(), 'tb-ann');
    this.btnTextEdit = tb('textedit', '텍스트 편집', '텍스트 편집 (Ctrl+T)', () => this.panel.toggleTool('textedit'), 'tb-ann');
    this.btnStamp = tb('stamp', '도장·서명', '도장·서명', () => this.panel.toggleTool('stamp'), 'tb-ann');

    this.btnUndo = tb('undo', '실행 취소', '실행 취소 (Ctrl+Z)', () => this.undo(), 'tb-action');
    this.btnHistory = h('button', { type: 'button', class: 'tbtn tb-history', title: '작업 내역', 'aria-label': '작업 내역',
      'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => this.showHistory() }, icon('chevDown16', 12));
    this.btnRedo = tb('redo', '다시 실행', '다시 실행 (Ctrl+Y)', () => this.redo(), 'tb-action');
    this.btnFind = tb('search', '찾기', '찾기 (Ctrl+F)', () => this.finder.toggle(), 'tb-action');
    this.printBtn = splitButton('인쇄', {
      icon: 'print', iconSize: 18, cls: 'tb-print tb-action', kind: '',
      title: '전체 문서 인쇄 (Ctrl+P / Alt+P)', menuTitle: '인쇄 배치 (모아 찍기·포스터)',
      onClick: () => this.printDirect(),
      menu: () => [
        { label: '모아 찍기 (한 장에 여러 쪽)', icon: 'twoPage', onClick: () => this.panel.show('printNup') },
        { label: '포스터 인쇄 (여러 장에 크게)', icon: 'grid', onClick: () => this.panel.show('printTile') }
      ]
    });
    this.btnMore = tb('more', '더보기', '숨은 도구 더 보기', () => this.moreMenu(), 'tb-more');
    this.btnMore.hidden = true;
    this.saveBtn = splitButton('저장', {
      icon: 'save', cls: 'tb-save', title: '저장 (처음은 다른 이름으로, 이후 같은 파일에 저장 · Ctrl+S / Alt+S)', menuTitle: '저장 옵션 (압축·암호·한글로 저장)',
      onClick: () => this.saveCurrent(),
      onArrow: () => this.panel.toggleTool(this.gwannae?.state ? 'gwannae' : this.gwanoe?.state ? 'gwanoe' : 'save')
    });
    this.loadline = h('div', { class: 'loadline' }, h('i'));
    this.sepUndo = sep();
    this.sepFind = sep();
    this.tbLeft = h('div', { class: 'tb-group tb-left' }, this.segMode.el, sep(), this.btnSelect, this.btnHand, sep(),
      this.btnPen.el, this.btnHl.el, this.btnMask.el, this.btnEraser.el, this.btnShape.el, this.btnNote, this.btnImage, this.btnTextEdit, this.btnStamp);
    this.tbRight = h('div', { class: 'tb-group' }, this.btnMore, this.btnUndo, this.btnHistory, this.btnRedo, this.sepUndo, this.btnFind, this.printBtn.el, this.sepFind, this.saveBtn.el);
    this.toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': '문서 도구' }, this.tbLeft, h('div', { class: 'tb-space' }), this.tbRight, this.loadline);
    arrowNav(this.toolbar, 'button', false);
    // 좁아지면 사용 빈도가 낮은 도구부터 더보기 메뉴로 옮긴다.
    this.overflowItems = [
      { el: this.btnStamp, icon: 'stamp', label: '도장·서명', checked: () => this.panel.open && this.panel.tool === 'stamp', run: () => this.panel.toggleTool('stamp') },
      { el: this.btnImage, icon: 'imageAdd', label: '이미지 넣기', run: () => this.pickImage() },
      { el: this.btnTextEdit, icon: 'textedit', label: '텍스트 편집', checked: () => this.tool === 'textedit' || (this.panel.open && this.panel.tool === 'textedit'), run: () => this.panel.toggleTool('textedit') },
      { el: this.btnNote, icon: 'note', label: '메모', tool: 'note', run: () => this.noteButton() },
      { el: this.printBtn.el, icon: 'print', label: '인쇄', run: () => this.printDirect() },
      { el: this.btnRedo, icon: 'redo', label: '다시 실행', run: () => this.redo() },
      { el: this.btnUndo, icon: 'undo', label: '실행 취소', run: () => this.undo() },
      { el: this.btnShape.el, label: '도형', tool: 'shape', run: toggle('shape') },
      { el: this.btnEraser.el, icon: 'eraser', label: '지우개', tool: 'eraser', run: toggle('eraser') },
      { el: this.btnMask.el, icon: 'mask', label: '마스킹펜', tool: 'mask', run: toggle('mask') },
      { el: this.btnHl.el, icon: 'highlight', label: '형광펜', tool: 'hl', run: toggle('hl') },
      { el: this.btnPen.el, icon: 'pen', label: '펜', tool: 'pen', run: toggle('pen') }
    ];

    this.viewer = new Viewer(this);
    this.sideGrid = new PageGrid(this, 'side');
    this.grid = new PageGrid(this, 'grid');
    this.panel = new ToolPanel(this);
    this.finder = new FindBar(this);
    this.optbar = new OptBar(this);

    // 왼쪽 패널: 썸네일(+책갈피가 있으면 전환)
    this.sideW = clamp(this.app.settings.sideW || 168, 110, 420);
    this.sideOpen = this.app.settings.sideOpen !== false;
    this.sideHandle = h('button', { type: 'button', class: 'grip-handle', title: '썸네일 패널 접기/펼치기', 'aria-label': '썸네일 패널 접기/펼치기' }, h('i'));
    this.sideGrip = h('div', { class: 'grip grip-l' }, this.sideHandle);
    this.sideSeg = segmented([
      { value: 'thumbs', icon: 'thumbs', label: '썸네일', title: '썸네일' },
      { value: 'outline', icon: 'bookmark', label: '책갈피', title: '책갈피(목차)' }
    ], 'thumbs', v => this.setSideTab(v), { cls: 'side-seg' });
    this.sideHead = h('div', { class: 'side-head', hidden: true }, this.sideSeg.el);
    this.outlineEl = h('div', { class: 'outline', hidden: true, role: 'tree' });
    arrowNav(this.outlineEl, '.ol-item', true);
    this.side = h('div', { class: 'side' }, this.sideHead, this.sideGrid.el, this.outlineEl);
    this.sideGrip.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startW = this.sideOpen ? this.sideW : 0;
      const onHandle = !!e.target.closest('.grip-handle');
      dragTrack(e, {
        threshold: 3, cursor: 'ew-resize',
        move: (ev, dx) => {
          const w = startW + dx;
          if (w < 80) { this.sideOpen = false; }
          else { this.sideOpen = true; this.sideW = clamp(w, 110, 420); }
          this.applySide(true);
        },
        end: (ev, moved) => {
          if (!moved && onHandle) this.sideOpen = !this.sideOpen;
          this.applySide(false);
          this.app.saveSetting('sideW', this.sideW);
          this.app.saveSetting('sideOpen', this.sideOpen);
        }
      });
    });

    // 전체보기
    const ob = (ic, label, title, onClick) => h('button', { type: 'button', class: 'obtn', title, onclick: onClick }, icon(ic, 16), h('span', null, label));
    this.ovSelAll = ob('selectAll', '모두 선택', '모든 페이지 선택 (Ctrl+A)', () => this.toggleSelectAll());
    this.ovRange = h('input', { class: 'inp ov-range', type: 'text', placeholder: '범위 예: 1-3, 7', title: '페이지 번호나 범위를 입력해 선택 (Enter)', spellcheck: false, 'aria-label': '선택할 페이지 범위' });
    this.ovRange.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); this.selectRange(this.ovRange.value); }
      else if (e.key === 'Escape') { this.ovRange.value = ''; this.ovRange.blur(); }
    });
    this.ovPick = h('button', { type: 'button', class: 'obtn ov-pick', title: '홀수·짝수·가로 페이지 선택', 'aria-label': '선택 방법', onclick: () => this.pickMenu() }, icon('chevDown16', 12));
    this.ovCount = h('span', { class: 'ov-count' });
    this.ovRotate = ob('rotateCw', '회전', '선택한 페이지 회전 (Ctrl+R)', () => this.rotate([...this.sel], 90));
    this.ovDelete = ob('delete', '삭제', '선택한 페이지 삭제 (Delete)', () => this.remove([...this.sel]));
    this.ovModes = segmented([
      { value: 'insert', icon: 'docAdd', label: '페이지 삽입', title: '페이지 사이에 PDF·이미지·빈 페이지 삽입' },
      { value: 'extract', icon: 'docArrow', label: '페이지 추출', title: '선택한 페이지를 새 PDF로 저장' },
      { value: 'split', icon: 'cut', label: '페이지 분할', title: '페이지 사이를 잘라 여러 파일로 저장' }
    ], null, v => this.setGridMode(v || this.gridMode), { cls: 'ov-seg', manual: true });
    this.ovHint = h('span', { class: 'ov-hint' });
    this.ovBar = h('div', { class: 'ov-bar' },
      h('div', { class: 'ov-left' }, this.ovSelAll, h('span', { class: 'ov-rangebox' }, this.ovRange, this.ovPick), this.ovCount, this.ovRotate, this.ovDelete),
      this.ovModes.el,
      h('div', { class: 'ov-right' }, this.ovHint));
    this.overview = h('div', { class: 'overview', hidden: true }, this.ovBar, this.grid.el, this.grid.zoomBar);

    this.main = h('div', { class: 'doc-main' }, this.viewer.el, this.overview, this.finder.el);
    this.body = h('div', { class: 'doc-body' }, this.side, this.sideGrip, this.main, this.panel.el);
    this.engineNotice = h('div', { class: 'appbar', hidden: true, role: 'status' },
      h('span', { class: 'ab-t' }, 'PDF 엔진이 멈췄습니다'),
      button('다시 열기', { onClick: () => this.restoreEngine() }));
    this.el = h('div', { class: 'doc', hidden: true }, this.toolbar, this.engineNotice, this.body);
    this.applySide(false);

    this.tbRO = new ResizeObserver(() => this.fitToolbar());
    this.tbRO.observe(this.toolbar);

    this.on('model', () => this.refreshUi());
    this.on('sel', () => this.refreshUi());
    this.on('cur', () => { if (this.draft && this.draft.scope === 'cur') this.emit('draft'); });
    this.refreshUi();
  }

  applySide(dragging) {
    const show = this.sideOpen && this.mode === 'doc';
    this.side.style.width = show ? this.sideW + 'px' : '0px';
    this.side.classList.toggle('closed', !show);
    this.side.classList.toggle('no-anim', !!dragging);
    this.sideGrip.classList.toggle('closed', !show);
    this.sideGrip.hidden = this.mode !== 'doc';
  }

  // 지정된 순서로 라벨을 숨기고, 그래도 넘치면 기존 더보기 메뉴로 옮긴다.
  fitToolbar() {
    const tb = this.toolbar;
    const w = tb.clientWidth;
    if (!w) return;
    const fits = () => tb.scrollWidth <= w + 1;
    const stages = ['tb-hide-actions', 'tb-hide-annot', 'tb-hide-view'];
    tb.classList.remove(...stages);
    for (const it of this.overflowItems) it.el.hidden = false;
    this.btnMore.hidden = true;
    this.sepUndo.hidden = false;
    this.btnHistory.hidden = false;
    if (fits()) return;
    for (const stage of stages) {
      tb.classList.add(stage);
      if (fits()) return;
    }
    this.btnMore.hidden = false;
    for (const it of this.overflowItems) {
      it.el.hidden = true;
      if (it.el === this.btnUndo) this.btnHistory.hidden = this.sepUndo.hidden = true;
      if (fits()) break;
    }
  }

  moreMenu() {
    const items = this.overflowItems.filter(it => it.el.hidden).reverse().map(it => ({
      label: it.label, icon: it.tool === 'shape' ? this._shapeIcon : it.icon, onClick: it.run,
      disabled: (it.el === this.btnUndo && !this.undoStack.length) || (it.el === this.btnRedo && !this.redoStack.length),
      checked: typeof it.checked === 'function' ? it.checked() : (it.tool && this.tool === it.tool)
    }));
    if (this.btnHistory.hidden) {
      const history = this.historyItems();
      const undo = items.findIndex(it => it.label === '실행 취소');
      items.splice(undo + 1, 0, { label: '작업 내역', submenu: history, submenuClass: 'menu-history', disabled: !history.length });
    }
    showMenu(items, { anchor: this.btnMore, align: 'right' });
  }

  refreshUi() {
    this.segMode.set(this.mode);
    const grid = this.mode === 'grid';
    const on = (btn, name) => {
      const active = this.tool === name;
      (btn.el || btn).classList.toggle('on', active);
      (btn.el || btn).setAttribute('aria-pressed', String(active));
    };
    on(this.btnSelect, 'select'); on(this.btnHand, 'hand'); on(this.btnPen, 'pen'); on(this.btnHl, 'hl');
    on(this.btnMask, 'mask'); on(this.btnEraser, 'eraser'); on(this.btnShape, 'shape'); on(this.btnNote, 'note');
    const teOn = this.tool === 'textedit' || (this.panel.open && this.panel.tool === 'textedit');
    this.btnTextEdit.classList.toggle('on', teOn);
    this.btnTextEdit.setAttribute('aria-pressed', String(teOn));
    const stOn = (this.panel.open && this.panel.tool === 'stamp') || this.activeTool === 'stamp';
    this.btnStamp.classList.toggle('on', stOn);
    this.btnStamp.setAttribute('aria-pressed', String(stOn));
    this.btnPen.dot.style.background = this.pen.color;
    this.btnHl.dot.style.background = this.hlPen.color;
    this.btnMask.dot.style.background = this.maskColor;
    const shapeIcon = SHAPES.find(s => s.value === this.shapeStyle.shape)?.icon || 'square';
    if (this._shapeIcon !== shapeIcon) {
      this._shapeIcon = shapeIcon;
      this.btnShape.holder.replaceChildren(icon(shapeIcon, 18));
    }
    this.btnUndo.disabled = !this.undoStack.length && !this.viewer.an.textEdit.canStepHistory(-1);
    this.btnRedo.disabled = !this.redoStack.length && !this.viewer.an.textEdit.canStepHistory(1);
    this.btnHistory.disabled = !this.undoStack.length && !this.redoStack.length;
    this.printBtn.arrow.classList.toggle('on', this.panel.open && (this.panel.tool === 'printNup' || this.panel.tool === 'printTile'));
    this.saveBtn.arrow.classList.toggle('on', this.panel.open && this.panel.tool === 'save');
    this.btnFind.classList.toggle('on', this.finder.isOpen);
    const n = this.model.pages.length, s = this.sel.size;
    this.ovCount.textContent = s ? `${s}페이지 선택됨` : `전체 ${n}페이지`;
    this.ovSelAll.classList.toggle('on', n > 0 && s === n);
    this.ovRotate.disabled = this.ovDelete.disabled = !s;
    this.ovRotate.title = s ? '선택한 페이지 회전 (Ctrl+R)' : '회전할 페이지를 먼저 선택하세요';
    this.ovDelete.title = s ? '선택한 페이지 삭제 (Delete)' : '삭제할 페이지를 먼저 선택하세요';
    this.ovModes.set(this.gridMode);
    this.ovHint.textContent = this.gridMode === 'insert' ? '페이지 사이에 마우스를 대면 + 가 나타납니다'
      : this.gridMode === 'extract' ? '추출할 페이지를 선택하세요'
        : this.gridMode === 'split' ? '페이지 사이의 가위를 눌러 나눌 위치를 정하세요' : '';
    this.el.classList.toggle('is-grid', grid);
    this.app.updateTab(this);
  }

  saveToolSetting(name, st) {
    this.app.saveSetting(name, { ...st });
    this.refreshUi();
    this.emit('tool', 'settings');
  }

  showToolHint() {
    this.viewer.showHint(this.tool === 'eraser' ? TOOL_HINTS.eraser[this.eraser.mode] : TOOL_HINTS[this.tool]);
  }

  noteButton() {
    if (this.mode === 'doc' && this.selRange()) { this.viewer.an.memoFromSelection(); return; }
    this.toggleTool('note');
  }

  toggleTool(name) {
    if (this.tool === name && this.app.settings.optbarHidden && this.optbar.getTarget()?.mode === 'tool') {
      this.app.saveSetting('optbarHidden', false);
      this.optbar.sync();
      return;
    }
    this.setTool(this.tool === name ? 'select' : name);
  }

  // ───────────── 열기 ─────────────
  async addSourceBytes(bytes, meta) {
    const id = meta.id || 's' + (++this.srcSeq);
    this.srcSeq = Math.max(this.srcSeq, Number(id.slice(1)));
    let password = meta.password || null, first = true, r, pwTries = 0, wasEncrypted = false;
    for (;;) {
      try {
        const args = { id, kind: meta.kind || 'pdf', password, imgOpts: meta.imgOpts || null, keepBytes: false };
        if (first && bytes) args.bytes = bytes;
        r = await this.engine.call('open', args);
        if (wasEncrypted) {
          telemetry?.metric('use', 'open.unlock.' + (pwTries === 0 ? '0' : pwTries === 1 ? '1' : '2+'));
        }
        break;
      } catch (e) {
        first = false;
        if (e.code === 'PASSWORD' || e.code === 'PASSWORD_WRONG') {
          wasEncrypted = true;
          if (e.code === 'PASSWORD_WRONG') pwTries++;
          password = await passwordPrompt(meta.name || baseName(meta.path), e.code === 'PASSWORD_WRONG');
          if (password == null) throw Object.assign(new Error('암호 입력을 취소했습니다.'), { code: 'CANCELED' });
        } else throw e;
      }
    }
    const src = { id, path: meta.path, name: meta.name || baseName(meta.path), kind: meta.kind || 'pdf', pageCount: r.pageCount,
      sizes: r.sizes, encrypted: r.encrypted, docKind: r.docKind || 'unknown', password, imgOpts: meta.imgOpts || null, stamp: meta.stamp, originalBytes: bytes };
    this.sources.set(id, src);
    return src;
  }

  makePages(src) {
    const out = [];
    for (let i = 0; i < src.pageCount; i++) {
      out.push({ id: uid('p'), src: src.id, idx: i, w: src.sizes[i * 2], h: src.sizes[i * 2 + 1], rot: 0, crop: null, marks: EMPTY, bdel: null });
    }
    return out;
  }

  async load(bytes) {
    this.busyChanged();
    const { bytes: buf, stamp } = bytes ? { bytes } : await readSourceFile(this.path);
    this.fileSize = buf.length;
    this.fileStamp = stamp || null;
    const src = await this.addSourceBytes(buf, { path: this.path, kind: 'pdf', stamp });
    this.mainSrc = src.id;
    this.docKind = src.docKind || 'unknown';
    this.model = { pages: this.makePages(src), wm: [], pnum: null, hf: null, meta: null };
    this.saved = this.model;
    this.finishLoad();
  }

  recordDocKind(kind = this.docKind) {
    if (this._docKindSent || this.hwpSource) return;
    this._docKindSent = true;
    telemetry?.docKind(kind || 'unknown');
  }

  finishLoad() {
    this.loading = false;
    this.cur = 0;
    this.emit('model');
    if (this.active) this.viewer.onShow();
    this.busyChanged();
    // 책갈피 읽기는 첫 쪽 렌더 요청 뒤로 보낸다(워커는 요청을 차례대로 처리하므로 첫 쪽이 먼저 그려진다).
    requestAnimationFrame(() => requestAnimationFrame(() => this.loadOutline()));
    // 스캔 문서면 첫 화면을 그린 뒤 방향 확인·글자 인식을 뒤에서 시작한다
    if (this.app.settings.autoScan === false) this.recordDocKind();
    else setTimeout(() => this.autoScan().catch(() => { this.recordDocKind(); }), 900);
  }

  attachEngine(engine) {
    this.engine = engine;
    engine.onIdle = () => this.onIdle();
    engine.onFatal = error => {
      if (this.engine !== engine || this.loading || this.disposed) return;
      if (this.restartedEngine && error.code !== 'ENGINE_TIMEOUT') {
        telemetry?.count('engine', 'fail');
        this.showEngineFailure(error);
      }
      else this.restoreEngine();
    };
  }

  showEngineFailure(error) {
    this.engineNotice.hidden = false;
    if (this.active) {
      this.app.queuePatchnotes();
      errorBox('PDF 엔진이 멈췄습니다', error);
    }
  }

  async restoreEngine() {
    if (this.restoringEngine || this.disposed) return;
    const measure = telemetry?.begin('engine');
    this.restartedEngine = true;
    this.restoringEngine = true;
    this.engineNotice.hidden = true;
    this.stopOcr();
    this.jobBegin();
    const engine = new Engine();
    this.replacementEngine = engine;
    const failed = this.engine;
    try {
      for (const [id, src] of this.sources) {
        await engine.call('open', { id, kind: src.kind, bytes: src.originalBytes, imgOpts: src.imgOpts, password: src.password, keepBytes: false });
      }
      if (this.disposed || this.engine !== failed) { engine.terminate(); return; }
      this.attachEngine(engine);
      this.infoPending.clear();
      this.thumbs.clear();
      this.viewer.cache.clear();
      for (const pv of this.viewer.views.values()) this.viewer.dropView(pv);
      this.viewer.views.clear();
      if (this.active) this.show();
      this.loadOutline();
      measure?.('done');
      telemetry?.metric('use', 'engine.recover.done');
    } catch (e) {
      engine.terminate();
      if (!this.disposed && this.engine === failed) {
        measure?.('fail');
        telemetry?.metric('use', 'engine.recover.fail');
        this.showEngineFailure(e);
      }
    } finally {
      measure?.('cancel');
      if (this.engine !== engine) telemetry?.metric('use', 'engine.recover.cancel');
      this.replacementEngine = null;
      this.restoringEngine = false;
      this.jobEnd();
    }
  }

  // 저장 후 저장된 파일 기준으로 탭을 새로 구성한다.
  async reloadFrom(path, bytes, password) {
    const hadOcr = this.ocrPages.size > 0;
    this.stopOcr();
    const old = this.engine;
    const eng = new Engine();
    const id = 's1';
    const stat = await window.native.stat(path);
    const stamp = stat.isFile && stat.size === bytes.length ? { size: stat.size, mtime: stat.mtime } : null;
    let r;
    try { r = await eng.call('open', { id, kind: 'pdf', bytes, password: password || null, keepBytes: false }); }
    catch (e) { eng.terminate(); throw e; }
    this.fileStamp = stamp;
    this.attachEngine(eng);
    old.terminate();
    this.viewer.an.reset();
    this.thumbs.clear();
    this.viewer.cache.clear();
    this.infos.clear();
    this.infoPending.clear();
    this.scanPages.clear();
    this.ocrPages.clear();
    this.ocrAuto.clear();
    this.sources.clear();
    this.srcSeq = 1;
    const src = { id, path, name: baseName(path), kind: 'pdf', pageCount: r.pageCount, sizes: r.sizes,
      encrypted: r.encrypted, password: password || null, imgOpts: null, stamp, originalBytes: bytes };
    this.sources.set(id, src);
    this.mainSrc = id;
    this.engineNotice.hidden = true;
    this.restartedEngine = false;
    this.path = path;
    this.name = baseName(path);
    this.hwpSource = null;
    this.undoStack = [];
    this.redoStack = [];
    this.historyLabels = new WeakMap();
    this.historyMeta = new WeakMap(); // 작업 시각(작업 내역의 「방금·1분 전」)
    this.sel = new Set();
    this.textSel = null;
    this.find = null;
    this.split.cuts.clear();
    this.split.dirty = false;
    this.nav = { back: [], fwd: [] };
    const cur = this.cur;
    this.model = { pages: this.makePages(src), wm: [], pnum: null, hf: null, meta: null };
    this.saved = this.model;
    this.cur = clamp(cur, 0, this.model.pages.length - 1);
    for (const pv of this.viewer.views.values()) this.viewer.dropView(pv);
    this.viewer.views.clear();
    this.emit('model');
    this.emit('find');
    this.emit('sel');
    if (hadOcr) this.emit('ocr');
    this.busyChanged();
    this.loadOutline();
  }

  // ───────────── 파일 끌어놓기 ─────────────
  // 문서 보기: 본문 위에 「새 탭으로 열기」와 「이 문서 끝에 삽입」. 전체보기: 위쪽 띠는 새 탭, 썸네일 사이는 그 자리에 삽입.
  showDropZones(on) {
    if (!on) { if (this.dropEl) { this.dropEl.remove(); this.dropEl = null; } return; }
    if (this.dropEl) return;
    const app = this.app;
    const zone = (cls, ic, title, sub, run) => {
      const z = h('div', { class: 'dz ' + cls }, icon(ic, 32), h('b', null, title), sub ? h('small', null, sub) : null);
      z.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; z.classList.add('hot'); });
      z.addEventListener('dragleave', e => { if (!z.contains(e.relatedTarget)) z.classList.remove('hot'); });
      z.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        const paths = app.dropPaths(e);
        app.hideDropNow();
        run(paths);
      });
      return z;
    };
    const open = zone('dz-open', 'pdf', '새 탭으로 열기', 'PDF는 새 탭에서 열고, 이미지는 PDF로 만듭니다', paths => app.onDropFiles(paths));
    const insert = zone('dz-insert', 'docAdd', '이 문서 끝에 삽입', 'PDF와 이미지를 페이지로 넣습니다 · 썸네일 사이에 놓으면 그 자리에', paths => {
      const ok = paths.filter(p => /\.pdf$/i.test(p) || isImagePath(p));
      if (ok.length) this.insertFiles(this.model.pages.length, null, ok);
      else alertBox('넣을 수 없는 파일입니다', 'PDF 또는 이미지 파일을 놓아 주세요.');
    });
    // 이미지 넣기: 놓은 자리(쪽 위)에 그림으로 넣는다.
    const place = zone('dz-place', 'imageAdd', '이 쪽에 그림으로 넣기', '놓은 자리에 이미지를 넣고 크기를 조절합니다', () => {});
    place.addEventListener('drop', e => this.dropImages(app.dropPaths(e), e), true);
    this.dropEl = this.mode === 'grid' ? h('div', { class: 'dropzones grid' }, open) : h('div', { class: 'dropzones' }, open, insert, place);
    this.main.appendChild(this.dropEl);
  }

  // ───────────── 이미지 넣기 ─────────────
  async pickImage() {
    if (this.saving) return;
    if (this.mode !== 'doc') this.setMode('doc');
    const paths = await window.native.openDialog({ title: '이미지 넣기', multi: false, filters: INSERT_FILTERS });
    if (!paths?.length || this.app.active !== this) return;
    try {
      const st = await imageStamp(new Blob([await fetchFile(paths[0])], { type: imageMime(paths[0]) }), baseName(paths[0]));
      this.viewer.an.setStamp(st);
      this.viewer.showHint('이미지를 넣을 곳을 누르세요 · 끌면 크기를 정합니다 · Esc 취소');
    } catch (e) {
      if (e.code === 'FILE_TOO_LARGE') toastError(e.message);
      else alertBox('이미지를 넣지 못했습니다', `${baseName(paths[0])}\n${e.message || ''}`);
    }
  }

  // 쪽 위에 놓은 이미지 파일을 놓은 자리에 넣는다(여러 개면 조금씩 비켜서).
  async dropImages(paths, e) {
    const files = paths.filter(isImagePath);
    if (!files.length) { alertBox('넣을 수 없는 파일입니다', '이미지 파일(PNG, JPG 등)을 놓아 주세요.'); return; }
    const x = e.clientX, y = e.clientY;
    const pv = [...this.viewer.views.values()].find(v => {
      const r = v.el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    for (const [i, path] of files.entries()) {
      try {
        const st = await imageStamp(new Blob([await fetchFile(path)], { type: imageMime(path) }), baseName(path));
        if (pv) this.viewer.an.dropStamp(st, this.viewer.hitPage({ clientX: x + i * 16, clientY: y + i * 16 }, pv));
        else this.viewer.an.insertImageCenter(st);
      } catch (err) { toastError(err.code === 'FILE_TOO_LARGE' ? err.message : `${baseName(path)}: 이미지를 넣지 못했습니다`); }
    }
  }

  // Ctrl+V: 클립보드에 새 그림(캡처 등)이 있으면 이미지로 넣고, 아니면 복사해 둔 주석·도장을 붙인다.
  async pasteShortcut() {
    const clip = this.app.annotClip;
    let image = null;
    try { image = await window.native.stampClipboard(false); } catch (e) { image = null; }
    const before = await clip?.clipboardImage;
    if (this.app.active !== this || this.mode !== 'doc' || dialogOpen()) return;
    if (image && image.hash !== before?.hash) {
      try { this.viewer.an.insertImageCenter(await imageStamp(new Blob([image.bytes], { type: image.type }), '붙여넣은 이미지')); }
      catch (e) { toastError('클립보드 그림을 넣지 못했습니다'); }
    } else if (clip) this.viewer.an.pasteMark(this.model.pages[this.cur], clip.mark, clip.kind);
  }

  // ───────────── 책갈피 ─────────────
  async loadOutline() {
    const eng = this.engine;
    let items = [];
    try { items = await eng.call('outline', { src: this.mainSrc }); } catch (e) { items = []; }
    if (eng !== this.engine) return;
    this.outline = items;
    this.sideHead.hidden = !items.length;
    if (!items.length && this.sideTab !== 'thumbs') this.setSideTab('thumbs');
    this.renderOutline();
  }

  renderOutline() {
    clear(this.outlineEl);
    for (const it of this.outline || []) {
      const b = h('button', { type: 'button', class: 'ol-item', role: 'treeitem', title: it.title, style: { paddingLeft: (10 + it.depth * 14) + 'px' }, disabled: it.page < 0,
        onclick: () => { const i = this.indexOfSource(this.mainSrc, it.page); if (i >= 0) this.jump(i); else toast('이 페이지는 문서에서 삭제되었습니다', { kind: 'plain' }); } },
        h('span', { class: 'ol-t' }, it.title), h('span', { class: 'ol-p' }, it.page >= 0 ? String(it.page + 1) : ''));
      this.outlineEl.appendChild(b);
    }
  }

  setSideTab(v) {
    this.sideTab = v;
    this.sideSeg.set(v);
    this.sideGrid.el.hidden = v !== 'thumbs';
    this.outlineEl.hidden = v !== 'outline';
    if (v === 'thumbs') this.sideGrid.onShow();
  }

  indexOfSource(src, idx) {
    return this.model.pages.findIndex(p => (p.src === src && p.idx === idx) ||
      (p.scanOrigin?.src === src && p.scanOrigin.idx === idx));
  }

  // 위치 기록을 남기며 이동(책갈피·링크·찾기). Alt+←/→로 되돌아간다.
  jump(i, rect) {
    i = clamp(i, 0, Math.max(0, this.model.pages.length - 1));
    const here = this.model.pages[this.cur];
    if (here && i !== this.cur) {
      this.nav.back.push(here.id);
      if (this.nav.back.length > 60) this.nav.back.shift();
      this.nav.fwd = [];
    }
    if (this.mode !== 'doc') this.setMode('doc');
    this.setCur(i);
    if (rect) this.viewer.showCur(rect);
  }

  navStep(dir) {
    const from = dir < 0 ? this.nav.back : this.nav.fwd, to = dir < 0 ? this.nav.fwd : this.nav.back;
    while (from.length) {
      const id = from.pop();
      const i = this.indexOf(id);
      if (i < 0) continue;
      const here = this.model.pages[this.cur];
      if (here) to.push(here.id);
      this.setCur(i);
      return true;
    }
    return false;
  }

  // ───────────── 모델 ─────────────
  pageById(id) {
    if (this._idxFor !== this.model.pages) {
      this._idx = new Map(this.model.pages.map((p, i) => [p.id, i]));
      this._idxFor = this.model.pages;
    }
    const i = this._idx.get(id);
    return i === undefined ? null : this.model.pages[i];
  }

  indexOf(id) {
    this.pageById(id);
    const i = this._idx.get(id);
    return i === undefined ? -1 : i;
  }

  setModel(m) {
    const curId = this.model.pages[this.cur] && this.model.pages[this.cur].id;
    this.model = m;
    let i = curId ? this.indexOf(curId) : -1;
    if (i < 0) i = clamp(this.cur, 0, Math.max(0, m.pages.length - 1));
    const curChanged = i !== this.cur;
    this.cur = i;
    let selChanged = false;
    for (const id of [...this.sel]) if (this.indexOf(id) < 0) { this.sel.delete(id); selChanged = true; }
    if (this.textSel && this.indexOf(this.textSel.pageId) < 0) this.textSel = null;
    for (const id of [...this.split.cuts]) if (this.indexOf(id) < 0) this.split.cuts.delete(id);
    this.emit('model');
    if (curChanged) this.emit('cur', 'model');
    if (selChanged) this.emit('sel');
  }

  commit(fn, replaceUndo = false, label = '편집') {
    if (this.saving) return false;
    const prev = this.undoGroup ? this.undoGroup.model : this.model;
    const m = fn(prev);
    if (!m || m === prev) return false;
    if (this.undoGroup) {
      this.undoGroup.model = m;
      this.undoGroup.label ||= label;
      return true;
    }
    const prevMeta = this.historyMeta.get(prev);
    const prevLabel = this.historyLabels.get(prev);
    const within10s = !!(prevMeta && Number.isFinite(prevMeta.time) && (Date.now() - prevMeta.time <= 10000));
    const canReplace = replaceUndo && this.undoStack.length && within10s && (!prevLabel || !label || prevLabel === label);
    if (!canReplace) {
      this.undoStack.push(prev);
      if (this.undoStack.length > 200) this.undoStack.shift();
    }
    this.historyLabels.set(m, (canReplace && prevLabel) || label);
    this.historyMeta.set(m, { time: Date.now() });
    this.redoStack = [];
    this.setModel(m);
    const feature = EDIT_FEATURES.get(label);
    if (feature) telemetry?.begin(feature)('done');
    return true;
  }

  // 한 동작에서 바뀐 모델을 모아 한 번에 반영한다.
  groupUndo(run, replaceUndo = false, label) {
    if (this.undoGroup) return run();
    const group = this.undoGroup = { model: this.model };
    let result;
    try { result = run(); }
    finally { this.undoGroup = null; }
    this.commit(() => group.model, replaceUndo, label || group.label);
    return result;
  }

  undo() {
    if (this.saving) return;
    if (this.viewer.an.textEdit.stepHistory(-1)) return;
    if (!this.undoStack.length) return;
    this.viewer.an.cancelEdit();
    this.redoStack.push(this.model);
    this.setModel(this.undoStack.pop());
    telemetry?.metric('use', 'edit.undo');
  }

  redo() {
    if (this.saving) return;
    if (this.viewer.an.textEdit.stepHistory(1)) return;
    if (!this.redoStack.length) return;
    this.viewer.an.cancelEdit();
    this.undoStack.push(this.model);
    this.setModel(this.redoStack.pop());
    telemetry?.metric('use', 'edit.redo');
  }

  // 위가 최신. redo: 되돌린(다시 실행 가능) 항목, current: 지금 상태
  historyEntries() {
    const states = [...this.redoStack, this.model, ...this.undoStack.toReversed()];
    return states.filter(state => this.historyLabels.has(state)).slice(0, 50).map(state => ({
      state, label: this.historyLabels.get(state), time: this.historyMeta.get(state)?.time,
      current: state === this.model, redo: this.redoStack.includes(state)
    }));
  }

  // 더보기 메뉴(좁은 창)용 단순 목록
  historyItems() {
    return this.historyEntries().map(e => ({ label: e.label, icon: historyIcon(e.label), hint: historyAgo(e.time),
      checked: e.current, faded: e.redo, onClick: () => this.jumpHistory(e.state) }));
  }

  showHistory() {
    const btn = this.btnHistory;
    if (btn.getAttribute('aria-expanded') === 'true') { closeMenu(); return; }
    const entries = this.historyEntries();
    btn.setAttribute('aria-expanded', 'true');
    if (!entries.length) {
      showMenu([{ label: '아직 작업 내역이 없습니다', disabled: true }], { anchor: btn }, { cls: 'menu-history', label: '작업 내역', toggle: btn,
        onClose: () => btn.setAttribute('aria-expanded', 'false') });
      return;
    }
    // 연달아 한 같은 작업(10초 이내)은 한 줄로 묶는다(펼치면 하나씩). 지금 상태는 늘 묶음의 맨 위.
    const groups = [];
    entries.forEach((e, k) => {
      const g = groups.at(-1);
      const prev = g?.items.at(-1);
      const within10s = Number.isFinite(prev?.time) && Number.isFinite(e.time) && Math.abs(prev.time - e.time) <= 10000;
      if (g && g.label === e.label && g.redo === e.redo && !e.current && within10s) g.items.push({ ...e, k });
      else groups.push({ label: e.label, redo: e.redo, items: [{ ...e, k }], open: false });
    });
    const list = h('div', { class: 'hist-list' });
    let rows = [], timer = 0, tick = 0;
    const row = (e, text, sub, group) => {
      const time = h('span', { class: 'menu-hint hist-time' }, historyAgo(e.time));
      const el = h('button', { type: 'button', role: 'menuitem', tabIndex: -1,
        class: 'menu-item hist-row' + (e.redo ? ' faded' : '') + (sub ? ' sub' : ''),
        'aria-label': text + (e.redo ? ' (다시 실행 가능)' : '') + (e.current ? ' (지금)' : '') },
        h('span', { class: 'menu-check' }, e.current ? icon('check', 16) : null),
        h('span', { class: 'menu-ic' }, sub ? null : icon(historyIcon(e.label), 16)),
        h('span', { class: 'menu-label' }, text),
        time,
        group ? h('span', { class: 'hist-exp', title: group.open ? '접기' : '하나씩 보기', role: 'button', 'aria-label': group.open ? '접기' : '하나씩 보기' },
          icon(group.open ? 'chevDown16' : 'chevRight', 14)) : h('span', { class: 'hist-exp-sp' }));
      el.addEventListener('click', ev => {
        ev.stopPropagation();
        if (group && ev.target.closest('.hist-exp')) { group.open = !group.open; build(); el.isConnected || list.querySelector('.hist-row')?.focus(); return; }
        this.endHistoryPreview();
        closeMenu();
        this.jumpHistory(e.state);
      });
      const enter = () => hover(e);
      el.addEventListener('pointerenter', enter);
      el.addEventListener('focus', enter);
      rows.push({ el, e, time });
      return el;
    };
    // 마우스를 올린 항목보다 최근 항목은 회색, 잠시 뒤 본문을 그 시점 모습으로 미리 보인다.
    const hover = e => {
      for (const r of rows) r.el.classList.toggle('newer', r.e.k < e.k);
      clearTimeout(timer);
      timer = setTimeout(() => this.previewHistory(e.state), 120);
    };
    const build = () => {
      rows = [];
      const els = [];
      for (const g of groups) {
        const top = g.items[0];
        if (g.items.length === 1) { els.push(row(top, top.label)); continue; }
        els.push(row(top, `${g.label} ×${g.items.length}`, false, g));
        if (g.open) for (const e of g.items) els.push(row(e, e.label, true));
      }
      list.replaceChildren(...els);
    };
    build();
    list.addEventListener('pointerleave', () => {
      clearTimeout(timer);
      for (const r of rows) r.el.classList.remove('newer');
      this.endHistoryPreview();
    });
    tick = setInterval(() => { for (const r of rows) r.time.textContent = historyAgo(r.e.time); }, 5000);
    showMenu([{ content: list }], { anchor: btn }, { cls: 'menu-history', label: '작업 내역', toggle: btn,
      onClose: () => {
        clearTimeout(timer);
        clearInterval(tick);
        this.endHistoryPreview();
        btn.setAttribute('aria-expanded', 'false');
      } });
  }

  // 작업 내역 미리 보기: 실행 취소 기록과 복구 파일은 건드리지 않고 화면만 그 시점으로 바꾼다.
  previewHistory(state) {
    if (!this.historyPreview) this.historyPreview = { model: this.model, cur: this.cur, top: this.viewer.scroller.scrollTop };
    if (this.model === state) return;
    this.model = state;
    this.cur = clamp(this.cur, 0, Math.max(0, state.pages.length - 1));
    this.emit('model');
  }

  endHistoryPreview() {
    const saved = this.historyPreview;
    if (!saved) return;
    this.historyPreview = null;
    if (this.model !== saved.model) {
      this.model = saved.model;
      this.cur = saved.cur;
      this.emit('model');
      this.emit('cur', 'model');
    }
    this.viewer.scroller.scrollTop = saved.top;
  }

  jumpHistory(target) {
    if (this.saving) return;
    this.endHistoryPreview();
    if (target === this.model) return;
    const backward = this.undoStack.includes(target);
    const from = backward ? this.undoStack : this.redoStack;
    const to = backward ? this.redoStack : this.undoStack;
    if (!from.includes(target)) return;
    this.viewer.an.cancelEdit();
    let state = this.model;
    while (state !== target) {
      to.push(state);
      state = from.pop();
    }
    this.setModel(state);
  }

  // 큰 변경 뒤 하단 바에 되돌리기 버튼을 보여 준다.
  undoToast(text) {
    const mark = this.model;
    toast(text, { kind: 'plain', timeout: 7000, actions: [{ label: '실행 취소', onClick: () => { if (this.model === mark) this.undo(); } }] });
  }

  mapPages(ids, fn, label) {
    const set = ids instanceof Set ? ids : new Set(ids);
    if (!set.size) return false;
    return this.commit(m => Object.assign({}, m, { pages: m.pages.map(p => set.has(p.id) ? fn(p) : p) }), false, label);
  }

  rotate(ids, delta) {
    if (!ids.length) return;
    if (this.mapPages(ids, p => Object.assign({}, p, { rot: (((p.rot || 0) + delta) % 360 + 360) % 360 }), '페이지 회전')) {
      telemetry?.metric('use', 'organize.op.rotate');
      telemetry?.metric('use', 'organize.pages.' + bucketCount(ids.length));
    }
  }

  remove(ids) {
    const set = new Set(ids);
    if (!set.size) return;
    if (set.size >= this.model.pages.length) {
      alertBox('삭제할 수 없습니다', '문서에는 한 페이지 이상 남아 있어야 합니다.');
      return;
    }
    if (this.commit(m => Object.assign({}, m, { pages: m.pages.filter(p => !set.has(p.id)) }), false, '페이지 삭제')) {
      telemetry?.metric('use', 'organize.op.delete');
      telemetry?.metric('use', 'organize.pages.' + bucketCount(set.size));
      this.undoToast(`${set.size}페이지를 삭제했습니다`);
    }
  }

  duplicate(ids) {
    const set = new Set(ids);
    if (!set.size) return;
    if (this.commit(m => {
      const pages = [];
      for (const p of m.pages) {
        pages.push(p);
        if (set.has(p.id)) pages.push(Object.assign({}, p, { id: uid('p'), marks: p.marks.map(k => Object.assign({}, k, { id: uid('m') })) }));
      }
      return Object.assign({}, m, { pages });
    }, false, '페이지 복제')) {
      telemetry?.metric('use', 'organize.op.dup');
      telemetry?.metric('use', 'organize.pages.' + bucketCount(set.size));
    }
  }

  // ids: 옮길 페이지, index: 나머지 페이지 기준 삽입 위치
  move(ids, index) {
    const set = new Set(ids);
    const moving = this.model.pages.filter(p => set.has(p.id));
    const rest = this.model.pages.filter(p => !set.has(p.id));
    const pages = [...rest.slice(0, index), ...moving, ...rest.slice(index)];
    if (pages.every((p, i) => p === this.model.pages[i])) return;
    if (this.commit(m => Object.assign({}, m, { pages }), false, '페이지 이동')) {
      telemetry?.metric('use', 'organize.op.move');
      telemetry?.metric('use', 'organize.pages.' + bucketCount(moving.length));
    }
  }

  async makeBlankPage(size) {
    const src = await this.addSourceBytes(null, { path: '', name: '빈 페이지', kind: 'blank', imgOpts: { size } });
    return this.makePages(src)[0];
  }

  async insertBlankAdjacent(ids, before) {
    if (this.jobs || this.saving || this.loading) return false;
    const targets = this.model.pages.filter(p => ids.includes(p.id));
    if (!targets.length) return false;
    this.jobBegin();
    try {
      const blanks = new Map();
      for (const p of targets) blanks.set(p.id, await this.makeBlankPage(dispSize(p)));
      if (this.disposed || targets.some(p => this.pageById(p.id) !== p)) return false;
      const pages = this.model.pages.flatMap(p => {
        const blank = blanks.get(p.id);
        return blank ? (before ? [blank, p] : [p, blank]) : [p];
      });
      if (!this.commit(m => ({ ...m, pages }), false, '페이지 삽입')) return false;
      telemetry?.metric('use', 'organize.op.insert');
      telemetry?.metric('use', 'organize.pages.' + bucketCount(blanks.size));
      const added = [...blanks.values()].map(p => p.id);
      this.setSel(added);
      this.jump(this.indexOf(added[0]));
      return true;
    } catch (e) {
      if (e.code !== 'CANCELED') saver.explainError('삽입하지 못했습니다', e);
      return false;
    } finally {
      this.jobEnd();
    }
  }

  // kind: 'pdf' | 'image' | 'blank' | null(확장자로 판단)
  async insertFiles(at, kind, paths) {
    if (this.saving) return false;
    if (kind !== 'blank' && !paths) {
      paths = await window.native.openDialog({
        title: kind === 'image' ? '삽입할 이미지 선택' : '삽입할 PDF 선택', multi: true,
        filters: kind === 'image' ? [{ name: '이미지', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp'] }] : [{ name: 'PDF 문서', extensions: ['pdf'] }]
      });
    }
    if (kind !== 'blank' && (!paths || !paths.length)) return false;
    this.jobBegin();
    try {
      const n = this.model.pages.length;
      at = clamp(at, 0, n);
      const ref = this.model.pages[clamp(at - 1, 0, n - 1)];
      const size = ref ? dispSize(ref) : [595.28, 841.89];
      const added = [];
      if (kind === 'blank') {
        added.push(await this.makeBlankPage(size));
      } else {
        for (const path of paths) {
          const k = kind || (isImagePath(path) ? 'image' : 'pdf');
          const { bytes, stamp } = await readSourceFile(path);
          const src = await this.addSourceBytes(bytes, { path, kind: k, stamp, imgOpts: k === 'image' ? { size } : null });
          added.push(...this.makePages(src));
        }
      }
      if (!added.length) return false;
      if (!this.commit(m => Object.assign({}, m, { pages: [...m.pages.slice(0, at), ...added, ...m.pages.slice(at)] }), false, '페이지 삽입')) return false;
      this.sel = new Set(added.map(p => p.id));
      this.emit('sel');
      this.setCur(at);
      return true;
    } catch (e) {
      if (e.code !== 'CANCELED') saver.explainError('삽입하지 못했습니다', e);
      return false;
    } finally {
      this.jobEnd();
    }
  }

  // ───────────── 주석·마스킹 ─────────────
  // 파일에 원래 있던 주석(base)과 이번에 넣은 마크를 한 목록으로. ref.base가 있으면 원본 주석.
  marksOf(p) {
    const out = [];
    const info = this.infoCached(p);
    if (info && info.annots) {
      info.annots.forEach((a, k) => {
        if (!a || (p.bdel && p.bdel[k])) return;
        out.push({ mark: a, ref: { id: 'b' + k, base: k } });
      });
    }
    for (const m of p.marks) out.push({ mark: m, ref: { id: m.id, base: null } });
    return out;
  }

  // 점 (x,y)에 닿는 가장 위 마크. types: 찾을 종류(없으면 전부), r: 여유 반경
  markAt(p, x, y, types, r = 1) {
    const list = this.marksOf(p);
    for (let i = list.length - 1; i >= 0; i--) {
      const mk = list[i].mark;
      if (types && !types.includes(mk.type)) continue;
      if (markHit(mk, x, y, r)) return list[i];
    }
    return null;
  }

  findMark(p, refId) {
    return this.marksOf(p).find(e => e.ref.id === refId) || null;
  }

  addMark(pageId, mark, opts = {}) {
    const mk = Object.assign({}, mark, { id: uid('m') });
    // 마스킹은 어느 경로(글자·박스·사진·선택 바)로 만들어도 지금 고른 마스킹펜 색을 쓴다.
    if (mk.type === 'mask' && !mk.color) mk.color = hexToRgb(this.maskColor);
    const label = mk.type === 'ink' ? (mk.hl ? MARK_HISTORY.hl : '펜 그리기') : (mk.type === 'stamp' && mk.image) ? '이미지 삽입' : MARK_HISTORY[mk.type];
    this.mapPages([pageId], p => Object.assign({}, p, { marks: [...p.marks, mk] }), label);
    const annotKey = mk.type === 'ink' ? (mk.hl ? 'hl' : 'pen') : ['hl', 'ul', 'st', 'shape'].includes(mk.type) ? mk.type : null;
    if (annotKey && !opts.skipTelemetry) telemetry?.metric('use', `annot.${annotKey}.apply`);
    return { id: mk.id, base: null };
  }

  removeMark(pageId, ref) {
    this.removeMarks(pageId, [ref]);
  }

  removeMarks(pageId, refs) {
    if (!refs.length) return;
    const pageObj = this.pageById(pageId);
    const info = pageObj ? this.infoCached(pageObj) : null;
    for (const ref of refs) {
      const mk = ref.base == null ? pageObj?.marks.find(m => m.id === ref.id) : info?.annots?.[ref.base];
      const ak = mk?.type === 'ink' ? (mk.hl ? 'hl' : 'pen') : ['hl', 'ul', 'st', 'shape'].includes(mk?.type) ? mk.type : null;
      if (ak) telemetry?.metric('use', `annot.${ak}.remove`);
    }
    const ids = new Set(refs.filter(r => r.base == null).map(r => r.id));
    const bases = refs.filter(r => r.base != null).map(r => r.base);
    this.mapPages([pageId], p => {
      const q = Object.assign({}, p);
      if (ids.size) q.marks = p.marks.filter(m => !ids.has(m.id));
      if (bases.length) { q.bdel = Object.assign({}, p.bdel); for (const b of bases) q.bdel[b] = true; }
      return q;
    }, '주석 삭제');
  }

  // 마크 고치기. 원본 주석이면 "원본 삭제 + 새 마크"로 바꾼다. 바뀐 ref를 돌려준다.
  updateMark(pageId, ref, patch) {
    let out = ref;
    const p = this.pageById(pageId);
    const kind = ref.base == null ? p?.marks.find(m => m.id === ref.id)?.type : this.infoCached(p)?.annots?.[ref.base]?.type;
    const label = kind === 'textedit' ? MARK_HISTORY.textedit : kind === 'note' ? '메모 수정' : kind === 'stamp' ? '도장 수정' : '주석 수정';
    const ak = kind === 'ink' ? 'pen' : ['hl', 'ul', 'st', 'shape'].includes(kind) ? kind : null;
    if (ak) telemetry?.metric('use', `annot.${ak}.change`);
    this.mapPages([pageId], p => {
      if (ref.base != null) {
        const info = this.infoCached(p);
        const base = info && info.annots && info.annots[ref.base];
        if (!base) return p;
        const mk = Object.assign({}, base, patch, { id: uid('m') });
        out = { id: mk.id, base: null };
        return Object.assign({}, p, { bdel: Object.assign({}, p.bdel, { [ref.base]: true }), marks: [...p.marks, mk] });
      }
      return Object.assign({}, p, { marks: p.marks.map(m => m.id === ref.id ? Object.assign({}, m, patch) : m) });
    }, label);
    return out;
  }

  maskCount() {
    let n = 0;
    for (const p of this.model.pages) for (const m of p.marks) if (m.type === 'mask') n++;
    return n;
  }

  clearMasks() {
    const n = this.maskCount();
    if (!n) return;
    this.commit(m => Object.assign({}, m, {
      pages: m.pages.map(p => p.marks.some(k => k.type === 'mask') ? Object.assign({}, p, { marks: p.marks.filter(k => k.type !== 'mask') }) : p)
    }), false, '마스킹 해제');
    telemetry?.metric('use', 'mask.res.cleared');
    this.undoToast(`마스킹 ${n}곳을 해제했습니다`);
  }

  // ───────────── 텍스트 ─────────────
  infoCached(p) {
    if (!p) return null;
    const key = sourceKey(p);
    return this.ocrPages.get(key)?.info || this.infos.get(key) || null;
  }

  getInfo(p) {
    const key = sourceKey(p);
    const c = this.infoCached(p);
    if (c) return Promise.resolve(c);
    let pend = this.infoPending.get(key);
    if (pend) return pend;
    const eng = this.engine;
    pend = eng.call('pageInfo', { src: p.src, idx: p.idx }).then(info => {
      if (eng !== this.engine) return null;
      this.infoPending.delete(key);
      indexInfo(info);
      this.scanPages.set(key, info.scan);
      this.infos.set(key, info);
      if (this.infos.size > 120) this.infos.delete(this.infos.keys().next().value);
      const restored = this.ocrPages.get(key);
      if (restored) restored.info = restored.data ? mergeOcr(info, restored.data) : info;
      this.emit('info', key);
      return restored?.info || info;
    }, () => { if (eng === this.engine) this.infoPending.delete(key); return null; });
    this.infoPending.set(key, pend);
    return pend;
  }

  async findOnPage(p, spec) {
    const ocr = this.ocrPages.get(sourceKey(p));
    if (ocr) {
      const info = await this.getInfo(p);
      if (info) {
        if (!spec.account) return findText(info, spec);
        const { chars, rects, lineOf, maskMetrics, maskOcrFrame } = info;
        return this.engine.call('find', { src: p.src, idx: p.idx, spec, text: { chars, rects, lineOf, maskMetrics, maskOcrFrame } });
      }
    }
    return this.engine.call('find', { src: p.src, idx: p.idx, spec });
  }

  async isScanPage(p) {
    const key = sourceKey(p);
    if (this.ocrPages.has(key)) return false;
    if (this.scanPages.has(key)) return this.scanPages.get(key);
    const eng = this.engine;
    const scan = await eng.call('scanPage', { src: p.src, idx: p.idx });
    if (eng === this.engine) this.scanPages.set(key, scan);
    return scan;
  }

  // 텍스트 수정에서도 호출할 수 있다. 마스킹펜은 누른 쪽부터 확인한다.
  offerOcr(page = null, ids = null) {
    if ((!ids && this.ocrDeclined) || this.loading || this.engine.dead || this.ocrTask) return this.ocrTask?.promise;
    const task = { stopped: false, changed: false };
    this.ocrTask = task;
    task.promise = this.runOcr(task, page, ids).catch(e => {
      if (!task.stopped && this.active) errorBox('글자 인식', e);
    }).finally(() => {
      this.ocrTask = null;
      this.viewer.showOcrProgress();
      if (task.changed && !this.engine.dead) this.emit('ocr');
    });
    return task.promise;
  }

  async runOcr(task, page, ids) {
    const pages = ids ? this.model.pages.filter(p => ids.includes(p.id)) : this.model.pages, cur = ids ? 0 : this.cur;
    const unique = new Map();
    for (const p of [...pages.slice(cur), ...pages.slice(0, cur)]) {
      const key = sourceKey(p);
      if (!unique.has(key)) unique.set(key, p);
    }
    if (page) {
      if (!await this.isScanPage(page)) return;
    } else {
      let scan = false;
      for (const p of unique.values()) {
        if (task.stopped || !this.active) return;
        if (await this.isScanPage(p)) { scan = true; break; }
      }
      if (!scan) return;
    }
    if (task.stopped || !this.active) return;
    const native = window.native.ocr;
    const available = await native.available();
    if (task.stopped || !this.active) return;
    const unavailable = reason => {
      this.ocrUnavailable = true;
      telemetry?.metric('use', 'ocr.offer.unavail');
      if (this.active) return alertBox('이 PC에서는 글자 인식을 쓸 수 없습니다', reason);
    };
    if (!available.available) return unavailable(available.reason);
    this.ocrUnavailable = false;

    const ok = await confirmBox('글자 인식', h('p', { class: 'dlg-text' },
      '글자가 없는 스캔 문서입니다. 글자를 인식할까요?', h('br'),
      `${ids ? '선택한 페이지' : '문서 전체'}(${pages.length}페이지)를 인식하며, 그동안에도 문서를 볼 수 있습니다.`), '인식');
    if (task.stopped) return;
    if (!ok) {
      telemetry?.metric('use', 'ocr.offer.decline');
      if (!ids) this.ocrDeclined = true;
      return;
    }
    telemetry?.metric('use', 'ocr.offer.accept');

    const scans = [];
    for (const p of unique.values()) {
      if (task.stopped) return;
      if (await this.isScanPage(p)) scans.push(p);
    }
    return this.ocrLoop(task, scans, new Set(), unavailable);
  }

  // 글자 인식 패널: 고른 쪽만 인식한다(묻지 않음). force면 이미 인식했거나 글자가 있는 쪽도 다시 인식한다.
  recognizePages(pages, force = false) {
    if (this.saving) return;
    if (this.loading || this.engine.dead) return null;
    if (this.ocrTask) return this.ocrTask.promise;
    const task = { stopped: false, changed: false };
    this.ocrTask = task;
    task.promise = (async () => {
      const available = await window.native.ocr.available();
      const unavailable = reason => {
        this.ocrUnavailable = true;
        if (this.active) return alertBox('이 PC에서는 글자 인식을 쓸 수 없습니다', reason);
      };
      if (!available.available) return unavailable(available.reason);
      const unique = new Map();
      for (const p of pages) if (!unique.has(sourceKey(p))) unique.set(sourceKey(p), p);
      const todo = [], textPages = new Set();
      for (const p of unique.values()) {
        if (task.stopped) return;
        const key = sourceKey(p), done = this.ocrPages.has(key);
        const scan = done ? this.scanPages.get(key) !== false : await this.isScanPage(p);
        if (!scan && !force) continue;
        if (done && !force) continue;
        if (!scan) textPages.add(key);
        todo.push(p);
      }
      if (!todo.length) { toast(force ? '인식할 페이지가 없습니다' : '인식할 스캔 페이지가 없습니다 · 이미 인식했거나 글자가 있는 페이지입니다', { kind: 'plain' }); return; }
      return this.ocrLoop(task, todo, textPages, unavailable);
    })().catch(e => {
      if (!task.stopped && this.active) errorBox('글자 인식', e);
    }).finally(() => {
      this.ocrTask = null;
      this.viewer.showOcrProgress();
      this.emit('ocrprogress');
      if (task.changed && !this.engine.dead) this.emit('ocr');
    });
    return task.promise;
  }

  // ───────────── 스캔 문서를 열면 저절로 ─────────────
  // ① 쪽마다 방향을 작은 그림으로 빠르게 확인(쪽마다 방향이 다를 수 있음) → 돌아간 쪽이 있으면 알림
  // ② 30쪽 이하면 보고 있는 쪽부터 뒤에서 글자 인식(아래 쪽 표시줄에 진행, 멈춤 가능)
  async autoScan() {
    if (this.autoScanStarted || this.disposed || this.loading || this.engine.dead || !this.path) {
      this.recordDocKind();
      return;
    }
    if (this.app.settings.autoScan === false) {
      this.recordDocKind();
      return;
    }
    this.autoScanStarted = true;
    const eng = this.engine, gone = () => this.disposed || this.engine !== eng;
    const unique = new Map();
    for (const p of this.model.pages) if (!unique.has(sourceKey(p))) unique.set(sourceKey(p), p);
    const all = [...unique.values()];
    if (all.length > AUTO_ORIENT_MAX) {
      this.recordDocKind();
      return;
    }
    const curKey = sourceKey(this.model.pages[this.cur] || all[0]);
    const at = Math.max(0, all.findIndex(p => sourceKey(p) === curKey));
    const ordered = [...all.slice(at), ...all.slice(0, at)];
    const scans = [];
    for (let i = 0; i < ordered.length; i++) {
      if (gone()) return;
      try { if (await this.isScanPage(ordered[i])) scans.push(ordered[i]); } catch (e) { /* 확인 못 한 쪽은 건너뜀 */ }
      // 앞의 몇 쪽이 모두 글자 있는 쪽이면 스캔 문서가 아닌 것으로 본다(보통 PDF에서 엔진을 오래 붙잡지 않게)
      if (i === 4 && !scans.length) {
        this.recordDocKind();
        return;
      }
    }
    this.recordDocKind(scans.length > all.length / 2 ? 'scan' : this.docKind);
    if (!scans.length || gone()) return;
    const status = await window.native.ocr.available().catch(() => null);
    if (!status?.available || gone()) return;
    const muted = (this.app.settings.orientMuted || []).includes(this.path.toLowerCase());
    const turns = new Map();
    if (!muted) {
      for (const p of scans) {
        if (gone() || this.autoScanStop) return;
        const rotation = await this.detectTurn(p).catch(() => 0);
        if (rotation) turns.set(sourceKey(p), { rotation, rot: p.rot || 0 });
      }
      if (gone()) return;
      if (turns.size) this.offerTurns(turns);
    }
    this.autoOcrAllowed = scans.length <= AUTO_OCR_MAX;
    if (this.autoOcrAllowed && !this.autoScanStop) {
      // 돌아간 쪽은 바르게 돌린 뒤에 인식한다(그대로 두면 인식하지 않음)
      this.autoRecognize(scans.filter(p => !turns.has(sourceKey(p))).map(p => sourceKey(p)));
    }
  }

  // 작은 그림으로 0°·180°를 읽어 보고, 글자가 적게 읽히면 90°·270°도 읽어 가장 잘 읽히는 방향을 고른다
  async detectTurn(p) {
    const ocr = window.native.ocr, rot = p.rot || 0, frame = { w: p.w, h: p.h, rot };
    const scale = 1400 / Math.max(p.w, p.h);
    const read = async rotation => {
      const { bytes } = await this.engine.call('ocrPng', { src: p.src, idx: p.idx, rot: (rot + rotation) % 360, box: pageBox(frame), scale });
      return { rotation, result: await ocr.recognize(bytes.buffer).catch(() => null) };
    };
    const results = [await read(0), await read(180)];
    const letters = r => (r.result?.lines || []).reduce((n, l) => n + (l.words || []).reduce((m, w) => m + (w.text || '').length, 0), 0);
    if (Math.max(letters(results[0]), letters(results[1])) < 40) results.push(await read(90), await read(270));
    // 저절로 묻는 것이므로 글자가 충분히 읽히고 다른 방향보다 뚜렷이 나을 때만
    return scanOcrChoice(results, { minLetters: 30, minWords: 6, margin: 0.25 }).rotation;
  }

  offerTurns(turns) {
    if (!this.active) { this.pendingTurns = turns; return; }
    const nums = this.model.pages.flatMap((p, i) => { const f = turns.get(sourceKey(p)); return f && (p.rot || 0) === f.rot ? [i + 1] : []; });
    if (!nums.length) return;
    const list = nums.length <= 5 ? ` (${nums.join('·')}쪽)` : '';
    this.turnToast?.dismiss();
    this.turnsShown = turns;
    this.turnToast = toast(`방향이 돌아간 쪽이 ${nums.length}쪽 있어요${list}. 바르게 돌릴까요?`, {
      kind: 'plain', persistent: true, actions: [
        { label: '바르게 돌리기', onClick: () => this.applyTurns(turns) },
        { label: '그대로', onClick: () => { this.turnToast = null; } },
        { label: '이 문서에서 묻지 않기', onClick: () => this.muteTurns() }
      ]
    });
  }

  applyTurns(turns) {
    this.turnToast = null;
    const ids = [], by = new Map();
    for (const p of this.model.pages) {
      const f = turns.get(sourceKey(p));
      if (f && (p.rot || 0) === f.rot) { ids.push(p.id); by.set(p.id, f.rotation); }
    }
    if (!ids.length) return;
    this.mapPages(ids, p => Object.assign({}, p, { rot: ((p.rot || 0) + by.get(p.id)) % 360 }), '페이지 방향 바로잡기');
    this.undoToast(`${ids.length}페이지의 방향을 바로잡았습니다`);
    // 바르게 돌린 쪽도 이어서 글자를 인식한다
    if (this.autoOcrAllowed && !this.autoScanStop) {
      const keys = [...new Set(ids.map(id => sourceKey(this.model.pages[this.indexOf(id)])))];
      (this.ocrTask?.promise || Promise.resolve()).then(() => this.autoRecognize(keys));
    }
  }

  muteTurns() {
    this.turnToast = null;
    const list = (this.app.settings.orientMuted || []).filter(x => x !== this.path.toLowerCase());
    this.app.saveSetting('orientMuted', [this.path.toLowerCase(), ...list].slice(0, 300));
  }

  // 저절로 하는 글자 인식. 고른 쪽(원본 쪽 키)을 차례로, 이미 인식한 쪽은 건너뛴다
  autoRecognize(keys) {
    if (!keys.length || this.ocrTask || this.saving || this.loading || this.engine.dead || this.disposed || this.autoScanStop) return;
    const pages = keys.map(k => this.model.pages.find(p => sourceKey(p) === k)).filter(p => p && !this.ocrPages.has(sourceKey(p)));
    if (!pages.length) return;
    const task = { stopped: false, changed: false, auto: true };
    this.ocrTask = task;
    task.promise = this.ocrLoop(task, pages, new Set(), () => { this.ocrUnavailable = true; })
      .catch(() => {})
      .finally(() => {
        this.ocrTask = null;
        this.viewer.showOcrProgress();
        this.emit('ocrprogress');
        if (task.changed && !this.engine.dead) this.emit('ocr');
      });
    return task.promise;
  }

  // 인식 결과 지우기(그 쪽은 다시 스캔 상태로)
  clearOcr(p) {
    const key = sourceKey(p);
    this.ocrAuto.delete(key);
    if (!this.ocrPages.delete(key)) return;
    this.emit('info', key);
    this.emit('ocr');
    this.refreshUi();
  }

  // textPages: 글자가 있는 쪽을 다시 인식할 때는 원래 글자 대신 인식한 글자로 찾기·복사한다.
  async ocrLoop(task, scans, textPages, unavailable) {
    if (!scans.length) return;
    const measure = telemetry?.begin('ocr');
    const stat = { engineRecorded: false, hit: 0, processed: 0 };
    try {
      const complete = await this.recognizeScans(task, scans, textPages, unavailable, stat);
      measure?.(task.stopped ? 'cancel' : complete ? 'done' : 'fail', this.fileSize, scans.length);
      if (stat.processed > 0) {
        telemetry?.metric('use', 'ocr.hit.' + bucketRatio(stat.hit, stat.processed));
      }
      if (task.stopped) {
        telemetry?.metric('use', 'ocr.partial.' + bucketRatio(stat.processed, scans.length));
      }
    } catch (error) {
      measure?.(task.stopped ? 'cancel' : 'fail');
      throw error;
    }
  }

  async recognizeScans(task, scans, textPages, unavailable, stat) {
    const native = window.native.ocr;
    let t0 = performance.now(), doneCount = 0;
    // 쪽당 걸린 시간을 기억해 찾기 창의 「예상 소요 시간」에 쓴다.
    const remember = () => {
      if (doneCount < 1) return;
      const ms = (performance.now() - t0) / doneCount, prev = this.app.settings.ocrMsPerPage;
      this.app.saveSetting('ocrMsPerPage', Math.round(prev ? prev * 0.5 + ms * 0.5 : ms));
    };
    for (let i = 0; i < scans.length; i++) {
      if (i && i % 10 === 0) { remember(); t0 = performance.now(); doneCount = 0; }
      if (task.stopped) return;
      const p = scans[i], key = sourceKey(p);
      this.viewer.showOcrProgress(i + 1, scans.length);
      this.emit('ocrprogress', i + 1, scans.length);
      if (this.ocrPages.has(key)) { this.ocrPages.delete(key); this.emit('info', key); }
      let info = await this.getInfo(p);
      if (!info || task.stopped) return;
      if (textPages.has(key)) info = { ...info, chars: '', rects: new Float32Array(0), lines: new Float32Array(0),
        lineOf: new Int32Array(0), colors: new Uint32Array(0), maskMetrics: null };
      const frame = { w: p.w, h: p.h, rot: p.rot || 0 };
      const scale = 2800 / Math.max(p.w, p.h);
      const { bytes, offset } = await this.engine.call('ocrPng', { src: p.src, idx: p.idx, rot: frame.rot, box: pageBox(frame), scale });
      if (task.stopped) return;
      const pageT0 = performance.now();
      const result = await native.recognize(bytes.buffer);
      if (task.stopped) return;
      if (!result.ok) {
        if (result.available === false) {
          telemetry?.metric('use', 'ocr.engine.none');
          unavailable(result.reason);
          return false;
        }
        throw new Error(result.reason);
      }
      if (stat && !stat.engineRecorded) {
        stat.engineRecorded = true;
        telemetry?.metric('use', result.korean ? 'ocr.engine.ko' : 'ocr.engine.profile');
      }
      telemetry?.ms('ocr', performance.now() - pageT0);
      const lines = result.lines.map(line => line.words.filter(w => w.text && w.w > 0 && w.h > 0).map(w => ({
        text: w.text,
        rect: [(w.x + offset[0]) / scale, (w.y + offset[1]) / scale,
          (w.x + w.w + offset[0]) / scale, (w.y + w.h + offset[1]) / scale]
      }))).filter(line => line.length);
      if (stat) {
        stat.processed++;
        if (lines.length) stat.hit++;
      }
      const data = lines.length ? { page: frame, lines, angle: result.angle } : null;
      if (!data && textPages.has(key)) { this.emit('info', key); continue; } // 글자 있는 쪽은 원래 글자를 그대로 둔다.
      this.ocrPages.set(key, { data, info: data ? mergeOcr(info, data) : info });
      if (task.auto) this.ocrAuto.add(key); else this.ocrAuto.delete(key);
      doneCount++;
      this.emit('ocrprogress', i + 1, scans.length);
      if (data) {
        task.changed = true;
        this.emit('info', key);
        this.refreshUi();
      }
    }
    remember();
    return true;
  }

  // 아직 인식하지 않은 스캔 쪽(같은 원본 쪽은 하나만). 찾기 창의 글자 인식 안내에서 쓴다.
  async pendingScanPages() {
    const unique = new Map();
    for (const p of this.model.pages) if (!unique.has(sourceKey(p))) unique.set(sourceKey(p), p);
    const out = [];
    for (const [key, p] of unique) {
      if (this.ocrPages.has(key)) continue;
      try { if (await this.isScanPage(p)) out.push(p); } catch (e) { /* 확인 못 한 쪽은 건너뛴다 */ }
    }
    return out;
  }

  // 예상 소요 시간(초). 기억해 둔 쪽당 시간이 없으면 1.5초로 잡는다.
  ocrSeconds(n) {
    return Math.max(1, Math.round(n * (this.app.settings.ocrMsPerPage || 1500) / 1000));
  }

  // byUser: 사람이 「중지」를 눌렀으면 이 문서에서는 다시 저절로 인식하지 않는다(저장 등으로 멈춘 것은 아님)
  stopOcr(byUser = false) {
    if (byUser) this.autoScanStop = true;
    if (!this.ocrTask) return;
    this.ocrTask.stopped = true;
    this.viewer.showOcrProgress();
  }

  setTextSel(s) {
    if (!s && !this.textSel) return;
    this.textSel = s;
    this.emit('textsel');
  }

  selRange() {
    const s = this.textSel;
    if (!s || s.mask || s.draft) return null;
    const p = this.pageById(s.pageId), info = this.infoCached(p);
    if (!p || !info) return null;
    const lo = Math.min(s.a, s.b), hi = Math.max(s.a, s.b);
    if (hi <= lo) return null;
    return { p, info, lo, hi };
  }

  copySelection() {
    const r = this.selRange();
    if (!r) return false;
    window.native.copyText(r.info.chars.slice(r.lo, r.hi).replace(/\n/g, '\r\n'));
    return true;
  }

  // type: 'hl' | 'ul' | 'st' | 'mask'
  markSelection(type) {
    const r = this.selRange();
    if (!r) return;
    const rects = rangeRects(r.info, r.lo, r.hi, type === 'mask' ? 0.6 : 0);
    if (!rects.length) return;
    this.setTextSel(null);
    if (type === 'mask') {
      this.addMark(r.p.id, { type: 'mask', rects });
      telemetry?.metric('use', 'mask.mode.manual');
    }
    else if (type === 'hl') this.addMark(r.p.id, { type: 'hl', rects, color: hexToRgb(this.hlPen.color), opacity: 1, hl: true, text: '' });
    else {
      this.groupUndo(() => {
        for (const [color, rects] of rectsByTextColor(r.info, r.lo, r.hi)) this.addMark(r.p.id, { type, rects, color, text: '' }, { skipTelemetry: true });
      });
      if (type === 'ul' || type === 'st') telemetry?.metric('use', `annot.${type}.apply`);
    }
  }

  async selectAllText() {
    const p = this.model.pages[this.cur];
    if (!p) return;
    const info = await this.getInfo(p);
    if (info && info.chars.length) this.setTextSel({ pageId: p.id, a: 0, b: info.chars.length });
  }

  async saveImageAt(p, n) {
    telemetry?.metric('use', 'images.act.save1');
    try {
      const r = await this.engine.call('extractImage', { src: p.src, idx: p.idx, n });
      const def = await saver.defaultSavePath(this.app, dirName(this.path), `${stripExt(this.name)}_이미지.png`);
      const file = await window.native.saveDialog({ title: '이미지 저장', defaultPath: def, filters: [{ name: 'PNG 이미지', extensions: ['png'] }] });
      if (!file) { telemetry?.metric('use', 'images.res.cancel'); return; }
      const w = await window.native.write(file, r.bytes);
      if (!w.ok) { telemetry?.metric('use', 'images.res.fail'); return saver.explainError('저장하지 못했습니다', w); }
      telemetry?.metric('use', 'images.res.done');
      saver.rememberSaveDir(this.app, dirName(file));
      saver.doneToast(this, '이미지를 저장했습니다', file);
    } catch (e) {
      telemetry?.metric('use', 'images.res.fail');
      errorBox('이미지를 저장하지 못했습니다', e);
    }
  }

  async copyImageAt(p, n) {
    telemetry?.metric('use', 'images.act.copy1');
    try {
      const r = await this.engine.call('extractImage', { src: p.src, idx: p.idx, n });
      const okv = await window.native.copyImage(r.bytes);
      telemetry?.metric('use', okv ? 'images.res.done' : 'images.res.fail');
      if (okv) toast('이미지를 복사했습니다');
      else toastError('이미지를 복사하지 못했습니다');
    } catch (e) {
      telemetry?.metric('use', 'images.res.fail');
      if (e.code !== 'ENGINE_TIMEOUT') alertBox('이미지를 복사하지 못했습니다', e.message);
    }
  }

  async copyImageText(p, n) {
    telemetry?.metric('use', 'images.act.ocr');
    try {
      const { bytes } = await this.engine.call('extractImage', { src: p.src, idx: p.idx, n });
      const result = await window.native.ocr.recognize(bytes.buffer);
      if (!result.ok) throw new Error(result.reason);
      telemetry?.metric('use', result.korean ? 'ocr.engine.ko' : 'ocr.engine.profile');
      const text = result.lines.map(line => line.words.map(word => word.text).join(' ')).join('\r\n').trim();
      if (text) {
        if (await window.native.copyText(text)) {
          telemetry?.metric('use', 'images.res.done');
          toast(`글자 ${Array.from(text).length}자를 복사했어요`);
        } else {
          telemetry?.metric('use', 'images.res.fail');
          toastError('글자를 복사하지 못했습니다');
        }
      } else {
        telemetry?.metric('use', 'images.res.done');
        toast('읽을 글자가 없어요', { kind: 'plain' });
      }
    } catch (e) {
      telemetry?.metric('use', 'images.res.fail');
      if (e.code !== 'ENGINE_TIMEOUT') errorBox('글자 인식', e);
    }
  }

  // ───────────── 보기 상태 ─────────────
  setCur(i, from) {
    i = clamp(i, 0, Math.max(0, this.model.pages.length - 1));
    if (i === this.cur) return;
    this.cur = i;
    this.emit('cur', from);
    this.app.rememberPage(this);
  }

  setView(patch) {
    const prev = { ...this.view };
    Object.assign(this.view, patch);
    if ('two' in patch || 'cont' in patch || 'mode' in patch) {
      if (this.view.two && this.view.two !== prev.two) telemetry?.metric('use', 'view.mode.two');
      else if (this.view.cont && this.view.cont !== prev.cont) telemetry?.metric('use', 'view.mode.cont');
      else if (!this.view.two && !this.view.cont) telemetry?.metric('use', 'view.mode.single');
    }
    this.emit('view');
    this.app.rememberView(this);
  }

  setTool(t) {
    if (this.saving && t && t !== 'select' && t !== 'hand') return;
    closePopover();
    if (!t) t = 'select';
    if (this.mode === 'grid') {
      if (this.gridMode === 'split' && !this._leavingSplit && this.split.cuts.size && this.split.dirty) {
        this.confirmLeaveSplit().then(ok => { if (ok) this.setTool(t); });
        return;
      }
      if (this.gridMode) this.setGridMode(null);
      if (t !== 'select' && t !== 'hand') this.setMode('doc');
    }
    const prev = this.tool;
    this.viewer.an.commitEdit();
    if (this.viewer.an.stamp) this.viewer.an.setStamp(null);
    this.tool = t;
    const textEdit = this.viewer.an.textEdit;
    if (prev !== t) {
      telemetry?.action(t);
      textEdit.active = false;
      if (t === 'textedit') textEdit.activate();
      else if (this.panel.tool === 'textedit') this.panel.show(null);
    }
    if (t !== 'select') this.setTextSel(null);
    if (t !== 'select' || prev !== 'select') this.viewer.an.selectObject(null);
    this.emit('tool');
    this.refreshUi();
    if (prev !== t) this.showToolHint();
  }

  setActiveTool(name) {
    this.activeTool = name;
    this.emit('tool');
  }

  setDraft(d) {
    this.draft = d;
    this.emit('draft');
  }

  draftApplies(p) {
    const d = this.draft;
    if (!d) return false;
    if (d.scope === 'cur') return this.model.pages[this.cur] === p;
    if (d.scope === 'sel') return this.sel.has(p.id);
    return true;
  }

  scopeIds(scope) {
    if (scope === 'cur') return this.model.pages[this.cur] ? [this.model.pages[this.cur].id] : [];
    if (scope === 'sel') return this.model.pages.filter(p => this.sel.has(p.id)).map(p => p.id);
    return this.model.pages.map(p => p.id);
  }

  setSel(ids) {
    this.sel = new Set(ids);
    this.emit('sel');
  }

  toggleSelectAll() {
    if (this.sel.size === this.model.pages.length) this.setSel([]);
    else this.setSel(this.model.pages.map(p => p.id));
  }

  selectRange(text) {
    const idxs = saver.parseRange(text, this.model.pages.length);
    if (!idxs) { toastError('페이지 범위를 확인해 주세요 (예: 1-3, 7)'); return; }
    this.setSel(idxs.map(i => this.model.pages[i].id));
    this.grid.ensureVisible(idxs[0]);
  }

  pickMenu() {
    const pages = this.model.pages;
    const pick = fn => () => this.setSel(pages.filter(fn).map(p => p.id));
    showMenu([
      { label: '홀수 페이지', onClick: pick((p, i) => i % 2 === 0) },
      { label: '짝수 페이지', onClick: pick((p, i) => i % 2 === 1) },
      '-',
      { label: '가로 페이지', onClick: pick(p => { const [w, hh] = dispSize(p); return w > hh; }) },
      { label: '세로 페이지', onClick: pick(p => { const [w, hh] = dispSize(p); return w <= hh; }) },
      '-',
      { label: '선택 반전', onClick: pick(p => !this.sel.has(p.id)) },
      { label: '선택 해제', disabled: !this.sel.size, onClick: () => this.setSel([]) }
    ], { anchor: this.ovPick, align: 'left' });
  }

  async confirmLeaveSplit() {
    if (this.gridMode !== 'split' || !this.split.cuts.size || !this.split.dirty || this._leavingSplit) return true;
    this._leavingSplit = true;
    try {
      const ok = await confirmBox('나눌 위치가 저장되지 않았습니다', '나눈 파일을 아직 저장하지 않았습니다. 분할 화면에서 나갈까요?', '나가기');
      if (ok) this.split.dirty = false;
      return ok;
    } finally {
      this._leavingSplit = false;
    }
  }

  setMode(mode) {
    if (this.mode === mode) return;
    if (mode === 'doc' && this.gridMode === 'split' && !this._leavingSplit && this.split.cuts.size && this.split.dirty) {
      this.confirmLeaveSplit().then(ok => { if (ok) this.setMode(mode); });
      return;
    }
    if (mode === 'grid' && this.viewer.an.stamp) this.viewer.an.setStamp(null);
    if (mode === 'grid' && ANN_TOOLS.includes(this.tool)) this.setTool('select');
    this.mode = mode;
    if (mode === 'doc') {
      if (this.gridMode) this.setGridMode(null, true);
      this.overview.hidden = true;
      this.viewer.el.hidden = false;
      this.applySide(false);
      this.viewer.onShow();
      this.viewer.showCur();
      this.sideGrid.onShow();
    } else {
      this.viewer.an.commitEdit();
      this.finder.close();
      this.viewer.el.hidden = true;
      this.overview.hidden = false;
      this.applySide(false);
      this.grid.onShow();
      this.grid.ensureVisible(this.cur);
    }
    this.emit('mode');
    this.refreshUi();
  }

  setGridMode(m, silent) {
    const next = this.gridMode === m ? null : m;
    if (!silent && this.gridMode === 'split' && next !== 'split' && !this._leavingSplit && this.split.cuts.size && this.split.dirty) {
      this.confirmLeaveSplit().then(ok => { if (ok) this.setGridMode(m, silent); });
      return;
    }
    this.gridMode = next;
    if (next && this.mode !== 'grid') this.setMode('grid');
    this.emit('gridmode');
    const pt = this.panel.tool;
    if (next) this.panel.show(next);
    else if (pt === 'insert' || pt === 'extract' || pt === 'split') this.panel.show(null, true);
    if (!silent) this.refreshUi();
  }

  // ───────────── 메뉴·정보 ─────────────
  async preparePageMenu(ids) {
    if (this.gwannae?.state || this.gwanoe?.state) return;
    const unknown = new Map();
    for (const id of ids) {
      const p = this.pageById(id);
      if (p && !this.ocrPages.has(sourceKey(p)) && !this.scanPages.has(sourceKey(p))) unknown.set(sourceKey(p), p);
    }
    await Promise.allSettled([...unknown.values()].map(p => this.isScanPage(p)));
  }

  pageMenu(ids, { nested = false } = {}) {
    if (this.gwannae?.state || this.gwanoe?.state) return this.travelPageMenu(ids);
    const n = ids.length, sfx = n > 1 ? ` (${n}페이지)` : '';
    const item = (label, icon, onClick, hint) => ({ label: label + sfx, icon, onClick, hint });
    const scans = ids.filter(id => {
      const p = this.pageById(id);
      if (!p || this.ocrPages.has(sourceKey(p))) return false;
      return this.scanPages.get(sourceKey(p)) ?? this.infoCached(p)?.scan;
    });
    const items = [
      item('PDF로 따로 저장…', 'pdf', () => saver.exportPdf(this, ids)),
      item('이미지로 따로 저장…', 'image', () => saver.exportImages(this, ids)),
      item('한글 파일로 따로 저장…', 'docText', () => saver.saveHwpx(this, null, ids)),
      n === 1 && item('이미지로 복사', 'copy', () => saver.copyPageImage(this, ids[0])),
      item(n > 1 ? '선택한 페이지 인쇄…' : '이 페이지만 인쇄…', 'print', () => this.printDirect(ids)),
      '-',
      item('시계 방향으로 회전', 'rotateCw', () => this.rotate(ids, 90), 'Ctrl+R'),
      item('반시계 방향으로 회전', 'rotateCcw', () => this.rotate(ids, -90), 'Ctrl+Shift+R'),
      '-',
      item('앞에 빈 페이지 넣기', 'docBlank', () => this.insertBlankAdjacent(ids, true)),
      item('뒤에 빈 페이지 넣기', 'docBlank', () => this.insertBlankAdjacent(ids, false)),
      item('복제', 'docCopy', () => this.duplicate(ids)),
      ...(scans.length ? ['-', item('글자 읽기(OCR)', 'text', () => this.offerOcr(null, scans))] : []),
      '-',
      item('삭제', 'delete', () => this.remove(ids))
    ];
    return nested ? { label: n > 1 ? `선택한 ${n}페이지를…` : '이 페이지를…', submenu: items } : items;
  }

  travelPageMenu(ids, { clipboard = [], primary = [], appearance = [], deletion = [] } = {}) {
    const n = ids.length;
    const sfx = n > 1 ? ` (${n}페이지)` : '';
    const page = n > 1 ? '선택한 페이지' : '이 페이지';
    const actions = [
      ...primary,
      { label: `${page} 복제` + sfx, icon: 'docCopy', onClick: () => this.duplicate(ids) },
      { label: `${page}를 PDF로 저장…` + sfx, icon: 'pdf', onClick: () => saver.exportPdf(this, ids) },
      { label: `${page}를 이미지로 저장…` + sfx, icon: 'image', onClick: () => saver.exportImages(this, ids) },
      { label: '문서 정보', icon: 'info', onClick: () => this.showInfo() },
    ];
    const looks = [
      ...appearance,
      { label: '시계 방향으로 회전' + sfx, icon: 'rotateCw', hint: 'Ctrl+R', onClick: () => this.rotate(ids, 90) },
      { label: '반시계 방향으로 회전' + sfx, icon: 'rotateCcw', hint: 'Ctrl+Shift+R', onClick: () => this.rotate(ids, -90) },
    ];
    const deletes = [
      ...deletion,
      { label: `${page} 삭제` + sfx, icon: 'delete', onClick: () => this.remove(ids) }
    ];
    return [...(clipboard.length ? [...clipboard, '-'] : []), ...actions, '-', ...looks, '-', ...deletes];
  }

  tabMenu() {
    return [
      { label: '문서 정보', icon: 'info', onClick: () => this.showInfo() },
      { label: '파일 위치 열기', icon: 'folderOpen', onClick: () => window.native.reveal(this.path) },
      { label: '저장', icon: 'save', hint: 'Ctrl+S / Alt+S', onClick: () => { this.app.activate(this); this.saveCurrent(); } }
    ];
  }

  async showInfo() {
    let info = {}, stat = {};
    try { info = await this.engine.call('info', { src: this.mainSrc }); } catch (e) { /* 무시 */ }
    try { stat = await window.native.stat(this.path); } catch (e) { /* 무시 */ }
    const p = this.model.pages[this.cur];
    const mm = v => (v / 72 * 25.4).toFixed(0);
    const [dw, dh] = p ? dispSize(p) : [0, 0];
    const meta = Object.assign({ title: info.title || '', author: info.author || '', subject: info.subject || '', keywords: info.keywords || '' }, this.model.meta || {});
    const before = Object.assign({}, meta);
    const fields = {};
    const editRow = (label, key, ph) => {
      fields[key] = h('input', { class: 'inp', type: 'text', value: meta[key], placeholder: ph || '', spellcheck: false, maxLength: 400, 'aria-label': label });
      return h('tr', null, h('th', null, label), h('td', null, fields[key]));
    };
    const row = (label, value) => value ? h('tr', null, h('th', null, label), h('td', null, String(value))) : null;
    const table = h('table', { class: 'info-table' },
      row('파일 이름', this.name), row('위치', dirName(this.path)),
      row('파일 크기', stat.exists ? fmtBytes(stat.size) + ` (${stat.size.toLocaleString()}바이트)` : ''),
      row('페이지 수', this.model.pages.length + '페이지' + (this.dirty ? ' (저장하지 않은 변경 있음)' : '')),
      row('현재 페이지 크기', p ? `${mm(dw)} × ${mm(dh)} mm` : ''),
      row('PDF 버전', info.format || ''), row('보안', info.encryption && info.encryption !== 'None' ? '암호 설정됨 (' + info.encryption + ')' : '암호 없음'),
      editRow('제목', 'title', '제목 없음'), editRow('작성자', 'author'), editRow('주제', 'subject'), editRow('키워드', 'keywords', '쉼표로 구분'),
      row('작성 프로그램', info.creator), row('PDF 변환 프로그램', info.producer),
      row('만든 날짜', pdfDate(info.created)), row('수정한 날짜', pdfDate(info.modified)));
    const v = await openDialog({
      title: '문서 정보', width: 540,
      content: h('div', null, table, h('p', { class: 'dlg-sub' }, '제목·작성자·주제·키워드는 고칠 수 있으며, 저장할 때 파일에 기록됩니다.')),
      buttons: [{ label: '적용', value: 'ok', kind: 'primary' }, { label: '파일 위치 열기', value: 'reveal' }, { label: '닫기', value: null }]
    }).result;
    if (v === 'reveal') return window.native.reveal(this.path);
    if (v !== 'ok') return;
    const next = {};
    let changed = false;
    for (const k in fields) { next[k] = fields[k].value.trim(); if (next[k] !== before[k]) changed = true; }
    if (changed) this.commit(m => Object.assign({}, m, { meta: next }), false, '문서 정보 수정');
  }

  // 저장 전에 무엇이 바뀌는지 한 줄 요약용 목록
  changeSummary() {
    const a = this.saved, b = this.model;
    const out = [];
    if (this.ocrPages.size) {
      const n = b.pages.filter(p => this.ocrPages.get(sourceKey(p))?.data).length;
      if (n) out.push(`글자 인식 ${n}페이지`);
    }
    if (a === b) return out;
    const before = new Map(a.pages.map(p => [p.id, p]));
    const now = new Set(b.pages.map(p => p.id));
    const removed = a.pages.filter(p => !now.has(p.id)).length;
    const added = b.pages.filter(p => !before.has(p.id)).length;
    let rotated = 0, cropped = 0, masks = 0, annots = 0, erased = 0;
    for (const p of b.pages) {
      const o = before.get(p.id);
      if (o && (o.rot || 0) !== (p.rot || 0)) rotated++;
      if (o && o.crop !== p.crop) cropped++;
      for (const m of p.marks) { if (m.type === 'mask') masks++; else annots++; }
      if (p.bdel) for (const k in p.bdel) erased++;
    }
    const kept = b.pages.filter(p => before.has(p.id));
    const order = a.pages.filter(p => now.has(p.id));
    const moved = kept.some((p, i) => p.id !== order[i].id);
    if (removed) out.push(`삭제 ${removed}페이지`);
    if (added) out.push(`추가 ${added}페이지`);
    if (moved) out.push('순서 변경');
    if (rotated) out.push(`회전 ${rotated}페이지`);
    if (cropped) out.push(`자르기 ${cropped}페이지`);
    if (masks) out.push(`마스킹 ${masks}곳`);
    if (annots) out.push(`주석 ${annots}개`);
    if (erased) out.push(`기존 주석 변경 ${erased}개`);
    if (b.wm.length) out.push('워터마크');
    if (b.pnum) out.push('페이지 번호');
    if (b.hf && b.hf.items.some(it => it.text.trim())) out.push('머리글·바닥글');
    if (b.meta) out.push('문서 정보');
    return out;
  }

  // ───────────── 작업 상태 ─────────────
  jobBegin() { this.jobs++; this.busyChanged(); }
  jobEnd() { this.jobs = Math.max(0, this.jobs - 1); this.busyChanged(); }

  busyChanged() {
    if (this._busyRaf) return;
    this._busyRaf = requestAnimationFrame(() => {
      this._busyRaf = 0;
      const busy = this.loading || this.jobs > 0 || this.engine.busy;
      if (busy) {
        clearTimeout(this._busyOff);
        this._busyOff = 0;
        if (!this._busyOn && !this.loadline.classList.contains('on')) {
          this._busyOn = setTimeout(() => { this._busyOn = 0; this.loadline.classList.add('on'); }, 140);
        }
      } else {
        clearTimeout(this._busyOn);
        this._busyOn = 0;
        if (!this._busyOff) this._busyOff = setTimeout(() => { this._busyOff = 0; this.loadline.classList.remove('on'); }, 160);
      }
    });
  }

  onIdle() {
    this.busyChanged();
    if (this.el.hidden || this.loading) return;
    clearTimeout(this._idleT);
    this._idleT = setTimeout(() => {
      if (this.engine.busy || this.el.hidden) return;
      if (this.viewer.idle()) return;
      (this.mode === 'grid' ? this.grid : this.sideGrid).idle();
    }, 60);
  }

  // ───────────── 탭 수명 ─────────────
  onActivate() {
    this.active = true;
    this.show();
    if (this.pendingTurns) { const t = this.pendingTurns; this.pendingTurns = null; this.offerTurns(t); }
  }

  show() {
    this.el.hidden = false;
    if (this.loading) return;
    if (this.panel.tool === 'stamp') this.panel.cur?.refresh();
    this.panel.cur?.activate?.();
    if (this.mode === 'doc') { this.viewer.onShow(); this.sideGrid.onShow(); }
    else this.grid.onShow();
    this.viewer.an.textEdit.offerOcr();
    this.fitToolbar();
    this.optbar.sync();
  }

  onDeactivate(keepVisible = false) {
    this.active = false;
    // 다른 탭에 「바르게 돌릴까요?」가 남지 않게, 다시 돌아오면 또 묻는다
    if (this.turnToast?.isConnected) { this.turnToast.dismiss(); this.turnToast = null; this.pendingTurns = this.turnsShown; }
    this.panel.cur?.closeBatch?.();
    this.panel.cur?.deactivate?.();
    this.gwannae?.overlay.hidePill();
    this.gwanoe?.overlay.hidePill();
    this.el.hidden = !keepVisible;
    this.viewer.stopAutoScroll();
    this.viewer.spaceUp(true);
    if (!keepVisible && this.viewer.an.stamp) this.viewer.an.setStamp(null);
    this.viewer.an.commitEdit();
    closePopover();
    this.optbar.sync();
  }

  async requestClose() {
    if (this.gwanoe?.state) {
      this.viewer.an.commitEdit();
      return this.gwanoe.requestClose();
    }
    if (this.gwannae?.state) {
      if (this.gwannae.exporting || this.gwannae.busy || this.gwannae.loadingEvidence) {
        toast(`${this.name} 문서에서 작업 중이라 아직 닫을 수 없습니다. 끝난 뒤 다시 닫아 주세요.`, { kind: 'plain' });
        return false;
      }
      this.viewer.an.commitEdit();
      return this.gwannae.requestClose();
    }
    if (this.job) {
      if (this.job.writing) {
        toast(`${this.name} 문서를 저장하는 중입니다. 끝난 뒤 다시 닫아 주세요.`, { kind: 'plain' });
        return false;
      }
      const action = this.job.title || '저장';
      const okv = await confirmBox('작업 중입니다', `${this.name} 문서의 ${action} 작업이 진행 중입니다. 작업을 취소하고 닫을까요?`, '취소하고 닫기', { danger: true });
      if (!okv) return false;
      const job = this.job;
      if (job?.writing) return false;
      job?.cancel();
      await job?.settled;
    }
    this.viewer.an.commitEdit();
    if (!(await this.confirmLeaveSplit())) return false;
    if (!this.dirty) return true;
    this.app.activate(this);
    const sum = this.changeSummary();
    const v = await openDialog({
      title: '변경 내용을 저장할까요?', width: 440, cancelValue: 'cancel',
      content: h('div', null,
        h('p', { class: 'dlg-text' }, h('b', null, this.name), ' 문서에 저장하지 않은 변경 내용이 있습니다.'),
        sum.length ? h('p', { class: 'dlg-sub chg' }, sum.join(' · ')) : null),
      buttons: [
        { label: '저장하고 닫기', value: 'save', kind: 'primary' },
        { label: '저장하지 않고 닫기', value: 'discard' },
        { label: '취소', value: 'cancel' }
      ]
    }).result;
    if (v === 'discard') {
      telemetry?.metric('use', 'edit.close.discard');
      if (this.maskCount() > 0) telemetry?.metric('use', 'mask.res.unexported');
      return true;
    }
    if (v === 'save') {
      const saved = await this.saveCurrent();
      telemetry?.metric('use', saved ? 'edit.close.save' : 'edit.close.cancel');
      return saved;
    }
    telemetry?.metric('use', 'edit.close.cancel');
    return false;
  }

  dispose() {
    this.disposed = true;
    this.turnToast?.dismiss();
    this.replacementEngine?.terminate();
    this.gwannae?.dispose();
    this.gwanoe?.dispose();
    this.stopOcr();
    this.tbRO.disconnect();
    this.optbar.dispose();
    this.viewer.dispose();
    this.sideGrid.dispose();
    this.grid.dispose();
    this.finder.close();
    this.panel.setGwannaeHint(false);
    this.panel.setGwanoeHint(false);
    this.panel.dispose();
    this.panel.imageCount.dispose();
    this.thumbs.clear();
    this.engine.terminate();
    this.el.remove();
  }

  // ───────────── 키보드 ─────────────
  stepToolSize(dir) {
    const name = this.tool;
    const st = name === 'pen' ? this.pen : name === 'shape' ? this.shapeStyle : name === 'hl' ? this.hlPen : name === 'eraser' ? this.eraser : null;
    if (!st) return false;
    const eraser = name === 'eraser', hl = name === 'hl';
    const key = eraser ? 'size' : 'width';
    const value = st[key];
    const step = eraser || hl ? 2 : value <= 3 ? 0.5 : 1;
    const next = clamp(value + dir * step, eraser ? 6 : hl ? 4 : 0.5, eraser ? 40 : hl ? 30 : 12);
    if (next !== value) {
      st[key] = next;
      this.saveToolSetting(name, st);
      this.viewer.showHint(eraser ? `지우개 크기 ${next}` : `굵기 ${next}pt`);
    }
    return true;
  }

  printDirect(ids = null) {
    const idxs = this.model.pages.flatMap((p, i) => !ids || ids.includes(p.id) ? [i] : []);
    const dpi = saver.printDpi(this);
    return saver.printRun(this, { idxs, dpi, layout: { layout: 'single' } }, this.printBtn.main);
  }

  saveCurrent() {
    if (this.gwannae?.state || this.gwanoe?.state) return this.saveAs();
    return saver.saveCurrent(this, this.saveBtn.main);
  }

  saveAs() {
    if (this.gwannae?.state) return this.gwannae.export(this.gwannae.missingEvidence ? 'sheet' : 'full');
    if (this.gwanoe?.state) return this.gwanoe.export('full');
    return saver.saveAs(this, this.saveBtn.main);
  }

  goToPage() {
    this.setMode('doc');
    this.viewer.pageInput.focus();
    this.viewer.pageInput.select();
  }

  handleKey(e, inText) {
    if (this.loading) return false;
    if (e.target?.closest?.('.gw-inline-edit') && ['Enter', 'Escape', 'Tab'].includes(e.key)) return false;
    const ctrl = e.ctrlKey && !e.altKey, alt = e.altKey && !e.ctrlKey, k = e.key;
    const kl = k.length === 1 ? k.toLowerCase() : k;
    const inPopup = e.target?.closest?.('.pop, .menu');
    if (inPopup && /^(Arrow|Escape$|Enter$|Home$|End$| $)/.test(k)) return false;
    if (k === 'Escape' && !e.isComposing && this.panel.cur?.closeBatch?.(true)) return true;
    if (k === 'Escape' && !e.isComposing && this.panel.cur?.dismissPreview?.()) return true;
    if (k === 'Escape' && !e.isComposing && e.keyCode !== 229 && this.viewer.an.textEdit.edit) {
      this.viewer.an.textEdit.finish(false, true);
      return true;
    }
    if (e.target?.closest?.('.optbar, .te-controls, .rail, .fbar, .bm, .bm-bar, .bm-review, .scan-clean-panel') && /^(Arrow|Enter$|Home$|End$| $)/.test(k)) return false;
    if (e.target?.closest?.('.te-controls') && ctrl &&
        ((kl === 'z' && this.viewer.an.textEdit.stepHistory(e.shiftKey ? 1 : -1)) ||
         (kl === 'y' && this.viewer.an.textEdit.stepHistory(1)))) return true;
    if (k === 'Escape' && this.viewer.an.stamp) { this.viewer.an.setStamp(null); return true; }
    if (ctrl && kl === 'v' && !inText && !inPopup && this.mode === 'doc') {
      if (this.panel.open && this.panel.tool === 'stamp') this.panel.cur.pasteShortcut();
      else this.pasteShortcut();
      return true;
    }
    if (!inText && !inPopup && this.mode === 'doc' && this.viewer.an.handleObjectKey(e, ctrl, kl)) return true;
    if (ctrl && kl === 's') { e.shiftKey && !this.gwannae?.state && !this.gwanoe?.state ? saver.saveOverwrite(this, this.saveBtn.main) : this.saveCurrent(); return true; }
    if (alt && e.code === 'KeyS') { this.saveCurrent(); return true; }
    if (ctrl && kl === 'p') { this.printDirect(); return true; }
    if (alt && !e.shiftKey && !e.metaKey && !inText) {
      if (e.code === 'KeyV') { this.saveAs(); return true; }
      if (e.code === 'KeyP') { this.printDirect(); return true; }
      if (e.code === 'KeyG') { this.goToPage(); return true; }
    }
    if (ctrl && kl === 'f') { if (this.mode !== 'doc') this.setMode('doc'); this.finder.open(); return true; }
    if (ctrl && kl === 't' && !e.shiftKey && !e.metaKey) {
      if (this.panel.tool !== 'textedit') this.panel.show('textedit');
      return true;
    }
    if (ctrl && kl === 'h') { if (this.mode !== 'doc') this.setMode('doc'); this.panel.focusBatch(); return true; }
    if (k === 'F3') { this.finder.isOpen ? this.finder.step(e.shiftKey ? -1 : 1) : this.finder.open(); return true; }
    if (ctrl && kl === 'r') {
      if (inText) return true;
      const ids = this.sel.size && (this.mode === 'grid' || this.focusArea === 'side') ? [...this.sel] : this.scopeIds('cur');
      this.rotate(ids, e.shiftKey ? -90 : 90);
      return true;
    }
    if (alt && (k === 'ArrowLeft' || k === 'ArrowRight')) { if (!inText) this.navStep(k === 'ArrowLeft' ? -1 : 1); return true; }
    if (inText) return false;
    if (ctrl && kl === 'z') { e.shiftKey ? this.redo() : this.undo(); return true; }
    if (ctrl && kl === 'y') { this.redo(); return true; }
    if (ctrl && kl === 'c') { return this.viewer.an.copyObject() || this.copySelection(); }
    if (ctrl && kl === 'a') {
      if (this.mode === 'grid' || this.focusArea === 'side') this.setSel(this.model.pages.map(p => p.id));
      else this.selectAllText();
      return true;
    }
    if (ctrl && (k === '=' || k === '+')) { this.viewer.zoomStep(1); return true; }
    if (ctrl && (k === '-' || k === '_')) { this.viewer.zoomStep(-1); return true; }
    if (ctrl && k === '0') { this.viewer.setZoom(null, 'page'); return true; }
    if (ctrl && k === '1') { this.viewer.setZoom(1, 'custom'); return true; }
    if (ctrl && k === '2') { this.viewer.setZoom(null, 'width'); return true; }
    const thumbs = this.mode === 'grid' || this.focusArea === 'side';
    const tgrid = this.mode === 'grid' ? this.grid : this.sideGrid;
    const arrow = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[k];
    if (ctrl && !alt && !e.shiftKey && arrow && thumbs && tgrid.keyMove(arrow[0], arrow[1])) return true;
    if (e.ctrlKey || e.altKey || e.metaKey) {
      if (ctrl && k === 'Home') { this.setCur(0); return true; }
      if (ctrl && k === 'End') { this.setCur(this.model.pages.length - 1); return true; }
      return false;
    }
    // 자르기 상자: Enter 적용, Esc 상자 되돌리기
    if (this.draft?.type === 'crop' && this.mode === 'doc' && (k === 'Enter' || k === 'Escape')) {
      const m = this.draft.m;
      if (k === 'Enter') { this.emit('cropapply'); return true; }
      if (m.t + m.r + m.b + m.l > 0.5) { this.setDraft(Object.assign({}, this.draft, { m: { t: 0, r: 0, b: 0, l: 0 } })); return true; }
    }
    if (k === 'Escape') {
      if (this.finder.isOpen) { this.finder.close(); return true; }
      if (this.panel.cur?.clearTypeHighlight?.()) return true;
      if (this.grid.pending) { this.grid.cancelPending(); return true; }
      if (this.viewer.an.escape()) return true;
      if (this.textSel) { this.setTextSel(null); return true; }
      if (ANN_TOOLS.includes(this.tool)) { this.setTool('select'); return true; }
      if (this.gridMode) { this.setGridMode(null); return true; }
      if (this.sel.size > 1) { this.setSel([]); return true; }
      return false;
    }
    if (k === 'Delete' || k === 'Backspace') {
      if (k === 'Delete' && this.sel.size && (this.mode === 'grid' || this.focusArea === 'side')) { this.remove([...this.sel]); return true; }
      return false;
    }
    // 썸네일을 누른 뒤(또는 페이지 보기에서) 화살표로 앞뒤 쪽을, Home·End·PageUp·PageDown으로 처음·끝·한 화면씩 고른다
    if (arrow && thumbs && tgrid.keyStep(arrow[0], arrow[1], e.shiftKey)) return true;
    const jump = { Home: 'home', End: 'end', PageUp: 'up', PageDown: 'down' }[k];
    if (jump && thumbs && tgrid.keyJump(jump, e.shiftKey)) return true;
    if (this.mode === 'grid') {
      if (k === 'Enter' && this.sel.size === 1) { this.setCur(this.indexOf([...this.sel][0])); this.setMode('doc'); return true; }
      if (kl === 'v' || k === 'ㅍ') { this.setTool('select'); return true; }
      if (kl === 'h' || k === 'ㅗ') { this.setTool('hand'); return true; }
      return false;
    }
    if (k === ']' || k === '+' || k === '=' || e.code === 'NumpadAdd') return this.stepToolSize(1);
    if (k === '[' || k === '-' || e.code === 'NumpadSubtract') return this.stepToolSize(-1);
    const toolKey = { v: 'select', 'ㅍ': 'select', h: 'hand', 'ㅗ': 'hand', p: 'pen', 'ㅔ': 'pen', i: 'hl', 'ㅑ': 'hl',
      m: 'mask', 'ㅡ': 'mask', e: 'eraser', 'ㄷ': 'eraser', u: 'shape', 'ㅕ': 'shape' }[kl];
    if (toolKey) { this.setTool(toolKey); return true; }
    if (kl === this.noteShortcut.toLowerCase() || k === 'ㅜ') { this.noteButton(); return true; }
    switch (k) {
      case 'PageDown': this.viewer.pageScroll(1); return true;
      case 'PageUp': this.viewer.pageScroll(-1); return true;
      case ' ': if (!e.repeat) this.viewer.spaceDown(e.shiftKey); return true;
      case 'ArrowRight': this.viewer.step(1); return true;
      case 'ArrowLeft': this.viewer.step(-1); return true;
      case 'ArrowDown': this.viewer.lineScroll(0, 1); return true;
      case 'ArrowUp': this.viewer.lineScroll(0, -1); return true;
      case 'Home': this.setCur(0); return true;
      case 'End': this.setCur(this.model.pages.length - 1); return true;
    }
    return false;
  }

  hwpxOcrFor(src, idx) {
    const key = sourceKey({ src, idx });
    const ocr = this.ocrPages.get(key)?.data;
    return ocr && this.scanPages.get(key) !== false ? { ocr, hwpxScanOcr: true } : {};
  }

  // 저장용 작업 명세
  async buildSpec(pages, extra = {}) {
    const scanClean = !!extra.scanClean;
    const used = new Set(pages.map(p => p.src));
    if (!scanClean) {
      for (const p of pages) if (p.scanOrigin) used.add(p.scanOrigin.src);
      if (!extra.graftOnly && this.sources.get(this.mainSrc)?.encrypted) used.add(this.mainSrc);
    }
    const sources = Array.from(used, id => {
      const { kind, originalBytes, password, imgOpts } = this.sources.get(id);
      return { id, kind, bytes: originalBytes?.slice() ?? null, password, imgOpts };
    });
    const m = this.model, total = m.pages.length, pn = m.pnum;
    const out = pages.map(p => ({
      id: p.id, src: p.src, idx: p.idx, rot: p.rot || 0, crop: p.crop, marks: p.marks, bdel: p.bdel,
      ...(scanClean
        ? { hadOcr: !!this.ocrPages.get(sourceKey(p))?.data }
        : { ocr: this.ocrPages.get(sourceKey(p))?.data, scanOrigin: p.scanOrigin }),
      ...(extra.hwpx ? this.hwpxOcrFor(p.src, p.idx) : {}),
      pn: pn ? pnumFor(pn, this.indexOf(p.id), total) : null
    }));
    const wm = scanClean ? [] : m.wm.map(w => ({ text: w.text, color: w.color, size: w.size, opacity: w.opacity, w: w.w, h: w.h, angle: w.angle, layout: w.layout, pages: w.pages }));
    const hf = !scanClean && m.hf?.items.some(it => it.text.trim()) ? m.hf : null;
    const spec = Object.assign({ sources, main: this.mainSrc, pages: out, wm, pnum: scanClean ? null : pn, hf, meta: m.meta }, extra);
    if (out.some(p => p.ocr)) spec.ocrFont = await window.native.ocr.font();
    if (!scanClean && out.some(p => p.marks.some(mk => mk.font && (mk.type === 'textedit' || mk.type === 'text')))) {
      spec.textEditFonts = await textEditFonts(out, () => this.app.embedFont());
    }
    if (!scanClean && (wm.length || pn || hf || pages.some(p => p.marks.some(k =>
      (k.type === 'text' && !k.font) || (k.type === 'mask' && k.shape === 'text'))))) {
      spec.font = await this.app.embedFont();
      spec.textAsc = textMetrics().asc;
    }
    return spec;
  }
}

export { HL_COLOR, NOTE_COLOR };
