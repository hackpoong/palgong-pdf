import { extractPage, overlaps, rasterGraphics } from './extract.js';
import { layoutDocument, preparePage, prepareScanPage } from './layout.js';
import { outputFontMeasure } from './fonts.js';
import { writeHwpx } from './write.js';
import { createStructureTrace } from './structure-trace.js';
import { renderScan, scanArtwork, scanTransform } from './scan.js';
import { dispSize, fromDisp, rectToDisp, rgbToHex, toDisp } from '../engine/shared.js';
import { MASK_CONTENT } from '../engine/redact-text.js';

function scanCandidate(page, coversPage, cached) {
  const bounds = page.getBounds();
  const text = page.toStructuredText('preserve-images');
  const images = [];
  let readable = false;
  try {
    text.walk({
      onChar(char, _origin, font) {
        try { readable ||= /[^\s\p{Co}\uFFFD]/u.test(char); }
        finally { font.destroy(); }
      },
      onImageBlock(box, _matrix, image) { images.push(box); image.destroy(); }
    });
  } finally { text.destroy(); }
  return (cached || !readable) && coversPage(images, bounds, 0.6);
}

function cachedScan(mupdf, pageSpec) {
  const { ocr, marks = [] } = pageSpec;
  const masked = marks.filter(mark => mark.type === 'mask').flatMap(mark => mark.rects);
  const replaced = marks.filter(mark => mark.type === 'textedit' && mark.ocr)
    .map(mark => rectToDisp(ocr.page, mark.rect));
  const frame = { ...ocr.page, rot: pageSpec.rot || 0, crop: pageSpec.crop };
  const crop = frame.crop || [0, 0, frame.w, frame.h];
  const rotation = (frame.rot - (ocr.page.rot || 0) + 360) % 360;
  const { matrix: upright } = scanTransform(mupdf, ...dispSize(frame), ocr.angle, rotation);
  const original = mupdf.Matrix.invert(scanTransform(mupdf, ...dispSize(ocr.page), ocr.angle).matrix);
  const transform = ([x, y], [a, b, c, d, e, f]) => [a * x + c * y + e, b * x + d * y + f];
  const bounds = points => [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])),
    Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))];
  const lines = ocr.lines.filter(line => !replaced.some(r => line.every(({ rect }) =>
    rect.every((v, i) => i < 2 ? v >= r[i] - 0.01 : v <= r[i] + 0.01)
  ))).map(line => line.flatMap(word => {
    const [left, top, right, bottom] = word.rect;
    const corners = [[left, top], [right, top], [left, bottom], [right, bottom]]
      .map(point => fromDisp(ocr.page, ...transform(point, original)));
    const box = bounds(corners);
    if (masked.some(mask => overlaps(mask, box)) ||
        !box.every((v, i) => i < 2 ? v >= crop[i] : v <= crop[i])) return [];
    const rect = bounds(corners.map(point => transform(toDisp(frame, ...point), upright)));
    return [{ text: word.text, rect }];
  })).filter(line => line.length);
  return { lines, angle: ocr.angle, rotation };
}

export function prepareHwpx(mupdf, pdfBytes, specs, coversPage, progress) {
  const document = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  const candidates = new Map();
  try {
    const count = document.countPages();
    for (let i = 0; i < count; i++) {
      const page = document.loadPage(i);
      try {
        const spec = specs[i], cached = spec.hwpxScanOcr && spec.ocr;
        if (scanCandidate(page, coversPage, cached)) candidates.set(i, cached ? cachedScan(mupdf, spec) : null);
      } finally { page.destroy(); }
      progress((i + 1) / count);
    }
  } catch (error) {
    document.destroy();
    throw error;
  }
  return {
    pending: [...candidates].filter(([, cached]) => !cached).map(([i]) => i),
    render(index) {
      const page = document.loadPage(index);
      try {
        const { pixmap, scale } = renderScan(mupdf, page);
        try { return { bytes: pixmap.asPNG().slice(), scale }; }
        finally { pixmap.destroy(); }
      } finally { page.destroy(); }
    },
    finish(recognized, progress) {
      for (const [index, result] of recognized) candidates.set(index, result);
      return convertDocument(mupdf, document, progress, candidates, specs);
    }
  };
}

export function convertHwpx(mupdf, pdfBytes, progress = () => {}) {
  return convertDocument(mupdf, mupdf.Document.openDocument(pdfBytes, 'application/pdf'), progress);
}

