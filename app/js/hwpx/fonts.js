const aliases = new Map(Object.entries({
  hcrbatang: '함초롬바탕', hcrdotum: '함초롬돋움',
  haansoftbatang: '한컴바탕', haansoftdotum: '한컴돋움',
  h2hdrm: 'HY헤드라인M', hywulm: 'HY울릉도M', h2gtre: 'HY견고딕',
  hygtre: 'HY견고딕', h2gtrm: 'HY중고딕', h2mjre: 'HY견명조', h2mjrm: 'HY신명조',
  malgungothic: '맑은 고딕', nanumgothic: '나눔고딕',
  batang: '바탕', batangche: '바탕체', gulim: '굴림', gulimche: '굴림체',
  dotum: '돋움', dotumche: '돋움체', gungsuh: '궁서', gungsuhche: '궁서체',
  arial: 'Arial', arialmt: 'Arial', timesnewroman: 'Times New Roman',
  timesnewromanpsmt: 'Times New Roman', calibri: 'Calibri',
  palatinolinotype: 'Palatino Linotype', cambria: 'Cambria', georgia: 'Georgia',
  segoeui: 'Segoe UI', segoeuisymbol: 'Segoe UI Symbol',
  wingdings: 'Wingdings', symbol: 'Symbol',
  kopubdotumlight: 'KoPub돋움체 Light', kopubdotumbold: 'KoPub돋움체 Bold',
  kopubbatanglight: 'KoPub바탕체 Light'
}));

const cp949 = new TextDecoder('euc-kr');
const stripSubset = name => name.replace(/^[A-Z]{6}\+/, '');

function pdfNameBytes(name) {
  return Uint8Array.from(name.slice(1).match(/#[a-f\d]{2}|./gi) || [],
    part => part.length === 3 ? parseInt(part.slice(1), 16) : part.charCodeAt(0));
}

// MuPDF의 JS 문자열 변환에서 이미 유실된 바이트는 PDF 이름의 #NN 표기에서 복원한다.
export function readFontNames(page) {
  const names = new Map();
  const unnamed = new Set();
  const visited = new Set();
  const inspect = resources => {
    const ref = resources.asIndirect();
    if (ref && visited.has(ref)) return;
    if (ref) visited.add(ref);
    const fonts = resources.get('Font');
    fonts.forEach(font => {
      const base = font.get('BaseFont');
      const name = base.asName();
      if (font.get('Subtype').asName() === 'Type3' && !name) unnamed.add(font.get('Name').asName());
      if (name.includes('\uFFFD')) {
        const raw = pdfNameBytes(base.toString(true, true));
        names.set(name, cp949.decode(raw));
      }
    });
    const objects = resources.get('XObject');
    objects.forEach(object => {
      const ref = object.asIndirect();
      if (ref && visited.has(-ref)) return;
      if (ref) visited.add(-ref);
      const nested = object.get('Resources');
      if (nested.isDictionary()) inspect(nested);
    });
  };
  inspect(page.getObject().getInheritable('Resources'));
  return { names, unnamed };
}

export function fontStyle(font, { names, unnamed }) {
  const source = font.getName();
  const name = stripSubset(names.get(source) ?? source);
  const key = name.toLowerCase().replace(/[\s_-]/g, '');
  const family = key.replace(/(?:ps)?(?:bolditalic|boldoblique|bold|italic|oblique|regular|roman)(?:mt)?$/, '');
  const face = aliases.get(key) ?? aliases.get(family) ??
    (!name.includes('\uFFFD') && /[가-힣]/.test(name) ? name : null);
  const bold = font.isBold() || key.includes('bold') || /(?:otf|ttf)(?:eb|b)$/.test(key);
  const serif = font.isSerif();
  const unnamedFont = unnamed.has(source);
  return {
    face: face || (serif && !bold ? '함초롬바탕' : '함초롬돋움'),
    bold, italic: font.isItalic() || /italic|oblique/.test(key),
    sourceFont: name,
    ambiguousFont: !name || unnamedFont,
    unnamedFont,
    substituted: !face
  };
}

function sampleGlyph(mupdf, font, gid, unicode, inspect) {
  const text = new mupdf.Text();
  try {
    const scale = 600 / 72;
    const em = 12 * scale;
    text.showGlyph(font, [12, 0, 0, -12, 0, 0], gid, unicode);
    const box = text.getBounds(null, mupdf.Matrix.identity)
      .map((value, i) => i < 2 ? Math.floor(value * scale) : Math.ceil(value * scale));
    if (box[2] <= box[0] || box[3] <= box[1] || box[2] - box[0] > em * 3 || box[3] - box[1] > em * 3) return 0;
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, box, true);
    const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
    try {
      pixmap.clear();
      device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
      device.close();
      const pixels = pixmap.getPixels();
      const stride = pixmap.getStride();
      return inspect((row, column) => pixels[row * stride + column * 2 + 1],
        pixmap.getWidth(), pixmap.getHeight(), em);
    } finally { device.destroy(); pixmap.destroy(); }
  } finally { text.destroy(); }
}

