// 조명이 고르지 않은 종이에서 잉크를 분리한다. 픽셀 연산은 편집 화면 밖에서 실행한다.
const GRID = 32;
const BRIGHT_QUANTILE = 0.75; // 밝은 절반의 중앙값
const PAPER_REFERENCE_QUANTILE = 0.85;
const PAPER_CHROMA_LIMIT = 18;
const NOISE_QUANTILE = 0.85;
const INK_QUANTILE = 0.96;
const CORE_STRENGTH = 0.32;
const MIN_AREA = 0.0002;
const ISOLATED_AREA = 0.005;
const NEARBY_DISTANCE = 0.04;
const MIN_MEAN = 0.35;
const ALPHA_GAMMA = 0.45;
const SATURATION = 1.08;
const HOLE_ALPHA = 64;
const HOLE_RIM_ALPHA = 128;
const HOLE_MAX_SIDE = 3;
const HOLE_MAX_AREA = 6;
const HOLE_RELATIVE_SIDE = 0.012;
const clamp = (value, lower, upper) => Math.max(lower, Math.min(upper, value));

const linear = Float32Array.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});
const labCurve = v => v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116;

function lab(r, g, b, out) {
  r = linear[Math.round(r)]; g = linear[Math.round(g)]; b = linear[Math.round(b)];
  const x = labCurve((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = labCurve(0.2126729 * r + 0.7151522 * g + 0.0721750 * b);
  const z = labCurve((0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883);
  out[0] = 116 * y - 16;
  out[1] = 500 * (x - y);
  out[2] = 200 * (y - z);
}

function paperGrid(data, width, height) {
  const longest = Math.max(width, height, GRID);
  const cols = Math.max(1, Math.round(width * GRID / longest));
  const rows = Math.max(1, Math.round(height * GRID / longest));
  const paper = [];
  const level = (r, g, b) => 54 * r + 183 * g + 19 * b;
  const pixelLevel = p => level(data[p], data[p + 1], data[p + 2]);
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const x0 = Math.floor(col * width / cols), x1 = Math.floor((col + 1) * width / cols);
    const y0 = Math.floor(row * height / rows), y1 = Math.floor((row + 1) * height / rows);
    const samples = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const p = 4 * (y * width + x);
      if (data[p + 3] >= 128) samples.push(p);
    }
    samples.sort((a, b) => pixelLevel(a) - pixelLevel(b));
    const mid = Math.floor((samples.length - 1) * BRIGHT_QUANTILE);
    paper.push(mid >= 0 ? data.slice(samples[mid], samples[mid] + 3) : null);
  }
  const bright = paper.filter(Boolean).sort((a, b) => level(...a) - level(...b));
  const reference = bright[Math.floor((bright.length - 1) * PAPER_REFERENCE_QUANTILE)] || [255, 255, 255];
  const matchesPaper = rgb => Math.max(Math.abs((rgb[0] - rgb[1]) - (reference[0] - reference[1])),
    Math.abs((rgb[2] - rgb[1]) - (reference[2] - reference[1]))) <= PAPER_CHROMA_LIMIT;
  // 칸을 채운 진한 잉크가 배경으로 잡히면 인접한 종이값으로 보간한다.
  const samples = paper.map(rgb => rgb && matchesPaper(rgb) ? rgb : null);
  const smooth = paper.map((_, i) => {
    const col = i % cols, row = (i - col) / cols;
    const parts = [0, 0, 0];
    let sum = 0;
    for (let y = Math.max(row - 1, 0); y <= Math.min(row + 1, rows - 1); y++) {
      for (let x = Math.max(col - 1, 0); x <= Math.min(col + 1, cols - 1); x++) {
        const rgb = samples[y * cols + x];
        if (!rgb) continue;
        const weight = (2 - Math.abs(x - col)) * (2 - Math.abs(y - row));
        sum += weight;
        for (let ch = 0; ch < 3; ch++) parts[ch] += rgb[ch] * weight;
      }
    }
    return sum ? parts.map(v => v / sum) : reference;
  });
  const position = (count, length) => Array.from({ length }, (_, i) => {
    const v = clamp((i + 0.5) * count / length - 0.5, 0, count - 1);
    return [Math.floor(v), Math.min(count - 1, Math.ceil(v)), v % 1];
  });
  const xs = position(cols, width), ys = position(rows, height);
  return (x, y, out) => {
    const [a, b, u] = xs[x], [c, d, v] = ys[y];
    const top = c * cols, bottom = d * cols;
    for (let ch = 0; ch < 3; ch++) {
      const t = smooth[top + a][ch] * (1 - u) + smooth[top + b][ch] * u;
      const q = smooth[bottom + a][ch] * (1 - u) + smooth[bottom + b][ch] * u;
      out[ch] = t * (1 - v) + q * v;
    }
  };
}

function quantile(histogram, count, q) {
  if (!count) return 0;
  const limit = count * q;
  let total = 0;
  for (let i = 0; i < histogram.length; i++) {
    total += histogram[i];
    if (total >= limit) return i / 4;
  }
  return (histogram.length - 1) / 4;
}

function measureInk(data, width, height, paper) {
  const delta = new Float32Array(width * height);
  const border = new Uint32Array(1024), whole = new Uint32Array(1024);
  const edge = Math.max(1, Math.ceil(Math.min(width, height) * 0.05));
  const rgb = [0, 0, 0], bg = [0, 0, 0], ink = [0, 0, 0];
  let borderCount = 0, count = 0;
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
    const p = i * 4;
    if (!data[p + 3]) continue;
    paper(x, y, rgb);
    lab(...rgb, bg);
    lab(data[p], data[p + 1], data[p + 2], ink);
    const darkensPaper = ink[0] < bg[0] - 0.25 && Math.max(rgb[0] - data[p], rgb[1] - data[p + 1], rgb[2] - data[p + 2]) >= 3;
    const distance = darkensPaper ? Math.sqrt((ink[0] - bg[0]) ** 2 + (ink[1] - bg[1]) ** 2 + (ink[2] - bg[2]) ** 2) : 0;
    const bin = Math.min(whole.length - 1, Math.round(distance * 4));
    delta[i] = distance;
    whole[bin]++;
    count++;
    if (x < edge || y < edge || x >= width - edge || y >= height - edge) { border[bin]++; borderCount++; }
  }
  const inkLevel = quantile(whole, count, INK_QUANTILE);
  const noise = Math.min(inkLevel * 0.6, quantile(border, borderCount, NOISE_QUANTILE));
  const range = Math.max(1, inkLevel - noise);
  for (let i = 0; i < delta.length; i++) delta[i] = Math.max(0, (delta[i] - noise) / range);
  return delta;
}

