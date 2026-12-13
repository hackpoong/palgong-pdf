import { fetchFile } from '../doc.js';
import { Engine } from '../engine/client.js';
import { isPdfPath, uid } from '../ui.js';
import { isTripReport } from '../gwannae/parse.js';
import { readEvidence } from './evidence.js';
import { documentKind, pageText, parseTravelDocument, readPageText, readTravelDocument } from './parse.js';
import { telemetry } from '../telemetry.js';

function pageReader(engine, source, index, w, h, info) {
  const args = { src: source, idx: index };
  const render = async (rot = 0) => (await engine.call('ocrPng', {
    ...args, rot, box: [0, 0, ...(rot % 180 ? [h, w] : [w, h])], scale: Math.min(3, 2400 / Math.max(w, h))
  })).bytes;
  return { info, png: render, rotatePng: render, imagePng: async n => (await engine.call('extractImage', { ...args, n })).bytes };
}

export async function detectTravelTab(tab) {
  const page = tab.model.pages[0];
  if (!page) return null;
  let first = await tab.getInfo(page);
  if (!pageText(first).trim()) {
    const [w, h] = [page.w, page.h];
    const read = await readPageText(pageReader(tab.engine, page.src, page.idx, w, h, first));
    first = read.page;
  }
  if (documentKind(first)) return true;
  const isReport = (first?.lineOf && isTripReport(first)) ||
    pageText(first).split('\n').some(line => line.replace(/\s/g, '') === '출장내역서');
  if (!isReport) return false;
  const pages = [first];
  for (const next of tab.model.pages.slice(1)) {
    if (tab.disposed) return false;
    const info = await tab.getInfo(next);
    pages.push((await readPageText(pageReader(tab.engine, next.src, next.idx, next.w, next.h, info))).page);
    if (documentKind(pages)) return true;
  }
  return false;
}

export async function loadTravelSource({ path, password }) {
  const bytes = await fetchFile(path);
  try {
    const travel = await readFile(bytes, 'pdf', password, readTravelDocument);
    if (!travel.trips.length) throw new Error('근무지외 출장 기록을 찾지 못했습니다.');
    telemetry?.metric('use', 'gwanoe.read.done');
    return { ...travel, source: { path, bytes, password } };
  } catch (e) {
    telemetry?.metric('use', 'gwanoe.read.fail');
    throw e;
  }
}

async function readFile(bytes, kind, password, read) {
  const engine = new Engine();
  const copy = bytes.slice();
  try {
    const { pageCount, sizes } = await engine.call('open', { id: 'travel-input', kind, bytes: copy, password, keepBytes: false }, [copy.buffer]);
    const pages = [];
    for (let idx = 0; idx < pageCount; idx++) {
      const info = await engine.call('pageInfo', { src: 'travel-input', idx });
      pages.push(pageReader(engine, 'travel-input', idx, sizes[idx * 2], sizes[idx * 2 + 1], info));
    }
    return await read(pages);
  } finally {
    engine.terminate();
  }
}

function canvasFor(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

async function receiptImage(bytes) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const { width, height } = bitmap;
  try {
    const canvas = canvasFor(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    let left = width, right = 0, top = height, bottom = 0;
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const i = (y * width + x) * 4;
        if (Math.min(data[i], data[i + 1], data[i + 2]) >= 225) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    const x = right > left ? Math.max(0, left - 12) : 0;
    const y = bottom > top ? Math.max(0, top - 12) : 0;
    const w = right > left ? Math.min(width, right + 13) - x : width;
    const h = bottom > top ? Math.min(height, bottom + 13) - y : height;
    const scale = Math.min(1, 1600 / Math.max(w, h));
    const output = canvasFor(Math.round(w * scale), Math.round(h * scale));
    output.getContext('2d').drawImage(bitmap, x, y, w, h, 0, 0, output.width, output.height);
    return { image: output.toDataURL('image/jpeg', 0.86), width: output.width, height: output.height };
  } finally {
    bitmap.close();
  }
}

export async function loadEvidenceFile(file) {
  let bytes = file.blob ? new Uint8Array(await file.blob.arrayBuffer()) : await fetchFile(file.path);
  const kind = isPdfPath(file.name) || file.type === 'application/pdf' ? 'pdf' : 'image';
  // 브라우저가 읽을 수 있는 그림은 PDF 엔진이 지원하는 PNG로 통일한다.
  if (kind === 'image') {
    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([bytes]));
      const canvas = canvasFor(bitmap.width, bitmap.height);
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      bytes = new Uint8Array(await (await new Promise(resolve => canvas.toBlob(resolve))).arrayBuffer());
    } catch {
      // 엔진이 자체 지원하는 그림 형식에도 원본을 시도한다.
    } finally { bitmap?.close(); }
  }
  return readFile(bytes, kind, undefined, async pages => {
    const results = [];
    for (const page of pages) {
      let original, lastTurn;
      const [card] = await readEvidence([{ ...page,
        png: async () => (original ||= await page.png()),
        rotatePng: async rotation => (lastTurn = await page.rotatePng(rotation))
      }]);
      const turned = lastTurn && (card.kind !== 'other' || card.date || card.amount != null);
      const image = await receiptImage(turned ? lastTurn : (original ?? await page.png()));
      results.push({ ...card, ...image, id: uid('gw-evidence'), label: file.name, personKey: null, direction: null });
    }
    return results;
  });
}
