import { fontStyle, glyphInkWidth, inferFontWeights, inferUnnamedFontFamilies, readFontNames } from './fonts.js';

const units = values => values.map(value => Math.round(value * 100));
const point = (x, y, m) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
export const intersect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]),
  Math.min(a[2], b[2]), Math.min(a[3], b[3])];
export const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
export const glyphWidth = glyph => glyph.advance * glyph.ratio / 100;

function hexColor(space, color) {
  let rgb = color;
  if (space.isGray()) rgb = [color[0], color[0], color[0]];
  if (space.getType() === 'BGR') rgb = [color[2], color[1], color[0]];
  if (space.isCMYK()) rgb = color.slice(0, 3).map(c => (1 - c) * (1 - color[3]));
  return '#' + [0, 1, 2].map(i =>
    Math.round(255 * Math.max(0, Math.min(1, rgb[i] ?? 0))).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function pathCommands(path, transform) {
  const commands = [];
  path.walk({
    moveTo(x, y) { commands.push(['M', ...units(point(x, y, transform))]); },
    lineTo(x, y) { commands.push(['L', ...units(point(x, y, transform))]); },
    curveTo(x1, y1, x2, y2, x3, y3) {
      commands.push(['C', ...units(point(x1, y1, transform)), ...units(point(x2, y2, transform)),
        ...units(point(x3, y3, transform))]);
    },
    closePath() { commands.push(['Z']); }
  });
  return commands;
}

function restoreOutlinedText(glyphs, graphics) {
  const byDrawing = new Map(graphics.map(graphic => [graphic.drawing, graphic]));
  const outlines = new Set();
  for (const glyph of glyphs) {
    if (glyph.kind !== 'hidden' || !glyph.ambiguousFont || !glyph.char.trim() || glyph.wmode) continue;
    const last = byDrawing.get(glyph.drawing - 1);
    if (!last || !last.commands?.some(([op]) => op === 'Z')) continue;
    const fill = last.kind === 'stroke' ? byDrawing.get(glyph.drawing - 2) : last;
    if (fill?.kind !== 'fill' || outlines.has(fill) || fill.color !== last.color) continue;
    const [left, top, right, bottom] = fill.bounds;
    const { x, y, height } = glyph;
    const advance = glyphWidth(glyph);
    if (left < x - height * 0.15 || left > x + advance * 0.65 ||
        right > x + advance + height * 0.18 || top < y - height * 1.18 ||
        bottom > y + height * 0.42 || bottom < y - height * 0.85) continue;
    if (last !== fill && JSON.stringify(last.commands) !== JSON.stringify(fill.commands)) continue;
    glyph.kind = 'fill';
    glyph.color = fill.color;
    if (last !== fill && last.width > 0) glyph.bold = true;
    outlines.add(fill);
    outlines.add(last);
  }
  return outlines;
}

function removeTextShadows(glyphs) {
  const runs = new Map();
  for (const g of glyphs) {
    if (g.kind !== 'fill' || !g.char || g.picture || g.wmode) continue;
    if (!runs.has(g.drawing)) runs.set(g.drawing, []);
    runs.get(g.drawing).push(g);
  }
  const matchingRuns = new Map();
  const shadows = new Set();
  const channels = g => [1, 3, 5].map(i => {
    const channel = parseInt(g.color.slice(i, i + 2), 16);
    return 255 + (channel - 255) * g.alpha;
  });
  const luma = rgb => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  const isGray = rgb => Math.min(...rgb) >= 38 && Math.max(...rgb) - Math.min(...rgb) <= 5;
  const matches = (run, other, dx, dy) => run.length === other.length && run.every((g, i) => {
    const h = other[i];
    const slack = Math.max(7, g.height * 0.025);
    return g.char === h.char && g.font === h.font && Math.abs(g.height - h.height) <= slack &&
      Math.abs(g.x - h.x - dx) <= slack && Math.abs(g.y - h.y - dy) <= slack &&
      Math.abs(glyphWidth(g) - glyphWidth(h)) <= slack;
  });
  const consecutive = [...runs.values()];
  const chainEnds = new Set();
  let start = 0;
  for (let i = 1; i <= consecutive.length; i++) {
    const previous = consecutive[i - 1];
    const next = consecutive[i];
    if (next && next[0].drawing === previous[0].drawing + 1 && isGray(channels(previous[0])) &&
        luma(channels(previous[0])) >= luma(channels(next[0])) - 10) {
      const [a] = previous;
      const [b] = next;
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const shift = Math.hypot(dx, dy);
      if (shift > 0 && shift <= a.height * 0.12 && matches(previous, next, dx, dy)) continue;
    }
    if (i - start >= 3) {
      for (let j = start; j < i - 1; j++) for (const glyph of consecutive[j]) shadows.add(glyph);
      if (isGray(channels(consecutive[i - 1][0]))) chainEnds.add(consecutive[i - 1]);
    }
    start = i;
  }
  for (const run of consecutive.reverse()) {
    if (shadows.has(run[0])) continue;
    const [first] = run;
    const text = run.map(g => g.char).join('');
    const others = matchingRuns.get(text) || [];
    const gray = channels(first);
    const eligible = chainEnds.has(run) || run.filter(g => g.char.trim()).length >= 2;
    const shadow = eligible && isGray(gray) && others.some(other => {
      const [front] = other;
      const dx = first.x - front.x;
      const dy = first.y - front.y;
      const shift = Math.hypot(dx, dy);
      if (front.drawing - first.drawing > 512 || shift < first.height * 0.012 || shift > first.height * 0.28 ||
          luma(gray) - luma(channels(front)) < 32) return false;
      return matches(run, other, dx, dy);
    });
    if (shadow) {
      for (const g of run) shadows.add(g);
    } else {
      others.push(run);
      matchingRuns.set(text, others);
    }
  }
  return shadows.size ? glyphs.filter(g => !shadows.has(g)) : glyphs;
}

function composeBoxedNumbers(glyphs) {
  const result = [];
  for (let i = 0; i < glyphs.length; i++) {
    const box = glyphs[i];
    if (box.char !== '□' || box.wmode || box.kind !== 'fill') {
      result.push(box);
      continue;
    }
    const right = box.x + glyphWidth(box);
    const fits = (digit, offset) => digit && /^\d$/u.test(digit.char) && digit.kind === 'fill' && !digit.wmode &&
      digit.order === box.order + offset && digit.height >= box.height * 0.42 && digit.height <= box.height * 0.9 &&
      digit.y >= box.y - box.height * 0.25 && digit.y <= box.y + box.height * 0.06 &&
      digit.x >= box.x - box.height * 0.04 && digit.x + glyphWidth(digit) <= right + box.height * 0.04;
    const first = glyphs[i + 1];
    const second = glyphs[i + 2];
    const digits = fits(first, 1) ? [first] : [];
    if (digits.length && fits(second, 2) && second.x > first.x &&
        Math.abs(second.y - first.y) <= box.height * 0.05) digits.push(second);
    if (digits.length) {
      const center = (first.x + digits.at(-1).x + glyphWidth(digits.at(-1))) / 2;
      if (Math.abs(center - (box.x + right) / 2) <= box.height * 0.18) {
        box.compose = digits.map(glyph => glyph.char).join('');
        i += digits.length;
      }
    }
    result.push(box);
  }
  return result;
}

function shadeTextColor(mupdf, shade, matrix, alpha, bounds) {
  const scale = Math.min(1, 16 / Math.max(1, bounds[2] - bounds[0], bounds[3] - bounds[1]));
  const box = bounds.map((value, i) => i < 2 ? Math.floor(value * scale) : Math.ceil(value * scale));
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, true);
  try {
    const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
    try {
      pixmap.clear();
      device.fillShade(shade, matrix, alpha);
      device.close();
      const pixels = pixmap.getPixels();
      const rgb = [0, 0, 0];
      let samples = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (!pixels[i + 3]) continue;
        for (let c = 0; c < 3; c++) rgb[c] += pixels[i + c] + 255 - pixels[i + 3];
        samples++;
      }
      return samples ? '#' + rgb.map(c => Math.round(c / samples).toString(16).padStart(2, '0')).join('').toUpperCase()
        : '#000000';
    } finally { device.destroy(); }
  } finally { pixmap.destroy(); }
}