function measuredStem(alpha, columns, rows, em) {
      const widths = [];
      for (let y = 2; y < rows - 2; y++) {
        let start = -1;
        for (let x = 0; x <= columns; x++) {
          if (x < columns && alpha(y, x) >= 180) {
            if (start < 0) start = x;
          } else if (start >= 0) {
            const length = x - start;
            const center = (start + x) >> 1;
            if (length >= 3 && length < em * 0.24 && alpha(y - 2, center) >= 180 && alpha(y + 2, center) >= 180) {
              widths.push(length);
            }
            start = -1;
          }
        }
      }
      widths.sort((a, b) => a - b);
      return widths.length >= 12 ? widths[Math.floor(widths.length * 0.56)] / em : 0;
}

function stemWidth(mupdf, font, gid, unicode) {
  return sampleGlyph(mupdf, font, gid, unicode, measuredStem);
}

export function inferUnnamedFontFamilies(mupdf, glyphs, fonts) {
  const candidates = new Map();
  for (const glyph of glyphs) {
    if (!glyph.unnamedFont || !glyph.substituted || glyph.gid < 0 || glyph.kind !== 'fill' ||
        !/^[\p{Script=Hangul}\p{Script=Han}]$/u.test(glyph.char)) continue;
    if (!candidates.has(glyph.font)) candidates.set(glyph.font, new Map());
    const examples = candidates.get(glyph.font);
    if (examples.size < 16) examples.set(glyph.gid, glyph);
  }
  const families = new Map();
  for (const [font, examples] of candidates) {
    const measurements = [];
    for (const { gid, char } of examples.values()) {
      const ratio = sampleGlyph(mupdf, fonts.get(font), gid, char.codePointAt(0), (alpha, columns, rows, em) => {
        const vertical = measuredStem(alpha, columns, rows, em);
        const horizontal = measuredStem((y, x) => alpha(x, y), rows, columns, em);
        return vertical && horizontal ? horizontal / vertical : 0;
      });
      if (ratio) measurements.push(ratio);
    }
    measurements.sort((a, b) => a - b);
    const middle = measurements[Math.floor(measurements.length / 2)];
    const serif = measurements.length >= 3 && middle <= 0.82;
    const ambiguous = measurements.length < 3 || middle < 0.91;
    const bodySize = [...examples.values()].every(g => g.height >= 700 && g.height <= 1400);
    if (serif || ambiguous && bodySize) families.set(font, '함초롬바탕');
  }
  for (const glyph of glyphs) {
    if (glyph.substituted && families.has(glyph.font)) glyph.face = families.get(glyph.font);
  }
}

export function glyphInkWidth(mupdf, font, gid, unicode) {
  return sampleGlyph(mupdf, font, gid, unicode, (alpha, columns, rows, em) => {
    let left = columns;
    let right = -1;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        if (alpha(y, x) < 110) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
    return Math.max(0, right - left + 1) / em;
  });
}

