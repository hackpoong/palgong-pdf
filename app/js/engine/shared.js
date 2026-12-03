// 렌더러와 엔진 워커가 함께 쓰는 좌표·배치 계산.
// 페이지 좌표(page space): MuPDF의 페이지 좌표(왼쪽 위 원점, y 아래 방향, 원본 회전·자르기 반영 후).
// 표시 좌표(display space): 사용자가 추가한 회전·자르기까지 반영한 최종 페이지 좌표(pt).

export function pageBox(p) {
  return p.crop || [0, 0, p.w, p.h];
}

export function dispSize(p) {
  const b = pageBox(p);
  const w = b[2] - b[0], h = b[3] - b[1];
  return (p.rot === 90 || p.rot === 270) ? [h, w] : [w, h];
}

export function toDisp(p, x, y) {
  const b = pageBox(p);
  const u = x - b[0], v = y - b[1], bw = b[2] - b[0], bh = b[3] - b[1];
  switch (p.rot || 0) {
    case 90: return [bh - v, u];
    case 180: return [bw - u, bh - v];
    case 270: return [v, bw - u];
    default: return [u, v];
  }
}

export function fromDisp(p, X, Y) {
  const b = pageBox(p);
  const bw = b[2] - b[0], bh = b[3] - b[1];
  let u, v;
  switch (p.rot || 0) {
    case 90: u = Y; v = bh - X; break;
    case 180: u = bw - X; v = bh - Y; break;
    case 270: u = bw - Y; v = X; break;
    default: u = X; v = Y;
  }
  return [u + b[0], v + b[1]];
}

export function rectToDisp(p, r) {
  const a = toDisp(p, r[0], r[1]), c = toDisp(p, r[2], r[3]);
  return [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])];
}

export function rectFromDisp(p, r) {
  const a = fromDisp(p, r[0], r[1]), c = fromDisp(p, r[2], r[3]);
  return [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])];
}

// 도장 rect는 그림의 왼쪽 위와 오른쪽 아래를 순서대로 보관한다.
// 두 끝점의 방향으로 90° 단위의 그림 방향도 복원한다.
export function stampPoint([x0, y0, x1, y1], angle, [x, y]) {
  if (!angle) return [x, y];
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const rad = angle * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
  return [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
}

export function stampFrame(rect, angle) {
  const [x0, y0, x1, y1] = rect;
  const turned = (x1 > x0) !== (y1 > y0);
  const points = [[x0, y0], turned ? [x0, y1] : [x1, y0], turned ? [x1, y0] : [x0, y1]];
  return angle ? points.map(pt => stampPoint(rect, angle, pt)) : points;
}

export function pageKey(p) {
  return p.src + ':' + p.idx + ':' + (p.rot || 0) + ':' + (p.crop ? p.crop.map(v => Math.round(v * 10)).join('_') : '');
}

// 워터마크 중심 좌표 목록(표시 좌표). wm: {w,h(pt), angle, layout:'center'|'tile'}
export function wmPositions(W, H, wm) {
  if (wm.layout !== 'tile') return [[W / 2, H / 2]];
  const stepX = wm.w + Math.max(36, wm.h * 1.6);
  const stepY = wm.h + Math.max(54, wm.h * 2.4);
  const rad = -(wm.angle || 0) * Math.PI / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const R = Math.hypot(W, H) / 2 + Math.max(wm.w, wm.h) / 2;
  const nx = Math.ceil(R / stepX), ny = Math.ceil(R / stepY);
  const out = [];
  for (let j = -ny; j <= ny; j++) {
    for (let i = -nx; i <= nx; i++) {
      const lx = i * stepX + ((j & 1) ? stepX / 2 : 0), ly = j * stepY;
      const x = W / 2 + lx * cos - ly * sin, y = H / 2 + lx * sin + ly * cos;
      const m = Math.max(wm.w, wm.h) / 2;
      if (x < -m || x > W + m || y < -m || y > H + m) continue;
      out.push([x, y]);
    }
  }
  return out.length > 400 ? out.slice(0, 400) : out;
}

export const PNUM_FORMATS = [
  { id: 'n', label: '1' },
  { id: 'n/N', label: '1 / N' },
  { id: '-n-', label: '- 1 -' },
  { id: 'k', label: '1쪽' },
  { id: 'k/N', label: '1 / N쪽' },
  { id: 'kN', label: '전체 N쪽 중 1쪽' },
  { id: 'p', label: 'Page 1' },
  { id: 'pN', label: 'Page 1 of N' }
];

export function pnumText(spec, n, total) {
  switch (spec.fmt) {
    case 'n/N': return n + ' / ' + total;
    case '-n-': return '- ' + n + ' -';
    case 'k': return n + '쪽';
    case 'k/N': return n + ' / ' + total + '쪽';
    case 'kN': return '전체 ' + total + '쪽 중 ' + n + '쪽';
    case 'p': return 'Page ' + n;
    case 'pN': return 'Page ' + n + ' of ' + total;
    default: return String(n);
  }
}

// 페이지 번호 기준점. align: 0 왼쪽, 0.5 가운데, 1 오른쪽. y는 글자 기준선.
export function pnumAnchor(W, H, spec) {
  const m = spec.margin, s = spec.size;
  const top = spec.pos[0] === 't';
  const col = spec.pos[1];
  const align = col === 'l' ? 0 : col === 'r' ? 1 : 0.5;
  const x = col === 'l' ? m : col === 'r' ? W - m : W / 2;
  const y = top ? m + s * 0.75 : H - m - s * 0.05;
  return { x, y, align };
}

// 번호가 매겨지는 페이지인지와 번호 값. index: 0부터.
export function pnumFor(spec, index, count) {
  const from = Math.max(1, spec.from || 1) - 1;
  if (index < from) return null;
  const start = spec.start == null ? 1 : spec.start;
  return { n: start + (index - from), total: start + (count - from) - 1 };
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!m) return [0, 0, 0];
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
}

