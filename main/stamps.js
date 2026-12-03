'use strict';
// 도장 파일과 목록은 메인 프로세스에서만 다룬다.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage } = require('electron');

const EXTS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'];
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BUILTINS = [
  'builtin-daegu-logo',
  'builtin-daegu-logo-text',
  'builtin-daegu-slogan-symbol',
  'builtin-daegu-slogan-text',
  'builtin-original-copy',
  'builtin-confidential',
  'builtin-approval'
];
const isBuiltin = id => BUILTINS.includes(id);

function stampSettings(value) {
  if (value?.kind === 'approval') return approvalSettings(value);
  const { text, shape, boxes, font, color, justify } = value;
  if (typeof text !== 'string' || !text.trim() || /[\r\n]/.test(text) ||
      !['rect', 'boxes'].includes(shape) || !Number.isInteger(boxes) || boxes < 1 || boxes > 3 ||
      typeof font !== 'string' || !font || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color) ||
      typeof justify !== 'boolean') throw new Error('글자 도장 설정이 올바르지 않습니다.');
  const spacing = Number.isFinite(value.spacing) ? Math.max(-30, Math.min(160, value.spacing)) : 0;
  return { text, shape, boxes, font, color, justify, ...(spacing ? { spacing } : {}), ...(value.whiteBg ? { whiteBg: true } : {}) };
}

// 결재란: 결재 칸 이름 1~8개(빈 이름 허용), 협조 줄은 한 칸 고정(왼쪽 글자만 바꿀 수 있음)
function approvalSettings(value) {
  const { titles, coop, font, color } = value;
  const coopLabel = value.coopLabel ?? '협조';
  const name = s => typeof s === 'string' && s.length <= 20 && !/[\r\n]/.test(s);
  if (!Array.isArray(titles) || titles.length < 1 || titles.length > 8 || !titles.every(name) || typeof coop !== 'boolean' ||
      !name(coopLabel) || typeof font !== 'string' || !font || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) {
    throw new Error('결재란 설정이 올바르지 않습니다.');
  }
  return { kind: 'approval', titles: [...titles], coop, coopLabel, font, color, ...(value.whiteBg ? { whiteBg: true } : {}) };
}