function reinforceBoxedGlyph(pixels, width, height) {
  const stride = width * 4;
  const alpha = (x, y) => pixels[y * stride + x * 4 + 3];
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!alpha(x, y)) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right - left < 12 || bottom - top < 12) return;
  const sides = [[left, top, 1, 0, right - left], [left, bottom, 1, 0, right - left],
    [left, top, 0, 1, bottom - top], [right, top, 0, 1, bottom - top]];
  if (!sides.every(([x, y, dx, dy, length]) => {
    const innerX = dx ? 0 : x === left ? 1 : -1;
    const innerY = dy ? 0 : y === top ? 1 : -1;
    let count = 0;
    for (let i = 0; i <= length; i++) {
      if (alpha(x + dx * i, y + dy * i) || alpha(x + dx * i + innerX, y + dy * i + innerY)) count++;
    }
    return count >= length * 0.8;
  })) return;
  const original = pixels.slice();
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const at = y * stride + x * 4;
      if (x !== left && x !== right && y !== top && y !== bottom) continue;
      const inward = x === left ? 4 : x === right ? -4 : y === top ? stride : -stride;
      const donor = original[at + inward + 3] > original[at + 3] ? at + inward : at;
      for (let channel = 0; channel < 4; channel++) pixels[at + channel] = original[donor + channel];
    }
  }
}

