'use strict';
const { app, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');

let child, pending, idle, seq = 0, stopping = false;
let queue = Promise.resolve();
const files = new Set();
const unavailable = reason => ({ available: false, korean: false, reason });

function stop(proc, reason) {
  clearTimeout(idle);
  child = null;
  if (pending) pending.finish({ ok: false, ...unavailable(reason) });
  proc.kill();
}

function start() {
  const windows = process.env.SystemRoot || 'C:\\Windows';
  const exe = path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources'), 'ocr.ps1');
  const proc = child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const failed = reason => { if (child === proc) stop(proc, reason); };
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-4096); });
  proc.once('error', e => failed('Windows PowerShell을 시작하지 못했습니다 (' + e.code + ').'));
  proc.once('close', code => failed(/PSSecurityException|ConstrainedLanguage/i.test(stderr)
    ? 'Windows 정책이 PowerShell의 OCR 스크립트 실행을 차단했습니다.'
    : 'Windows PowerShell이 종료되었습니다 (' + code + ').'));
  proc.stdin.on('error', () => failed('Windows PowerShell에 요청을 보내지 못했습니다.'));
  proc.stdout.setEncoding('utf8');
  readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', line => {
    if (child !== proc || !pending) return;
    try {
      const result = JSON.parse(line);
      if (result.id === pending.id) pending.finish(result);
    } catch (e) { failed('Windows PowerShell의 OCR 응답을 읽지 못했습니다.'); }
  });
  return proc;
}

function request(png) {
  if (stopping || process.platform !== 'win32') return Promise.resolve({ ok: false, ...unavailable('Windows OCR 엔진을 실행할 수 없습니다.') });
  const proc = child || start();
  clearTimeout(idle);
  return new Promise(resolve => {
    const id = ++seq;
    const timer = setTimeout(() => stop(proc, 'Windows OCR 엔진의 응답 시간이 초과되었습니다.'), 60000);
    pending = { id, finish(result) {
      clearTimeout(timer);
      pending = null;
      if (child === proc) idle = setTimeout(() => stop(proc), 5 * 60 * 1000);
      resolve(result);
    } };
    proc.stdin.write(JSON.stringify({ id, png }) + '\n', 'utf8');
  });
}

function serial(fn) {
  const result = queue.then(fn);
  queue = result.catch(() => {});
  return result;
}

async function recognize(data) {
  if (!(data instanceof ArrayBuffer)) return { ok: false, reason: 'PNG 데이터를 읽을 수 없습니다.' };
  const dir = path.join(app.getPath('temp'), 'onpdf-ocr');
  const png = path.join(dir, randomUUID() + '.png');
  try {
    if (stopping) return { ok: false, reason: '글자 인식이 중지되었습니다.' };
    fs.mkdirSync(dir, { recursive: true });
    files.add(png);
    fs.writeFileSync(png, Buffer.from(data), { flag: 'wx' });
    return await request(png);
  } catch (e) {
    return { ok: false, reason: '글자 인식용 임시 파일을 만들지 못했습니다 (' + e.code + ').' };
  } finally {
    if (files.has(png)) {
      try { fs.rmSync(png, { force: true }); files.delete(png); }
      catch (e) { /* 잠긴 파일은 앱 종료 때 다시 지운다. */ }
    }
  }
}

async function font(_event, bold = false) {
  const dir = path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts');
  const candidates = bold ? ['malgunbd.ttf'] : ['malgun.ttf', 'malgunbd.ttf', 'gulim.ttc', 'batang.ttc'];
  for (const name of candidates) {
    try { return Uint8Array.from(await fs.promises.readFile(path.join(dir, name))); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  throw new Error('글자 인식 결과를 저장할 한글 글꼴이 없습니다.');
}

function registerOcr() {
  ipcMain.handle('ocr:available', () => serial(async () => {
    const { available, korean, reason } = await request(null);
    return { available, korean, reason };
  }));
  ipcMain.handle('ocr:recognize', (e, data) => serial(() => recognize(data)));
  ipcMain.handle('ocr:font', font);
  app.on('quit', () => {
    stopping = true;
    if (child) stop(child, '글자 인식이 중지되었습니다.');
    for (const file of files) {
      try { fs.rmSync(file, { force: true }); } catch (e) { /* 종료 중 */ }
    }
    files.clear();
  });
}

module.exports = { registerOcr };