async function writeAtomic(file, value) {
  const temp = file + '.tmp';
  try {
    await fs.writeFile(temp, value);
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function registerStamps() {
  const dir = path.join(app.getPath('userData'), 'stamps');
  const index = path.join(dir, 'stamps.json');
  const seededPath = path.join(dir, 'builtins-seeded.json');
  let pending = Promise.resolve();
  const readJson = async (file, fallback) => {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; return fallback; }
  };
  const writeList = list => writeAtomic(index, JSON.stringify(list, null, 2));
  const writeSeeded = seeded => writeAtomic(seededPath, JSON.stringify(seeded, null, 2));
  const migrateLegacy = async (list, seeded) => {
    let listChanged = false, seededChanged = false;
    const removeIds = [];
    for (const stamp of list) {
      if (isBuiltin(stamp.id) && !seeded.includes(stamp.id)) {
        seeded.push(stamp.id);
        seededChanged = true;
      }
      if (stamp.hidden) {
        removeIds.push(stamp.id);
        listChanged = true;
      } else if ('builtin' in stamp) {
        delete stamp.builtin;
        listChanged = true;
      }
    }
    if (removeIds.length) list = list.filter(s => !removeIds.includes(s.id));
    if (listChanged) {
      await fs.mkdir(dir, { recursive: true });
      await writeList(list);
      for (const id of removeIds) await fs.rm(path.join(dir, id + '.png'), { force: true }).catch(() => {});
    }
    if (seededChanged) {
      await fs.mkdir(dir, { recursive: true });
      await writeSeeded(seeded);
    }
    return { list, seeded };
  };
  const handle = (name, fn) => ipcMain.handle('stamps:' + name, (e, ...args) => {
    const work = pending.then(async () => {
      const rawList = await readJson(index, []);
      const rawSeeded = await readJson(seededPath, []);
      const { list, seeded } = await migrateLegacy(rawList, rawSeeded);
      return fn(list, seeded, ...args);
    });
    pending = work.catch(() => {});
    return work.catch(err => {
      if (err instanceof SyntaxError) throw new Error('도장 목록을 읽을 수 없습니다.');
      if (err.code) throw new Error('도장 파일을 처리하지 못했습니다.');
      throw err;
    });
  });
  const fileOf = id => {
    if (!isBuiltin(id) && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new Error('잘못된 도장입니다.');
    return path.join(dir, id + '.png');
  };
  const entry = (list, id) => {
    const stamp = list.find(s => s.id === id);
    if (!stamp) throw new Error('도장을 찾을 수 없습니다.');
    return stamp;
  };
  const nameOf = name => {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) throw new Error('이름을 입력하세요.');
    return clean;
  };

  handle('list', list => list.sort((a, b) => {
    const order = id => isBuiltin(id) ? BUILTINS.indexOf(id) : BUILTINS.length;
    const ra = order(a.id), rb = order(b.id);
    if (ra !== rb) return ra - rb;
    return ra === BUILTINS.length ? (a.created || 0) - (b.created || 0) : 0;
  }));
  handle('seeded', (_list, seeded) => seeded);
  handle('read', async (list, _seeded, id) => Uint8Array.from(await fs.readFile(fileOf(entry(list, id).id))).buffer);
  const save = async (list, seeded, { id, name, png, textSettings }, builtin = false) => {
    if (builtin && !isBuiltin(id)) throw new Error('기본 도장 정보가 올바르지 않습니다.');
    const prev = id == null ? null : builtin ? list.find(s => s.id === id) : entry(list, id);
    if (builtin && prev) return prev;
    if (builtin && seeded.includes(id)) throw new Error('이미 기본 제공된 도장입니다.');
    name = nameOf(name);
    if (!(png instanceof ArrayBuffer)) throw new Error('PNG 그림을 읽을 수 없습니다.');
    const bytes = Buffer.from(png);
    if (!bytes.subarray(0, 8).equals(PNG)) throw new Error('PNG 그림을 읽을 수 없습니다.');
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw new Error('PNG 그림을 읽을 수 없습니다.');
    const { width: w, height: h } = image.getSize();
    const stamp = { id: id ?? randomUUID(), name, w, h, created: prev?.created || Date.now() };
    if (textSettings != null) stamp.textSettings = stampSettings(textSettings);
    else if (prev?.textSettings) stamp.textSettings = prev.textSettings;
    if (prev?.lastWmm != null) stamp.lastWmm = prev.lastWmm;
    else if (builtin && stamp.id === 'builtin-daegu-logo') stamp.lastWmm = 30;
    else if (builtin && ['builtin-daegu-logo-text', 'builtin-daegu-slogan-symbol', 'builtin-daegu-slogan-text'].includes(stamp.id)) stamp.lastWmm = 60;
    if (prev?.lastUsed != null) stamp.lastUsed = prev.lastUsed;
    const file = fileOf(stamp.id);
    await fs.mkdir(dir, { recursive: true });
    const oldBytes = prev ? await fs.readFile(file) : null;
    await writeAtomic(file, bytes);
    try { await writeList(prev ? list.map(s => s === prev ? stamp : s) : [...list, stamp]); }
    catch (err) {
      if (oldBytes) await writeAtomic(file, oldBytes);
      else await fs.rm(file, { force: true });
      throw err;
    }
    if (builtin && !seeded.includes(stamp.id)) await writeSeeded([...seeded, stamp.id]);
    return stamp;
  };
  handle('save', (list, seeded, data) => save(list, seeded, data));
  handle('init-builtin', (list, seeded, data) => save(list, seeded, data, true));
  handle('rename', async (list, _seeded, id, name) => {
    const stamp = entry(list, id);
    stamp.name = nameOf(name);
    await writeList(list);
    return stamp;
  });
  handle('remove', async (list, _seeded, id) => {
    entry(list, id);
    await writeList(list.filter(s => s.id !== id));
    try { await fs.rm(fileOf(id), { force: true }); }
    catch (err) { await writeList(list); throw err; }
  });
  handle('builtin-hidden', async (list, _seeded, id) => {
    if (id == null) {
      for (const stamp of list) if (isBuiltin(stamp.id)) delete stamp.hidden;
    } else {
      if (!isBuiltin(id)) throw new Error('기본 도장만 숨길 수 있습니다.');
      entry(list, id).hidden = true;
    }
    await writeList(list);
  });
  handle('set-last-size', async (list, _seeded, id, wmm) => {
    const stamp = entry(list, id);
    if (wmm != null) {
      if (!Number.isFinite(wmm) || wmm <= 0) throw new Error('도장 크기가 올바르지 않습니다.');
      stamp.lastWmm = wmm;
    }
    stamp.lastUsed = list.reduce((time, item) => Math.max(time, (item.lastUsed || 0) + 1), Date.now());
    await writeList(list);
  });
  ipcMain.handle('stamps:pick', async e => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '새 도장', properties: ['openFile'], filters: [{ name: '이미지', extensions: EXTS }]
    });
    if (result.canceled) return null;
    const file = result.filePaths[0];
    if (!EXTS.includes(path.extname(file).slice(1).toLowerCase())) throw new Error('지원하는 이미지 파일을 선택하세요.');
    try {
      return { name: path.basename(file), bytes: Uint8Array.from(await fs.readFile(file)).buffer };
    } catch (err) { throw new Error('선택한 이미지 파일을 읽을 수 없습니다.'); }
  });
  ipcMain.handle('stamps:clipboard', async (e, hashOnly) => {
    for (const item of await clipboard.read()) {
      const type = item.types.find(type => type.startsWith('image/'));
      if (!type) continue;
      const bytes = await (await item.getType(type)).arrayBuffer();
      const hash = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
      return hashOnly ? { hash } : { type, bytes, hash };
    }
    return null;
  });
}

module.exports = { registerStamps };