function nearGroups(labels, width, height, core, limit) {
  const distance = new Uint16Array(labels.length);
  // 두 방향으로 훑어 주 덩어리의 실제 픽셀까지 거리를 근사한다.
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
    if (core[labels[i]]) continue;
    let d = limit + 1;
    if (x) d = Math.min(d, distance[i - 1] + 3);
    if (y) {
      d = Math.min(d, distance[i - width] + 3);
      if (x) d = Math.min(d, distance[i - width - 1] + 4);
      if (x < width - 1) d = Math.min(d, distance[i - width + 1] + 4);
    }
    distance[i] = d;
  }
  const nearby = new Uint8Array(core.length);
  for (let y = height - 1, i = labels.length - 1; y >= 0; y--) for (let x = width - 1; x >= 0; x--, i--) {
    let d = distance[i];
    if (x < width - 1) d = Math.min(d, distance[i + 1] + 3);
    if (y < height - 1) {
      d = Math.min(d, distance[i + width] + 3);
      if (x) d = Math.min(d, distance[i + width - 1] + 4);
      if (x < width - 1) d = Math.min(d, distance[i + width + 1] + 4);
    }
    distance[i] = d;
    if (d <= limit) nearby[labels[i]] = 1;
  }
  return nearby;
}

function inkRegions(strength, width, height) {
  const labels = new Int32Array(strength.length);
  const queue = new Int32Array(strength.length);
  const components = [null];
  const area = Math.ceil(MIN_AREA * strength.length);
  const isolatedArea = Math.ceil(ISOLATED_AREA * strength.length);
  const gap = Math.max(10, Math.round(NEARBY_DISTANCE * Math.min(width, height)));
  let main = 0, mainMass = 0;
  for (let i = 0; i < strength.length; i++) {
    if (strength[i] < CORE_STRENGTH || labels[i]) continue;
    const label = components.length;
    let tail = 1, sum = 0, x0 = width, y0 = height, x1 = 0, y1 = 0;
    labels[i] = label;
    queue[0] = i;
    for (let head = 0; head < tail; head++) {
      const k = queue[head], x = k % width, y = (k - x) / width;
      sum += strength[k];
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
          const p = row * width + col;
          if (!labels[p] && strength[p] >= CORE_STRENGTH) {
            labels[p] = label;
            queue[tail++] = p;
          }
        }
      }
    }
    const mean = sum / tail;
    components.push({ size: tail, mean, x0, y0, x1, y1 });
    if (tail >= area && sum > mainMass) { main = mean; mainMass = sum; }
  }
  const core = components.map(c => c && c.size >= isolatedArea && c.mean >= main * MIN_MEAN);
  const groups = components.filter((c, i) => core[i]);
  const nearby = groups.length && nearGroups(labels, width, height, core, gap * 3);
  const enclosed = (a, b) => a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 && a.y1 <= b.y1;
  // 글자 획 주변의 작은 조각은 남기고, 떨어져 있는 인주 부스러기는 더 엄격하게 거른다.
  const keep = components.map((c, i) => c && c.size >= area && c.mean >= main * MIN_MEAN &&
    (!groups.length || nearby[i] || groups.some(g => enclosed(c, g))));
  return (i, x, y) => {
    if (labels[i]) return keep[labels[i]];
    // 살아남은 획에 바로 닿는 반투명 가장자리만 살린다.
    for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
      for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
        if (keep[labels[row * width + col]]) return true;
      }
    }
    return false;
  };
}

