// 직원명패 배치 계산(순수 함수, DOM 없음). 모든 길이 단위는 mm(왼쪽 위 원점).

export const BASE_W = 179;
export const BASE_H = 54;
export const A4_W = 210;
export const A4_H = 297;
export const TOP_MARGIN = 12.7;
export const BOTTOM_MIN = 8;
export const PERSON_GAP = 10;

export const SIZE_MIN_W = 100;
export const SIZE_MAX_W = 200;
export const SIZE_MIN_H = 30;
export const SIZE_MAX_H = 100;

const REF_W = 673;
const REF_H = 208;
const PHOTO_REF = { x0: 1, y0: 0, x1: 156.4, y1: 207.2 };
const PX_UNIT = BASE_H / REF_H;
const PT_TO_MM = 25.4 / 72;
const FOLD_SAFE_RIGHT = A4_W - 4;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function normalizeSize(size) {
  const w = Number(size?.w);
  const h = Number(size?.h);
  return {
    w: Number.isFinite(w) ? clamp(w, SIZE_MIN_W, SIZE_MAX_W) : BASE_W,
    h: Number.isFinite(h) ? clamp(h, SIZE_MIN_H, SIZE_MAX_H) : BASE_H
  };
}

// 업무 글자 점수: 한글(가–힣) 1, 그 밖 0.5, 최대 18
export function jobScore(text) {
  let total = 0;
  for (const ch of String(text ?? '')) {
    total += ch >= '가' && ch <= '힣' ? 1 : 0.5;
  }
  return total;
}

export function clampJobText(text, max = 18) {
  let total = 0;
  let out = '';
  for (const ch of String(text ?? '')) {
    const w = ch >= '가' && ch <= '힣' ? 1 : 0.5;
    if (total + w > max) break;
    total += w;
    out += ch;
  }
  return out;
}

export function platesPerPage(size = { w: BASE_W, h: BASE_H }) {
  const h = normalizeSize(size).h;
  return Math.max(1, Math.floor((A4_H - TOP_MARGIN - BOTTOM_MIN + PERSON_GAP) / (2 * h + PERSON_GAP)));
}

export function photoSlotRect(size = { w: BASE_W, h: BASE_H }) {
  const { w: W, h: H } = normalizeSize(size);
  const x = (PHOTO_REF.x0 * W) / REF_W;
  const y = (PHOTO_REF.y0 * H) / REF_H;
  const x1 = (PHOTO_REF.x1 * W) / REF_W;
  const y1 = (PHOTO_REF.y1 * H) / REF_H;
  return { x, y, w: x1 - x, h: y1 - y };
}

// 사진 칸 비율에 맞춰 원본에서 자를 정규화 사각형 [cx, cy, cw, ch] (0..1)
export function computePhotoCrop(srcW, srcH, slotW, slotH, opts = {}) {
  const sw = Math.max(1, Number(srcW) || 1);
  const sh = Math.max(1, Number(srcH) || 1);
  const slotRatio = slotW / Math.max(0.001, slotH);
  const srcRatio = sw / sh;
  const zoom = clamp(Number(opts.zoom) || 1, 1, 4);
  const panX = clamp(opts.panX == null ? 0.5 : Number(opts.panX), 0, 1);
  const panY = clamp(opts.panY == null ? 0.25 : Number(opts.panY), 0, 1);

  let visW = 1;
  let visH = 1;
  if (srcRatio > slotRatio) {
    visW = slotRatio / srcRatio;
  } else {
    visH = srcRatio / slotRatio;
  }
  const cw = visW / zoom;
  const ch = visH / zoom;
  const maxX = Math.max(0, 1 - cw);
  const maxY = Math.max(0, 1 - ch);
  return [panX * maxX, panY * maxY, cw, ch];
}

