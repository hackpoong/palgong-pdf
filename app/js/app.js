// 앱 셸: 제목 표시줄과 탭, 홈, 설정, 단축키, 파일 열기·끌어놓기, 기본 앱 알림.
import {
  h, icon, clear, clamp, showMenu, closeMenu, menuHandlesKey, dialogOpen, closeDialogs, openDialog, alertBox, errorBox, confirmBox, toast, toastError, debounce, button, iconButton,
  checkbox, select, dragTrack, initFocusRing, arrowNav, tripleClick, migrateUserColors,
  baseName, dirName, stripExt, fmtBytes, fmtDate, isTextTarget, isPdfPath, isImagePath, isHwpPath, HWP_EXTS, HWP_FILTER, HWP_ERRORS, startHwpConversion
} from './ui.js';
import { Engine } from './engine/client.js';
import { DocTab } from './doc.js';
import { QuickTab, QUICK, QUICK_GROUP_TITLES } from './quick.js';
import { DEFAULTS as GW_DEFAULTS } from './gwannae/model.js';
import { NAME_RULES as GW_NAMES, formatNameRule, nameRuleFor } from './gwannae/names.js';
import { EXPORT_LABELS as GW_EXPORTS } from './gwannae/export.js';
import { openGwannaeInput } from './gwannae/input.js';
import { openGwannaeDocument, restoreGwannaeDocument } from './gwannae/document.js';
import { isTripReport } from './gwannae/parse.js';
import { openTravelInput } from './gwanoe/input.js';
import { openTravelDocument, restoreTravelDocument } from './gwanoe/document.js';
import { detectTravelTab } from './gwanoe/read.js';
import { openNameplateDialog } from './nameplate/dialog.js';
import { TOOLS } from './tools.js';
import { initTextStamps } from './stamptext.js';
import { openPalette } from './palette.js';
import { NOTE_COLORS } from './annot.js';
import { NOTE_COLOR } from './viewer.js';
import { rgbToHex } from './engine/shared.js';
import { SHAPES } from './optbar.js';
import { canReport, initTelemetry, telemetry } from './telemetry.js';
import { isIssueReportEnabled, openIssueReport } from './report-issue.js';
import { PATCH_NOTES, showPatchnotes } from './patchnotes.js';

const T_MODULES_LOADED = performance.now();
const native = window.native;
const SIDE_BY_SIDE_LABEL = '나란히 보기';
// 창 폭이 이보다 좁으면 오른쪽 도구 줄을 아이콘만 보이게 (900px 창에서 문서 폭이 350px까지 줄었음)
const RAIL_NARROW = 1100;
const SIDE_BY_SIDE_NEEDS_PDFS = 'PDF를 두 개 이상 열어야 합니다';
const THEME_OPTIONS = [
  { value: 'light', label: '밝게' },
  { value: 'dark', label: '어둡게' },
  { value: 'system', label: 'Windows 설정 따르기' }
];

class App {
  constructor() {
    this.tabs = [];
    this.active = null;
    this.settings = {};
    this.recents = [];
    this.closed = [];
    this.sideBySide = null;
    this.version = '';
    this.spare = null;
    this.query = '';
    this.residentHidden = !!window.__ONPDF_BOOT?.hidden;
    this.residentEpoch = 0;
    this.openingPaths = 0;
    this.previewTheme = null;
  }

  async start() {
    const t = { modulesLoaded: T_MODULES_LOADED, startEnter: performance.now() };
    const updateSystemTheme = dark => {
      this.systemDark = dark;
      this.applyTheme();
    };
    native.onSystemTheme?.(updateSystemTheme);
    t.nativeReadyStart = performance.now();
    const init = await native.ready();
    t.nativeReadyEnd = performance.now();
    this.version = init.version;
    this.settings = init.state.settings || {};
    if (native.onSystemTheme) {
      this.systemDark ??= init.systemDark;
    } else {
      const query = window.matchMedia('(prefers-color-scheme: dark)');
      this.systemDark = query.matches;
      query.addEventListener('change', e => updateSystemTheme(e.matches));
    }
    this.applyTheme();
    this.recents = (init.state.recents || []).filter(r => r && r.path);
    this.persistSettings = debounce(() => native.setState('settings', this.settings), 300);
    // 처음 설치한 사람에게는 「달라진 점」을 띄우지 않는다.
    // 설치 화면·팔공Finder가 먼저 넣을 수 있는 값(구성 요소·빠른 시작·화면 색)은 사용 흔적으로 치지 않음.
    // 사용 통계 번호(telemetryId)는 바로 아래에서 생기거나(팔공PDF) 팔공Finder가 먼저 만들 수 있어 역시 치지 않음.
    const FIRST_RUN_KEYS = ['pdfEnabled', 'automation', 'finderEnabled', 'quickStart', 'theme', 'telemetryId', 'autoScan'];
    if (this.version && !this.recents.length && !this.settings.patchnotesVersion &&
        Object.keys(this.settings).every(k => FIRST_RUN_KEYS.includes(k))) {
      this.saveSetting('patchnotesVersion', this.version);
    }
    this.netStatus = { update: 'unknown', report: 'unknown' };
    this.reportIssueTest = init.reportIssueTest === true;
    this.issueReportEnabled = this.canReportIssue();
    this.telemetry = initTelemetry({
      settings: this.settings, version: this.version, test: init.test !== false,
      issueEnabled: this.issueReportEnabled, issueTest: init.reportIssueTest === true,
      saveSetting: (key, value) => this.saveSetting(key, value, true),
      storage: window.localStorage,
      drainNative: () => native.drainNativeTelemetry?.(),
      finderStats: () => native.finderTelemetryStats?.(),
      environment: async () => {
        const base = await (native.telemetryEnvironment?.() || Promise.resolve({ windows: init.windowsVersion }));
        const def = native.defaultInfo ? await native.defaultInfo().catch(() => null) : null;
        return {
          ...base,
          theme: this.settings.theme || 'system',
          defaultPdf: typeof def?.isDefault === 'boolean' ? def.isDefault : undefined,
          resident: this.settings.quickStart !== false,
          tz: new Date().getTimezoneOffset() === -540 ? 'kst' : 'other',
          net: this.netStatus
        };
      },
      literals: () => [...(init.redact || []), ...this.tabs.flatMap(tab => [
        tab.path, tab.hwpSource, tab.kind === 'doc' ? tab.name : null,
        ...Array.from(tab.sources?.values() || [], source => source.path),
        ...(tab.items || []).flatMap(item => [item.path, item.pdfPath, item.name, item.out])
      ])].flatMap(value => value ? [value, baseName(value)] : [])
    });
    const migrated = migrateUserColors(this.settings);
    if (migrated || Object.hasOwn(this.settings, 'recentColors')) {
      delete this.settings.recentColors;
      this.persistSettings();
    }
    this.persistRecents = debounce(() => native.setState('recents', this.recents), 500);
    // 창이 좁으면(RAIL_NARROW 아래) 오른쪽 도구 줄을 아이콘만 보이게 접는다. 넓어지면 저장한 설정대로.
    this.railNarrow = window.innerWidth < RAIL_NARROW;
    this.railNarrowOpen = false;
    window.addEventListener('resize', () => {
      const narrow = window.innerWidth < RAIL_NARROW;
      if (narrow === this.railNarrow) return;
      this.railNarrow = narrow;
      this.railNarrowOpen = false;
      for (const tab of this.tabs) tab.panel?.paintRail();
    });
    initFocusRing();
    this.build();
    t.buildEnd = performance.now();
    const listenersReady = this.bind();
    this.renderHome();
    this.activate(null);
    t.homeRenderEnd = performance.now();
    this.openPaths(init.files || []);
    for (const v of init.verbs || []) this.runVerb(v);
    document.body.classList.add('ready');
    t.bodyReady = performance.now();
    // Tauri: 화면을 다 만들었으면 바로 창을 보인다. 숨은 WebView2는 그리기(requestAnimationFrame)를 수 초씩 미루므로
    // 첫 그림을 기다리지 않는다(시작 화면이 그동안 가리고 있다가 본창 아래로 사라진다).
    if (window.__ONPDF_BOOT && native.showWindow) native.showWindow().catch(() => {});

    // 첫 그림을 그린 뒤 창을 보이고, 시작 때 꼭 필요하지 않은 준비는 뒤로 미룬다.
    let shown = false;
    const showAndDefer = () => {
      if (shown) return;
      shown = true;
      const showP = native.showWindow ? native.showWindow() : Promise.resolve();
      this.telemetry.start(performance.now() + (init.rustMs || 0) - (t.nativeReadyStart + t.nativeReadyEnd) / 2, {
        kind: init.afterInstall ? 'install' : 'cold',
        previousVersion: init.previousVersion || null
      });
      this.telemetry.focus(document.hasFocus?.() ?? true);
      Promise.resolve(showP).then(() => this.queuePatchnotes(), () => {});
      let fontsP = Promise.resolve();
      t.fontsLoadStart = performance.now();
      try {
        fontsP = Promise.all(['400 13px Pretendard', '600 14px Pretendard', '600 24px Pretendard'].map(f => document.fonts.load(f)))
          .then(() => { t.fontsLoadEnd = performance.now(); }, () => {});
      } catch (e) { /* 무시 */ }
      const runIdle = (fn, timeout) => window.requestIdleCallback ? requestIdleCallback(fn, { timeout }) : setTimeout(fn, 1);
      const spareReadyP = new Promise(resolve => {
        runIdle(() => {
          if (!this.residentHidden && !this.spare && !this.tabs.length) {
            this.spare = new Engine('spare');
            t.spareCreated = performance.now();
            this.spare.ready.then(() => { t.spareReady = performance.now(); resolve(); }, resolve);
          } else {
            resolve();
          }
        }, 400);
      });
      t.stampsInitStart = performance.now();
      const stampsP = new Promise(resolve => {
        runIdle(() => {
          initTextStamps(native.stamps).then(() => { t.stampsInitEnd = performance.now(); resolve(); }, resolve); // 도장 패널을 열 때 다시 시도한다.
        }, 800);
      });
      if (!init.noBar) runIdle(() => this.checkDefaultBar(), 1200);

      if (init.debug && native.debugTiming) {
        Promise.resolve(showP).then(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const offset = typeof init.rustMs === 'number' ? init.rustMs - (t.nativeReadyStart + t.nativeReadyEnd) / 2 : 0;
          const abs = {};
          for (const [k, v] of Object.entries(t)) abs[k] = +(v + offset).toFixed(2);
          if (nav) {
            for (const k of ['fetchStart', 'requestStart', 'responseStart', 'responseEnd', 'domInteractive', 'domContentLoadedEventEnd', 'loadEventEnd']) {
              abs['nav_' + k] = +(nav[k] + offset).toFixed(2);
            }
          }
          native.debugTiming({ phase: 'first_paint', offsetMs: +offset.toFixed(2), abs, raw: t }).catch(() => {});
          Promise.allSettled([spareReadyP, fontsP, stampsP]).then(() => {
            const bg = {};
            for (const k of ['spareCreated', 'spareReady', 'fontsLoadEnd', 'stampsInitEnd']) {
              if (t[k] != null) bg[k] = +(t[k] + offset).toFixed(2);
            }
            native.debugTiming({ phase: 'bg_done', abs: bg }).catch(() => {});
          });
        });
      }
    };

