'use strict';
// 온PDF 메인 프로세스: 창, 파일 입출력, 기본 대화상자, 인쇄, 상태 저장.
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu, clipboard, screen, nativeImage, nativeTheme, ClipboardItem, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const reg = require('./register.js');
const { startUpdates } = require('./update.js');
const { registerStamps } = require('./stamps.js');
const { registerOcr } = require('./ocr.js');
const { registerRecovery } = require('./recovery.js');
const { registerHwp, toPdf, isHwpPath, removeOutput } = require('./hwp.js');

const ROOT = path.join(__dirname, '..');
const APP_DIR = path.join(ROOT, 'app');
const MUPDF_DIR = path.join(ROOT, 'node_modules', 'mupdf', 'dist');
const STRIP_COLOR = '#dde3ea';
const APP_URL = 'app://onpdf/index.html';

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } }
]);

if (process.env.ONPDF_USERDATA) app.setPath('userData', process.env.ONPDF_USERDATA);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf'
};

let win = null;
let allowClose = false;
let pendingOpen = [];
let updates;
const debugStartup = !!process.env.ONPDF_DEBUG;
const startup = { ready: null, readyToShow: null, rendererReady: null };

function markStartup(key) {
  startup[key] = process.hrtime.bigint();
  // app:ready가 창 표시보다 빠르면 두 시각이 모인 뒤 렌더러에 따로 보낸다.
  if (debugStartup && startup.readyToShow !== null && startup.rendererReady !== null) {
    win.webContents.send('app:startup-timing', startupTiming());
  }
}

function startupTiming() {
  const ms = time => time === null ? null : Number(time - startup.ready) / 1e6;
  return { readyToShowMs: ms(startup.readyToShow), rendererReadyMs: ms(startup.rendererReady) };
}

// ───────────── 상태 저장 ─────────────
let statePath = null;
let state = { settings: {}, recents: [], window: null };
let saveTimer = null;

function loadState() {
  statePath = path.join(app.getPath('userData'), 'onpdf-state.json');
  try {
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (s && typeof s === 'object') state = Object.assign(state, s);
  } catch (e) { /* 처음 실행 */ }
  if (!Array.isArray(state.recents)) state.recents = [];
  if (!state.settings || typeof state.settings !== 'object') state.settings = {};
}

function flushState() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath + '.tmp', JSON.stringify(state));
    fs.renameSync(statePath + '.tmp', statePath);
  } catch (e) { /* 저장 실패는 다음에 다시 시도 */ }
}

function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(flushState, 400);
}

// ───────────── 파일 인수 ─────────────
function filesFromArgv(argv, cwd = process.cwd()) {
  const out = [];
  if (argv.some(a => ['--merge', '--compress', '--to-pdf'].includes(a))) return out;
  for (const a of argv.slice(1)) {
    if (!a || a.startsWith('-')) continue;
    if (!/\.pdf$/i.test(a) && !isHwpPath(a)) continue;
    try {
      const p = path.resolve(cwd, a);
      if (fs.statSync(p).isFile()) out.push(p);
    } catch (e) { /* 없는 파일 */ }
  }
  return out;
}

// 탐색기 우클릭 메뉴: 파일마다 따로 실행되므로 짧은 시간 안의 호출을 하나로 모은다.
const verbBuffers = new Map();
let pendingVerbs = [];
let converting = 0;
function verbFromArgv(argv, cwd) {
  for (const v of ['--merge', '--compress', '--to-pdf']) {
    const i = argv.indexOf(v);
    if (i < 0) continue;
    const files = argv.slice(i + 1).filter(a => a && !a.startsWith('-') &&
      ((v !== '--to-pdf' && /\.pdf$/i.test(a)) || (v !== '--compress' && isHwpPath(a))))
      .map(a => path.resolve(cwd, a));
    return { verb: v.slice(2), files };
  }
  return null;
}
function queueVerb(v) {
  if (!v) return;
  const batch = verbBuffers.get(v.verb) || { verb: v.verb, files: new Map() };
  for (const file of v.files) batch.files.set(file.toLowerCase(), file);
  clearTimeout(batch.timer);
  batch.timer = setTimeout(() => flushVerb(batch), v.verb === 'compress' ? 700 : 500);
  verbBuffers.set(v.verb, batch);
}
function flushVerb(batch) {
  verbBuffers.delete(batch.verb);
  const v = { verb: batch.verb, files: [...batch.files.values()] };
  if (v.verb === 'to-pdf') {
    convertVerb(v.files);
    return;
  }
  v.files = v.files.filter(file => { try { return fs.statSync(file).isFile(); } catch (e) { return false; } });
  if (win && rendererReady) win.webContents.send('app:verb', v);
  else pendingVerbs.push(v);
}