// ───────── 주석(마크) 공통 ─────────
// 텍스트 상자: 기준점 (x,y)는 글상자의 왼쪽 위(글자 기준), dir은 페이지 좌표에서 글줄 방향(시계 방향 각도, 0/90/180/270).
export const TEXT_LH = 1.35;      // 줄 높이(글자 크기 배수)
export const TEXT_ASC = 0.98;     // 줄 위에서 기준선까지(글자 크기 배수, 줄 높이 1.35 기준)
export const TEXT_PAD = 2;        // 글상자 안쪽 여백(pt)
export const NOTE_SIZE = 18;      // 스티커 노트 아이콘 크기(pt)

export function defaultNotePopup(mk) {
  if (mk.type === 'note') return [mk.x + NOTE_SIZE + 6, mk.y];
  const last = mk.rects?.at(-1) || markBounds(mk);
  return [last[2] + 24, last[1]];
}

export function notePopupMoved(mk) {
  if (!mk.pop) return false;
  return defaultNotePopup(mk).some((value, i) => Math.abs(value - mk.pop[i]) > 0.001);
}

export function dirVec(dir) {
  switch (((dir || 0) % 360 + 360) % 360) {
    case 90: return [0, 1, -1, 0];
    case 180: return [-1, 0, 0, -1];
    case 270: return [0, -1, 1, 0];
    default: return [1, 0, 0, 1];
  }
}

export function textBoxSize(mk) {
  const n = Math.max(1, (mk.lines || String(mk.text || '').split('\n')).length);
  return [mk.w, n * mk.size * TEXT_LH + TEXT_PAD * 2];
}