function glyphImage(mupdf, font, trm, gid, unicode, wmode, space, color, alpha, stroke, clip) {
  const glyph = new mupdf.Text();
  try {
    glyph.showGlyph(font, trm, gid, unicode, wmode);
    const bounds = intersect(glyph.getBounds(stroke || null, mupdf.Matrix.identity), clip);
    const smallSquare = bounds[2] - bounds[0] <= 15 && bounds[3] - bounds[1] <= 15 &&
      Math.abs((bounds[2] - bounds[0]) - (bounds[3] - bounds[1])) <= 2;
    const scale = (smallSquare ? 600 : 300) / 72;
    const box = bounds.map((value, i) => i < 2 ? Math.floor(value * scale) : Math.ceil(value * scale));
    if (box[2] <= box[0] || box[3] <= box[1] || (box[2] - box[0]) * (box[3] - box[1]) > 4_000_000) return null;
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, true);
    const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
    try {
      pixmap.clear();
      if (stroke) device.strokeText(glyph, stroke, mupdf.Matrix.identity, space, color, alpha);
      else device.fillText(glyph, mupdf.Matrix.identity, space, color, alpha);
      device.close();
      const pixels = pixmap.getPixels();
      if (smallSquare) reinforceBoxedGlyph(pixels, pixmap.getWidth(), pixmap.getHeight());
      let visible = false;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i]) {
          visible = true;
          break;
        }
      }
      if (!visible) return null;
      return { bounds: units(box.map(value => value / scale)), bytes: pixmap.asPNG().slice() };
    } finally {
      device.destroy();
      pixmap.destroy();
    }
  } finally {
    glyph.destroy();
  }
}

