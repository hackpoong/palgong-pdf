'use strict';
const { app, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT_NAME = 'recovery';
const STATE_FILE = 'state.json';
const tabId = /^[a-f0-9-]{36}$/;
const sourceId = /^s[1-9][0-9]*$/;
const root = () => path.join(app.getPath('userData'), ROOT_NAME);
const sourceName = id => {
  if (!sourceId.test(id)) throw new Error('복구 원본 이름이 올바르지 않습니다.');
  return id + '.original';
};

function tabDir(id) {
  if (!tabId.test(id)) throw new Error('복구 문서 이름이 올바르지 않습니다.');
  return path.join(root(), id);
}

async function atomicWrite(file, write) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  try {
    await write(tmp);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function copy(dir, id, bytes, source) {
  const file = path.join(dir, sourceName(id));
  if (bytes) {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return atomicWrite(file, tmp => fs.writeFile(tmp, data));
  }
  const checkOriginal = async () => {
    const stat = source.stamp && await fs.stat(source.path).catch(() => null);
    if (!stat?.isFile() || stat.size !== source.stamp.size || stat.mtimeMs !== source.stamp.mtime) {
      throw Object.assign(new Error('열었을 때와 원본 파일이 달라 자동 복구용 사본을 만들 수 없습니다.'), { code: 'RECOVERY_SOURCE' });
    }
  };
  await atomicWrite(file, async tmp => {
    await checkOriginal();
    await fs.copyFile(source.path, tmp);
    await checkOriginal();
  });
}

async function list() {
  let dirs;
  try { dirs = await fs.readdir(root(), { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const ready = await Promise.all(dirs.filter(d => d.isDirectory() && tabId.test(d.name)).map(async d => {
    const dir = tabDir(d.name);
    try {
      const state = await fs.stat(path.join(dir, STATE_FILE));
      return state.isFile() ? { id: d.name, time: state.mtimeMs } : null;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // 첫 기록을 쓰기 전에 중단된 실행의 사본을 정리한다.
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return null;
    }
  }));
  return ready.filter(Boolean).sort((a, b) => a.time - b.time).map(entry => entry.id);
}

function registerRecovery() {
  const handle = (name, fn) => ipcMain.handle('recovery:' + name, async (e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; }
    catch (err) { return { ok: false, code: err.code, message: err.message }; }
  });
  handle('list', list);
  handle('copy', (id, src, bytes, source) => copy(tabDir(id), src, bytes, source));
  handle('write', async (id, record) => {
    const file = path.join(tabDir(id), STATE_FILE);
    if (!record) return fs.rm(file, { force: true });
    for (const source of record.sources) source.file = source.kind === 'blank' ? null : sourceName(source.id);
    await atomicWrite(file, tmp => fs.writeFile(tmp, JSON.stringify(record), 'utf8'));
  });
  handle('read', async id => {
    const dir = tabDir(id);
    const record = JSON.parse(await fs.readFile(path.join(dir, STATE_FILE), 'utf8'));
    if (record.version !== 1) throw new Error('복구 파일 형식을 읽을 수 없습니다.');
    for (const source of record.sources) source.file = source.kind === 'blank' ? null : path.join(dir, sourceName(source.id));
    return record;
  });
  handle('remove', id => fs.rm(tabDir(id), { recursive: true, force: true }));
}

module.exports = { registerRecovery };
