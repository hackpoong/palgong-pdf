const RADIANS = Math.PI / 180;
const MAX_SCALE = 300 / 72;
const MAX_PIXELS = 100_000_000;
const OCR_MIN_ANGLE = 0.3;
const OCR_MAX_ANGLE = 10;

export function inspectScan(mupdf, page, box) {
  const images = [], angled = [];
  let visible = false, hidden = false, scale = 0;
  const hits = ([l, t, r, b]) => l < box[2] && t < box[3] && r > box[0] && b > box[1];
  const textHits = (text, m, stroke) => hits(text.getBounds(stroke, m));
  const imageDraw = (image, m, alpha) => {
    try {
      const bounds = mupdf.Rect.transform([0, 0, 1, 1], m);
      if (!alpha || !hits(bounds)) return;
      const x = Math.hypot(m[0], m[1]), y = Math.hypot(m[2], m[3]);
      if (x > 0 && y > 0) {
        images.push(bounds);
        const [a, b, c, d, x0, y0] = m;
        if ((Math.abs(a * b) + Math.abs(c * d)) / (x * y) > 1e-6) {
          angled.push([bounds, [[x0, y0], [x0 + a, y0 + b], [x0 + a + c, y0 + b + d], [x0 + c, y0 + d]]]);
        }
        scale = Math.max(scale, image.getWidth() / x, image.getHeight() / y);
      }
    } finally { image.destroy(); }
  };
  const device = new mupdf.Device({
    fillText(text, m, space, _color, alpha) {
      try { visible ||= alpha > 0 && textHits(text, m, null); }
      finally { text.destroy(); space.destroy(); }
    },
    strokeText(text, stroke, m, space, _color, alpha) {
      try { visible ||= alpha > 0 && textHits(text, m, stroke); }
      finally { text.destroy(); stroke.destroy(); space.destroy(); }
    },
    clipText(text, m) {
      try { visible ||= textHits(text, m, null); }
      finally { text.destroy(); }
    },
    clipStrokeText(text, stroke, m) {
      try { visible ||= textHits(text, m, stroke); }
      finally { text.destroy(); stroke.destroy(); }
    },
    ignoreText(text, m) {
      try { hidden ||= textHits(text, m, null); }
      finally { text.destroy(); }
    },
    fillImage: imageDraw,
    fillImageMask(image, m, space, _color, alpha) {
      try { imageDraw(image, m, alpha); }
      finally { space.destroy(); }
    }
  });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
    return { visible, hidden, images, angled, scale: Math.min(MAX_SCALE, scale) };
  } finally { device.destroy(); }
}

function cutPolygon(poly, axis, boundary, direction) {
  const result = [];
  for (let i = 0; i < poly.length; i++) {
    const prev = poly[(i + poly.length - 1) % poly.length], p = poly[i];
    const had = direction * (prev[axis] - boundary) >= 0, has = direction * (p[axis] - boundary) >= 0;
    if (had !== has) {
      const t = (boundary - prev[axis]) / (p[axis] - prev[axis]), other = 1 - axis;
      const point = [0, 0];
      point[axis] = boundary;
      point[other] = prev[other] + t * (p[other] - prev[other]);
      result.push(point);
    }
    if (has) result.push(p);
  }
  return result;
}