function jpegSources(doc, page) {
  const entries = new Map();
  const loaded = [];
  const seen = new Set();
  const read = resources => {
    const objects = resources.get('XObject');
    try {
      objects.forEach(ref => {
        try {
          if (seen.has(ref.pointer)) return;
          seen.add(ref.pointer);
          const subtype = ref.get('Subtype');
          const type = subtype.asName();
          subtype.destroy();
          if (type === 'Form') {
            const nested = ref.get('Resources');
            try { read(nested); } finally { nested.destroy(); }
          }
          if (type !== 'Image') return;
          const filter = ref.get('Filter');
          const decode = ref.get('Decode');
          const standard = filter.asName() === 'DCTDecode' && decode.isNull();
          filter.destroy();
          decode.destroy();
          if (!standard) return;
          const image = doc.loadImage(ref);
          if (![1, 3].includes(image.getNumberOfComponents())) {
            image.destroy();
            return;
          }
          loaded.push(image, ref);
          entries.set(image.pointer, ref);
        } catch { /* 손상된 스트림의 그림은 그리기 장치에서 읽는다. */ }
        finally { if (!loaded.includes(ref)) ref.destroy(); }
      });
    } finally { objects.destroy(); }
  };
  const object = page.getObject();
  const resources = object.getInheritable('Resources');
  try { read(resources); }
  finally { resources.destroy(); object.destroy(); }
  return {
    get(image) {
      const ref = entries.get(image.pointer);
      if (!ref) return null;
      const buffer = ref.readRawStream();
      try {
        const bytes = buffer.asUint8Array();
        return bytes[0] === 255 && bytes[1] === 216 ? bytes.slice() : null;
      } finally { buffer.destroy(); }
    },
    destroy() { for (const item of loaded) item.destroy(); }
  };
}

// mupdf.js 1.28의 fill_shade 콜백은 Shade만 keep 없이 빌려준다. 지우면 이중 해제가 되므로 래퍼만 버린다.
function releaseShade(shade) {
  shade.constructor._finalizer?.unregister(shade);
  shade.pointer = 0;
}