// 저장한 PDF를 다시 열어 변환할 때도 가림 기호와 가림 배경을 알아본다.
function locateMasks(mupdf, document, page, extracted) {
  const object = page.getObject(), contents = object.get('Contents');
  if (!contents.isArray()) return;
  const streams = [];
  contents.forEach(stream => { if (stream.get(MASK_CONTENT).asBoolean()) streams.push(stream); });
  if (!streams.length) return;
  const onlyMasks = document.newArray();
  const start = document.addStream('q\n', document.newDictionary());
  for (const stream of streams) {
    onlyMasks.push(start);
    onlyMasks.push(stream);
  }
  let masks;
  object.put('Contents', onlyMasks);
  try { masks = extractPage(mupdf, page, null, true); }
  finally { object.put('Contents', contents); }
  const glyphKey = ({ char, x, y }) => char + '/' + x + '/' + y;
  const positions = new Set(masks.glyphs.map(glyphKey));
  for (const glyph of extracted.glyphs) {
    if (positions.has(glyphKey(glyph))) glyph.maskReplacement = true;
  }
  const fillKey = ({ color, commands }) => JSON.stringify([color, commands]);
  const fills = new Map(extracted.graphics.filter(g => g.kind === 'fill').map(g => [fillKey(g), g]));
  for (const background of masks.graphics) {
    const fill = fills.get(fillKey(background));
    if (fill) fill.maskBackground = true;
  }
}

function scanMasks(mupdf, spec, scan) {
  const frame = { w: spec.w, h: spec.h, rot: spec.rot, crop: spec.crop };
  return spec.marks.filter(mark => mark.type === 'mask' && mark.shape !== 'text').flatMap(mark => mark.rects.flatMap(rect => {
    const box = mupdf.Rect.transform(rectToDisp(frame, rect), scan.matrix).map(v => Math.round(v * 100));
    const bounds = [Math.max(0, box[0]), Math.max(0, box[1]), Math.min(scan.width, box[2]), Math.min(scan.height, box[3])];
    return bounds[2] > bounds[0] && bounds[3] > bounds[1]
      ? [{ kind: 'rect', bounds, behind: false, fill: { color: rgbToHex(mark.color || [0, 0, 0]), alpha: 1 } }] : [];
  }));
}

async function convertDocument(mupdf, document, progress, candidates = new Map(), specs = []) {
  const fonts = outputFontMeasure(mupdf);
  try {
    const count = document.countPages();
    if (!count) throw new Error('한글 문서로 바꿀 쪽이 없습니다.');
    const pages = [];
    const hook = globalThis.__hwpxTrace;
    const traces = typeof hook === 'function' ? [] : null;
    const ocrPages = [], unreadPages = [];
    for (let i = 0; i < count; i++) {
      const page = document.loadPage(i);
      try {
        const extracted = extractPage(mupdf, page, document);
        const scan = candidates.get(i);
        const spec = specs[i];
        locateMasks(mupdf, document, page, extracted);
        const trace = traces ? createStructureTrace(hook, page, extracted, i + 1) : undefined;
        traces?.push(trace);
        const hasMaskText = spec?.marks?.some(mark => mark.type === 'mask' && mark.shape === 'text');
        if (scan && (scan.lines.length || hasMaskText)) {
          const artwork = scanArtwork(mupdf, page, scan);
          if (spec?.marks?.length) {
            const [left, top, right, bottom] = page.getBounds();
            const rotated = spec.rot === 90 || spec.rot === 270;
            artwork.layer.push(...scanMasks(mupdf, { ...spec, w: rotated ? bottom - top : right - left,
              h: rotated ? right - left : bottom - top }, artwork));
          }
          pages.push(prepareScanPage(extracted, artwork, fonts, trace));
          ocrPages.push(i + 1);
        } else if (candidates.has(i)) {
          const picture = rasterGraphics(mupdf, page, [0, 0, extracted.width, extracted.height], null, 300);
          pages.push({ ...extracted, imagePage: true, glyphs: [], lines: [], tables: [], labels: [], owned: new Set(),
            layer: picture ? [{ ...picture, kind: 'picture', behind: true }] : [] });
          unreadPages.push(i + 1);
        } else {
          pages.push(preparePage(mupdf, page, extracted, fonts, trace));
        }
      }
      finally { page.destroy(); }
      progress(0.75 * (i + 1) / count);
    }
    const sections = layoutDocument(pages, () => progress(0.75), traces);
    const substituted = pages.flatMap(page => page.glyphs.filter(g => g.substituted && g.char.trim()));
    const substitutedFonts = [...new Set(substituted.map(g => g.face))];
    const fontChanges = [...new Set(substituted.map(g => g.sourceFont ? g.sourceFont + ' → ' + g.face : g.face))];
    const complexTable = pages.some(page => page.diagramPicture || page.fixedLayout ||
      page.tables.reduce((count, table) => count + table.cells.length, 0) >= 80 ||
      page.tables.some(table => table.cells.some(cell => cell.tables?.length)));
    const tableCount = pages.reduce((sum, page) => sum + (page.tables?.length || 0), 0);
    const glyphImages = pages.reduce((count, page) => count + page.glyphs.filter(g => g.picture).length, 0);
    const imagePages = pages.flatMap((page, i) => page.imagePage ? [i + 1] : []);
    progress(0.85);
    const bytes = await writeHwpx(sections, () => progress(0.85), traces);
    traces?.forEach((trace, i) => trace.finish(pages[i]));
    progress(1);
    return { bytes, pages: count, substitutedFonts, fontChanges, complexTable, tableCount, glyphImages, imagePages, ocrPages, unreadPages };
  } finally {
    fonts.destroy();
    document.destroy();
  }
}