export function angledScanCoverage(scan, [left, top, right, bottom], fraction) {
  const threshold = (right - left) * (bottom - top) * fraction * (1 - 1e-9);
  const angled = new Map(scan.angled);
  const polygons = scan.images.map(bounds => {
    const [l, t, r, b] = bounds;
    const poly = angled.get(bounds) || [[l, t], [r, t], [r, b], [l, b]];
    return cutPolygon(cutPolygon(cutPolygon(cutPolygon(poly, 0, left, 1), 0, right, -1), 1, top, 1), 1, bottom, -1);
  }).filter(poly => poly.length > 2);
  const areas = polygons.map(poly => Math.abs(poly.reduce((sum, [x, y], i) => {
    const [a, b] = poly[(i + 1) % poly.length];
    return sum + x * b - y * a;
  }, 0)) / 2);
  if (areas.some(area => area >= threshold)) return true;
  if (areas.reduce((sum, area) => sum + area, 0) < threshold) return false;
  const xs = new Set(polygons.flatMap(poly => poly.map(([x]) => x)));
  const groups = polygons.map(poly => poly.flatMap(([x, y], i) => {
    const [a, b] = poly[(i + 1) % poly.length];
    if (a === x) return [];
    const slope = (b - y) / (a - x);
    return [{ min: Math.min(a, x), max: Math.max(a, x), slope, at: y - slope * x }];
  }));
  const edges = groups.flat();
  // 꼭짓점과 교차점 사이에서는 이미지 합집합의 단면 길이가 선형이다.
  for (let i = 0; i < edges.length; i++) {
    const a = edges[i];
    for (let j = i + 1; j < edges.length; j++) {
      const b = edges[j];
      if (a.slope === b.slope || a.max <= b.min || b.max <= a.min) continue;
      const x = (b.at - a.at) / (a.slope - b.slope);
      if (x > Math.max(a.min, b.min) && x < Math.min(a.max, b.max)) xs.add(x);
    }
  }
  const cuts = [...xs].sort((a, b) => a - b);
  let area = 0;
  for (let i = 1; i < cuts.length; i++) {
    const x = (cuts[i] + cuts[i - 1]) / 2;
    const spans = groups.flatMap(edges => {
      const ys = edges.filter(edge => x > edge.min && x < edge.max).map(edge => edge.slope * x + edge.at);
      return ys.length >= 2 ? [[Math.min(...ys), Math.max(...ys)]] : [];
    }).sort((a, b) => a[0] - b[0]);
    let end = top, length = 0;
    for (const [lo, hi] of spans) if (hi > end) {
      length += hi - Math.max(lo, end);
      end = hi;
    }
    area += (cuts[i] - cuts[i - 1]) * length;
    if (area >= threshold) return true;
  }
  return false;
}

// fit=false: 기울기만 돌릴 때 크기를 줄이지 않고, 돌아서 쪽 밖으로 나간 모서리는 잘라 낸다(빈 곳은 흰색)
// zoom: 쪽 크기는 그대로 두고 그림만 키운다(밖으로 나간 부분은 잘림)
export function scanRaster(mupdf, page, box, turn, angle, w, h, scale, fit = true, zoom = 1) {
  const { Matrix, Rect } = mupdf;
  const [l, t, r, b] = box;
  let matrix = Matrix.concat(Matrix.translate(-(l + r) / 2, -(t + b) / 2), Matrix.rotate(turn - angle));
  const bounds = Rect.transform(box, matrix);
  const fitScale = fit ? Math.min(w / (bounds[2] - bounds[0]), h / (bounds[3] - bounds[1])) : 1;
  matrix = Matrix.concat(matrix, Matrix.scale(scale * fitScale * zoom, scale * fitScale * zoom));
  matrix = Matrix.concat(matrix, Matrix.translate(w * scale / 2, h * scale / 2));
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  if (width * height > MAX_PIXELS) {
    throw Object.assign(new Error('이 쪽은 정리할 수 있는 이미지 크기를 넘었습니다.'), { code: 'RASTER_LIMIT' });
  }
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  let done = false;
  try {
    pixmap.clear(255);
    const device = new mupdf.DrawDevice(Matrix.identity, pixmap), path = new mupdf.Path();
    try {
      path.rect(l, t, r, b);
      device.clipPath(path, false, matrix);
      page.runPageContents(device, matrix);
      device.popClip();
      device.close();
      done = true;
      return pixmap;
    } finally { path.destroy(); device.destroy(); }
  } finally { if (!done) pixmap.destroy(); }
}

export function scanExtent(box, turn) {
  const w = box[2] - box[0], h = box[3] - box[1];
  return turn % 180 ? [h, w] : [w, h];
}