async function saveConverted(file, pdfPath) {
  const dir = path.dirname(file);
  const name = path.basename(file, path.extname(file));
  for (let n = 0; ; n++) {
    const dest = path.join(dir, n ? `${name} (${n}).pdf` : name + '.pdf');
    try {
      await fs.promises.copyFile(pdfPath, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

function quitWithoutWindow() {
  if (!win && !converting && !verbBuffers.has('to-pdf')) app.quit();
}

async function convertVerb(files) {
  converting++;
  let done = 0;
  try {
    for (const file of files) {
      const result = await toPdf(file);
      if (!result.ok) continue;
      try { await saveConverted(file, result.pdfPath); done++; }
      catch (e) { /* 다른 파일 변환은 이어서 한다. */ }
      finally { await removeOutput(result.pdfPath); }
    }
    const failed = files.length - done;
    const message = failed ? `${done}개 변환, ${failed}개 실패` : `PDF로 변환했습니다 (${done}개)`;
    const notification = new Notification({ title: '온PDF', body: message });
    if (win && rendererReady) win.webContents.send('app:verb', { verb: 'to-pdf', message, failed });
    if (files.length && Notification.isSupported()) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        const finish = () => { clearTimeout(timer); resolve(); };
        notification.once('show', finish);
        notification.once('failed', finish);
        try { notification.show(); } catch (e) { finish(); }
      });
    }
  } finally {
    converting--;
    quitWithoutWindow();
  }
}

// ───────────── 프로토콜 ─────────────
function within(dir, file) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function registerProtocol() {
  protocol.handle('app', async req => {
    try {
      const u = new URL(req.url);
      if (u.pathname.startsWith('/@local/')) {
        const file = decodeURIComponent(u.pathname.slice('/@local/'.length));
        return net.fetch(pathToFileURL(file).toString());
      }
      const p = decodeURIComponent(u.pathname);
      let file;
      if (p.startsWith('/vendor/mupdf/')) {
        file = path.join(MUPDF_DIR, p.slice('/vendor/mupdf/'.length));
        if (!within(MUPDF_DIR, file)) return new Response('forbidden', { status: 403 });
      } else {
        file = path.join(APP_DIR, p === '/' ? 'index.html' : p);
        if (!within(APP_DIR, file)) return new Response('forbidden', { status: 403 });
      }
      const data = await fs.promises.readFile(file);
      return new Response(data, {
        headers: { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' }
      });
    } catch (e) {
      return new Response('not found', { status: 404 });
    }
  });
}

// ───────────── 창 ─────────────
function restoreBounds() {
  const w = state.window;
  const def = { width: 1280, height: 860 };
  if (!w || !w.bounds) return def;
  const b = w.bounds;
  const visible = screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 60;
  });
  return visible ? { x: b.x, y: b.y, width: Math.max(720, b.width), height: Math.max(480, b.height) } : def;
}