// 명패 1장(똑바른 쪽)의 그리기 op 목록을 반환한다.
export function layoutPlate(person, size, measure, personIndex = 0) {
  const { w: W, h: H } = normalizeSize(size);
  const sx = W / BASE_W;
  const sy = H / BASE_H;
  const m = Math.min(sx, sy);
  const px = x => (x * W) / REF_W;
  const py = y => (y * H) / REF_H;
  const pt = (x, y) => [px(x), py(y)];
  const lw = v => v * PX_UNIT * m;

  const ops = [];
  const slot = photoSlotRect({ w: W, h: H });

  if (person?.hasPhoto) {
    const crop = person.precropped
      ? [0, 0, 1, 1]
      : computePhotoCrop(person.srcW, person.srcH, slot.w, slot.h, person);
    ops.push({ t: 'image', personIndex, x: slot.x, y: slot.y, w: slot.w, h: slot.h, crop });
  } else {
    ops.push({ t: 'rect', x: slot.x, y: slot.y, w: slot.w, h: slot.h, fill: '#f3f4f6' });
  }

  // 벡터 배경(원본 673x208px 기준 순서대로)
  ops.push({ t: 'poly', fill: '#B6B6B6', points: [pt(156.5, 20), pt(203.5, 14.2), pt(156.5, 49.3)] });
  ops.push({ t: 'poly', fill: '#CB2B30', points: [pt(156.5, 0), pt(259.3, 0), pt(156.5, 27.2)] });
  ops.push({ t: 'poly', fill: '#B6B6B6', points: [pt(672, 167), pt(672, 195), pt(619, 196)] });
  ops.push({ t: 'poly', fill: '#CB2B30', points: [pt(672, 185), pt(672, 207.5), pt(558.5, 207.5)] });

  ops.push({
    t: 'path',
    fill: '#565656',
    d: [
      { op: 'M', x: px(189), y: py(141.5) },
      { op: 'L', x: px(199.5), y: py(141.5) },
      { op: 'Q', cx: px(186.6), cy: py(164.7), x: px(199.5), y: py(188) },
      { op: 'L', x: px(189), y: py(188) },
      { op: 'Z' }
    ]
  });
  ops.push({
    t: 'path',
    fill: '#565656',
    d: [
      { op: 'M', x: px(643), y: py(141.5) },
      { op: 'L', x: px(633), y: py(141.5) },
      { op: 'Q', cx: px(645.6), cy: py(164.7), x: px(633), y: py(188) },
      { op: 'L', x: px(643), y: py(188) },
      { op: 'Z' }
    ]
  });

  ops.push({ t: 'line', x: px(214), y: py(136.3), x2: px(617), y2: py(136.3), lw: lw(1), stroke: '#565656' });
  ops.push({ t: 'line', x: px(156.4), y: py(0), x2: px(156.4), y2: py(207), lw: lw(1.2), stroke: '#000000' });
  ops.push({
    t: 'rect',
    x: px(1),
    y: py(0),
    w: px(672) - px(1),
    h: py(207.2) - py(0),
    lw: lw(1.2),
    stroke: '#000000'
  });

  // 이름: 한 글자씩 전진 폭 사이에 9.5mm 간격 배치
  const cleanName = String(person?.name ?? '').replace(/\s+/g, '');
  if (cleanName) {
    const chars = Array.from(cleanName);
    const baseSize = 19 * m;
    const baseGap = 9.5 * m;
    const maxNameW = 125 * sx;
    const baseWidths = chars.map(ch => measure(ch, baseSize, true));
    const baseTotal = baseWidths.reduce((a, b) => a + b, 0) + baseGap * Math.max(0, chars.length - 1);
    const fit = baseTotal > maxNameW && baseTotal > 0 ? maxNameW / baseTotal : 1;
    const nameSize = baseSize * fit;
    const gap = baseGap * fit;
    const widths = fit === 1 ? baseWidths : chars.map(ch => measure(ch, nameSize, true));
    const totalW = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chars.length - 1);
    let x = 110 * sx - totalW / 2;
    const baseY = 27.7 * sy;
    for (let i = 0; i < chars.length; i++) {
      ops.push({ t: 'text', text: chars[i], x, y: baseY, size: nameSize, align: 'left', bold: true, color: '#000000' });
      x += widths[i] + gap;
    }
  }

  // 주 업무
  const job = String(person?.job ?? '').trim();
  if (job) {
    const baseSize = 6.5 * m;
    const maxJobW = 108 * sx;
    const w = measure(job, baseSize, true);
    const fit = w > maxJobW && w > 0 ? maxJobW / w : 1;
    const jobSize = baseSize * fit;
    const baseY = 42.5 * sy + jobSize * (2.75 / 6.5);
    ops.push({ t: 'text', text: job, x: 110 * sx, y: baseY, size: jobSize, align: 'center', bold: true, color: '#000000' });
  }

  return ops;
}