// o: 문서를 열 때 저절로 묻는 경우처럼 더 확실할 때만 돌리려면 기준을 높인다
export function scanOcrChoice(results, o = {}) {
  const { minLetters = 8, minWords = 2, margin = 0.2 } = o;
  const rank = results.map(({ rotation, result }) => {
    let letters = 0, words = 0, score = 0;
    if (result?.ok) for (const line of result.lines || []) {
      for (const word of line.words || []) {
        const token = (word.text || '').normalize('NFKC').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        const count = token.match(/[\p{L}\p{N}]/gu)?.length || 0;
        if (!count) continue;
        // 거꾸로 읽힌 단어에는 서로 다른 문자 체계와 단어 중간의 기호가 섞이는 일이 많다.
        const mixed = /\p{Script=Latin}/u.test(token) && /[\p{Script=Hangul}\p{Script=Han}]/u.test(token);
        const symbols = /[^\p{L}\p{N}\p{M}.'’·/,:–-]/u.test(token);
        letters += count;
        words++;
        score += count * (mixed || symbols ? 0.65 : 1);
      }
    }
    return { rotation, letters, words, score, angle: Number.isFinite(result?.angle) ? result.angle : null };
  }).sort((a, b) => b.score - a.score);
  const best = rank[0], second = rank[1];
  const clear = best?.letters >= minLetters && best.words >= minWords &&
    best.score >= (second?.score || 0) + Math.max(5, (second?.score || 0) * margin);
  const choice = clear ? best : rank.find(item => item.rotation === 0);
  return { rotation: choice?.rotation || 0, angle: choice?.letters >= 4 ? choice.angle : null };
}

const luma = (r, g, b) => (77 * r + 150 * g + 29 * b) >> 8;

function paperTone(pixels, stride = 3) {
  const histogram = new Uint32Array(256);
  let n = 0;
  const step = Math.max(stride, Math.ceil(pixels.length / (24000 * stride)) * stride);
  for (let i = 0; i < pixels.length; i += step) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 16) continue;
    histogram[luma(r, g, b)]++;
    n++;
  }
  for (let i = 255, total = 0; i >= 0; i--) {
    total += histogram[i];
    if (total > n * 0.38) return Math.max(160, i);
  }
  return 255;
}

// 수평 잉크 띠가 가장 또렷해지는 각도를 찾는다. 세로 문서 가장자리와 사진 잡음의 영향은 줄인다.
function lineAngle(pixmap) {
  const w = pixmap.getWidth(), h = pixmap.getHeight(), pixels = pixmap.getPixels();
  const cutoff = paperTone(pixels) - 43;
  const limit = OCR_MAX_ANGLE + 2, offset = Math.ceil(w * Math.tan(limit * RADIANS) / 2) + 1;
  const bands = new Float32Array(h + offset * 2 + 2);
  const points = [];
  const mx = Math.floor(w * 0.07), my = Math.floor(h * 0.05);
  for (let y = my; y < h - my; y++) {
    for (let x = mx; x < w - mx; x += 2) {
      const i = (y * w + x) * 3, v = luma(pixels[i], pixels[i + 1], pixels[i + 2]);
      if (v < cutoff) points.push(x - w / 2, y);
    }
  }
  if (points.length < 60 || points.length > w * h * 0.32) return 0;
  const measure = angle => {
    const slope = Math.tan(angle * RADIANS);
    bands.fill(0);
    for (let i = 0; i < points.length; i += 2) {
      const row = points[i + 1] + offset - slope * points[i];
      const floor = Math.floor(row), mix = row - floor;
      bands[floor] += 1 - mix;
      bands[floor + 1] += mix;
    }
    let energy = 0;
    for (let i = 2; i < bands.length; i++) energy += (bands[i] - bands[i - 2]) ** 2;
    return energy;
  };
  const straight = measure(0);
  let best = straight, angle = 0;
  for (let d = -limit; d <= limit; d += 0.5) {
    const score = measure(d);
    if (score > best) { best = score; angle = d; }
  }
  const peak = angle;
  for (let d = -4; d <= 4; d++) {
    const candidate = peak + d / 10;
    if (Math.abs(candidate) > limit) continue;
    const score = measure(candidate);
    if (score > best) { best = score; angle = candidate; }
  }
  const magnitude = Math.abs(angle);
  return best > straight * 1.08 && magnitude >= OCR_MIN_ANGLE && magnitude <= OCR_MAX_ANGLE ? angle : 0;
}

export function scanIsBlank(pixmap) {
  const pixels = pixmap.getPixels(), w = pixmap.getWidth(), h = pixmap.getHeight();
  const paper = paperTone(pixels);
  if (paper < 185) return false;
  const tile = 12;
  let ink = 0;
  for (let ty = 0; ty < h; ty += tile) {
    for (let tx = 0; tx < w; tx += tile) {
      let marks = 0;
      for (let y = ty; y < Math.min(ty + tile, h); y++) {
        for (let x = tx; x < Math.min(tx + tile, w); x++) {
          const i = (y * w + x) * 3, r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
          if (luma(r, g, b) < paper - 38 || Math.max(r, g, b) - Math.min(r, g, b) > 24) marks++;
        }
      }
      ink += marks;
      if (marks >= 10 || ink > w * h * 0.0014) return false;
    }
  }
  return true;
}

const TONE = { weak: [8, 1.13], normal: [17, 1.36], strong: [27, 1.68] };