function fillInkHoles(data, width, height) {
  const length = width * height;
  const side = Math.min(HOLE_MAX_SIDE, Math.max(1, Math.floor(HOLE_RELATIVE_SIDE * Math.min(width, height))));
  const area = Math.min(HOLE_MAX_AREA, side * side);
  const seen = new Uint8Array(length);
  const queue = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    if (seen[i] || data[4 * i + 3] >= HOLE_ALPHA) continue;
    let tail = 1, x0 = width, y0 = height, x1 = 0, y1 = 0, edge = false;
    seen[i] = 1;
    queue[0] = i;
    for (let head = 0; head < tail; head++) {
      const k = queue[head], x = k % width, y = (k - x) / width;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      if (!x || !y || x === width - 1 || y === height - 1) edge = true;
      // 대각선으로라도 바깥과 닿으면 둘러싸인 구멍이 아니다.
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
          const n = row * width + col;
          if (seen[n] || data[4 * n + 3] >= HOLE_ALPHA) continue;
          seen[n] = 1;
          queue[tail++] = n;
        }
      }
    }
    if (edge || tail > area || x1 - x0 >= side || y1 - y0 >= side) continue;
    const sum = [0, 0, 0, 0];
    let count = 0;
    for (let j = 0; j < tail; j++) {
      const k = queue[j], x = k % width, y = (k - x) / width;
      for (let row = y - 1; row <= y + 1; row++) for (let col = x - 1; col <= x + 1; col++) {
        const p = 4 * (row * width + col);
        if (data[p + 3] < HOLE_ALPHA) continue;
        for (let ch = 0; ch < 4; ch++) sum[ch] += data[p + ch];
        count++;
      }
    }
    if (!count || sum[3] / count < HOLE_RIM_ALPHA) continue;
    for (let j = 0; j < tail; j++) {
      const p = 4 * queue[j];
      for (let ch = 0; ch < 4; ch++) data[p + ch] = sum[ch] / count;
    }
  }
}

function removePaper({ data, width, height }) {
  const paper = paperGrid(data, width, height);
  const strength = measureInk(data, width, height, paper);
  const keep = inkRegions(strength, width, height);
  const bg = [0, 0, 0], ink = [0, 0, 0];
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
    const p = i * 4;
    if (!strength[i] || !data[p + 3] || !keep(i, x, y)) { data[p + 3] = 0; continue; }
    paper(x, y, bg);
    // 원래 합성색에서 종이 몫을 빼고, 잉크 색이 표현 가능한 알파로 역산한다.
    let minAlpha = 0;
    for (let ch = 0; ch < 3; ch++) {
      const diff = data[p + ch] - bg[ch];
      const bound = diff < 0 ? bg[ch] : 255 - bg[ch];
      if (bound) minAlpha = Math.max(minAlpha, Math.abs(diff) / bound);
    }
    const alpha = clamp(minAlpha * 1.3, 0.01, 1);
    for (let ch = 0; ch < 3; ch++) ink[ch] = bg[ch] + (data[p + ch] - bg[ch]) / alpha;
    const gray = 0.2126 * ink[0] + 0.7152 * ink[1] + 0.0722 * ink[2];
    for (let ch = 0; ch < 3; ch++) data[p + ch] = gray + (ink[ch] - gray) * SATURATION;
    data[p + 3] *= Math.min(1, strength[i]) ** ALPHA_GAMMA;
  }
  fillInkHoles(data, width, height);
  return data;
}

self.onmessage = ({ data }) => {
  const result = removePaper(data);
  self.postMessage(result, [result.buffer]);
};