function foldGuideOps(rightEdge, seamY, rightMargin) {
  if (rightMargin < 8) return [];
  const ops = [];
  const fontSize = 6 * PT_TO_MM;
  const color = '#777777';
  const strokeW = 0.25;

  // 화살촉(⬑ 모양)은 접는 선 높이를 가리키고, 안내 글은 그 아래에 둔다.
  const tipX = rightEdge + 1.2;
  const stemX = Math.min(FOLD_SAFE_RIGHT - 1.2, tipX + 2.2);
  const arrowBottomY = seamY + 2.2;
  const head = 0.75;

  ops.push({
    t: 'path',
    stroke: color,
    lw: strokeW,
    d: [
      { op: 'M', x: tipX + head, y: seamY - head },
      { op: 'L', x: tipX, y: seamY },
      { op: 'L', x: tipX + head, y: seamY + head }
    ]
  });
  ops.push({
    t: 'path',
    stroke: color,
    lw: strokeW,
    d: [
      { op: 'M', x: tipX, y: seamY },
      { op: 'L', x: stemX, y: seamY },
      { op: 'L', x: stemX, y: arrowBottomY }
    ]
  });

  if (rightMargin >= 12) {
    const textX = rightEdge + 1.5;
    const lineStep = 2.8;
    const startY = seamY + 4.7;
    const lines = ['이 부분은', '반으로', '접어 주세요'];
    for (let i = 0; i < lines.length; i++) {
      ops.push({
        t: 'text',
        text: lines[i],
        x: textX,
        y: startY + i * lineStep,
        size: fontSize,
        align: 'left',
        bold: false,
        color
      });
    }
  } else {
    // 여백 8~12mm: 90° 돌린 한 줄
    const cx = Math.min(FOLD_SAFE_RIGHT - 1.5, (rightEdge + 1.2 + FOLD_SAFE_RIGHT) / 2);
    ops.push({
      t: 'text',
      text: '반으로 접어 주세요',
      x: cx,
      y: seamY + 3.4,
      size: fontSize,
      align: 'left',
      bold: false,
      color,
      rotate: 90
    });
  }
  return ops;
}

// A4(210x297mm) 쪽 배열 생성: [{ w: 210, h: 297, ops }]
export function layoutSheets(people, size, measure) {
  const norm = normalizeSize(size);
  const { w: W, h: H } = norm;
  const per = platesPerPage(norm);
  const list = Array.isArray(people) ? people : [];
  if (!list.length) return [];

  const x0 = (A4_W - W) / 2;
  const rightMargin = x0;
  const sheets = [];

  for (let start = 0; start < list.length; start += per) {
    const ops = [];
    const end = Math.min(list.length, start + per);
    for (let idx = start; idx < end; idx++) {
      const k = idx - start;
      const y0 = TOP_MARGIN + k * (2 * H + PERSON_GAP);
      const seamY = y0 + H;
      const plateOps = layoutPlate(list[idx], norm, measure, idx);
      // 위 장: 180° 회전(접는 선에 위 변이 닿도록 배치)
      ops.push({ t: 'group', tx: x0 + W, ty: seamY, rotate: 180, ops: plateOps });
      // 아래 장: 똑바로
      ops.push({ t: 'group', tx: x0, ty: seamY, rotate: 0, ops: plateOps });
      // 접기 안내
      ops.push(...foldGuideOps(x0 + W, seamY, rightMargin));
    }
    sheets.push({ w: A4_W, h: A4_H, ops });
  }

  return sheets;
}
