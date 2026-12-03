// 테스트용 PDF 생성 도우미 (Node 전용)
import * as mupdf from 'mupdf';
import fs from 'node:fs';

let _font = null;
function korFont() {
  if (!_font) _font = new mupdf.Font('Malgun', fs.readFileSync('C:/Windows/Fonts/malgun.ttf'));
  return _font;
}

function hex(font, s) {
  let out = '';
  for (const ch of s) out += font.encodeCharacter(ch).toString(16).padStart(4, '0');
  return '<' + out + '>';
}

// pages: [{ lines: [string], w?, h?, image?: Uint8Array(JPEG/PNG) }]
export function makeTextPdf(pages, font = korFont()) {
  const doc = new mupdf.PDFDocument();
  const fref = doc.addFont(font);
  for (const pg of pages) {
    const w = pg.w || 595, h = pg.h || 842;
    const res = doc.newDictionary();
    const fd = doc.newDictionary();
    fd.put('F1', fref);
    res.put('Font', fd);
    let ops = 'BT /F1 14 Tf 0 0 0 rg\n';
    let y = h - 80;
    for (const line of pg.lines || []) {
      ops += `1 0 0 1 60 ${y} Tm ${hex(font, line)} Tj\n`;
      y -= 26;
    }
    ops += 'ET\n';
    if (pg.image) {
      const img = new mupdf.Image(pg.image);
      const xo = doc.newDictionary();
      xo.put('Im0', doc.addImage(img));
      res.put('XObject', xo);
      ops += `q 400 0 0 300 60 120 cm /Im0 Do Q\n`;
    }
    doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, res, ops));
  }
  const buf = doc.saveToBuffer('compress=yes');
  const out = buf.asUint8Array().slice();
  doc.destroy();
  return out;
}

// 기존 고정 자료를 렌더해 페이지 전체가 이미지인 OCR 검증용 PDF를 만든다.
export function makeScanPdf(bytes) {
  const source = new mupdf.PDFDocument(bytes), scan = new mupdf.PDFDocument();
  try {
    for (let i = 0; i < source.countPages(); i++) {
      const page = source.loadPage(i);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const w = x1 - x0, h = y1 - y0, scale = 2800 / Math.max(w, h);
        const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
        try {
          const img = new mupdf.Image(pix);
          try {
            const res = scan.newDictionary(), xo = scan.newDictionary();
            xo.put('Im0', scan.addImage(img));
            res.put('XObject', xo);
            scan.insertPage(-1, scan.addPage([0, 0, w, h], 0, res, `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`));
          } finally { img.destroy(); }
        } finally { pix.destroy(); }
      } finally { page.destroy(); }
    }
    const buffer = scan.saveToBuffer('compress=yes');
    try { return buffer.asUint8Array().slice(); } finally { buffer.destroy(); }
  } finally {
    scan.destroy();
    source.destroy();
  }
}

// 잡음이 섞인 컬러 이미지(JPEG로 잘 줄어드는지 확인용)
export function makeImage(w, h, format = 'png') {
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  const px = pix.getPixels();
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const n = rnd() * 40;
      px[i] = (x * 255 / w + n) & 255;
      px[i + 1] = (y * 255 / h + n) & 255;
      px[i + 2] = ((x + y) * 255 / (w + h) + n) & 255;
    }
  }
  const out = (format === 'jpg' ? pix.asJPEG(90, false) : pix.asPNG()).slice();
  pix.destroy();
  return out;
}

// 반투명 워터마크용 PNG
export function makeAlphaPng(w, h) {
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
  const px = pix.getPixels();
  for (let i = 0; i < w * h; i++) {
    px[i * 4] = 100; px[i * 4 + 1] = 0; px[i * 4 + 2] = 0; px[i * 4 + 3] = 100;
  }
  const out = pix.asPNG().slice();
  pix.destroy();
  return out;
}

export function textOf(bytes, password) {
  const doc = new mupdf.PDFDocument(bytes);
  if (doc.needsPassword()) doc.authenticatePassword(password || '');
  const out = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const p = doc.loadPage(i);
    out.push(p.toStructuredText('preserve-whitespace').asText());
  }
  doc.destroy();
  return out;
}

export { mupdf };