function createWindow() {
  allowClose = false;
  rendererReady = false;
  startup.readyToShow = startup.rendererReady = null;
  const b = restoreBounds();
  win = new BrowserWindow(Object.assign({
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: STRIP_COLOR,
    title: '팔공PDF',
    icon: path.join(ROOT, 'src-tauri', 'icons', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: STRIP_COLOR, symbolColor: '#1b1b1b', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  }, b));
  if (state.window && state.window.maximized) win.maximize();
  win.once('ready-to-show', () => {
    markStartup('readyToShow');
    win.show();
  });
  const contents = win.webContents;
  const localFontPage = (wc, details) => wc === contents && wc.getURL() === APP_URL && details.isMainFrame;
  contents.session.setPermissionCheckHandler((wc, permission, origin, details) =>
    permission !== 'local-fonts' || (localFontPage(wc, details) && /^app:\/\/onpdf\/?$/.test(origin)));
  contents.session.setPermissionRequestHandler((wc, permission, reply, details) => {
    reply(permission !== 'local-fonts' || (localFontPage(wc, details) && details.requestingUrl === APP_URL));
  });
  win.loadURL(APP_URL);
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && (!app.isPackaged || process.env.ONPDF_DEBUG)) {
      win.webContents.toggleDevTools();
    }
  });
  const remember = () => {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const maximized = win.isMaximized();
    state.window = { maximized, bounds: maximized && state.window && state.window.bounds ? state.window.bounds : win.getNormalBounds() };
    saveStateSoon();
  };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('maximize', () => { remember(); win.webContents.send('win:state', { maximized: true }); });
  win.on('unmaximize', () => { remember(); win.webContents.send('win:state', { maximized: false }); });
  win.on('focus', () => { win.flashFrame(false); win.webContents.send('win:focus', true); });
  win.on('enter-full-screen', () => win.webContents.send('win:fs', true));
  win.on('leave-full-screen', () => win.webContents.send('win:fs', false));
  win.on('blur', () => win.webContents.send('win:focus', false));
  win.on('close', e => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('app:close-request');
  });
  win.on('closed', () => { win = null; });
}

function sendOpen(files) {
  if (!files.length) return;
  if (win && !win.webContents.isLoading() && rendererReady) win.webContents.send('app:open-files', files);
  else pendingOpen.push(...files);
}

let rendererReady = false;