// 텍스트 상자의 네 모서리를 감싸는 사각형(페이지 좌표)
export function textBoxRect(mk) {
  const [w, h] = textBoxSize(mk);
  const [ux, uy, vx, vy] = dirVec(mk.dir);
  const xs = [mk.x, mk.x + ux * w, mk.x + vx * h, mk.x + ux * w + vx * h];
  const ys = [mk.y, mk.y + uy * w, mk.y + vy * h, mk.y + uy * w + vy * h];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function shapeRect(mk) {
  return [Math.min(mk.a[0], mk.b[0]), Math.min(mk.a[1], mk.b[1]), Math.max(mk.a[0], mk.b[0]), Math.max(mk.a[1], mk.b[1])];
}

// 마크가 차지하는 영역(페이지 좌표). 지우개·선택 판정과 썸네일 표시에 쓴다.
export function markBounds(mk) {
  if (mk.rects) {
    let b = null;
    for (const r of mk.rects) b = b ? [Math.min(b[0], r[0]), Math.min(b[1], r[1]), Math.max(b[2], r[2]), Math.max(b[3], r[3])] : r.slice();
    return b || [0, 0, 0, 0];
  }
  if (mk.type === 'ink') {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of mk.strokes) for (let i = 0; i < s.length; i += 2) {
      if (s[i] < x0) x0 = s[i]; if (s[i] > x1) x1 = s[i];
      if (s[i + 1] < y0) y0 = s[i + 1]; if (s[i + 1] > y1) y1 = s[i + 1];
    }
    const m = (mk.width || 1) / 2;
    return [x0 - m, y0 - m, x1 + m, y1 + m];
  }
  if (mk.type === 'shape') return shapeRect(mk);
  if (mk.type === 'stamp') {
    const [x0, y0, x1, y1] = mk.rect;
    if (mk.angle) {
      const points = [[x0, y0], [x0, y1], [x1, y0], [x1, y1]].map(pt => stampPoint(mk.rect, mk.angle, pt));
      const xs = points.map(pt => pt[0]), ys = points.map(pt => pt[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  }
  if (mk.type === 'text') return textBoxRect(mk);
  if (mk.type === 'textedit') return mk.rect;
  if (mk.type === 'note') return [mk.x, mk.y, mk.x + NOTE_SIZE, mk.y + NOTE_SIZE];
  return [0, 0, 0, 0];
}

// 주석의 위치만 페이지 좌표에서 옮긴다.
export function translateMark(mk, dx, dy) {
  const shift = pts => pts.map((v, i) => v + (i % 2 ? dy : dx));
  const out = Object.assign({}, mk);
  if (mk.rects) out.rects = mk.rects.map(shift);
  if (mk.type === 'stamp') out.rect = shift(mk.rect);
  if (mk.strokes) out.strokes = mk.strokes.map(shift);
  if (mk.a) out.a = shift(mk.a);
  if (mk.b) out.b = shift(mk.b);
  if (mk.x != null) out.x = mk.x + dx;
  if (mk.y != null) out.y = mk.y + dy;
  if (mk.pop) out.pop = shift(mk.pop);
  return out;
}

export function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

export const strokeMidpoint = (ax, ay, bx, by) => [(ax + bx) / 2, (ay + by) / 2];

// 지우개가 닿은 점을 빼고, 남은 점을 이어진 조각으로 나눈다.
export function eraseStrokes(strokes, cx, cy, r) {
  if (!(r > 0)) return { strokes, changed: false };
  let changed = false;
  const out = [];
  const step = r / 2, r2 = r * r;
  for (const s of strokes) {
    if (!s.length) { out.push(s); continue; }
    let hit = false, part = [];
    const parts = [];
    const add = (x, y) => {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        hit = true;
        if (part.length > 2) parts.push(part);
        part = [];
      } else {
        part.push(x, y);
      }
    };
    add(s[0], s[1]);
    for (let i = 2; i + 1 < s.length; i += 2) {
      const ax = s[i - 2], ay = s[i - 1], bx = s[i], by = s[i + 1];
      const n = Math.ceil(Math.hypot(bx - ax, by - ay) / step);
      for (let j = 1; j < n; j++) add(ax + (bx - ax) * j / n, ay + (by - ay) * j / n);
      add(bx, by);
    }
    if (hit) {
      changed = true;
      if (part.length > 2) parts.push(part);
      for (const p of parts) out.push(p);
    } else {
      out.push(s);
    }
  }
  return { strokes: changed ? out : strokes, changed };
}

// 점 (x,y)가 마크에 닿는지(반경 r, 페이지 좌표)
export function markHit(mk, x, y, r = 0) {
  if (mk.rects) return mk.rects.some(q => x >= q[0] - r && x <= q[2] + r && y >= q[1] - r && y <= q[3] + r);
  if (mk.type === 'ink') {
    const lim = r + (mk.width || 1) / 2;
    for (const s of mk.strokes) {
      if (s.length === 2 && Math.hypot(x - s[0], y - s[1]) <= lim) return true;
      for (let i = 0; i + 3 < s.length; i += 2) if (distToSeg(x, y, s[i], s[i + 1], s[i + 2], s[i + 3]) <= lim) return true;
    }
    return false;
  }
  if (mk.type === 'shape') {
    const lim = r + Math.max(3, (mk.width || 1) / 2 + 2);
    const [x0, y0, x1, y1] = shapeRect(mk);
    if (mk.shape === 'line' || mk.shape === 'arrow') return distToSeg(x, y, mk.a[0], mk.a[1], mk.b[0], mk.b[1]) <= lim;
    if (x < x0 - lim || x > x1 + lim || y < y0 - lim || y > y1 + lim) return false;
    if (mk.shape === 'oval') {
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = Math.max(1, (x1 - x0) / 2), ry = Math.max(1, (y1 - y0) / 2);
      const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
      return Math.abs(d - 1) * Math.min(rx, ry) <= lim;
    }
    return x <= x0 + lim || x >= x1 - lim || y <= y0 + lim || y >= y1 - lim;
  }
  const b = mk.type === 'stamp' ? markBounds({ type: 'stamp', rect: mk.rect }) : markBounds(mk);
  if (mk.type === 'stamp' && mk.angle) [x, y] = stampPoint(mk.rect, -mk.angle, [x, y]);
  return x >= b[0] - r && x <= b[2] + r && y >= b[1] - r && y <= b[3] + r;
}

// 점 목록 단순화(Ramer–Douglas–Peucker). pts: [x,y,x,y,…]
export function simplify(pts, eps) {
  const n = pts.length / 2;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = -1, wd = eps;
    for (let i = a + 1; i < b; i++) {
      const d = distToSeg(pts[i * 2], pts[i * 2 + 1], pts[a * 2], pts[a * 2 + 1], pts[b * 2], pts[b * 2 + 1]);
      if (d > wd) { wd = d; worst = i; }
    }
    if (worst > 0) { keep[worst] = 1; stack.push([a, worst], [worst, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(Math.round(pts[i * 2] * 100) / 100, Math.round(pts[i * 2 + 1] * 100) / 100);
  return out;
}

export function rgbToHex(c) {
  const f = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return '#' + f(c[0]) + f(c[1]) + f(c[2]);
}

export function rectsIntersect(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