export function inferFontWeights(mupdf, glyphs, fonts) {
  const uncertain = new Set(glyphs.filter(g => g.substituted && !g.bold && !g.italic &&
    !/(?:light|thin|regular|roman|medium)$/i.test(g.sourceFont)).map(g => g.font));
  if (!uncertain.size || fonts.size < 2) return;
  const originals = new Map();
  const candidates = new Map();
  for (const glyph of glyphs) {
    if (glyph.bold || glyph.italic || glyph.gid < 0 || glyph.kind !== 'fill' ||
        !/^[\p{Script=Hangul}\p{Script=Han}\p{Script=Latin}\d]$/u.test(glyph.char)) continue;
    if (!originals.has(glyph.char)) originals.set(glyph.char, new Map());
    const entries = originals.get(glyph.char);
    const key = glyph.font + '/' + Math.round(glyph.height / 25);
    if (!entries.has(key)) entries.set(key, glyph);
    if (!uncertain.has(glyph.font)) continue;
    if (!candidates.has(glyph.font)) candidates.set(glyph.font, new Map());
    if (!candidates.get(glyph.font).has(glyph.char)) candidates.get(glyph.font).set(glyph.char, glyph);
  }
  const widths = new Map();
  const measure = glyph => {
    const key = glyph.font + '/' + glyph.gid;
    if (!widths.has(key)) widths.set(key, stemWidth(mupdf, fonts.get(glyph.font), glyph.gid, glyph.char.codePointAt(0)));
    return widths.get(key);
  };
  const bold = new Set();
  for (const [font, examples] of candidates) {
    const ratios = [];
    for (const glyph of examples.values()) {
      const peers = [...originals.get(glyph.char).values()].filter(other => other.font !== font &&
        Math.abs(other.height - glyph.height) <= Math.max(16, glyph.height * 0.025));
      const known = peers.filter(peer => !uncertain.has(peer.font));
      const reference = (known.length ? known : peers).map(measure).filter(Boolean).sort((a, b) => a - b);
      if (!reference.length) continue;
      const width = measure(glyph);
      if (width) ratios.push(width / reference[Math.floor(reference.length / 2)]);
      if (ratios.length >= 16) break;
    }
    if (ratios.length >= 3 && ratios.filter(ratio => ratio >= 1.38).length >= ratios.length * 0.8 &&
        ratios.some(ratio => ratio >= 1.55)) bold.add(font);
  }
  for (const glyph of glyphs) if (bold.has(glyph.font)) glyph.bold = true;
}

export function outputFontMeasure(mupdf) {
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1).getContext('2d') : null;
  const fonts = new Map();
  const advances = new Map();
  let circleFallback;
  const measure = glyph => {
    if (!glyph.char || glyph.picture || glyph.wmode) return glyph.advance;
    // A known embedded counterpart already provides the intended outline advance.
    const fallback = glyph.substituted || glyph.kind === 'ocr';
    if (!canvas && !fallback) return glyph.advance;
    const { face, bold, italic, char } = glyph;
    const key = JSON.stringify([face, bold, italic, char]);
    if (!advances.has(key)) {
      let width;
      if (canvas) {
        const prefix = (italic ? 'italic ' : '') + (bold ? '700 ' : '400 ') + '1000px ';
        canvas.font = prefix + JSON.stringify(face) + ', monospace';
        const a = canvas.measureText(char).width;
        canvas.font = prefix + JSON.stringify(face) + ', serif';
        const b = canvas.measureText(char).width;
        if (a === b && a > 0) width = a / 1000;
      }
      if (width === undefined && fallback) {
        const latin = /^[\u0020-\u00FF]$/u.test(char);
        const family = face === '함초롬바탕' ? 'Times' : 'Helvetica';
        const variant = bold && italic ? 'BoldItalic' : bold ? 'Bold' : italic ? 'Italic' : 'Roman';
        const base = latin ? (family === 'Times' ? 'Times-' + variant :
          'Helvetica' + (bold ? '-Bold' : italic ? '-' : '') + (italic ? 'Oblique' : '')) : 'ko';
        if (!fonts.has(base)) fonts.set(base, new mupdf.Font(base));
        const font = fonts.get(base);
        const id = font.encodeCharacter(char.codePointAt(0));
        if (id) width = font.advanceGlyph(id);
      }
      advances.set(key, width);
    }
    const advance = advances.get(key);
    return advance > 0 ? advance * glyph.height : glyph.advance;
  };
  const circleWidth = ({ face, bold, italic, char }) => {
    if (canvas) {
      canvas.font = (italic ? 'italic ' : '') + (bold ? '700 ' : '400 ') + '1000px ' + JSON.stringify(face);
      const metric = canvas.measureText(char);
      const width = metric.actualBoundingBoxLeft + metric.actualBoundingBoxRight;
      if (width > 0) return width / 1000;
    }
    if (circleFallback === undefined) {
      if (!fonts.has('ko')) fonts.set('ko', new mupdf.Font('ko'));
      const font = fonts.get('ko');
      const id = font.encodeCharacter(char);
      circleFallback = id ? glyphInkWidth(mupdf, font, id, char.codePointAt(0)) : 0;
    }
    return circleFallback;
  };
  const destroy = () => { for (const font of fonts.values()) font.destroy(); };
  return { measure, circleWidth, destroy };
}

export const LANGUAGES = ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user'];

export function languageOf(char) {
  if (/\p{Script=Hangul}/u.test(char)) return 'hangul';
  if (/\p{Script=Han}/u.test(char)) return 'hanja';
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)) return 'japanese';
  if (/[\u0020-\u007E\p{Script=Latin}]/u.test(char)) return 'latin';
  if (/\p{Co}/u.test(char)) return 'user';
  if (/[\p{S}\p{P}]/u.test(char)) return 'symbol';
  return 'other';
}