// 스캔 문서 정리의 색·밝기: 배경 하얗게(0~100), 밝기·대비(-50~50), 색(keep·gray·bw).
// 회색·흑백이면 세 채널을 같은 값으로 맞춘다(저장할 때 회색 그림으로 바꿈).
export function toneScan(pixmap, { white = 0, bright = 0, contrast = 0, color = 'keep' } = {}) {
  if (!white && !bright && !contrast && color === 'keep') return;
  const pixels = pixmap.getPixels();
  const paper = white ? paperTone(pixels) : 255;
  const wp = Math.max(96, 255 - (255 - paper + 12) * white / 100);
  const k = 2 ** (contrast / 50), add = bright * 1.6;
  const lut = Uint8Array.from({ length: 256 }, (_, v) => {
    let x = Math.min(255, v * 255 / wp);
    x = (x - 128) * k + 128 + add;
    return Math.max(0, Math.min(255, Math.round(x)));
  });
  let cut = 0;
  if (color === 'bw') {
    // 오츠 방법으로 글자와 바탕을 가르는 밝기를 찾는다
    const hist = new Float64Array(256);
    for (let i = 0; i < pixels.length; i += 3) hist[lut[luma(pixels[i], pixels[i + 1], pixels[i + 2])]]++;
    const total = pixels.length / 3;
    let sum = 0, sumB = 0, wB = 0, best = -1;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    for (let i = 0; i < 256; i++) {
      wB += hist[i];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += i * hist[i];
      const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
      if (between > best) { best = between; cut = i; }
    }
  }
  for (let i = 0; i < pixels.length; i += 3) {
    if (color === 'keep') {
      pixels[i] = lut[pixels[i]]; pixels[i + 1] = lut[pixels[i + 1]]; pixels[i + 2] = lut[pixels[i + 2]];
    } else {
      let v = lut[luma(pixels[i], pixels[i + 1], pixels[i + 2])];
      if (color === 'bw') v = v > cut ? 255 : 0;
      pixels[i] = pixels[i + 1] = pixels[i + 2] = v;
    }
  }
}

export function sharpenScan(pixmap, strength) {
  const pixels = pixmap.getPixels(), w = pixmap.getWidth(), h = pixmap.getHeight();
  const [lift, contrast] = TONE[strength] || TONE.normal;
  const paper = paperTone(pixels);
  const white = paper - lift, black = lift * 2.5;
  const curve = Uint8Array.from({ length: 256 }, (_, i) =>
    Math.round(255 * Math.max(0, Math.min(1, (i - black) / (white - black))) ** contrast));
  const tile = 48;
  for (let ty = 0; ty < h; ty += tile) {
    for (let tx = 0; tx < w; tx += tile) {
      const right = Math.min(tx + tile, w), bottom = Math.min(ty + tile, h);
      let colors = 0, samples = 0;
      for (let y = ty; y < bottom; y += 4) for (let x = tx; x < right; x += 4) {
        const i = (y * w + x) * 3, r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        if (Math.max(r, g, b) - Math.min(r, g, b) >= 16) colors++;
        samples++;
      }
      const protection = Math.min(1, 4 * colors / samples);
      for (let y = ty; y < bottom; y++) for (let x = tx; x < right; x++) {
        const i = (y * w + x) * 3, r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        if (chroma >= 16) continue;
        const v = luma(r, g, b);
        const shaded = Math.max(0, Math.min(1, (paper - v - 14) / 30));
        const d = Math.round((curve[v] - v) * (1 - protection * shaded) * (1 - chroma / 16));
        pixels[i] = Math.max(0, Math.min(255, r + d));
        pixels[i + 1] = Math.max(0, Math.min(255, g + d));
        pixels[i + 2] = Math.max(0, Math.min(255, b + d));
      }
    }
  }
}

export function scanDeskew(mupdf, page, box, turn, scale, angle) {
  if (Number.isFinite(angle) && Math.abs(angle) >= OCR_MIN_ANGLE) return Math.abs(angle) <= OCR_MAX_ANGLE ? angle : 0;
  const [w, h] = scanExtent(box, turn);
  const pixmap = scanRaster(mupdf, page, box, turn, 0, w, h, Math.min(768 / Math.max(w, h), scale));
  try { return lineAngle(pixmap); }
  finally { pixmap.destroy(); }
}

export function scanJpeg(pixmap, budget) {
  let jpeg;
  for (const quality of [86, 74, 61, 48, 35, 23, 12]) {
    jpeg = pixmap.asJPEG(quality);
    if (jpeg.length <= budget) break;
  }
  return jpeg;
}