export function extractPage(mupdf, page, document = null, contentsOnly = false) {
  const bounds = page.getBounds();
  const normalize = mupdf.Matrix.translate(-bounds[0], -bounds[1]);
  const localBounds = [0, 0, bounds[2] - bounds[0], bounds[3] - bounds[1]];
  const names = readFontNames(page);
  const fonts = new Map();
  const outlinesByFont = new Map();
  const circleWidths = new Map();
  let glyphs = [];
  const positions = new Map();
  const graphics = [];
  const clips = [localBounds];
  const textClips = [null];
  const clip = () => clips.at(-1);
  const complexClips = [false];
  const addClip = (box, complex = false) => {
    clips.push(intersect(clip(), box));
    textClips.push(null);
    complexClips.push(complex || complexClips.at(-1));
  };
  let draw = 0;
  let mask = 0;
  const groups = [];
  const sources = document ? jpegSources(document, page) : null;

  function collectText(text, ctm, space, color, alpha, kind, stroke, pending) {
    const drawing = pending ? draw : draw++;
    try {
      if (!alpha || mask) return;
      const ink = space ? hexColor(space, color) : '#000000';
      text.walk({ showGlyph(font, trm, gid, unicode, wmode, bidi) {
        const raw = mupdf.Matrix.concat(trm, ctm);
        const [a, b, c, d, x, y] = raw;
        const size = Math.hypot(c, d);
        const width = Math.hypot(a, b);
        if (!size || !width) return;
        const advance = gid >= 0 ? font.advanceGlyph(gid, wmode) : 0;
        if (!overlaps([x - size * 0.12, y - size, x + Math.max(size * 0.12, advance * width), y + size * 0.3], clip())) return;
        let style = fonts.get(font.pointer);
        if (!style) {
          style = fontStyle(font, names);
          fonts.set(font.pointer, style);
          outlinesByFont.set(font.pointer, font);
        }
        const [ux, uy, height] = units([x, y, size]);
        const valid = unicode >= 32 && unicode <= 0x10FFFF && !(unicode >= 0xD800 && unicode <= 0xDFFF);
        const char = valid ? String.fromCodePoint(unicode) : '';
        const unknown = !char || /\p{Co}|\uFFFD/u.test(char);
        const key = [Math.round(ux / 4), Math.round(uy / 4), height, unicode, unknown ? gid : ''].join('/');
        const previous = pending ? null : positions.get(key);
        const bold = style.bold || kind === 'stroke';
        const luma = (hex, op) => {
          const rgb = [1, 3, 5].map(i => 255 + (parseInt(hex.slice(i, i + 2), 16) - 255) * op);
          return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        };
        if (previous) {
          if (kind === 'stroke') previous.bold = true;
          if (previous.kind === 'hidden' && kind !== 'hidden') {
            previous.kind = kind;
            previous.color = ink;
            previous.bold = bold;
            previous.alpha = alpha;
          } else if (previous.kind === 'fill' && kind === 'fill' &&
              luma(ink, alpha) < luma(previous.color, previous.alpha) - 20) {
            previous.replaced = true;
          } else {
            return;
          }
        }
        if (!char && gid < 0) return;
        if (pending && unknown) pending.complete = false;
        const picture = unknown && kind !== 'hidden' && !pending && gid >= 0
          ? glyphImage(mupdf, font, raw, gid, unicode, wmode, space, color, alpha, stroke, clip())
          : null;
        const glyph = {
          char: unknown ? (unicode === 0xFFFD && !picture && advance > 0 ? ' ' : '') : char,
          x: ux, y: uy, height, ratio: 100 * width / size,
          advance: advance * size * 100, dx: a / width, dy: b / width, wmode, bidi, ...style,
          kind, bold, color: ink, alpha, picture, order: glyphs.length, drawing, font: font.pointer, gid
        };
        if (char === '○' && gid >= 0 && !wmode) {
          const circle = font.pointer + '/' + gid;
          if (!circleWidths.has(circle)) circleWidths.set(circle, glyphInkWidth(mupdf, font, gid, unicode));
          glyph.inkWidth = circleWidths.get(circle);
        }
        if (pending) pending.items.push({ glyph, key });
        else {
          glyphs.push(glyph);
          positions.set(key, glyph);
        }
      } });
    } finally {
      text.destroy();
      space?.destroy();
      stroke?.destroy();
    }
  }

  function collectPath(path, ctm, space, color, alpha, stroke, evenOdd) {
    const drawing = draw++;
    try {
      if (!alpha || mask) return;
      const box = path.getBounds(stroke || null, ctm);
      if (!overlaps(box, clip())) return;
      graphics.push({
        kind: stroke ? 'stroke' : 'fill', bounds: units(box), clip: units(clip()), drawing,
        complex: complexClips.at(-1) || groups.includes(true),
        commands: pathCommands(path, ctm), color: hexColor(space, color), alpha, evenOdd,
        width: stroke ? 100 * stroke.getLineWidth() * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) : 0,
        dashes: stroke?.getDashes(), dashPhase: stroke?.getDashPhase()
      });
    } finally {
      path.destroy();
      space.destroy();
      stroke?.destroy();
    }
  }

  function clipPath(path, ctm, stroke) {
    try {
      const box = path.getBounds(stroke || null, ctm);
      const commands = pathCommands(path, ctm);
      const b = units(box);
      const simple = !stroke && /^MLLLL?Z$/.test(commands.map(c => c[0]).join('')) &&
        commands.slice(0, -1).every(([, x, y]) => (x === b[0] || x === b[2]) && (y === b[1] || y === b[3]));
      addClip(box, !simple);
    }
    finally { path.destroy(); stroke?.destroy(); }
  }

  function clipText(text, ctm, stroke) {
    const box = text.getBounds(stroke || null, ctm);
    if (stroke || mask || textClips.some(Boolean)) {
      try { addClip(box, true); }
      finally { text.destroy(); stroke?.destroy(); }
      return;
    }
    const pending = { items: [], complete: true };
    collectText(text, ctm, null, null, 1, 'fill', null, pending);
    addClip(box, true);
    if (pending.complete && pending.items.some(({ glyph }) => glyph.char.trim())) textClips[textClips.length - 1] = pending;
  }

  function imageInfo(image, ctm, alpha, isMask) {
    const drawing = draw++;
    try {
      const box = mupdf.Rect.transform([0, 0, 1, 1], ctm);
      if (!mask && alpha && overlaps(box, clip())) {
        const imageMask = image.getMask();
        const hasMask = !!imageMask || isMask || image.getImageMask();
        imageMask?.destroy();
        const [width, height] = [image.getWidth(), image.getHeight()];
        const graphic = { kind: 'image', bounds: units(box), clip: units(clip()), drawing, transform: ctm, alpha,
          pixels: [width, height], hasMask };
        const unchanged = sources && !hasMask && !complexClips.at(-1) && !groups.includes(true) &&
          alpha === 1 && ctm[0] > 0 && ctm[3] > 0 && !ctm[1] && !ctm[2] &&
          intersect(box, clip()).every((value, i) => Math.abs(value - box[i]) < 0.005);
        if (unchanged && width * height <= 25_000_000) {
          let bytes;
          try { bytes = sources.get(image); } catch { /* PNG으로 되살린다. */ }
          if (bytes) graphic.picture = { bytes, format: 'jpg' };
          else {
            const pixmap = image.toPixmap();
            try { graphic.picture = { bytes: pixmap.asPNG().slice() }; }
            finally { pixmap.destroy(); }
          }
        }
        graphics.push(graphic);
      }
    } finally { image.destroy(); }
  }

  const device = new mupdf.Device({
    fillText: (t, m, s, c, a) => collectText(t, m, s, c, a, 'fill'),
    strokeText: (t, st, m, s, c, a) => collectText(t, m, s, c, a, 'stroke', st),
    ignoreText: (t, m) => collectText(t, m, null, null, 1, 'hidden'),
    fillPath: (p, eo, m, s, c, a) => collectPath(p, m, s, c, a, null, eo),
    strokePath: (p, st, m, s, c, a) => collectPath(p, m, s, c, a, st),
    clipPath: (p, eo, m) => clipPath(p, m),
    clipStrokePath: (p, st, m) => clipPath(p, m, st),
    clipText: (t, m) => clipText(t, m),
    clipStrokeText: (t, st, m) => clipText(t, m, st),
    fillImage: (im, m, a) => imageInfo(im, m, a, false),
    fillImageMask(im, m, space, color, alpha) {
      try { imageInfo(im, m, alpha, true); } finally { space.destroy(); }
    },
    clipImageMask(im, m) {
      try { addClip(mupdf.Rect.transform([0, 0, 1, 1], m), true); } finally { im.destroy(); }
    },
    fillShade(shade, matrix, alpha) {
      const drawing = draw++;
      try {
        const box = mupdf.Rect.transform(shade.getBounds(), matrix);
        if (mask || !alpha || !overlaps(box, clip())) return;
        const textClip = textClips.at(-1);
        if (textClip && clip().every((value, i) => i < 2 ? box[i] <= value + 0.2 : box[i] >= value - 0.2)) {
          if (!textClip.painted) {
            const color = shadeTextColor(mupdf, shade, matrix, alpha, clip());
            for (const { glyph, key } of textClip.items) {
              if (positions.has(key)) continue;
              glyph.color = color;
              glyph.drawing = drawing;
              glyph.order = glyphs.length;
              glyphs.push(glyph);
              positions.set(key, glyph);
            }
            textClip.painted = true;
          }
        } else graphics.push({ kind: 'shade', bounds: units(intersect(box, clip())), drawing, clip: units(clip()), alpha });
      } finally { releaseShade(shade); }
    },
    beginMask(box, luminosity, space) { mask++; addClip(box, true); space?.destroy(); },
    endMask() { mask--; },
    beginGroup(box, space, isolated, knockout, blend, alpha) {
      groups.push(knockout || blend !== 'Normal' || alpha !== 1); space?.destroy();
    },
    endGroup() { groups.pop(); },
    popClip() { if (clips.length > 1) { clips.pop(); complexClips.pop(); textClips.pop(); } }
  });
  try {
    if (contentsOnly) page.runPageContents(device, normalize);
    else page.run(device, normalize);
    device.close();
  } finally { device.destroy(); sources?.destroy(); }
  glyphs = glyphs.filter(g => !g.replaced);
  const outlines = restoreOutlinedText(glyphs, graphics);
  glyphs = removeTextShadows(glyphs);
  glyphs = composeBoxedNumbers(glyphs);
  inferFontWeights(mupdf, glyphs, outlinesByFont);
  inferUnnamedFontFamilies(mupdf, glyphs, outlinesByFont);
  return { width: Math.round(localBounds[2] * 100), height: Math.round(localBounds[3] * 100),
    glyphs, graphics: outlines.size ? graphics.filter(g => !outlines.has(g)) : graphics };
}

