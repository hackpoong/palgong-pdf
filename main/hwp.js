'use strict';
const { app, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');

const isHwpPath = file => typeof file === 'string' && /\.hwpx?$/i.test(file);
const failure = error => ({ ok: false, error });
let worker, idle, seq = 0, quitting = false;
let queue = Promise.resolve();
const outputs = new Set();

function start() {
  const root = path.join(__dirname, '..');
  const resources = app.isPackaged ? process.resourcesPath : path.join(root, 'resources');
  const dllDir = app.isPackaged ? path.join(resources, 'hwp') : path.join(root, 'vendor', 'hwp');
  const dll = path.join(dllDir, 'FilePathCheckerModuleExample.dll');
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(resources, 'hwp2pdf.ps1')];
  if (fs.existsSync(dll)) args.push('-ModulePath', dll);
  if (process.env.ONPDF_REG_DRYRUN) args.push('-RegistryDryRun');
  const proc = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const session = worker = { proc, pending: null, closing: null };
  session.closed = new Promise(resolve => proc.once('close', () => {
    if (worker === session) {
      clearTimeout(idle);
      worker = null;
    }
    session.pending?.finish(failure('worker'));
    resolve();
  }));
  proc.on('error', () => session.pending?.finish(failure('worker')));
  proc.stdin.on('error', () => session.pending?.finish(failure('worker')));
  proc.stderr.resume();
  const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    try {
      const result = JSON.parse(line);
      if (session.pending?.id === result.id) session.pending.finish(result);
    } catch (e) { /* COM이 보내는 진단 출력은 응답이 아니다. */ }
  });
  return session;
}

function stop(session) {
  if (!session.closing) {
    clearTimeout(idle);
    // 입력을 닫으면 PowerShell이 finally에서 한글을 종료한다.
    session.proc.stdin.end();
    const timer = setTimeout(() => session.proc.kill(), 2000);
    session.closing = session.closed.finally(() => clearTimeout(timer));
  }
  return session.closing;
}

async function request(src, out) {
  if (process.platform !== 'win32') return failure('nohwp');
  if (worker?.closing) await worker.closing;
  if (quitting) return failure('worker');
  const session = worker || start();
  clearTimeout(idle);
  const result = await new Promise(resolve => {
    const id = ++seq;
    const timer = setTimeout(() => {
      session.pending.finish(failure('timeout'));
      stop(session);
    }, 60000);
    session.pending = { id, finish(result) {
      clearTimeout(timer);
      session.pending = null;
      resolve(result);
    } };
    session.proc.stdin.write(JSON.stringify({ id, src, out }) + '\n', 'utf8');
  });
  if (worker === session && !session.closing && !quitting) idle = setTimeout(() => stop(session), 5 * 60 * 1000);
  return result.ok ? { ok: true } : failure(result.error);
}

function serial(run) {
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}

async function removeOutput(file) {
  try { await fs.promises.rm(file, { force: true }); outputs.delete(file); }
  catch (e) { /* 잠긴 파일은 앱 종료 때 다시 지운다. */ }
}

function toPdf(src) {
  return serial(async () => {
    if (!isHwpPath(src) || !path.isAbsolute(src)) return failure('open');
    if (quitting) return failure('worker');
    const dir = path.join(app.getPath('temp'), 'onpdf-hwp');
    const pdfPath = path.join(dir, randomUUID() + '.pdf');
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      outputs.add(pdfPath);
      const result = await request(src, pdfPath);
      if (result.ok) return { ok: true, pdfPath };
      await removeOutput(pdfPath);
      return result;
    } catch (e) {
      await removeOutput(pdfPath);
      return failure('save');
    }
  });
}

function registerHwp() {
  ipcMain.handle('hwp:available', () => serial(async () => (await request(null, null)).ok));
  ipcMain.handle('hwp:to-pdf', (e, file) => toPdf(file));
  app.on('will-quit', e => {
    quitting = true;
    if (!worker) return;
    e.preventDefault();
    stop(worker).then(() => app.quit());
  });
  app.on('quit', () => {
    for (const file of outputs) {
      try { fs.rmSync(file, { force: true }); } catch (e) { /* 종료 중 */ }
    }
    outputs.clear();
  });
}

module.exports = { registerHwp, toPdf, isHwpPath, removeOutput };
