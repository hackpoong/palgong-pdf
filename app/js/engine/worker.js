// 엔진 워커: 문서 보기용(탭마다 하나)과 작업용(저장·분할 등, 일회용)으로 같은 스크립트를 쓴다.
import * as mupdf from '../../vendor/mupdf/mupdf.js';
import { createEngine } from './core.js';

try { mupdf.setLog({ error() {}, warning() {} }); } catch (e) { /* 무시 */ }

const eng = createEngine(mupdf);
let hwpxJob;
let scanCleanJob;

function reply(id, result, transfer) {
  self.postMessage({ id, ok: true, result }, transfer || []);
}

function fail(id, e) {
  self.postMessage({ id, ok: false, error: {
    message: e?.message || String(e), code: e?.code, stack: e?.stack
  } });
}

function activityFor(id) {
  let last = performance.now();
  return () => {
    const now = performance.now();
    if (now - last < 1000) return;
    last = now;
    self.postMessage({ id, activity: true });
  };
}

const handlers = {
  async flush() {
    mupdf.emptyStore();
    return [true];
  },
  async open(a, id) {
    const r = eng.addSource(a.id, a, activityFor(id));
    return [r, [r.sizes.buffer]];
  },
  async close(a) {
    eng.dropSource(a.id);
    return [true];
  },
  async bytes(a) {
    const r = eng.sourceBytes(a.id);
    return [r, r.bytes?.byteLength ? [r.bytes.buffer] : []];
  },
  async render(a) {
    const r = eng.render(a);
    const bmp = await createImageBitmap(new ImageData(r.pixels, r.w, r.h));
    return [{ bitmap: bmp, w: r.w, h: r.h, x: r.x, y: r.y }, [bmp]];
  },
  async pageInfo(a) {
    const r = eng.pageInfo(a);
    return [r, [r.rects.buffer, r.lineOf.buffer, r.colors.buffer, r.lines.buffer, r.maskMetrics.buffer]];
  },
  async sourceMemos(a, id) {
    return [eng.sourceMemos(a, activityFor(id))];
  },
  async scanPage(a) {
    return [eng.scanPage(a)];
  },
  async ocrPng(a) {
    const r = eng.render({ ...a, png: true });
    return [r, [r.bytes.buffer]];
  },
  async find(a) {
    return [eng.find(a)];
  },
  async maskColors(a) {
    return [eng.maskColors(a)];
  },
  async extractImage(a) {
    const r = eng.extractImage(a);
    return [r, [r.bytes.buffer]];
  },
  async info(a) {
    return [eng.info(a)];
  },
  async outline(a) {
    return [eng.outline(a)];
  },
  async imageList(a, id) {
    const r = eng.jobImageList(a.spec, p => self.postMessage({ id, progress: p }),
      (index, bytes, meta) => self.postMessage({ id, part: { index, bytes, meta } }, [bytes.buffer]));
    return [r];
  },
  async statement(a, id) {
    const r = eng.jobStatement(a.spec, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async travel(a, id) {
    const r = eng.jobTravel(a.spec, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async nameplate(a, id) {
    const r = eng.jobNameplate(a.spec, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async gwannaeExport(a) {
    const result = await eng.readGwannaeExport(a.src);
    return [result, result?.files.map(file => file.bytes.buffer)];
  },
  async gwanoeExport(a) {
    return [await eng.readTravelExport(a.src)];
  },
  async imageCount(a, id) {
    return [a.spec ? eng.jobImageCount(a.spec, activityFor(id)) : eng.imageCount(a, activityFor(id))];
  },
  async probe(a, id) {
    const r = eng.probe(a, activityFor(id));
    return [r, [r.sizes.buffer]];
  },
  async save(a, id) {
    const r = eng.jobSave(a.spec, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async hwpx(a, id) {
    const r = await eng.jobHwpx(a.spec, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async hwpxPrepare(a, id) {
    hwpxJob = eng.jobHwpxPrepare(a.spec, p => self.postMessage({ id, progress: p }));
    return [hwpxJob.pending];
  },
  async hwpxScan({ index }) {
    const r = hwpxJob.render(index);
    return [r, [r.bytes.buffer]];
  },
  async hwpxFinish({ recognized }, id) {
    const job = hwpxJob;
    hwpxJob = null;
    const r = await job.finish(recognized, p => self.postMessage({ id, progress: p }));
    return [r, [r.bytes.buffer]];
  },
  async scanCleanOpen({ spec }, id) {
    scanCleanJob = eng.prepareScanClean(spec, activityFor(id));
    return [true];
  },
  async scanCleanPage({ index }) {
    return [scanCleanJob.pageFor(index)];
  },
  async scanCleanOcr({ rotation }) {
    const bytes = scanCleanJob.ocrImage(rotation);
    return [bytes, [bytes.buffer]];
  },
  async scanCleanApply({ results }) {
    const r = scanCleanJob.apply(results);
    return [r, [r.preview?.buffer, r.blank?.buffer].filter(Boolean)];
  },
  async scanCleanFinish() {
    const job = scanCleanJob;
    scanCleanJob = null;
    const r = job.finish();
    return [r, r.bytes ? [r.bytes.buffer] : []];
  },
  async split(a, id) {
    const r = eng.jobSplit(a.spec, p => self.postMessage({ id, progress: p }),
      (index, bytes) => self.postMessage({ id, part: { index, bytes } }, [bytes.buffer]));
    return [r];
  },
  async raster(a, id) {
    const r = eng.jobRaster(a.spec, p => self.postMessage({ id, progress: p }),
      (index, bytes, meta) => self.postMessage({ id, part: { index, bytes, meta } }, [bytes.buffer]));
    return [r];
  },
  async images(a, id) {
    const r = eng.jobImages(a.spec, p => self.postMessage({ id, progress: p }),
      (index, bytes, meta) => self.postMessage({ id, part: { index, bytes, meta } }, [bytes.buffer]));
    return [r];
  }
};

self.onmessage = async ev => {
  const { id, cmd, args } = ev.data;
  const h = handlers[cmd];
  if (!h) return fail(id, new Error('알 수 없는 명령: ' + cmd));
  self.postMessage({ id, started: true });
  try {
    const [result, transfer] = await h(args || {}, id);
    reply(id, result, transfer);
  } catch (e) {
    fail(id, e);
  }
};

self.postMessage({ ready: true });