// 그리기 순서를 다시 따라가며 선택한 요소만 투명한 면에 그린다.
export function rasterGraphics(mupdf, page, bounds, selected, dpi) {
  const [x, y, right, bottom] = bounds.map(value => value / 100);
  const scale = Math.min(dpi / 72, Math.sqrt(24_000_000 / ((right - x) * (bottom - y))),
    8190 / Math.max(right - x, bottom - y));
  const box = [x, y, right, bottom].map((value, i) => i < 2 ? Math.floor(value * scale) : Math.ceil(value * scale));
  if (!Number.isFinite(scale) || !scale || box[2] <= box[0] || box[3] <= box[1]) return null;
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, !!selected);
  const target = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
  const origin = page.getBounds();
  const matrix = mupdf.Matrix.translate(-origin[0], -origin[1]);
  let drawing = 0;
  let mask = 0;
  const forward = (name, resources, filter = false) => (...args) => {
    try {
      if (!filter || selected.has(drawing++) || mask) return target[name](...args);
    } finally {
      for (const i of resources) {
        if (name === 'fillShade') releaseShade(args[i]);
        else args[i]?.destroy();
      }
    }
  };
  let device;
  try {
    if (selected) pixmap.clear();
    else pixmap.clear(255);
    if (!selected) page.run(target, matrix);
    else {
      device = new mupdf.Device({
        fillPath: forward('fillPath', [0, 3], true),
        strokePath: forward('strokePath', [0, 1, 3], true),
        fillText: forward('fillText', [0, 2], true),
        strokeText: forward('strokeText', [0, 1, 3], true),
        ignoreText: forward('ignoreText', [0], true),
        fillShade: forward('fillShade', [0], true),
        fillImage: forward('fillImage', [0], true),
        fillImageMask: forward('fillImageMask', [0, 2], true),
        clipPath: forward('clipPath', [0]),
        clipStrokePath: forward('clipStrokePath', [0, 1]),
        clipText: forward('clipText', [0]),
        clipStrokeText: forward('clipStrokeText', [0, 1]),
        clipImageMask: forward('clipImageMask', [0]),
        popClip: forward('popClip', []),
        beginMask(...args) { mask++; forward('beginMask', [2])(...args); },
        endMask() { mask--; target.endMask(); },
        beginGroup: forward('beginGroup', [1]),
        endGroup: forward('endGroup', []),
        beginTile: forward('beginTile', []),
        endTile: forward('endTile', [])
      });
      page.run(device, matrix);
      device.close();
    }
    target.close();
    return { bounds: units(box.map(value => value / scale)), bytes: pixmap.asPNG().slice() };
  } finally {
    device?.destroy();
    target.destroy();
    pixmap.destroy();
  }
}