// ───────────── IPC ─────────────
function registerIpc() {
  registerStamps();
  registerOcr();
  registerRecovery();
  registerHwp();
  nativeTheme.on('updated', () => {
    if (win && rendererReady && !win.isDestroyed()) win.webContents.send('app:system-theme', nativeTheme.shouldUseDarkColors);
  });
  ipcMain.handle('app:ready', () => {
    if (!rendererReady) markStartup('rendererReady');
    rendererReady = true;
    const files = pendingOpen;
    pendingOpen = [];
    const verbs = pendingVerbs;
    pendingVerbs = [];
    return { files, verbs, version: app.getVersion(), state, packaged: app.isPackaged, kind: reg.kind(app), noBar: !!process.env.ONPDF_NO_DEFAULT_BAR,
      systemDark: nativeTheme.shouldUseDarkColors,
      reportIssueTest: !!process.env.ONPDF_TEST && process.env.ONPDF_REPORT_ISSUE_TEST === '1',
      windowsVersion: process.platform === 'win32' ? os.release() : undefined,
      ...(debugStartup ? { startup: startupTiming() } : {}) };
  });
  ipcMain.handle('app:update-info', () => updates.info());
  ipcMain.handle('app:install-update', () => updates.install());

  ipcMain.handle('state:set', (e, key, value) => {
    if (key === 'settings' || key === 'recents') {
      state[key] = value;
      saveStateSoon();
    }
    return true;
  });

  ipcMain.handle('dialog:open', async (e, o = {}) => {
    const r = await dialog.showOpenDialog(win, {
      title: o.title || '열기',
      defaultPath: o.defaultPath,
      properties: ['openFile'].concat(o.multi ? ['multiSelections'] : []),
      filters: o.filters || [{ name: 'PDF 문서', extensions: ['pdf'] }]
    });
    return r.canceled ? [] : r.filePaths;
  });

  ipcMain.handle('dialog:save', async (e, o = {}) => {
    const r = await dialog.showSaveDialog(win, {
      title: o.title || '다른 이름으로 저장',
      defaultPath: o.defaultPath,
      filters: o.filters || [{ name: 'PDF 문서', extensions: ['pdf'] }]
    });
    return r.canceled ? null : r.filePath;
  });

  ipcMain.handle('dialog:folder', async (e, o = {}) => {
    const r = await dialog.showOpenDialog(win, {
      title: o.title || '폴더 선택',
      defaultPath: o.defaultPath,
      properties: ['openDirectory', 'createDirectory']
    });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('fs:write', async (e, file, data, newOnly) => {
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (newOnly) {
      let handle;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        handle = await fs.promises.open(file, 'wx');
        await handle.writeFile(buf);
        await handle.close();
        return { ok: true, size: buf.length };
      } catch (err) {
        if (handle) {
          await handle.close().catch(() => {});
          await fs.promises.unlink(file).catch(() => {});
        }
        return { ok: false, code: err.code, message: String(err.message || err) };
      }
    }
    const tmp = file + '.onpdf-tmp';
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, buf);
      await fs.promises.rename(tmp, file);
      return { ok: true, size: buf.length };
    } catch (err) {
      try { await fs.promises.unlink(tmp); } catch (x) { /* 무시 */ }
      const busy = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      const full = err && err.code === 'ENOSPC';
      return { ok: false, code: err.code, message: busy ? '파일을 쓸 수 없습니다. 다른 프로그램에서 열려 있거나 쓰기 권한이 없습니다.' : full ? '디스크 공간이 부족합니다.' : String(err.message || err) };
    }
  });

  ipcMain.handle('fs:stat', async (e, file) => {
    try {
      const s = await fs.promises.stat(file);
      return { exists: true, size: s.size, mtime: s.mtimeMs, isFile: s.isFile(), isDir: s.isDirectory() };
    } catch (err) {
      return { exists: false };
    }
  });

  // 겹치지 않는 파일 이름을 만든다: 이름.pdf → 이름 (2).pdf
  ipcMain.handle('fs:unique', async (e, file) => {
    const dir = path.dirname(file), ext = path.extname(file), base = path.basename(file, ext);
    let cand = file, n = 2;
    while (fs.existsSync(cand)) cand = path.join(dir, `${base} (${n++})${ext}`);
    return cand;
  });

  ipcMain.handle('fs:trash', async (e, file) => {
    try {
      await shell.trashItem(file);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: String(err.message || err) };
    }
  });

  ipcMain.handle('path:info', (e, file) => ({
    dir: path.dirname(file), base: path.basename(file), ext: path.extname(file), name: path.basename(file, path.extname(file))
  }));

  ipcMain.handle('path:join', (e, ...parts) => path.join(...parts));
  ipcMain.handle('path:special', (e, name) => { try { return app.getPath(name); } catch (x) { return os.homedir(); } });

  ipcMain.handle('shell:open', async (e, file) => {
    const err = await shell.openPath(file);
    return { ok: !err, message: err };
  });
  ipcMain.handle('shell:reveal', (e, file) => { shell.showItemInFolder(file); return true; });
  // Electron 45의 클립보드는 비동기(ClipboardItem) 방식이다.
  ipcMain.handle('clipboard:write', async (e, text) => { try { await clipboard.writeText(String(text || '')); return true; } catch (err) { return false; } });
  ipcMain.handle('clipboard:read-text', () => clipboard.readText());
  ipcMain.handle('clipboard:image', async (e, data) => {
    try {
      const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (typeof clipboard.write === 'function' && typeof ClipboardItem === 'function') {
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })]);
        return true;
      }
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty() || typeof clipboard.writeImage !== 'function') return false;
      clipboard.writeImage(img);
      return true;
    } catch (err) { return false; }
  });
  // 빠른 도구 「HWP → PDF」: 탐색기 「PDF로 변환」과 같은 규칙으로 원본 옆에 저장한다.
  ipcMain.handle('hwp:to-pdf-beside', async (e, file) => {
    const result = await toPdf(file);
    if (!result.ok) return result;
    try { return { ok: true, pdfPath: await saveConverted(file, result.pdfPath) }; }
    catch (err) { return { ok: false, error: 'save' }; }
    finally { await removeOutput(result.pdfPath); }
  });
  // 이미지 목록 → 탐색기·바탕화면으로 끌어내기. 파일은 렌더러가 임시 폴더에 먼저 써 둔다.
  ipcMain.on('drag:start', (e, file, iconPng) => {
    try {
      let img = iconPng ? nativeImage.createFromBuffer(Buffer.from(iconPng)) : nativeImage.createEmpty();
      if (img.isEmpty()) img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) img = img.resize({ width: Math.min(96, img.getSize().width) });
      e.sender.startDrag({ file, icon: img });
    } catch (err) { /* 끌기를 시작하지 못하면 아무 일도 하지 않는다 */ }
  });
  // 문서 속 링크: 웹 주소와 메일 주소만 연다.
  ipcMain.handle('shell:external', async (e, url) => {
    if (!/^(https?:|mailto:)/i.test(String(url || ''))) return false;
    try { await shell.openExternal(String(url)); return true; } catch (err) { return false; }
  });
  ipcMain.handle('win:progress', (e, p) => {
    if (!win) return false;
    win.setProgressBar(typeof p === 'number' && p >= 0 ? Math.min(1, p) : -1);
    return true;
  });
  ipcMain.handle('win:attention', () => { if (win && !win.isFocused()) win.flashFrame(true); return true; });
  ipcMain.handle('win:fullscreen', (e, on) => { if (win) win.setFullScreen(!!on); return true; });
  ipcMain.handle('app:default-info', async () => {
    const k = reg.kind(app);
    return { kind: k, isDefault: k === 'dev' ? false : await reg.isDefault(), canSet: k !== 'dev' || !!process.env.ONPDF_REG_DRYRUN };
  });
  // 기본 PDF 앱으로: 등록한 뒤 Windows 기본 앱 화면을 연다.
  ipcMain.handle('app:set-default', async () => {
    try {
      const exe = process.execPath;
      await reg.register(exe);
      const opened = await reg.openDefaultsPage();
      return { ok: true, exe, opened };
    } catch (err) {
      return { ok: false, message: String(err.message || err) };
    }
  });

  ipcMain.handle('win:close', () => {
    allowClose = true;
    flushState();
    if (win) win.close();
    return true;
  });
  ipcMain.handle('win:title', (e, t) => { if (win) win.setTitle(t ? t + ' - 온PDF' : '온PDF'); return true; });
  ipcMain.handle('win:overlay', (e, o) => {
    try { if (win) win.setTitleBarOverlay(o); } catch (x) { /* 지원하지 않는 환경 */ }
    return true;
  });

  // 인쇄: 페이지 이미지를 임시 폴더에 받아 숨은 창에서 시스템 인쇄 대화상자를 연다.
  const printJobs = new Map();
  ipcMain.handle('print:begin', async () => {
    const id = 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1e4);
    const dir = path.join(os.tmpdir(), 'onpdf-print-' + id);
    await fs.promises.mkdir(dir, { recursive: true });
    printJobs.set(id, { dir, pages: [] });
    return id;
  });
  ipcMain.handle('print:page', async (e, id, index, data, w, h) => {
    const job = printJobs.get(id);
    if (!job) return false;
    const name = 'p' + String(index).padStart(5, '0') + '.jpg';
    await fs.promises.writeFile(path.join(job.dir, name), Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    job.pages[index] = { name, w, h };
    return true;
  });
  ipcMain.handle('print:cancel', async (e, id) => {
    const job = printJobs.get(id);
    printJobs.delete(id);
    if (job) fs.promises.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    return true;
  });
  // sheets: [{w, h, items:[{page, x, y, w, h, clip?:[x,y,w,h], border?}]}] (pt). 없으면 한 장에 한 쪽.
  ipcMain.handle('print:run', async (e, id, title, sheets) => {
    const job = printJobs.get(id);
    if (!job) return { ok: false, message: '인쇄할 내용이 없습니다.' };
    printJobs.delete(id);
    const pages = job.pages;
    if (!Array.isArray(sheets) || !sheets.length) {
      sheets = pages.filter(Boolean).map((p, i) => ({ w: p.w, h: p.h, items: [{ page: pages.indexOf(p), x: 0, y: 0, w: p.w, h: p.h }] }));
    }
    const n = v => Number(v || 0).toFixed(2) + 'pt';
    const sizes = new Map();
    let css = '@page{margin:0}html,body{margin:0;padding:0;background:#fff}.p{position:relative;overflow:hidden;break-after:page}.p:last-child{break-after:auto}' +
      '.p img{position:absolute;display:block}.p .c{position:absolute;overflow:hidden}.p img.b{outline:0.6pt solid #8a8a8a}';
    let body = '';
    for (const sh of sheets) {
      const key = Math.round(sh.w * 10) + 'x' + Math.round(sh.h * 10);
      if (!sizes.has(key)) {
        const cls = 's' + sizes.size;
        sizes.set(key, cls);
        css += `@page ${cls}{size:${n(sh.w)} ${n(sh.h)};margin:0}.${cls}{page:${cls};width:${n(sh.w)};height:${n(sh.h - 0.3)}}`;
      }
      let inner = '';
      for (const it of sh.items || []) {
        const p = pages[it.page];
        if (!p) continue;
        if (it.clip) {
          const [cx, cy, cw, ch] = it.clip;
          inner += `<div class="c" style="left:${n(cx)};top:${n(cy)};width:${n(cw)};height:${n(ch)}"><img src="${p.name}" style="left:${n(it.x - cx)};top:${n(it.y - cy)};width:${n(it.w)};height:${n(it.h)}"></div>`;
        } else {
          inner += `<img src="${p.name}"${it.border ? ' class="b"' : ''} style="left:${n(it.x)};top:${n(it.y)};width:${n(it.w)};height:${n(it.h)}">`;
        }
      }
      body += `<div class="p ${sizes.get(key)}">${inner}</div>`;
    }
    const safeTitle = String(title || '온PDF').replace(/[<>&]/g, ' ');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title><style>${css}</style></head><body>${body}</body></html>`;
    const file = path.join(job.dir, 'print.html');
    await fs.promises.writeFile(file, html);
    const pw = new BrowserWindow({ show: false, parent: win, webPreferences: { sandbox: true, javascript: false } });
    const cleanup = () => {
      try { if (!pw.isDestroyed()) pw.destroy(); } catch (x) { /* 무시 */ }
      fs.promises.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    };
    try {
      await pw.loadFile(file);
      if (process.env.ONPDF_PRINT_TO) {
        const pdf = await pw.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true });
        await fs.promises.writeFile(process.env.ONPDF_PRINT_TO, pdf);
        cleanup();
        return { ok: true };
      }
      return await new Promise(resolve => {
        pw.webContents.print({ printBackground: true, margins: { marginType: 'none' } }, (success, reason) => {
          cleanup();
          resolve({ ok: success, canceled: !success && /cancel/i.test(reason || ''), message: success ? '' : (reason || '') });
        });
      });
    } catch (err) {
      cleanup();
      return { ok: false, message: String(err.message || err) };
    }
  });
}

// ───────────── 시작 ─────────────
// 설치 프로그램이 부르는 등록 명령은 창을 띄우지 않고 처리한 뒤 끝낸다(실행 중인 창과 관계없이).
const SETUP = ['--register', '--unregister', '--set-default', '--uninstall'].find(f => process.argv.includes(f));
const gotLock = SETUP ? false : process.env.ONPDF_MULTI ? true : app.requestSingleInstanceLock();
if (SETUP) {
  app.whenReady().then(async () => {
    try {
      if (SETUP === '--register') await reg.register(process.execPath);
      else if (SETUP === '--unregister') await reg.unregister();
      else if (SETUP === '--set-default') { await reg.register(process.execPath); await reg.openDefaultsPage(); }
      else if (SETUP === '--uninstall') {
        const r = process.env.ONPDF_ASSUME_YES ? 0 : dialog.showMessageBoxSync({ type: 'question', title: '온PDF 제거', message: '온PDF를 이 컴퓨터에서 제거할까요?', detail: '설정과 최근 문서 목록은 남습니다.', buttons: ['제거', '취소'], defaultId: 0, cancelId: 1 });
        if (r === 0) await reg.selfUninstall();
      }
    } catch (e) { /* 등록 실패는 다음 실행 때 다시 시도할 수 있다 */ }
    app.exit(0);
  });
} else if (!gotLock) {
  app.quit();
} else {
  const initialVerb = verbFromArgv(process.argv, process.cwd());
  app.on('second-instance', (e, argv, cwd) => {
    const verb = verbFromArgv(argv, cwd);
    sendOpen(filesFromArgv(argv, cwd));
    if (verb?.verb !== 'to-pdf') {
      if (!win) createWindow();
      else {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    }
    queueVerb(verb);
  });
  app.setAppUserModelId('kr.onpdf.app');
  app.whenReady().then(() => {
    markStartup('ready');
    Menu.setApplicationMenu(null);
    loadState();
    registerProtocol();
    registerIpc();
    pendingOpen.push(...filesFromArgv(process.argv));
    queueVerb(initialVerb);
    if (initialVerb?.verb !== 'to-pdf') createWindow();
    updates = startUpdates(() => {
      if (win && !win.isDestroyed()) win.webContents.send('app:update-ready');
    }, () => {
      allowClose = true;
      flushState();
    });
  });
  app.on('window-all-closed', () => {
    flushState();
    quitWithoutWindow();
  });
}