    requestAnimationFrame(() => {
      t.homeRaf1 = performance.now();
      requestAnimationFrame(() => {
        t.homeRaf2 = performance.now();
        showAndDefer();
      });
    });
    // 숨긴 채 시작(빠른 시작 미리 띄우기)하면 requestAnimationFrame이 오래 멈춘다. 뒤로 미룬 준비(엔진 예열 등)는 그래도 진행한다.
    if (window.__ONPDF_BOOT) setTimeout(showAndDefer, 400);
    if (this.residentHidden && !this.spare && !this.tabs.length) {
      this.spare = new Engine();
      this.spare.ready.catch(() => {});
    }
    await listenersReady;
    if (native.residentReady) await native.residentReady();
  }

  // 미리 띄워 둔 엔진을 건네고, 한가할 때 다음 것을 준비한다(문서 열기 지연을 줄인다).
  takeEngine() {
    const e = this.spare && !this.spare.dead ? this.spare : new Engine();
    this.spare = null;
    clearTimeout(this._warmT);
    this._warmT = setTimeout(() => { if (!this.residentHidden && !this.spare) this.spare = new Engine(); }, 1500);
    return e;
  }

  async embedFont() {
    if (!this._font) {
      this._font = fetch('fonts/Pretendard-Regular.ttf')
        .then(r => { if (!r.ok) throw new Error('font'); return r.arrayBuffer(); })
        .then(b => new Uint8Array(b));
    }
    try { return await this._font; } catch (e) {
      this._font = null;
      throw Object.assign(new Error('저장에 쓸 글꼴을 불러오지 못했습니다.'), { code: 'NOFONT' });
    }
  }

  // ───────────── 구성 ─────────────
  // 창 버튼 자리. Electron은 Windows가 이 자리에 버튼을 그려 주고(titleBarOverlay),
  // Tauri 판은 Windows 11과 같은 모양의 버튼을 여기 직접 그린다. 빈 곳 끌기·두 번 눌러 최대화도 Tauri가 맡는다.
  captionButtons() {
    const ctl = h('div', { class: 'strip-ctl' });
    const cap = window.native.caption;
    if (!cap) return ctl;
    ctl.classList.add('caption');
    const btn = (cls, glyph, label, onClick) => h('button', { type: 'button', class: 'cap-b ' + cls, title: label, 'aria-label': label, tabIndex: -1, onclick: onClick },
      h('span', { class: 'cap-g', 'aria-hidden': 'true' }, glyph));
    const min = btn('cap-min', '', '최소화', () => cap.minimize());
    const max = btn('cap-max', '', '최대화', () => cap.toggleMaximize());
    const close = btn('cap-close', '', '닫기', () => cap.close());
    const paintMax = on => {
      max.firstChild.textContent = on ? '' : '';
      max.title = on ? '이전 크기로 복원' : '최대화';
      max.setAttribute('aria-label', max.title);
      document.body.classList.toggle('maximized', on);
    };
    cap.isMaximized().then(paintMax).catch(() => {});
    window.native.onWinState(s => paintMax(!!s?.maximized));
    // Windows 11: 최대화 버튼에 잠시 올려 두면 창 배치(스냅) 메뉴
    let snapTimer = 0;
    max.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') snapTimer = setTimeout(() => cap.snapLayouts(), 500); });
    max.addEventListener('pointerleave', () => clearTimeout(snapTimer));
    max.addEventListener('pointerdown', () => clearTimeout(snapTimer));
    ctl.append(min, max, close);
    // 끌어서 창 옮기기: Tauri는 이 속성이 붙은 요소 자체를 누를 때만 끈다(버튼·탭은 그대로 동작).
    queueMicrotask(() => {
      for (const el of [this.strip, this.strip.querySelector('.strip-drag'), this.tabsEl]) el?.setAttribute('data-tauri-drag-region', '');
    });
    return ctl;
  }

  build() {
    this.homeTab = h('button', { type: 'button', class: 'tab tab-home', title: '홈 (Alt+`)', 'aria-label': '홈', onclick: () => this.activate(null) }, h('span', { class: 'tab-hit', 'aria-hidden': 'true' }), icon('home', 16), h('span', { class: 'tab-t' }, '홈'));
    this.tabsEl = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '열린 문서' });
    this.tabsEl.addEventListener('keydown', e => {
      const el = e.target.closest('.tab');
      if (!el || e.target.closest('.tab-x') || !this.tabs.length) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const idx = this.tabs.findIndex(t => t.tabDom.el === el);
      if (idx < 0) return;
      let next = -1;
      if (e.key === 'ArrowRight') next = (idx + 1) % this.tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + this.tabs.length) % this.tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = this.tabs.length - 1;
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        this.activate(this.tabs[idx]);
        return;
      }
      if (next < 0) return;
      e.preventDefault();
      e.stopPropagation();
      const target = this.tabs[next];
      this.activate(target);
      target.tabDom.el.focus();
    });
    this.addBtn = h('button', { type: 'button', class: 'tab-add', title: 'PDF 열기 (Ctrl+O / Alt+O)', 'aria-label': 'PDF 열기', onclick: () => this.openDialog() }, icon('add', 16));
    this.brand = h('button', { type: 'button', class: 'brand', title: '전체 메뉴', 'aria-label': '전체 메뉴',
      'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => this.toggleMainMenu() },
      h('img', { class: 'brand-mark', src: 'assets/brand-mark.png', width: 21, height: 21, alt: '' }), h('span', { class: 'brand-name' }, '팔공', h('em', null, 'PDF')));
    this.strip = h('div', { class: 'strip' },
      this.brand,
      this.homeTab, this.tabsEl, this.addBtn, h('div', { class: 'strip-drag' }), this.captionButtons());
    this.appbar = h('div', { class: 'appbar', hidden: true, role: 'region', 'aria-label': '알림' });
    this.gwannaeSourceBar = h('div', { class: 'appbar', hidden: true, role: 'region', 'aria-label': '출장내역서 불러오기' },
      h('span', { class: 'ab-ic' }, icon('pdf', 18)), h('span', { class: 'ab-t' }, '출장 제외를 바꾸려면 출장내역서 PDF를 불러오세요'),
      button('출장내역서 불러오기', { kind: 'primary', onClick: () => this.active?.gwannae?.loadEvidence() }));
    this.home = h('div', { class: 'home' });
    this.sideSync = checkbox('스크롤 함께 움직이기', true, checked => {
      this.sideBySide.sync = checked;
      if (checked) this.syncSideBySideScroll(this.active);
    });
    this.sideBar = h('div', { class: 'side-by-side-bar', hidden: true, role: 'group', 'aria-label': SIDE_BY_SIDE_LABEL },
      this.sideSync.el,
      button('좌우 바꾸기', { onClick: () => this.swapSideBySide() }),
      button('나란히 보기 끝', { onClick: () => this.endSideBySide() }));
    this.sideDivider = h('div', { class: 'side-by-side-divider', hidden: true, tabIndex: 0,
      role: 'separator', 'aria-label': '나란히 보기 경계', 'aria-orientation': 'vertical', 'aria-valuemin': '30', 'aria-valuemax': '70' });
    this.stage = h('div', { class: 'stage' }, this.home, this.sideBar, this.sideDivider);
    this.dropHint = h('div', { class: 'drop-hint' }, h('div', null, icon('pdf', 40), h('p', null, '여기에 놓아 열기')));
    document.body.appendChild(h('div', { class: 'app' }, this.strip, this.appbar, this.gwannaeSourceBar, this.stage, this.dropHint));
  }

  toggleMainMenu() {
    if (this.brand.getAttribute('aria-expanded') === 'true') { closeMenu(); return; }
    this.brand.setAttribute('aria-expanded', 'true');
    showMenu(this.mainMenuItems(), { anchor: this.brand }, {
      cls: 'menu-main', label: '전체 메뉴', toggle: this.brand,
      onClose: () => this.brand.setAttribute('aria-expanded', 'false')
    });
  }

  mainMenuItems() {
    const tab = this.active;
    const doc = tab?.kind === 'doc' && !tab.loading ? tab : null;
    const item = (label, hint, onClick, disabled = false, paletteIcon) => ({ label, hint, onClick, disabled, paletteIcon });
    const command = key => () => doc.handleKey({ key, ctrlKey: true }, false);
    const tool = (label, hint, name, icon) => item(label, hint, () => doc.setTool(name), !doc, icon);
    const merge = QUICK.find(q => q.id === 'merge');
    const canCompare = !!doc && this.sideBySideChoices(doc).length > 0;
    return [
      { label: '파일', submenu: [
        item('열기…', 'Ctrl+O', () => { this.telemetry.via('open', 'menu'); this.openDialog(); }, false, 'folderOpen'),
        { label: '최근 문서', submenu: this.recents.length
          ? this.recents.slice(0, 10).map(r => ({ label: r.name || baseName(r.path), title: r.path,
            paletteId: `recent:${r.path.toLowerCase()}`, paletteIcon: 'pdf', onClick: () => { this.telemetry.via('open', 'menu'); this.openPath(r.path); } }))
          : [{ label: '최근 문서 없음', disabled: true }] },
        '-',
        item('저장', 'Ctrl+S / Alt+S', () => { this.telemetry.via('save', 'menu'); doc.saveCurrent(); }, !doc || !!doc.job, 'save'),
        item('다른 이름으로 저장…', 'Alt+V', () => { this.telemetry.via('save', 'menu'); doc.saveAs(); }, !doc || !!doc.job, 'save'),
        '-',
        item('인쇄…', 'Ctrl+P', () => { this.telemetry.via('print', 'menu'); doc.printDirect(); }, !doc, 'print'),
        item('문서 정보', '', () => doc.showInfo(), !doc, 'info'),
        '-',
        item('닫기', 'Ctrl+W', () => this.closeTab(tab), !tab, 'dismiss'),
        item('끝내기', 'Alt+X', () => this.requestWindowClose(), false, 'dismiss')
      ] },
      { label: '편집', submenu: [
        item('실행 취소', 'Ctrl+Z', () => doc.undo(), !doc?.undoStack.length, 'undo'),
        item('다시 실행', 'Ctrl+Y', () => doc.redo(), !doc?.redoStack.length, 'redo'),
        '-',
        item('복사', 'Ctrl+C', command('c'), !doc, 'copy'),
        item('붙여넣기', 'Ctrl+V', command('v'), doc?.mode !== 'doc' || !this.annotClip, 'paste'),
        item('텍스트 편집', 'Ctrl+T', () => doc.panel.show('textedit'), !doc, 'textedit'),
        '-',
        item('찾기', 'Ctrl+F', command('f'), !doc, 'search')
      ] },
      { label: '보기', submenu: [
        item('문서 보기', '', () => doc.setMode('doc'), !doc, 'onePage'),
        item('전체보기', '', () => doc.setMode('grid'), !doc, 'grid'),
        { ...item(SIDE_BY_SIDE_LABEL, 'Ctrl+\\', () => this.chooseSideBySide(), !canCompare, 'twoPage'),
          title: canCompare ? null : SIDE_BY_SIDE_NEEDS_PDFS },
        '-',
        item('확대', 'Ctrl++', () => doc.viewer.zoomStep(1), !doc, 'zoomIn'),
        item('축소', 'Ctrl+-', () => doc.viewer.zoomStep(-1), !doc, 'zoomOut'),
        item('페이지 맞춤', 'Ctrl+0', () => doc.viewer.setZoom(null, 'page'), !doc, 'fitPage'),
        item('너비 맞춤', 'Ctrl+2', () => doc.viewer.setZoom(null, 'width'), !doc, 'fitWidth'),
        { label: '보기 방식', disabled: !doc, submenu: doc?.viewer.viewMenuItems() },
        '-',
        item('페이지 이동…', 'Alt+G', () => doc.goToPage(), !doc, 'pageNumber')
      ] },
      { label: '도구', submenu: [
        tool('선택', 'V', 'select', 'cursor'),
        tool('손', 'H', 'hand', 'hand'),
        tool('펜', 'P', 'pen', 'pen'),
        tool('형광펜', 'I', 'hl', 'highlight'),
        tool('마스킹펜', 'M', 'mask', 'mask'),
        tool('지우개', 'E', 'eraser', 'eraser'),
        tool('도형', 'U', 'shape', 'shapes'),
        item('텍스트 편집', 'Ctrl+T', () => doc.panel.show('textedit'), !doc, 'textedit'),
        item('메모', 'N', () => doc.noteButton(), !doc, 'note'),
        '-',
        { label: 'PDF 도구', submenu: [
          item(merge.title, '', () => this.newTool(merge.id, 'menu'), false, merge.icon),
          '-',
          ...TOOLS.filter(t => t === '-' || t.id !== 'textedit').map(t => t === '-' ? t :
            item(t.title, '', () => { this.telemetry.via(t.id, 'menu'); doc.panel.show(t.id); }, !doc, t.icon))
        ] },
        '-',
        item('설정', '', () => this.showSettings(), false, 'settings')
      ] },
      { label: '도움말', submenu: [
        item('기능 검색', '', () => this.openSearch(), false, 'search'),
        item('단축키', 'F1', () => this.showHelp(), false, 'keyboard'),
        ...(this.canReportIssue() ? [item('문제 알리기…', '', () => {
          this.issueReport ??= openIssueReport(this.telemetry).finally(() => { this.issueReport = null; });
        })] : []),
        item('팔공PDF 정보', '', () => alertBox('팔공PDF 정보', `팔공PDF ${this.version}`), false, 'info')
      ] }
    ];
  }

  bind() {
    window.addEventListener('keydown', e => this.onKey(e), true);
    const focusSide = e => {
      const c = this.sideBySide;
      if (!c) return;
      const tab = [c.left, c.right].find(t => t.el.contains(e.target));
      if (tab && tab !== this.active) this.activate(tab);
    };
    this.stage.addEventListener('pointerdown', focusSide, true);
    this.stage.addEventListener('focusin', focusSide);
    this.sideDivider.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const c = this.sideBySide, start = c.ratio;
      const width = this.stage.clientWidth - this.sideDivider.offsetWidth;
      dragTrack(e, { cursor: 'ew-resize', move: (ev, dx) => {
        if (this.sideBySide === c) this.setSideRatio(start + dx / width);
      } });
    });
    this.sideDivider.addEventListener('keydown', e => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const ratio = this.sideBySide.ratio;
      const next = { ArrowLeft: ratio - 0.01, ArrowRight: ratio + 0.01, Home: 0.3, End: 0.7 }[e.key];
      if (next == null) return;
      e.preventDefault();
      this.setSideRatio(next);
    });
    const openFiles = async files => { await this.closingWindow; return this.openPaths(files); };
    const openAt = async req => { await this.closingWindow; return this.openAt(req); };
    const runVerb = async v => { await this.closingWindow; return this.runVerb(v); };
    let listenersReady;
    if (native.bindResident) {
      listenersReady = native.bindResident({
        'app:open-files': openFiles,
        'app:open-at': openAt,
        'app:verb': runVerb,
        'app:close-request': request => this.closeWindow({ applyUpdate: request !== 'quit' }),
        'app:update-status': info => this.showUpdateStatus(info),
        'app:net-status': status => this.applyNetStatus(status),
        'app:resident-hide': event => 'close' in event ? this.closeWindow({ activation: event.close }) : this.reduceResident(event),
        'app:resident-open': hasFiles => {
          this.residentHidden = false;
          this.residentEpoch++;
          this.telemetry.opened();
          if (!hasFiles) this.queuePatchnotes();
        },
        'app:resident-pressure': critical => this.flushResidentCaches(critical)
      });
    } else {
      native.onOpenFiles(openFiles);
      native.onOpenAt?.(openAt);
      native.onVerb(runVerb);
      native.onCloseRequest(() => this.closeWindow());
    }
    if (native.checkUpdate) {
      listenersReady.then(() => Promise.all([
        native.updateInfo().then(info => this.showUpdateStatus(info)),
        native.netStatus?.().then(status => this.applyNetStatus(status))
      ])).catch(console.error);
    } else {
      native.onUpdateReady(() => toast('새 버전이 준비되었습니다 · 다시 시작하면 적용됩니다', {
        kind: 'plain', timeout: 0,
        actions: [{ label: '다시 시작', onClick: () => { this.telemetry.metric('use', 'update.install.restart'); this.closeWindow({ onClose: native.installUpdate }); }, keep: true }]
      }));
    }
    native.onWinFocus(f => {
      document.body.classList.toggle('blurred', !f);
      this.telemetry.focus(f);
    });
    native.onComponentsChanged?.(comp => {
      if (!comp) return;
      this.settings.pdfEnabled = comp.pdfEnabled !== false;
      this.settings.automation = comp.automation !== false;
      this.settings.finderEnabled = comp.finderEnabled !== false;
      if (this.finderBtn) this.finderBtn.hidden = !this.settings.finderEnabled;
      this.renderHome();
      this.refreshComponentsUi?.(comp);
    });
    if (native.netProbe) {
      window.addEventListener('online', () => { native.netProbe().catch(() => {}); });
    }
    native.onFullScreen(on => {
      document.body.classList.toggle('fullscreen', on);
      if (on) toast('전체 화면입니다 · F11 또는 Esc로 돌아갑니다', { kind: 'plain', timeout: 2600 });
    });
    window.addEventListener('contextmenu', e => { if (!isTextTarget(e.target)) e.preventDefault(); });
    let depth = 0;
    // 도장 카드를 끌 때는 파일 끌어놓기 영역을 띄우지 않는다(카드 그림이 파일로 함께 실려 올 수 있음).
    const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files') && !this.dragStamp &&
      ![...e.dataTransfer.types].includes('application/x-onpdf-stamp');
    window.addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; if (depth === 1) this.showDrop(); } });
    window.addEventListener('dragleave', e => { if (hasFiles(e)) { depth = Math.max(0, depth - 1); if (!depth) this.hideDrop(); } });
    window.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    window.addEventListener('drop', e => {
      depth = 0;
      this.hideDrop();
      if (!hasFiles(e)) return;
      e.preventDefault();
      this.onDropFiles(this.dropPaths(e));
    });
    this.hideDropNow = () => { depth = 0; this.hideDrop(); };
    return listenersReady;
  }

  dropPaths(e) {
    return [...e.dataTransfer.files].map(f => native.pathForFile(f)).filter(Boolean);
  }

  // 문서 탭 위로 끌면 「새 탭으로 열기」와 「이 문서에 삽입」 영역을 보여 준다.
  showDrop() {
    if ((this.gwannaeInput || this.gwanoeInput || this.nameplateModal) && dialogOpen()) return;
    const a = this.active;
    if (a && a.kind === 'doc' && !a.loading && !dialogOpen()) a.showDropZones(true);
    else this.dropHint.classList.add('show');
  }

  hideDrop() {
    this.dropHint.classList.remove('show');
    for (const t of this.tabs) if (t.showDropZones) t.showDropZones(false);
  }

  onDropFiles(paths) {
    if (!paths.length || dialogOpen()) return;
    const a = this.active;
    if (a && a.kind === 'tool' && paths.some(p => a.accepts(p))) return a.addFiles(paths);
    const docs = paths.filter(p => isPdfPath(p) || isHwpPath(p)), imgs = paths.filter(isImagePath);
    if (docs.length) this.telemetry.via('open', 'drop');
    this.openPaths(docs);
    if (!docs.length && imgs.length) {
      const t = this.newTool('img2pdf', 'drop');
      t.addFiles(imgs);
    } else if (!docs.length) {
      alertBox('열 수 없는 파일입니다', 'PDF · 이미지 · 한글(HWP·HWPX) 파일을 놓아 주세요.');
    }
  }

  // 탐색기 우클릭 메뉴에서 온 요청
  runVerb(v) {
    if (v?.verb === 'to-pdf') return v.failed ? toastError(v.message) : toast(v.message);
    if (!v || !v.files || !v.files.length) return;
    if (v.verb === 'merge') { const t = this.newTool('merge', 'verb'); t.addFiles(v.files); }
    else if (v.verb === 'compress') for (const f of v.files) this.newTool('compress', 'verb').addFiles([f]);
  }

  saveSetting(key, value, immediate = false) {
    if (this.settings[key] === value) return;
    this.settings[key] = value;
    if (immediate) native.setState('settings', this.settings).catch(() => {});
    else this.persistSettings();
    if (key === 'userColors') this.active?.emit('userColors');
  }

  applyTheme() {
    const choice = this.previewTheme ?? this.settings.theme;
    const theme = choice === 'dark' || (choice === 'system' && this.systemDark) ? 'dark' : 'light';
    const root = document.documentElement;
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    for (const tab of this.tabs) tab.viewer?.drawFindTrackSoon();
    if (native.setOverlay && !native.caption) {
      const tokens = getComputedStyle(root);
      native.setOverlay({ color: tokens.getPropertyValue('--strip').trim(),
        symbolColor: tokens.getPropertyValue('--text').trim(), height: 40 }).catch(() => {});
    }
  }

  rememberView(tab) {
    // 스캔 문서 정리 중에는 잠시 바꾼 보기 대신 원래 보기를 기억한다
    this.saveSetting('cont', !!(tab.viewer?.arcSaved || tab.view).cont);
  }

  // 최근 문서에 마지막으로 보던 쪽을 기억한다.
  rememberPage(tab) {
    clearTimeout(tab._pageT);
    tab._pageT = setTimeout(() => {
      const r = this.recents.find(x => x.path.toLowerCase() === tab.path.toLowerCase());
      if (r && r.page !== tab.cur) { r.page = tab.cur; this.persistRecents(); }
    }, 700);
  }

  // ───────────── 기본 앱 알림 바 ─────────────
  async checkDefaultBar(force) {
    const s = this.settings;
    if (!force) {
      let info;
      try { info = await native.defaultInfo(); } catch (e) { return; }
      if (!info.canSet || info.isDefault) return;
    }
    const d = new Date(), today = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    if (!force && (s.barShown === today || (s.barSnooze && Date.now() < s.barSnooze))) return;
    this.saveSetting('barShown', today);
    clear(this.appbar);
    const close = () => { this.appbar.hidden = true; };
    this.appbar.append(
      h('span', { class: 'ab-ic' }, icon('pdf', 18)),
      h('span', { class: 'ab-t' }, '팔공PDF를 기본 PDF 뷰어로 설정하시겠습니까?'),
      button('설정하기', { kind: 'primary', onClick: () => { close(); this.setDefaultApp(); } }),
      button('일주일간 안 보기', { onClick: () => { this.saveSetting('barSnooze', Date.now() + 7 * 86400000); close(); } }),
      h('span', { class: 'ab-space' }),
      iconButton('dismiss16', '닫기', close, 'ab-x'));
    this.appbar.hidden = false;
    return true;
  }

  async setDefaultApp() {
    const r = await native.setDefault();
    if (!r.ok) return alertBox('설정하지 못했습니다', r.message || '등록하지 못했습니다.');
    toast('Windows 설정에서 팔공PDF를 고르면 기본 PDF 뷰어가 됩니다.', { kind: 'plain', timeout: 8000 });
  }

  // ───────────── 탭 ─────────────
  tabEl(tab) {
    const title = h('span', { class: 'tab-t' });
    const star = h('span', { class: 'tab-star' }, '*');
    const close = h('button', { type: 'button', class: 'tab-x', title: '탭 닫기 (Ctrl+W / Ctrl+F4)', 'aria-label': '탭 닫기' }, icon('dismiss16', 10));
    close.addEventListener('click', e => { e.stopPropagation(); this.closeTab(tab); });
    close.addEventListener('pointerdown', e => e.stopPropagation());
    const el = h('div', { class: 'tab', role: 'tab', tabIndex: -1 }, h('span', { class: 'tab-hit', 'aria-hidden': 'true' }), h('span', { class: 'tab-ic' }, icon(tab.icon, 16)), title, star, close);
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      this.activate(tab);
      this.tabDrag(tab, e);
    });
    el.addEventListener('auxclick', e => { if (e.button === 1) { e.preventDefault(); this.closeTab(tab); } });
    el.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
    el.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      const i = this.tabs.indexOf(tab);
      const items = [...tab.tabMenu()];
      items.push(
        { label: '닫은 탭 다시 열기', hint: 'Ctrl+Shift+T', disabled: !this.closed.length, onClick: () => this.reopenClosed() },
        '-',
        { label: '탭 닫기', icon: 'dismiss', hint: 'Ctrl+W / Ctrl+F4', onClick: () => this.closeTab(tab) },
        { label: '다른 탭 모두 닫기', disabled: this.tabs.length < 2, onClick: () => this.closeMany(this.tabs.filter(t => t !== tab)) },
        { label: '오른쪽 탭 닫기', disabled: i >= this.tabs.length - 1, onClick: () => this.closeMany(this.tabs.slice(i + 1)) });
      showMenu(items, { x: e.clientX, y: e.clientY });
    });
    tab.tabDom = { el, title, star };
    return el;
  }

  // 탭을 끌어 순서를 바꾼다. 끄는 탭은 포인터를 따라오고 나머지는 자리를 비켜 준다.
  tabDrag(tab, e) {
    const el = tab.tabDom.el;
    const r0 = el.getBoundingClientRect();
    const grab = e.clientX - r0.left;
    let started = false;
    dragTrack(e, {
      threshold: 6,
      move: ev => {
        if (!started) { started = true; el.classList.add('dragging-tab'); }
        const left = ev.clientX - grab;
        let idx = 0;
        for (const t of this.tabs) {
          if (t === tab) continue;
          const rr = t.tabDom.el.getBoundingClientRect();
          if (left + r0.width / 2 > rr.left + rr.width / 2) idx++;
        }
        const cur = this.tabs.indexOf(tab);
        if (idx !== cur) {
          this.tabs.splice(cur, 1);
          this.tabs.splice(idx, 0, tab);
          const next = this.tabs[idx + 1];
          this.tabsEl.insertBefore(el, next ? next.tabDom.el : null);
        }
        el.style.transform = '';
        const slot = el.getBoundingClientRect().left;
        const strip = this.tabsEl.getBoundingClientRect();
        el.style.transform = `translateX(${clamp(left, strip.left, strip.right - r0.width) - slot}px)`;
      },
      end: () => {
        el.style.transform = '';
        el.classList.remove('dragging-tab');
      }
    });
  }

  addTab(tab, at) {
    const el = this.tabEl(tab);
    if (at != null && at < this.tabs.length) {
      this.tabsEl.insertBefore(el, this.tabs[at].tabDom.el);
      this.tabs.splice(at, 0, tab);
    } else {
      this.tabsEl.appendChild(el);
      this.tabs.push(tab);
    }
    this.stage.appendChild(tab.el);
    this.updateTab(tab);
    this.syncTabFocus();
  }

  syncTabFocus() {
    const focusTab = this.active && this.tabs.includes(this.active) ? this.active : this.tabs[0];
    for (const t of this.tabs) t.tabDom.el.tabIndex = t === focusTab ? 0 : -1;
  }

  updateTab(tab) {
    const d = tab.tabDom;
    if (!d) return;
    if (d.title.textContent !== tab.title) d.title.textContent = tab.title;
    d.el.title = tab.kind === 'doc' ? (tab.hwpSource || tab.path) + (tab.dirty ? '\n저장하지 않은 변경 내용이 있습니다' : '') : tab.title;
    d.el.classList.toggle('dirty', !!tab.dirty);
    d.el.setAttribute('aria-label', tab.title + (tab.dirty ? ' (수정됨)' : ''));
    if (tab === this.active) native.setTitle(tab.title + (tab.dirty ? ' *' : ''));
  }

  activate(tab) {
    if (tab && !this.tabs.includes(tab)) return;
    closeMenu();
    const prev = this.active;
    if (prev && prev === tab && !tab.el.hidden) return;
    const c = this.sideBySide;
    if (c && tab !== c.left && tab !== c.right) this.endSideBySide();
    if (prev && prev !== tab) prev.onDeactivate(!!this.sideBySide);
    this.active = tab;
    this.updateGwannaeBar();
    this.home.hidden = !!tab;
    this.homeTab.classList.toggle('on', !tab);
    for (const t of this.tabs) { t.tabDom.el.classList.toggle('on', t === tab); t.tabDom.el.setAttribute('aria-selected', t === tab ? 'true' : 'false'); }
    this.syncTabFocus();
    if (this.sideBySide) this.updateSideBySide();
    if (tab) {
      tab.onActivate();
      tab.tabDom.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      native.setTitle(tab.title + (tab.dirty ? ' *' : ''));
    } else {
      this.renderRecents();
      native.setTitle('');
    }
  }

  sideBySideChoices(tab) {
    return this.tabs.filter(t => t !== tab && t.kind === 'doc' && !t.loading && !t.closing);
  }

  chooseSideBySide() {
    const tab = this.active;
    if (tab?.kind !== 'doc' || tab.loading || tab.closing) return;
    const choices = this.sideBySideChoices(tab);
    if (!choices.length) return;
    showMenu(choices.map(other => ({
      label: other.title, title: other.path, icon: 'pdf', onClick: () => this.startSideBySide(tab, other)
    })), { anchor: tab.tabDom.el }, { cls: 'menu-compact', label: SIDE_BY_SIDE_LABEL, toggle: tab.tabDom.el });
  }

  startSideBySide(tab, other) {
    if (this.active !== tab || !this.sideBySideChoices(tab).includes(other)) return;
    const old = this.sideBySide;
    if (old && (old.left === other || old.right === other)) return;
    if (old) this.endSideBySide();
    this.sideBySide = { left: tab, right: other, ratio: 0.5, sync: true };
    this.sideSync.input.checked = true;
    this.setSideRatio(0.5);
    this.updateSideBySide();
    this.stage.classList.add('side-by-side');
    this.sideBar.hidden = this.sideDivider.hidden = false;
    for (const t of [tab, other]) {
      t.viewer.setCacheShare(2);
      t.setMode('doc');
      t.show();
      t.viewer.onResize();
    }
    this.syncSideBySideScroll(tab);
  }

  updateSideBySide() {
    const { left, right } = this.sideBySide;
    left.el.classList.add('side-by-side-left');
    left.el.classList.remove('side-by-side-right');
    right.el.classList.add('side-by-side-right');
    right.el.classList.remove('side-by-side-left');
    for (const t of [left, right]) t.el.classList.toggle('side-by-side-active', t === this.active);
  }

  setSideRatio(ratio) {
    const value = this.sideBySide.ratio = clamp(ratio, 0.3, 0.7);
    this.stage.style.setProperty('--side-ratio', String(value));
    this.sideDivider.setAttribute('aria-valuenow', String(Math.round(value * 100)));
  }

  swapSideBySide() {
    const c = this.sideBySide;
    [c.left, c.right] = [c.right, c.left];
    this.updateSideBySide();
  }

  endSideBySide() {
    const c = this.sideBySide;
    if (!c) return;
    this.sideBySide = null;
    if (this.sideBar.contains(document.activeElement) || this.sideDivider === document.activeElement) {
      this.active?.viewer.scroller.focus({ preventScroll: true });
    }
    this.sideBar.hidden = this.sideDivider.hidden = true;
    this.stage.classList.remove('side-by-side');
    this.stage.style.removeProperty('--side-ratio');
    for (const t of [c.left, c.right]) {
      t.el.classList.remove('side-by-side-left', 'side-by-side-right', 'side-by-side-active');
      t.viewer.setCacheShare(1);
      if (t !== this.active) t.onDeactivate();
    }
  }

  syncSideBySideScroll(tab) {
    const c = this.sideBySide;
    if (!c?.sync) return;
    const other = tab === c.left ? c.right : tab === c.right ? c.left : null;
    if (!other || tab.mode !== 'doc' || other.mode !== 'doc') return;
    const pos = tab.viewer.sideScrollPosition();
    if (pos) other.viewer.applySideScrollPosition(pos);
  }

  async closeTab(tab) {
    if (!this.tabs.includes(tab) || tab.closing) return false;
    tab.closing = true;
    let okv = false;
    try { okv = await tab.requestClose(); } finally { tab.closing = false; }
    if (!okv) return false;
    const i = this.tabs.indexOf(tab);
    if (i < 0) return true;
    this.endSideBySide();
    if (tab.kind === 'doc' && !tab.loading) {
      this.closed.push({ path: tab.hwpSource || tab.path, page: tab.cur });
      if (this.closed.length > 20) this.closed.shift();
    }
    this.tabs.splice(i, 1);
    tab.tabDom.el.remove();
    const wasActive = this.active === tab;
    if (wasActive) this.active = null;
    tab.dispose();
    if (wasActive) this.activate(this.tabs[i] || this.tabs[i - 1] || null);
    else this.syncTabFocus();
    return true;
  }

  async reopenClosed() {
    while (this.closed.length) {
      const c = this.closed.pop();
      const st = await native.stat(c.path);
      if (st.exists) return this.openPath(c.path, { page: c.page });
    }
    toast('다시 열 탭이 없습니다', { kind: 'plain' });
    return null;
  }

  async closeMany(list) {
    for (const t of [...list]) {
      if (!(await this.closeTab(t))) return false;
    }
    return true;
  }

  requestWindowClose() {
    return native.caption ? native.caption.close() : this.closeWindow();
  }

  canReportIssue() {
    return isIssueReportEnabled(this.reportIssueTest, this.netStatus?.report || 'unknown');
  }

  applyNetStatus(status) {
    if (!status) return;
    this.netStatus = { update: status.update || 'unknown', report: status.report || 'unknown' };
    this.issueReportEnabled = this.canReportIssue();
    this.telemetry?.setIssueEnabled?.(this.issueReportEnabled);
    this.telemetry?.setNetStatus?.(this.netStatus);
    this.renderUpdateStatus?.(this.updateInfo);
  }

  showUpdateStatus(info) {
    this.updateInfo = info;
    this.renderUpdateStatus?.(info);
    // 알림 없이 받아 두고, 창을 닫을 때 조용히 설치해 다음 실행부터 적용한다.
  }

  loadLicenses() {
    this._licenses ||= fetch('licenses/components.json').then(r => {
      if (!r.ok) throw new Error('licenses');
      return r.json();
    });
    this._licenses.catch(() => { this._licenses = null; });
    return this._licenses;
  }

  async showLicenses() {
    let data;
    try { data = await this.loadLicenses(); } catch (e) { toastError('라이선스 정보를 읽지 못했어요'); return; }
    const lazyItem = (summary, cls, fill) => {
      const body = h('pre', { class: 'lic-text' });
      const item = h('details', { class: 'lic-item' + (cls ? ' ' + cls : '') }, h('summary', null, ...summary), body);
      item.addEventListener('toggle', async () => {
        if (!item.open || body.textContent) return;
        body.textContent = '읽는 중…';
        try { body.textContent = await fill(); } catch (e) { body.textContent = '전문을 읽지 못했어요'; }
      });
      return item;
    };
    const { app, components, texts } = data;
    const sep = '\n\n' + '─'.repeat(40) + '\n\n';
    const list = h('div', { class: 'lic-list' },
      lazyItem([h('span', { class: 'lic-name' }, `${app.name} ${app.version}`), h('span', { class: 'lic-meta' }, app.license)], 'lic-app',
        () => fetch('licenses/LICENSE-AGPL-3.0.txt').then(r => r.text())),
      ...components.map(c => lazyItem(
        [h('span', { class: 'lic-name' }, c.name + (c.version ? ' ' + c.version : '')), h('span', { class: 'lic-meta' }, `${c.kind} · ${c.license}`)], '',
        async () => c.texts.length ? c.texts.map(i => texts[i]).join(sep) : '같은 라이선스를 쓰는 다른 항목의 전문을 참고하세요.')));
    const sub = `팔공PDF는 AGPL-3.0 자유 소프트웨어예요. 아래 구성 요소 ${components.length}개가 함께 들어 있어요. 항목을 누르면 라이선스 전문이 보여요.` +
      (app.source ? ` 소스 코드: ${app.source}` : '');
    await openDialog({
      title: '오픈소스 라이선스', width: 640,
      content: h('div', null, h('p', { class: 'dlg-sub' }, sub), list),
      buttons: [{ label: '닫기', value: null, kind: 'primary' }]
    }).result;
  }

  async installPendingUpdate() {
    if (!native.checkUpdate) return false;
    try {
      const ok = await native.installUpdate();
      if (ok) this.telemetry?.metric('use', 'update.install.close');
      return ok;
    } catch (e) {
      // 업데이트를 못 해도 창은 닫히게 한다(다음에 다시 받음)
      toastError('업데이트를 설치하지 못했습니다. 다음에 다시 시도합니다.');
      return false;
    }
  }

  closeWindow({ onClose = native.closeWindow, activation, applyUpdate = true } = {}) {
    if (!this.closingWindow) {
      this.closingWindow = this.finishClosing(onClose, activation, applyUpdate).finally(() => { this.closingWindow = null; });
    }
    return this.closingWindow;
  }

  async finishClosing(onClose, activation, applyUpdate) {
    if (activation !== undefined) {
      if (!(await this.closeMany(this.tabs))) return;
      if (await this.installPendingUpdate()) return;
      closeDialogs();
      this.activate(null);
      // Paint the home screen before hiding it. A minimized window does not paint.
      if (!document.hidden) {
        await Promise.race([
          new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
          new Promise(r => setTimeout(r, 100))
        ]);
      }
      this.residentHidden = true;
      clearTimeout(this._warmT);
      await Promise.race([this.telemetry.flush({ incremental: true, final: true }), new Promise(r => setTimeout(r, 1500))]);
      try {
        if (!(await native.hideWindow(activation))) { this.residentHidden = false; }
      } catch (e) {
        this.residentHidden = false;
        throw e;
      }
      return;
    }
    for (const tab of [...this.tabs]) {
      if (tab.dirty || tab.job) {
        if (!(await this.closeTab(tab))) return;
      }
    }
    if (applyUpdate && await this.installPendingUpdate()) return;
    await Promise.race([this.telemetry.flush({ incremental: true, final: true }), new Promise(r => setTimeout(r, 1500))]);
    await onClose();
  }

  async reduceResident({ request, stage }) {
    const epoch = this.residentEpoch;
    const spare = this.spare;
    if (spare) {
      await spare.flush().catch(() => {});
      if (stage === 3 && this.residentHidden && this.residentEpoch === epoch && this.spare === spare) {
        spare.terminate();
        this.spare = null;
      }
    }
    await native.residentReduced(request, stage);
  }

  flushResidentCaches(critical) {
    this.spare?.flush().catch(() => {});
    for (const tab of this.tabs) {
      tab.engine?.flush().catch(() => {});
      if (critical && tab.kind === 'doc' && tab.el.hidden) {
        tab.viewer.discardBitmaps();
        tab.thumbs.clear();
      }
    }
  }

  // ───────────── 열기 ─────────────
  async openDialog() {
    const last = this.recents[0];
    const paths = await native.openDialog({ title: 'PDF 열기', multi: true, defaultPath: last ? dirName(last.path) : undefined,
      filters: [{ name: '모든 지원 파일', extensions: ['pdf', ...HWP_EXTS] }, { name: 'PDF 문서', extensions: ['pdf'] }, HWP_FILTER] });
    if (!paths?.length) {
      this.telemetry?.metric('use', 'open.tab.cancel');
      return paths;
    }
    return this.openPaths(paths);
  }

  async openPaths(paths) {
    this.openingPaths++;
    try {
      const hwps = paths.filter(isHwpPath);
      const pdfs = Promise.all(paths.filter(p => !isHwpPath(p)).map(p => this.openPath(p)));
      const converts = (async () => {
        for (const [i, p] of hwps.entries()) {
          const count = hwps.length > 1 ? ` (${i + 1}/${hwps.length})` : '';
          await this.openHwp(p, undefined, undefined, count);
        }
      })();
      await Promise.all([pdfs, converts]);
    } finally {
      this.openingPaths--;
      this.queuePatchnotes();
    }
  }

  queuePatchnotes() {
    if (!PATCH_NOTES.length || this.residentHidden || this.openingPaths || this.patchnotesQueued ||
        this.settings.patchnotesVersion === this.version) return;
    const pending = this.active?.kind === 'doc' && (this.active.loading ||
      this.active.viewer.firstPaintPending && this.active.engineNotice.hidden);
    if (pending) return;
    this.patchnotesQueued = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.patchnotesQueued = false;
      if (!this.openingPaths && !(this.active?.kind === 'doc' && (this.active.loading ||
        this.active.viewer.firstPaintPending && this.active.engineNotice.hidden))) showPatchnotes(this);
    }));
  }

  async openHwp(path, o, at, count = '') {
    let result;
    try { result = await startHwpConversion(path, { count }).promise; }
    catch (e) { result = { ok: false, error: 'worker', cause: e }; }
    if (!result.ok) {
      if (result.error === 'canceled') { toast(HWP_ERRORS.canceled, { kind: 'plain' }); return null; }
      const text = HWP_ERRORS[result.error] || HWP_ERRORS.worker;
      const error = result.cause || Object.assign(new Error(text), { code: result.error });
      await errorBox('변환 실패', error, { text, literals: [path, baseName(path)] });
      return null;
    }
    return this.openPath(result.pdfPath, { ...o, hwpSource: path }, at);
  }

  openAt(req) {
    if (!req?.path) return null;
    const o = {};
    if (typeof req.page === 'number' && Number.isFinite(req.page)) o.page = Math.max(0, Math.trunc(req.page) - 1);
    if (typeof req.find === 'string' && req.find.trim()) o.find = req.find;
    if (o.page == null && o.find == null) return null;
    return this.openPath(req.path, o);
  }

  applyOpen(tab, o) {
    if (!o) return;
    if (o.page != null) {
      if (!o.grid && o.mode !== 'grid' && tab.mode !== 'doc') tab.setMode('doc');
      tab.setCur(o.page);
    }
    if (o.grid) tab.setGridMode(o.grid);
    else if (o.mode === 'grid') tab.setMode('grid');
    else if (o.tool) tab.panel.show(o.tool);
    if (o.drawTool) tab.setTool(o.drawTool);
    if (o.find) {
      const wasOpen = tab.finder.isOpen;
      const sameQuery = tab.finder.input.value === o.find;
      tab.finder.open('doc', o.find);
      if (sameQuery) {
        if (tab.finder.done && tab.finder.query === o.find) {
          const list = tab.finder.results();
          if (list.length) {
            const at = list.findIndex(r => r.pi >= tab.cur);
            tab.finder.go(at >= 0 ? at : 0, true, list);
          }
        } else if (wasOpen) {
          tab.finder.restart();
        }
      }
    }
  }

  async openPath(path, o, at) {
    if (isHwpPath(path)) return this.openHwp(path, o, at);
    const same = this.tabs.find(t => t.kind === 'doc' && t.path.toLowerCase() === path.toLowerCase());
    if (same) {
      this.telemetry?.metric('use', 'open.tab.reuse');
      this.activate(same);
      if (same.loading) {
        if (o) same.pendingOpen = o;
      } else this.applyOpen(same, o);
      return same;
    }
    if (!isPdfPath(path)) {
      this.telemetry?.metric('use', 'open.tab.reject');
      alertBox('열 수 없는 파일입니다', `${baseName(path)}\nPDF 파일만 문서로 열 수 있습니다.`);
      return null;
    }
    this.telemetry?.metric('use', 'open.tab.new');
    const measure = telemetry?.begin('open');
    const tab = new DocTab(this, path);
    tab._openStarted = performance.now();
    if (!this._firstDocTracked) {
      this._firstDocTracked = true;
      tab._firstDocPaint = true;
    }
    if (o?.hwpSource) {
      tab.hwpSource = o.hwpSource;
      tab.name = stripExt(baseName(tab.hwpSource)) + '.pdf';
    }
    this.addTab(tab, at);
    this.activate(tab);
    try {
      await tab.load();
      if (!tab.hwpSource) {
        try { await restoreGwannaeDocument(tab); }
        catch (error) { if (error.code !== 'ENGINE_TIMEOUT') toastError('관내출장 상태를 복원하지 못했습니다'); }
      }
      o = tab.pendingOpen || o;
      delete tab.pendingOpen;
      const prev = this.recents.find(r => r.path.toLowerCase() === path.toLowerCase());
      if ((!o || o.page == null) && prev && prev.page > 0 && this.settings.resumePage !== false && prev.page < tab.model.pages.length) tab.setCur(prev.page);
      if (!tab.hwpSource) this.addRecent(path, tab.model.pages.length, tab.fileSize, tab.cur);
      this.applyOpen(tab, o);
      if (!tab.hwpSource && !tab.gwannae && this.settings.automation !== false) {
        this.detectGwannaeReport(tab).catch(() => {});
      }
      measure?.('done', tab.fileSize, tab.model.pages.length);
      this.telemetry?.docOpened();
      return tab;
    } catch (e) {
      measure?.(e.code === 'CANCELED' ? 'cancel' : 'fail');
      this.telemetry?.errCode(e.code);
      const i = this.tabs.indexOf(tab);
      if (i >= 0) {
        this.tabs.splice(i, 1);
        tab.tabDom.el.remove();
        if (this.active === tab) this.active = null;
        tab.dispose();
        this.activate(this.tabs[i] || this.tabs[i - 1] || null);
      }
      if (e.code !== 'CANCELED') {
        const missing = e.code === 'READ';
        const title = '문서를 열 수 없습니다';
        const content = h('div', null, h('p', { class: 'dlg-text' }, h('b', null, baseName(path))), h('p', { class: 'dlg-text' }, e.message),
          h('p', { class: 'dlg-sub' }, missing ? '파일이 옮겨졌거나 삭제되었을 수 있습니다. 최근 문서 목록에서 뺄까요?' : e.code === 'BADPDF' ? '파일이 손상되었거나 내려받기가 끝나지 않았을 수 있습니다. 다른 프로그램에서는 열리는지 확인해 보세요.' : ''));
        if (missing) {
          const okv = await openDialog({ title, width: 440, content,
            buttons: [{ label: '목록에서 빼기', value: true, kind: 'primary' }, { label: '닫기', value: false }] }).result;
          if (okv) this.removeRecent(path);
        } else await errorBox(title, e, { content, literals: [path, baseName(path)] });
      }
      return null;
    }
  }

  // 만든 PDF(바이트)를 저장 안 한 새 문서 탭으로 연다. 저장하면 「다른 이름으로」가 열리고 기본 위치는 dir\name.
  // (한글 변환 문서와 같은 방식: hwpSource 자리에 기본 저장 경로를 둔다)
  async openBytes(bytes, name, dir, options = {}) {
    const virtual = dir ? await window.native.join(dir, name) : name;
    const tab = new DocTab(this, virtual);
    tab.hwpSource = virtual;
    tab.name = options.title || name;
    if (options.gwannae) Object.assign(tab.view, { mode: 'page', two: false, cont: true });
    this.addTab(tab);
    this.activate(tab);
    try {
      await tab.load(bytes);
      this.updateTab(tab);
      return tab;
    } catch (e) {
      const i = this.tabs.indexOf(tab);
      if (i >= 0) {
        this.tabs.splice(i, 1);
        tab.tabDom.el.remove();
        if (this.active === tab) this.active = null;
        tab.dispose();
        this.activate(this.tabs[i] || this.tabs[i - 1] || null);
      }
      if (e.code !== 'CANCELED') errorBox('문서를 열 수 없습니다', e, { literals: [virtual, name] });
      return null;
    }
  }

  newTool(id, via = 'quick') {
    const tool = QUICK.find(q => q.id === id);
    if (tool?.disabled || tool?.preparing) return;
    telemetry?.action(id);
    telemetry?.via(id, via);
    if (id === 'gwannae') return this.openGwannae();
    if (id === 'nameplate') return this.openNameplate();
    const tab = new QuickTab(this, id);
    this.addTab(tab);
    this.activate(tab);
    return tab;
  }

  openNameplate() {
    if (!this.nameplateModal) {
      this.nameplateModal = openNameplateDialog(this).finally(() => {
        this.nameplateModal = null;
      });
    }
    return this.nameplateModal;
  }

  openGwannae(source) {
    if (!this.gwannaeInput) {
      this.gwannaeInput = openGwannaeInput(this, source)
        .then(session => session ? openGwannaeDocument(this, session) : null)
        .finally(() => { this.gwannaeInput = null; });
    }
    return this.gwannaeInput;
  }

  openGwanoe(source, tab) {
    if (!this.gwanoeInput) {
      const input = async () => {
        if (!source && tab && !tab.loading && !tab.hwpSource) {
          const path = tab.path;
          try {
            if (!tab.gwannae && await restoreTravelDocument(tab)) return null;
          } catch (error) {
            if (error.code !== 'ENGINE_TIMEOUT') toastError('관외출장 상태를 복원하지 못했습니다');
            return null;
          }
          if (tab.disposed || tab.path !== path) return null;
          if (await detectTravelTab(tab).catch(() => false)) {
            source = { path, password: tab.sources.get(tab.mainSrc)?.password };
          }
          if (tab.disposed || tab.path !== path) return null;
        }
        return openTravelInput(this, source);
      };
      this.gwanoeInput = input()
        .then(result => result ? openTravelDocument(this, result) : null)
        .finally(() => { this.gwanoeInput = null; });
    }
    return this.gwanoeInput;
  }

  async detectGwannaeReport(tab) {
    const path = tab.path;
    const first = tab.model.pages[0];
    const info = first && await tab.getInfo(first);
    if (!this.tabs.includes(tab) || tab.path !== path || !isTripReport(info)) return;
    tab.gwannaeReportPath = path;
    tab.gwannaeHint = true;
    if (this.active === tab) this.updateGwannaeBar();
  }

  updateGwannaeBar() {
    const tab = this.active;
    this.gwannaeSourceBar.hidden = !tab?.gwannae?.missingEvidence;
    for (const t of this.tabs) {
      t.panel?.setGwannaeHint(t === tab && !!t.gwannaeHint && !t.gwannae?.state);
    }
  }

  // 빠른 도구 탭을 같은 자리의 문서 탭으로 바꾼다.
  replaceTab(old, path, o) {
    const i = this.tabs.indexOf(old);
    if (i >= 0) {
      this.tabs.splice(i, 1);
      old.tabDom.el.remove();
      if (this.active === old) this.active = null;
      old.dispose();
    }
    return this.openPath(path, o, i >= 0 ? i : undefined);
  }

  // ───────────── 최근 문서 ─────────────
  addRecent(path, pages, size, page) {
    const old = this.recents.find(r => r.path.toLowerCase() === path.toLowerCase());
    this.recents = this.recents.filter(r => r !== old);
    this.recents.unshift({ path, name: baseName(path), time: Date.now(), pages, size, page: page != null ? page : old ? old.page : 0, pinned: !!(old && old.pinned) });
    // 고정한 문서는 개수 제한에서 뺀다.
    let free = 0;
    this.recents = this.recents.filter(r => r.pinned || ++free <= 30);
    native.setState('recents', this.recents);
    if (!this.active) this.renderRecents();
  }

  removeRecent(path) {
    this.recents = this.recents.filter(r => r.path !== path);
    native.setState('recents', this.recents);
    this.renderRecents();
  }

  togglePin(r) {
    r.pinned = !r.pinned;
    native.setState('recents', this.recents);
    this.renderRecents();
  }

  recentMenu(r, pos) {
    showMenu([
      { label: '열기', icon: 'open', onClick: () => this.openPath(r.path) },
      { label: '파일 위치 열기', icon: 'folderOpen', onClick: () => native.reveal(r.path) },
      { label: r.pinned ? '고정 해제' : '맨 위에 고정', icon: r.pinned ? 'pinOff' : 'pin', onClick: () => this.togglePin(r) },
      '-',
      { label: '목록에서 제외', icon: 'dismiss', title: '파일은 그대로 두고 최근 문서 목록에서만 뺍니다', onClick: () => this.removeRecent(r.path) },
      { label: '파일 삭제…', icon: 'delete', danger: true, title: '파일을 휴지통으로 보냅니다', onClick: () => this.deleteFile(r) }
    ], pos);
  }

  async deleteFile(r) {
    const open = this.tabs.find(t => t.kind === 'doc' && t.path.toLowerCase() === r.path.toLowerCase());
    if (open) return alertBox('삭제할 수 없습니다', '이 문서가 탭에 열려 있습니다. 탭을 닫은 뒤 다시 시도해 주세요.');
    const okv = await confirmBox('파일을 삭제할까요?',
      h('div', null,
        h('p', { class: 'dlg-text' }, h('b', null, r.name), ' 파일을 휴지통으로 보냅니다.'),
        h('p', { class: 'dlg-sub' }, r.path),
        h('p', { class: 'dlg-sub' }, '목록에서만 빼려면 취소한 뒤 「목록에서 제외」를 고르세요.')),
      '파일 삭제', { danger: true, width: 460 });
    if (!okv) return;
    const res = await native.trash(r.path);
    if (!res.ok) return alertBox('삭제하지 못했습니다', res.message || '파일을 휴지통으로 보내지 못했습니다.');
    this.removeRecent(r.path);
    toast('파일을 휴지통으로 보냈습니다 · ' + r.name, { kind: 'plain' });
  }

  renderHome() {
    clear(this.home);
    const card = q => h(q.preparing ? 'div' : 'button', {
      class: 'qcard' + (q.disabled ? ' disabled' : ''),
      ...(q.preparing
        ? { role: 'button', 'aria-disabled': 'true' }
        : { type: 'button', title: q.disabled ? null : q.desc, disabled: !!q.disabled }),
      onclick: q.preparing ? tripleClick(() => this.openGwanoe()) : q.disabled ? null : () => this.newTool(q.id, 'quick')
    },
    h('span', { class: `qc-ic q-tone-${q.group}` }, icon(q.icon, 22)), h('span', { class: 'qc-t' }, q.title),
    q.desc ? h('span', { class: 'qc-d' }, q.desc) : null);
    // 소제목을 따로 다는 묶음(업무자동화)은 맨 끝에 따로 모은다.
    const tools = h('div', { class: 'qgrid' }, QUICK.filter(q => !QUICK_GROUP_TITLES[q.group]).map(card));
    // 팔공 업무도구: 설치 때 「업무자동화 도구」를 끄면 홈의 업무자동화 묶음을 숨긴다(settings.automation === false)
    const extra = Object.entries(QUICK_GROUP_TITLES).filter(([g]) => g !== 'auto' || this.settings.automation !== false).map(([g, title]) => {
      const grid = h('div', { class: 'qgrid' }, QUICK.filter(q => q.group === g).map(card));
      arrowNav(grid, '.qcard:not([aria-disabled="true"])', false);
      return h('section', null, h('h2', null, title), grid);
    });
    arrowNav(tools, '.qcard', false);
    this.recentBox = h('div', { class: 'recents' });
    this.recentSearch = h('input', { class: 'inp inp-sm recent-search', type: 'search', placeholder: '최근 문서 찾기', spellcheck: false, 'aria-label': '최근 문서 찾기' });
    this.recentSearch.addEventListener('input', () => { this.query = this.recentSearch.value.trim().toLowerCase(); this.renderRecents(); });
    // 팔공Finder가 켜져 있으면 PC 전체 문서에서 찾는 단추(최근 문서 찾기에 쓴 말을 그대로 넘김)
    this.finderBtn = button('팔공Finder로 찾기', { kind: 'sec-btn', icon: 'search', iconSize: 14, title: 'PC에 있는 문서를 내용까지 찾습니다',
      onClick: () => native.openFinder?.(this.recentSearch.value.trim()).catch(() => {}) });
    this.finderBtn.hidden = true;
    native.finderEnabled?.().then(on => { this.finderBtn.hidden = !on; }).catch(() => {});
    this.home.appendChild(h('div', { class: 'home-in' },
      h('div', { class: 'home-hero' },
        h('div', null, h('h1', null, '무엇을 할까요?'), h('p', null, '문서를 열어 보거나, 아래 빠른 도구로 바로 처리하세요. PDF · 이미지 · 한글(HWP·HWPX)을 창에 끌어다 놓아도 됩니다.')),
        h('div', { class: 'home-acts' },
          button('PDF 열기', { kind: 'primary big', icon: 'folderOpen', title: 'PDF 열기 (Ctrl+O / Alt+O)', onClick: () => this.openDialog() }),
          button('사용 안내', { kind: 'big', icon: 'help', title: '사용 안내와 단축키 (F1)', onClick: () => this.showHelp() }),
          button('설정', { kind: 'big', icon: 'settings', title: '설정', onClick: () => this.showSettings() }))),
      h('section', null, h('h2', null, '빠른 도구'), tools),
      ...extra,
      h('section', null, h('div', { class: 'sec-head' }, h('h2', null, '최근 문서'), h('div', { class: 'sec-tools' }, this.recentSearch, this.finderBtn)), this.recentBox)));
    this.renderRecents();
  }

  renderRecents() {
    if (!this.recentBox) return;
    clear(this.recentBox);
    this.recentSearch.hidden = this.recents.length < 2;
    if (!this.recents.length) {
      this.recentBox.appendChild(h('div', { class: 'recent-empty' },
        icon('history', 20),
        h('span', { class: 'recent-empty-t' }, '최근에 연 문서가 여기에 표시됩니다.'),
        button('파일 열기', { icon: 'folderOpen', onClick: () => this.openDialog() })));
      return;
    }
    const q = this.query;
    const list = [...this.recents.filter(r => r.pinned), ...this.recents.filter(r => !r.pinned)]
      .filter(r => !q || r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q));
    if (!list.length) {
      this.recentBox.appendChild(h('div', { class: 'recent-empty' }, icon('search', 20), '찾는 문서가 없습니다.'));
      return;
    }
    const token = this._recentTok = (this._recentTok || 0) + 1;
    for (const r of list) {
      const more = iconButton('more', '더보기', () => this.recentMenu(r, { anchor: more, align: 'right' }), 'recent-more');
      more.addEventListener('pointerdown', e => e.stopPropagation());
      const pin = r.pinned ? h('button', { type: 'button', class: 'recent-pin', title: '고정 해제', 'aria-label': '고정 해제', onclick: e => { e.stopPropagation(); this.togglePin(r); } }, icon('pin', 14)) : null;
      const row = h('div', { class: 'recent' + (r.pinned ? ' pinned' : ''), tabIndex: 0, title: r.path, role: 'button' },
        h('span', { class: 'recent-ic' }, icon('pdf', 20)),
        h('span', { class: 'recent-n' }, h('b', null, r.name), h('small', null, dirName(r.path))),
        pin,
        h('span', { class: 'recent-m' }, r.pages ? r.pages + '페이지' : ''),
        h('span', { class: 'recent-m' }, fmtBytes(r.size)),
        h('span', { class: 'recent-d' }, fmtDate(r.time)),
        more);
      row.addEventListener('click', e => { if (!e.target.closest('.recent-more, .recent-pin')) this.openPath(r.path); });
      row.addEventListener('keydown', e => { if (e.key === 'Enter') this.openPath(r.path); else if (e.key === 'Delete') this.removeRecent(r.path); });
      row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); this.recentMenu(r, { x: e.clientX, y: e.clientY }); });
      this.recentBox.appendChild(row);
      native.stat(r.path).then(s => {
        if (token !== this._recentTok || s.exists) return;
        row.classList.add('missing');
        row.title = r.path + '\n파일을 찾을 수 없습니다';
      });
    }
    arrowNav(this.recentBox, '.recent', true);
  }

  // ───────────── 설정 ─────────────
  async showSettings(focus = 'general') {
    if (this.settingsOpen) return;
    this.settingsOpen = true;
    const s = this.settings;
    const gw = { ...GW_DEFAULTS, names: GW_NAMES, ...(s.gwannae || {}) };
    gw.names = { ...GW_NAMES, ...(gw.names || {}) };
    gw.nameRules = { ...gw.nameRules };
    let gwForget = false;
    const activeSheet = this.active?.gwannae?.sheet;
    const now = new Date();
    const nextMonth = new Date(activeSheet?.year ?? now.getFullYear(), activeSheet?.month ?? now.getMonth() + 1, 1);
    const sample = { year: nextMonth.getFullYear(), month: nextMonth.getMonth() + 1, teamName: activeSheet?.dept || gw.teamName || gw.dept || '○○팀' };

    const noteOptions = NOTE_COLORS.map(([name, c]) => ({ value: rgbToHex(c), label: name }));
    const initialNoteColor = s.noteColor || noteOptions[0].value;
    const matchedNote = noteOptions.find(o => o.value.toLowerCase() === initialNoteColor.toLowerCase());
    const initialTheme = THEME_OPTIONS.some(option => option.value === s.theme) ? s.theme : 'light';
    const st = {
      theme: initialTheme,
      fit: s.fit || 'page',
      cont: !!s.cont,
      two: !!s.two,
      cover: !!s.cover,
      resumePage: s.resumePage !== false,
      autoScan: s.autoScan !== false,
      rememberDir: s.rememberDir !== false,
      penColor: (s.pen && s.pen.color) || '#e81224',
      penWidth: (s.pen && s.pen.width) || 2,
      hlColor: (s.hl && s.hl.color) || '#ffeb00',
      hlWidth: (s.hl && s.hl.width) || 12,
      shapeKind: s.shape?.shape || 'rect',
      shapeColor: s.shape?.color === null ? null : (s.shape?.color || '#e81224'),
      shapeWidth: s.shape?.width ?? 2,
      textColor: s.textStyle?.color || '#000000',
      textSize: s.textStyle?.size ?? 14,
      noteColor: matchedNote ? matchedNote.value : noteOptions[0].value,
      noteColorChanged: false,
      maskMode: s.mask?.mode || 'auto',
      maskColor: s.mask?.color || '#000000',
      eraserMode: s.eraser?.mode || 'stroke',
      eraserSize: s.eraser?.size ?? 14,
      stampBrushSize: s.stampBrushSize ?? 16,
      ocrAlways: !!s.ocrAlways,
      printDpi: s.print?.dpi || 200,
      printPaper: s.print?.paper || 'a4',
      printOrient: s.print?.orient || 'auto'
    };

    let info = { canSet: false, isDefault: false };
    try { info = await native.defaultInfo(); } catch (e) { /* 무시 */ }
    let compState = {
      pdfEnabled: s.pdfEnabled !== false,
      automation: s.automation !== false,
      finderEnabled: s.finderEnabled !== false,
      isDefaultPdf: !!info.isDefault,
      canSetDefault: !!info.canSet,
      fastIndex: 'off',
      isDev: !info.canSet
    };
    if (native.getComponents) {
      try { compState = await native.getComponents(); } catch (e) { /* 무시 */ }
    }
    let fastIndexBusy = false;
    const resident = !!native.setResident;
    const autoNow = s.quickStart !== false;
    st.quickStart = autoNow;
    const residentStatus = resident ? await native.residentStatus() : '';
    const update = this.updateInfo || await native.updateInfo();
    if (this.closingWindow || this.residentHidden) {
      this.settingsOpen = false;
      return;
    }

    const row = (label, ctl, desc) => h('div', { class: 'set-row' },
      h('div', { class: 'set-info' },
        h('div', { class: 'set-l' }, label),
        desc ? h('div', { class: 'set-desc' }, desc) : null),
      h('div', { class: 'set-ctl' }, ctl));
    const chkRow = (label, val, on, desc) => {
      const c = checkbox('', val, on);
      c.input.setAttribute('aria-label', label);
      return { el: row(label, c.el, desc), chk: c };
    };
    const sec = (title, ...rows) => h('section', { class: 'set-sec' }, h('h3', { class: 'set-sec-t' }, title), ...rows.filter(Boolean));
    const color = (v, label, on) => {
      const c = h('input', { type: 'color', class: 'color', value: v, 'aria-label': label });
      c.addEventListener('input', () => on(c.value));
      return c;
    };
    const num = (v, min, max, step, label, on) => {
      const n = h('input', { type: 'number', class: 'inp inp-s', min, max, step, value: v, 'aria-label': label });
      n.addEventListener('input', () => { const x = parseFloat(n.value); if (Number.isFinite(x)) on(clamp(x, min, max)); });
      return n;
    };
    const money = (v, on, placeholder, label) => {
      const n = h('input', { type: 'text', class: 'inp gw-money', inputmode: 'numeric', value: v ? Number(v).toLocaleString('ko-KR') : '', placeholder, 'aria-label': label });
      n.addEventListener('change', () => { const x = parseInt(n.value.replace(/[^\d]/g, ''), 10) || 0; on(x); n.value = x ? x.toLocaleString('ko-KR') : ''; });
      return n;
    };

    const openNameRulesModal = async () => {
      const draft = { names: { ...gw.names }, nameRules: { ...gw.nameRules } };
      const inputs = new Map();
      const mkRow = key => {
        const label = GW_EXPORTS[key];
        const input = h('input', { type: 'text', class: 'inp gw-name-rule', value: nameRuleFor(draft, key), 'aria-label': label + ' 파일 이름' });
        const preview = h('small', { class: 'gw-name-preview' });
        const upd = () => { preview.textContent = formatNameRule(input.value.trim() || nameRuleFor(draft, key), sample); };
        input.addEventListener('input', () => {
          if (input.value.trim()) draft.nameRules[key] = input.value.trim();
          else delete draft.nameRules[key];
          upd();
        });
        inputs.set(key, { input, upd });
        upd();
        return h('div', { class: 'form-col' }, h('label', { class: 'form-col' }, h('span', { class: 'form-l' }, label), input), preview);
      };
      const modal = openDialog({
        title: '파일명 규칙', width: 480, cls: 'gw-names-dlg',
        content: h('div', { class: 'form gw-settings' },
          h('div', { class: 'set-desc' }, `다음 달 예시 · ${sample.year}년 ${sample.month}월 · {YYYY}, {MM}, {M}, {소속}, {팀}을 쓸 수 있습니다.`),
          h('div', { class: 'gw-name-rules' }, ['full', 'sheet', 'xlsx', 'cust'].map(mkRow)),
          h('div', null, button('기본값 되돌리기', { onClick: () => {
            draft.names = { ...GW_NAMES };
            draft.nameRules = {};
            for (const [key, { input, upd }] of inputs) { input.value = nameRuleFor(draft, key); upd(); }
          } }))),
        buttons: [{ label: '확인', value: 'ok', kind: 'primary' }, { label: '취소', value: null }]
      });
      if (await modal.result === 'ok') {
        gw.names = draft.names;
        gw.nameRules = draft.nameRules;
      }
    };

    // 1. 일반
    const quickStart = resident ? select([
      { value: 'auto', label: '자동(권장)' }, { value: 'off', label: '끄기' }
    ], autoNow ? 'auto' : 'off', value => { st.quickStart = value === 'auto'; }) : null;
    quickStart?.setAttribute('aria-label', '빠른 시작');
    const theme = select(THEME_OPTIONS, initialTheme, value => {
      st.theme = value;
      this.previewTheme = value;
      this.applyTheme();
    });
    theme.setAttribute('aria-label', '화면 색');
    const compSec = h('section', { class: 'set-sec' });
    const makeSetSwitch = (checked, disabled, label, onToggle) => {
      const btn = h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        class: 'set-sw' + (checked ? ' on' : ''),
        disabled: !!disabled,
        onclick: () => { if (!disabled) onToggle(!checked); }
      });
      return btn;
    };
    const compRow = (label, ctl, desc, { indent = false, dim = false } = {}) => h('div', {
      class: 'set-row' + (indent ? ' indent' : '') + (dim ? ' dim' : '')
    },
    h('div', { class: 'set-info' },
      h('div', { class: 'set-l' }, label),
      desc ? h('div', { class: 'set-desc' }, desc) : null),
    h('div', { class: 'set-ctl' }, ctl));
    let tabBtnsRef = null;
    const renderCompSec = () => {
      clear(compSec);
      compSec.appendChild(h('h3', { class: 'set-sec-t' }, '구성 요소'));
      const pdfOn = compState.pdfEnabled !== false;
      const autoOn = compState.automation !== false;
      const finderOn = compState.finderEnabled !== false;
      const fi = compState.fastIndex || 'off';
      const fiDesc = {
        on: '켜짐 · 파일 목록을 디스크에서 바로 읽어요',
        off: '꺼짐 · 관리자 확인 창이 한 번 떠요',
        blocked: '막힘 · 보안 프로그램이나 정책 때문에 쓸 수 없어요',
        outdated: '업데이트 필요 · 관리자 확인 창이 한 번 떠요'
      }[fi] || '꺼짐 · 관리자 확인 창이 한 번 떠요';

      const applyComp = async (key, nextVal) => {
        if (!native.applyComponent) return;
        try {
          compState = await native.applyComponent(key, nextVal);
          this.settings.pdfEnabled = compState.pdfEnabled !== false;
          this.settings.automation = compState.automation !== false;
          this.settings.finderEnabled = compState.finderEnabled !== false;
          if (tabBtnsRef?.has('gwannae')) tabBtnsRef.get('gwannae').hidden = !this.settings.automation;
          this.renderHome();
          renderCompSec();
        } catch (err) {
          toastError(err?.message || String(err));
        }
      };

      compSec.appendChild(compRow(
        '팔공PDF',
        makeSetSwitch(pdfOn, !finderOn, '팔공PDF', async next => {
          if (!next) {
            const ok = await confirmBox('구성 요소', '팔공PDF를 끄면 이 창이 닫혀요. 끌까요?', '끄기');
            if (!ok) return;
            d.close(null);
          }
          await applyComp('pdf', next);
        }),
        'PDF 보기·편집·변환' + (!finderOn ? ' (마지막 하나는 끌 수 없어요)' : ''),
        { dim: !finderOn }
      ));

      compSec.appendChild(compRow(
        'ㄴ 업무자동화 도구(beta)',
        makeSetSwitch(pdfOn && autoOn, !pdfOn, '업무자동화 도구(beta)', next => applyComp('automation', next)),
        '홈 묶음과 설정 탭 보이기',
        { indent: true, dim: !pdfOn }
      ));

      const defDesc = !pdfOn
        ? '팔공PDF를 켜면 바꿀 수 있어요'
        : compState.isDefaultPdf
          ? '팔공PDF가 기본 PDF 뷰어입니다.'
          : compState.canSetDefault
            ? '켜면 Windows 기본 앱 설정이 열려요.'
            : '개발용 실행에서는 기본 앱을 바꿀 수 없어요.';
      compSec.appendChild(compRow(
        'ㄴ 팔공PDF를 기본 프로그램으로',
        makeSetSwitch(
          pdfOn && !!compState.isDefaultPdf,
          !pdfOn || !compState.canSetDefault,
          '팔공PDF를 기본 프로그램으로',
          next => {
            if (next || compState.isDefaultPdf) applyComp('defaultPdf', true);
          }
        ),
        defDesc,
        { indent: true, dim: !pdfOn || !compState.canSetDefault }
      ));

      compSec.appendChild(compRow(
        '팔공Finder',
        makeSetSwitch(finderOn, !pdfOn, '팔공Finder', next => applyComp('finder', next)),
        'PC의 문서를 내용으로 찾기' + (!pdfOn ? ' (마지막 하나는 끌 수 없어요)' : ''),
        { dim: !pdfOn }
      ));

      let fiBtn = null;
      if (fi === 'off' || fi === 'outdated') {
        fiBtn = button(fastIndexBusy ? '켜는 중…' : '빠른 색인 켜기', {
          disabled: fastIndexBusy || !finderOn,
          onClick: async () => {
            if (!native.enableFastIndex) return;
            fastIndexBusy = true;
            renderCompSec();
            try {
              compState = await native.enableFastIndex();
              if (compState.fastIndex === 'on') toast('빠른 색인을 켰습니다', { kind: 'plain' });
              else if (compState.fastIndex === 'blocked') toastError('보안 프로그램이나 정책 때문에 빠른 색인을 쓸 수 없어요.');
            } catch (err) {
              toastError(err?.message || String(err));
            } finally {
              fastIndexBusy = false;
              renderCompSec();
            }
          }
        });
      } else if (fi === 'blocked') {
        fiBtn = button(fastIndexBusy ? '확인 중…' : '다시 시도', {
          disabled: fastIndexBusy || !finderOn,
          onClick: async () => {
            if (!native.retryFastIndex) return;
            fastIndexBusy = true;
            renderCompSec();
            try {
              compState = await native.retryFastIndex();
              if (compState.fastIndex === 'on') toast('빠른 색인을 켰습니다', { kind: 'plain' });
            } catch (err) {
              toastError(err?.message || String(err));
            } finally {
              fastIndexBusy = false;
              renderCompSec();
            }
          }
        });
      }
      compSec.appendChild(compRow(
        'ㄴ 빠른 색인',
        h('div', { class: 'form-inline' },
          h('span', { class: 'set-val' }, fi === 'on' ? '켜짐' : fi === 'blocked' ? '막힘' : fi === 'outdated' ? '업데이트 필요' : '꺼짐'),
          fiBtn),
        fiDesc,
        { indent: true, dim: !finderOn }
      ));
    };
    this.refreshComponentsUi = nextComp => {
      if (!this.settingsOpen) return;
      compState = nextComp;
      renderCompSec();
    };
    renderCompSec();

    const stats = '익명 사용 통계를 보냅니다(개선에 큰 도움이 됩니다!)';
    const tabGeneral = h('div', { class: 'set-pane' },
      row('화면 색', theme),
      sec('빠른 시작',
        resident
          ? row('빠른 시작', quickStart, residentStatus)
          : row('빠른 시작', h('span', { class: 'set-val' }, '지원되지 않음'), '이 실행 환경에서는 빠른 시작을 사용할 수 없습니다.')),
      compSec,
      chkRow(stats, s.telemetryStats !== false, checked => this.telemetry.setStats(checked)).el);

    // 2. 보기
    const fitSelect = select([
      { value: 'page', label: '페이지 맞춤' }, { value: 'width', label: '너비 맞춤' }, { value: 'height', label: '높이 맞춤' }
    ], st.fit, v => { st.fit = v; });
    fitSelect.setAttribute('aria-label', '처음 배율');
    const coverRow = chkRow('표지 페이지 표시', st.cover, v => { st.cover = v; }, '두 페이지 보기에서 첫 페이지를 혼자 표시합니다.');
    coverRow.chk.input.disabled = !st.two;
    const twoRow = chkRow('두 페이지 보기', st.two, v => { st.two = v; coverRow.chk.input.disabled = !v; }, '화면에 두 페이지를 나란히 펼쳐 봅니다.');
    const tabView = h('div', { class: 'set-pane' },
      sec('문서 열기',
        row('처음 배율', fitSelect, '문서를 처음 열 때 맞출 화면 배율입니다.'),
        chkRow('연속 스크롤', st.cont, v => { st.cont = v; }, '페이지 사이를 끊김 없이 이어서 스크롤합니다.').el,
        twoRow.el,
        coverRow.el,
        chkRow('마지막으로 보던 페이지에서 시작', st.resumePage, v => { st.resumePage = v; }, '최근 문서를 열 때 마지막으로 보던 페이지로 이동합니다.').el,
        chkRow('스캔 문서 방향 확인·글자 인식', st.autoScan, v => { st.autoScan = v; }, '스캔한 문서를 열면 돌아간 쪽을 찾아 알려 주고, 30쪽 이하면 열어 보는 동안 자동으로 글자를 인식해 찾기·복사가 되게 합니다.').el));

    // 3. 편집 도구
    const shapeSelect = select(SHAPES.map(o => ({ value: o.value, label: o.title })), st.shapeKind, v => { st.shapeKind = v; });
    shapeSelect.setAttribute('aria-label', '도형 종류');
    const noteSelect = select(noteOptions, st.noteColor, v => { st.noteColor = v; st.noteColorChanged = true; });
    noteSelect.setAttribute('aria-label', '메모 기본 색상');
    const maskModeSelect = select([{ value: 'auto', label: '자동' }, { value: 'text', label: '텍스트' }, { value: 'box', label: '박스' }], st.maskMode, v => { st.maskMode = v; });
    maskModeSelect.setAttribute('aria-label', '마스킹펜 방식');
    const maskColorSelect = select([{ value: '#000000', label: '검정' }, { value: '#ffffff', label: '흰색' }], st.maskColor, v => { st.maskColor = v; });
    maskColorSelect.setAttribute('aria-label', '마스킹펜 색상');
    const eraserModeSelect = select([{ value: 'stroke', label: '획 전체' }, { value: 'part', label: '닿은 부분만' }], st.eraserMode, v => { st.eraserMode = v; });
    eraserModeSelect.setAttribute('aria-label', '지우개 방식');
    const tabTools = h('div', { class: 'set-pane' },
      sec('필기·도형',
        row('펜', h('div', { class: 'form-inline' }, color(st.penColor, '펜 색상', v => { st.penColor = v; }), num(st.penWidth, 0.5, 12, 0.5, '펜 굵기', v => { st.penWidth = v; }), h('span', { class: 'pf-h' }, 'pt')), '펜으로 그릴 때의 기본 색상과 굵기입니다.'),
        row('형광펜', h('div', { class: 'form-inline' }, color(st.hlColor, '형광펜 색상', v => { st.hlColor = v; }), num(st.hlWidth, 4, 30, 0.5, '형광펜 굵기', v => { st.hlWidth = v; }), h('span', { class: 'pf-h' }, 'pt')), '형광펜 기본 색상과 굵기입니다.'),
        row('도형', h('div', { class: 'form-inline' }, shapeSelect, color(st.shapeColor || '#e81224', '도형 선 색상', v => { st.shapeColor = v; }), num(st.shapeWidth, 0.5, 12, 0.5, '도형 선 굵기', v => { st.shapeWidth = v; }), h('span', { class: 'pf-h' }, 'pt')), '도형 도구의 기본 모양과 선 스타일입니다.')),
      sec('텍스트·메모',
        row('글자 넣기', h('div', { class: 'form-inline' }, color(st.textColor, '텍스트 색상', v => { st.textColor = v; }), num(st.textSize, 6, 144, 1, '텍스트 크기', v => { st.textSize = v; }), h('span', { class: 'pf-h' }, 'pt')), '새 텍스트 상자의 기본 글자 색과 크기입니다.'),
        row('메모 기본 색상', noteSelect, '새 메모를 만들 때 사용하는 기본 색상입니다.')),
      sec('마스킹·지우개·도장·인식',
        row('마스킹펜', h('div', { class: 'form-inline' }, maskModeSelect, maskColorSelect), '마스킹펜 선택 방식과 가림 색의 기본값입니다.'),
        row('지우개', h('div', { class: 'form-inline' }, eraserModeSelect, num(st.eraserSize, 6, 40, 1, '지우개 크기', v => { st.eraserSize = v; }), h('span', { class: 'pf-h' }, 'pt')), '지우개 동작 방식과 크기입니다.'),
        row('도장 브러시 크기', h('div', { class: 'form-inline' }, num(st.stampBrushSize, 4, 60, 1, '도장 브러시 크기', v => { st.stampBrushSize = v; }), h('span', { class: 'pf-h' }, 'px')), '새 도장 편집 창의 브러시·지우개 기본 굵기(화면 픽셀)입니다.'),
        chkRow('스캔 PDF 자동 글자 인식', st.ocrAlways, v => { st.ocrAlways = v; }, '스캔 문서에서 찾기를 열면 묻지 않고 바로 인식합니다.').el));

    // 4. 저장·인쇄
    const printDpiSelect = select([
      { value: 150, label: '보통 (150 dpi)' }, { value: 200, label: '선명 (200 dpi)' }, { value: 300, label: '고품질 (300 dpi)' }
    ], st.printDpi, v => { st.printDpi = Number(v); });
    printDpiSelect.setAttribute('aria-label', '기본 인쇄 품질');
    const printPaperSelect = select([
      { value: 'a4', label: 'A4' }, { value: 'a3', label: 'A3' }, { value: 'letter', label: 'Letter' }
    ], st.printPaper, v => { st.printPaper = v; });
    printPaperSelect.setAttribute('aria-label', '모아 찍기·포스터 기본 용지');
    const printOrientSelect = select([
      { value: 'auto', label: '자동' }, { value: 'portrait', label: '세로' }, { value: 'landscape', label: '가로' }
    ], st.printOrient, v => { st.printOrient = v; });
    printOrientSelect.setAttribute('aria-label', '모아 찍기·포스터 용지 방향');
    const tabSave = h('div', { class: 'set-pane' },
      sec('저장',
        chkRow('마지막 저장 폴더 기억', st.rememberDir, v => { st.rememberDir = v; }, '다른 이름으로 저장할 때 마지막에 고른 폴더를 엽니다.').el),
      sec('인쇄',
        row('기본 인쇄 품질', printDpiSelect, '일반 인쇄와 모아 찍기·포스터 인쇄의 해상도입니다.'),
        row('모아 찍기·포스터 용지', printPaperSelect, '모아 찍기·포스터 인쇄 패널의 기본 용지 크기입니다.'),
        row('모아 찍기·포스터 방향', printOrientSelect, '모아 찍기·포스터 인쇄 패널의 기본 용지 방향입니다.')));

    // 5. 업무자동화
    const folderVal = h('span', { class: 'set-val set-path', title: gw.exportFolder || '바탕화면 (기본값)' }, gw.exportFolder || '바탕화면 (기본값)');
    const folderResetBtn = button('기본값', {
      onClick: () => {
        gw.exportFolder = '';
        folderVal.textContent = '바탕화면 (기본값)';
        folderVal.title = '바탕화면 (기본값)';
        folderResetBtn.disabled = true;
      }
    });
    folderResetBtn.disabled = !gw.exportFolder;
    const folderPickBtn = button('변경…', {
      onClick: async () => {
        const picked = await native.folderDialog({ title: '관내출장 서류 기본 저장 폴더', defaultPath: gw.exportFolder || undefined });
        if (!picked) return;
        gw.exportFolder = picked;
        folderVal.textContent = picked;
        folderVal.title = picked;
        folderResetBtn.disabled = false;
      }
    });
    const tabGwannae = h('div', { class: 'set-pane gw-settings' },
      sec('관내출장 계산 기준',
        row('하루 한도', h('div', { class: 'form-inline' }, money(gw.dailyCap, v => { gw.dailyCap = v; }, '없음', '하루 한도'), h('span', { class: 'pf-h' }, '원')), '같은 날 여러 건의 합계 상한입니다.'),
        row('일반출장자 상한', h('div', { class: 'form-inline' }, money(gw.generalCap, v => { gw.generalCap = v; }, '없음', '일반출장자 상한'), h('span', { class: 'pf-h' }, '원')), '한 사람 한 달 지급액 상한입니다.'),
        row('상시출장자', h('div', { class: 'form-inline' },
          money(gw.regularCap, v => { gw.regularCap = v || 220000; }, '220,000', '상시출장자 상한'),
          h('span', { class: 'pf-h' }, '원 ·'),
          num(gw.regularThreshold, 1, 31, 1, '상시출장 기준 횟수', v => { gw.regularThreshold = clamp(Math.round(v) || 15, 1, 31); }),
          h('span', { class: 'pf-h' }, '회 이상 전액')), '미만이면 횟수 비율로 계산합니다.')),
      sec('저장 및 기억',
        row('파일명 규칙', button('파일명 규칙…', { onClick: () => openNameRulesModal() }), '출력 종류별 파일 이름 규칙을 편집하거나 기본값으로 돌립니다.'),
        row('기본 저장 폴더', h('div', { class: 'form-inline' }, folderVal, folderPickBtn, folderResetBtn), '관내출장 서류를 내보낼 때 처음 열리는 폴더입니다.'),
        row('사람별 기억', button('사람별 기억 지우기', { onClick: e => { gwForget = true; e.currentTarget.disabled = true; e.currentTarget.querySelector('.btn-l').textContent = '저장하면 지웁니다'; } }), '다음 달에도 기억하는 직급·계좌·상시·별도소속을 비웁니다.')));

    // 6. 정보
    const updateStatus = h('span', { class: 'set-val', role: 'status' });
    const checkUpdate = update.configured && native.checkUpdate ? button('업데이트 확인', {
      onClick: async () => {
        checkUpdate.disabled = true;
        updateStatus.classList.remove('set-val-muted');
        updateStatus.textContent = '확인 중…';
        try {
          const nextInfo = await native.checkUpdate();
          if (native.netStatus) this.applyNetStatus(await native.netStatus());
          this.showUpdateStatus(nextInfo);
        } catch (e) {
          this.applyNetStatus({ ...this.netStatus, update: 'no' });
        } finally {
          checkUpdate.disabled = false;
        }
      }
    }) : null;
    const renderUpdateStatus = info => {
      const configured = !!info?.configured;
      const offline = configured && (this.netStatus?.update === 'no' || (info?.lastCheck?.status === 'error' && this.netStatus?.update !== 'ok'));
      updateStatus.classList.toggle('set-val-muted', offline);
      if (checkUpdate) checkUpdate.hidden = !configured || offline;
      if (offline) {
        updateStatus.textContent = '인터넷에 연결되지 않아 업데이트를 확인하지 않아요';
        return;
      }
      updateStatus.textContent = !configured ? '자동 업데이트가 꺼진 판이에요' : ({
        'up-to-date': '최신 버전이에요',
        downloaded: '새 버전 준비됨 · 다음에 켤 때 적용돼요'
      })[info.lastCheck?.status] || '';
    };
    this.renderUpdateStatus = renderUpdateStatus;
    renderUpdateStatus(update);
    const sourceBtn = button('소스 코드', { onClick: async () => {
      const { app } = await this.loadLicenses().catch(() => ({ app: {} }));
      if (app.source) native.openExternal?.(app.source);
    } });
    sourceBtn.hidden = true;
    this.loadLicenses().then(({ app }) => { sourceBtn.hidden = !app.source; }).catch(() => {});
    const tabInfo = h('div', { class: 'set-pane' },
      sec('프로그램 정보',
        row('버전', h('span', { class: 'set-val' }, `팔공PDF ${this.version}`), '현재 실행 중인 팔공PDF 버전입니다.'),
        row('자동 업데이트', h('div', { class: 'form-inline' }, updateStatus, checkUpdate)),
        row('사용 안내', button('도움말·단축키', { icon: 'help', onClick: () => { this.settingsOpen = false; d.close(null); this.showHelp(); } }), '기본 사용법과 단축키 목록 창을 엽니다.'),
        row('오픈소스 라이선스', h('div', { class: 'form-inline' }, sourceBtn,
          button('라이선스 보기', { onClick: () => { this.settingsOpen = false; d.close(null); this.showLicenses(); } })),
          '팔공PDF는 AGPL-3.0 자유 소프트웨어예요. 누구나 소스 코드를 받을 수 있어요.')));

    const TABS = [
      { id: 'general', label: '일반', icon: 'settings', pane: tabGeneral },
      { id: 'view', label: '보기', icon: 'onePage', pane: tabView },
      { id: 'tools', label: '편집 도구', icon: 'pen', pane: tabTools },
      { id: 'save', label: '저장·인쇄', icon: 'save', pane: tabSave },
      { id: 'gwannae', label: '업무자동화', icon: 'automation', pane: tabGwannae },
      { id: 'info', label: '정보', icon: 'info', pane: tabInfo }
    ].filter(t => t.id !== 'gwannae' || this.settings.automation !== false);
    let activeId = TABS.some(t => t.id === focus) ? focus : 'general';
    const nav = h('div', { class: 'settings-nav', role: 'tablist', 'aria-label': '설정 분류', 'aria-orientation': 'vertical' });
    const stage = h('div', { class: 'settings-stage', role: 'tabpanel' });
    const tabBtns = new Map();
    tabBtnsRef = tabBtns;
    const selectTab = (id, moveFocus = false) => {
      activeId = id;
      for (const tab of TABS) {
        const btn = tabBtns.get(tab.id), on = tab.id === id;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
        tab.pane.hidden = !on;
      }
      stage.setAttribute('aria-labelledby', `settings-tab-${id}`);
      stage.scrollTop = 0;
      if (moveFocus) tabBtns.get(id)?.focus();
    };
    for (const tab of TABS) {
      const btn = h('button', {
        type: 'button', id: `settings-tab-${tab.id}`, class: 'settings-tab', role: 'tab',
        'aria-selected': 'false', tabIndex: -1,
        onclick: () => selectTab(tab.id)
      }, icon(tab.icon, 18), h('span', null, tab.label));
      tabBtns.set(tab.id, btn);
      nav.appendChild(btn);
      stage.appendChild(tab.pane);
    }
    nav.addEventListener('keydown', e => {
      const i = TABS.findIndex(t => t.id === activeId);
      let next = -1;
      if (e.key === 'ArrowDown') next = (i + 1) % TABS.length;
      else if (e.key === 'ArrowUp') next = (i - 1 + TABS.length) % TABS.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = TABS.length - 1;
      if (next < 0) return;
      e.preventDefault();
      e.stopPropagation();
      selectTab(TABS[next].id, true);
    });
    selectTab(activeId);

    const content = h('div', { class: 'settings-shell' }, nav, stage);
    const d = openDialog({
      title: '설정', width: 760, cls: 'settings-dlg', content,
      buttons: [{ label: '저장', value: 'ok', kind: 'primary' }, { label: '취소', value: null }]
    });
    const v = await d.result;
    this.previewTheme = null;
    this.renderUpdateStatus = null;
    this.refreshComponentsUi = null;
    this.settingsOpen = false;
    if (v !== 'ok') {
      this.applyTheme();
      return;
    }
    if (st.theme !== initialTheme) this.saveSetting('theme', st.theme, true);
    this.applyTheme();
    const { names, nameRules, dailyCap, generalCap, regularCap, regularThreshold, exportFolder } = gw;
    const nextGw = { ...(s.gwannae || {}), names, nameRules, dailyCap, generalCap, regularCap, regularThreshold, ...(gwForget ? { people: {} } : {}) };
    if (exportFolder) nextGw.exportFolder = exportFolder;
    else delete nextGw.exportFolder;
    this.saveSetting('gwannae', nextGw);
    this.saveSetting('fit', st.fit);
    this.saveSetting('cont', st.cont);
    this.saveSetting('two', st.two);
    this.saveSetting('cover', st.cover);
    const prevResume = s.resumePage !== false;
    const prevRemember = s.rememberDir !== false;
    this.saveSetting('resumePage', st.resumePage);
    this.saveSetting('autoScan', st.autoScan);
    this.saveSetting('rememberDir', st.rememberDir);
    if (st.resumePage !== prevResume) this.telemetry.metric('use', 'setting.restorePage.' + (st.resumePage ? 'on' : 'off'));
    if (st.rememberDir !== prevRemember) this.telemetry.metric('use', 'setting.rememberDir.' + (st.rememberDir ? 'on' : 'off'));
    this.saveSetting('pen', Object.assign({}, s.pen, { color: st.penColor, width: st.penWidth }));
    this.saveSetting('hl', Object.assign({}, s.hl, { color: st.hlColor, width: st.hlWidth }));
    const shapeColor = (st.shapeKind === 'line' || st.shapeKind === 'arrow') && !st.shapeColor ? '#e81224' : st.shapeColor;
    this.saveSetting('shape', Object.assign({}, s.shape, { shape: st.shapeKind, color: shapeColor, width: st.shapeWidth }));
    this.saveSetting('textStyle', Object.assign({}, s.textStyle, { color: st.textColor, size: st.textSize }));
    if (st.noteColorChanged) this.saveSetting('noteColor', st.noteColor);
    this.saveSetting('mask', Object.assign({}, s.mask, { mode: st.maskMode, color: st.maskColor }));
    if (s.maskPanel) this.saveSetting('maskPanel', Object.assign({}, s.maskPanel, { color: st.maskColor.toLowerCase() }));
    this.saveSetting('eraser', Object.assign({}, s.eraser, { mode: st.eraserMode, size: st.eraserSize }));
    this.saveSetting('stampBrushSize', st.stampBrushSize);
    this.saveSetting('ocrAlways', st.ocrAlways);
    this.saveSetting('print', Object.assign({}, s.print, { dpi: st.printDpi, paper: st.printPaper, orient: st.printOrient }));
    if (resident && st.quickStart !== autoNow) {
      try {
        await native.setResident(st.quickStart);
        this.saveSetting('quickStart', st.quickStart);
        this.telemetry.metric('use', 'setting.quickStart.' + (st.quickStart ? 'on' : 'off'));
      } catch (e) {
        toastError('Windows 시작 설정 · ' + e.message);
      }
    }
    toast('설정을 저장했습니다', { kind: 'plain' });
  }

  // 문서 탭이면 찾기 버튼 아래 통합 검색 창(기능이 위), 아니면 가운데 위 기능 검색 창
  openSearch() {
    const doc = this.active?.kind === 'doc' && !this.active.loading ? this.active : null;
    if (doc && doc.mode !== 'grid') doc.finder.open('cmd');
    else openPalette(this);
  }

  // ───────────── 키보드 ─────────────
  onKey(e) {
    if (e.isComposing) return;
    if (e.target?.closest?.('.color-picker')) return;
    if (dialogOpen()) return;
    if (menuHandlesKey(e)) return;
    const k = e.key;
    const ctrl = e.ctrlKey && !e.altKey, alt = e.altKey && !e.ctrlKey;
    const inText = isTextTarget(e.target) || isTextTarget(document.activeElement);
    const done = () => { e.preventDefault(); e.stopPropagation(); };
    if (ctrl && !e.shiftKey && !e.metaKey && (e.code === 'Backslash' || e.code === 'IntlYen' || k === '\\')) {
      done();
      if (!e.repeat) this.chooseSideBySide();
      return;
    }
    if (k === 'F1') { done(); return this.showHelp(); }
    if (k === 'F11') { done(); return native.setFullScreen(!document.body.classList.contains('fullscreen')); }
    if (alt && e.code === 'Backquote') { done(); return this.activate(null); }
    if (alt && /^Digit[1-9]$/.test(e.code)) {
      done();
      const t = this.tabs[parseInt(e.code.slice(5), 10) - 1];
      if (t) this.activate(t);
      return;
    }
    if (ctrl && e.shiftKey && e.code === 'KeyT') { done(); return this.reopenClosed(); }
    if (ctrl && (k === 'o' || k === 'O' || k === 'ㅐ')) { done(); return this.openDialog(); }
    if (alt && !e.shiftKey && !e.metaKey && !inText) {
      if (e.code === 'KeyO') { done(); return this.openDialog(); }
      if (e.code === 'KeyX') { done(); return this.requestWindowClose(); }
    }
    if (ctrl && (k === 'w' || k === 'W' || k === 'ㅈ' || e.code === 'F4')) { done(); if (this.active) this.closeTab(this.active); return; }
    if (ctrl && (k === 'Tab' || k === 'PageDown' || k === 'PageUp')) {
      done();
      const list = [null, ...this.tabs];
      const dir = (k === 'PageUp' || (k === 'Tab' && e.shiftKey)) ? -1 : 1;
      const i = list.indexOf(this.active);
      return this.activate(list[(i + dir + list.length) % list.length]);
    }
    if (ctrl && (k === '=' || k === '+' || k === '-' || k === '0') && !this.active) { done(); return; }
    if (ctrl && e.code === 'KeyR' && !this.active) { done(); return; }
    if (alt && k === 'F4') return;
    if (!ctrl && !alt && !e.metaKey && (this.sideBar.contains(e.target) || this.sideDivider === e.target || this.tabsEl.contains(e.target)) &&
        /^(Arrow(Left|Right)|Home|End|Enter| )$/.test(k)) return;
    if (this.active && this.active.handleKey(this.normKey(e), inText)) done();
    else if (k === 'Escape' && document.body.classList.contains('fullscreen')) { done(); native.setFullScreen(false); }
    else if (alt && !inText && k !== 'Alt') { /* Alt 조합이 시스템 메뉴를 열지 않게 */ if (k.length === 1) e.preventDefault(); }
  }

  // 한글 입력 상태에서도 Ctrl 조합이 동작하도록 물리 키 기준으로 보정
  normKey(e) {
    if (!(e.ctrlKey || e.altKey) || !/^Key[A-Z]$/.test(e.code) || /^[a-zA-Z]$/.test(e.key)) return e;
    const key = e.code.slice(3).toLowerCase();
    return new Proxy(e, { get: (t, p) => p === 'key' ? key : (typeof t[p] === 'function' ? t[p].bind(t) : t[p]) });
  }

  showHelp() {
    if (this.helpOpen) return;
    this.helpOpen = true;
    const keys = text => text.split(' / ').map((s, i) => [i ? h('span', { class: 'kbd-or' }, '또는') : null,
      (s === '+' ? [s] : s.split('+')).map((p, j) => [j ? '+' : null, h('kbd', null, p)])]);
    const sec = (title, rows) => h('div', { class: 'help-sec' }, h('h3', null, title),
      h('table', { class: 'help-table' }, rows.map(([key, action]) => h('tr', null, h('th', null, keys(key)), h('td', null, action)))));
    const guide = h('div', { class: 'help-guide' },
      h('h3', null, '기본 사용법'),
      h('ul', null,
        h('li', null, h('b', null, '편집은 저장할 때 반영됩니다. '), '회전·삭제·주석·마스킹 등은 저장 전까지 원본 파일을 바꾸지 않으며, 수정된 탭에는 * 가 표시됩니다.'),
        h('li', null, h('b', null, '저장 '), '버튼은 처음에는 저장할 곳을 묻고, 그다음부터는 그 파일에 바로 저장합니다. 옆의 ▾ 를 누르면 오른쪽에 압축·암호·제출용 정리와 「기존 파일에 저장」이 있는 저장 패널이 열립니다.'),
        h('li', null, h('b', null, '펜·형광펜·도형·메모·새 글 상자 '), '는 PDF 표준 주석으로 저장되어 다른 PDF 프로그램에서도 보이고, 다시 열어 고치거나 지울 수 있습니다.'),
        h('li', null, h('b', null, '마스킹펜 '), '으로 가릴 부분을 표시합니다. 개인정보 삭제는 마스킹펜 옵션 바 또는 Ctrl+H로 엽니다. 저장하면 가린 글자와 이미지가 파일에서 삭제되어 복구할 수 없습니다.'),
        h('li', null, h('b', null, '전체보기 '), '에서 페이지 삽입·추출·분할을 고르고, 페이지를 두 번 누르면 문서 보기로 돌아갑니다. 썸네일을 끌어 순서를 바꿉니다.'),
        h('li', null, h('b', null, '글자를 끌어 선택 '), '하면 바로 위에 복사·형광펜·밑줄·메모·마스킹 바가 나타납니다. 사진을 누르면 복사·저장 바가 나타납니다.')));
    const d = openDialog({
      title: '사용 안내', width: 800, cls: 'help',
      content: h('div', { class: 'help-body' }, guide,
        h('div', { class: 'help-cols' },
          h('div', null,
            sec('파일과 탭', [['Ctrl+O / Alt+O', 'PDF 열기'], ['Ctrl+S / Alt+S', '저장 (처음은 다른 이름으로, 이후 같은 파일에 저장)'], ['Alt+V', '다른 이름으로 저장'], ['Ctrl+Shift+S', '기존 파일에 저장'], ['Ctrl+P / Alt+P', '인쇄'], ['Ctrl+W / Ctrl+F4', '탭 닫기'], ['Alt+X', '끝내기'], ['Ctrl+Shift+T', '닫은 탭 다시 열기'], ['Alt+`', '홈'], ['Alt+1 / Alt+9', '1~9번째 탭으로 이동'], ['Ctrl+Tab', '다음 탭'], ['F11', '전체 화면'], ['F1', '사용 안내']]),
            sec('편집', [['Ctrl+Z', '실행 취소'], ['Ctrl+Y', '다시 실행'], ['Ctrl+R', '시계 방향으로 회전'], ['Ctrl+Shift+R', '반시계 방향으로 회전'], ['Delete', '선택한 페이지 삭제 / 주석 지우기'], ['Ctrl+A', '글자 모두 선택 / 페이지 모두 선택'], ['Ctrl+C', '선택한 글자·사진 복사']]),
            sec('썸네일', [['방향키', '앞뒤 페이지 고르기'], ['Shift+방향키', '여러 페이지 고르기'], ['Home / End', '첫 / 마지막 페이지'], ['PageUp / PageDown', '한 화면씩'], ['Ctrl+방향키', '고른 페이지 옮기기']]),
            sec('선택한 주석', [['Ctrl+C', '복사'], ['Ctrl+V', '붙여넣기'], ['Ctrl+D', '복제'], ['방향키', '1pt 이동'], ['Shift+방향키', '10pt 이동']])),
          h('div', null,
            sec('도구', [['V', '선택'], ['H', '손'], ['Space', '누르는 동안 손 도구'], ['P', '펜'], ['I', '형광펜'], ['M', '마스킹펜'], ['E', '지우개'], ['U', '도형'], ['Ctrl+T', '텍스트 편집'], ['N', '메모'], ['] / + / =', '굵게'], ['[ / −', '가늘게'], ['Esc', '도구 끝내기 · 선택 해제']]),
            sec('텍스트 편집', [['Ctrl+] / Ctrl+[', '글자 크게 / 작게'], ['Alt+Shift+W / Alt+Shift+N', '자간 넓게 / 좁게'], ['Delete', '고른 글줄 또는 글 상자 삭제']]),
            sec('보기와 이동', [['Ctrl+휠', '확대·축소'], ['Ctrl+＋ / Ctrl+－', '확대 / 축소'], ['Ctrl+0', '페이지 맞춤'], ['Ctrl+1', '실제 크기 (100%)'], ['Ctrl+2', '너비 맞춤'], ['Ctrl+\\', '나란히 보기'], ['Alt+G', '페이지 이동'], ['← / →', '이전 / 다음 페이지'], ['Alt+← / Alt+→', '이동 기록 뒤로 / 앞으로'], ['Home / End', '첫 / 마지막 페이지'], ['휠 클릭', '자동 스크롤']]),
            sec('찾기와 마스킹', [['Ctrl+F', '찾기'], ['Enter / F3', '다음 결과'], ['Shift+Enter', '이전 결과'], ['Ctrl+H', '개인정보 삭제 패널 열기']]))),
        h('p', { class: 'help-foot' }, `팔공PDF ${this.version} · 글자 입력 중에는 편집 단축키가 입력을 방해하지 않습니다. · PDF 엔진 MuPDF (AGPL), 글꼴 Pretendard, 아이콘 Fluent UI System Icons`)),
      buttons: [{ label: '닫기', value: null, kind: 'primary' }, { label: '설정', value: 'settings' }]
    });
    d.result.then(v => { this.helpOpen = false; if (v === 'settings') this.showSettings(); });
  }
}

const app = new App();
window.onpdf = app;
const unexpected = error => {
  if (!canReport(error)) return;
  telemetry?.count('app', 'fail');
  errorBox('프로그램 오류', error, { unhandled: true });
};
window.addEventListener('error', event => {
  if (!event.message) return;
  unexpected(event.error || { message: event.message, stack: `${event.filename}:${event.lineno}:${event.colno}` });
});
window.addEventListener('unhandledrejection', event => unexpected(event.reason ?? '알 수 없는 오류'));
app.start().catch(e => {
  document.body.appendChild(h('pre', { style: { padding: '24px', whiteSpace: 'pre-wrap' } }, '앱을 시작하지 못했습니다.\n' + (e && e.stack || e)));
  unexpected(e);
});
