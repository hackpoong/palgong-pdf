// 페이지 글자열에서 찾기·개인정보 패턴을 찾는다. 순수 함수만 둔다.
import { BANKS } from '../gwannae/banks.js';
import { dispSize, fromDisp, rectToDisp, stampPoint } from './shared.js';

const CAR_HANGUL = '가나다라마거너더러머버서어저고노도로모보소오조구누두루무부수우주아바사자배하허호국합육해공';
const CAR_REGION = '(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)';

export const PATTERN_SOURCES = {
  phone: [
    '(?<![\\d-])(?:\\+82[-.\\s]?\\d{1,2}[-.\\s]?\\d{3,4}[-.\\s]?\\d{4}',
    '01[016789][-.\\s]?\\d{3,4}[-.\\s]?\\d{4}',
    '\\(?0(?:2|[3-6][1-5]|70|80|50[2-8])\\)?[-.\\s]?\\d{3,4}[-.\\s]?\\d{4}',
    '1[568]\\d{2}-\\d{4})(?![\\d-])'
  ].join('|'),
  rrn: '(?<!\\d)(\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01]))(\\s?[-–‐]\\s?)([1-8])(\\d{6})(?!\\d)',
  email: '([A-Za-z0-9._%+-]+)@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}',
  car: '(?<![0-9])(?:' + CAR_REGION + '\\s?)?\\d{2,3}\\s?[' + CAR_HANGUL + ']\\s?\\d{4}(?![0-9])'
};

export const PATTERN_LABELS = {
  literal: '이름·직접 입력', phone: '전화번호', rrn: '주민등록번호', email: '이메일', car: '차량번호',
  account: '계좌·카드번호', identity: '운전면허·여권·건강보험'
};

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DASH = '‐–-';
const FINANCIAL_NAMES = [...new Set(BANKS.flatMap(bank => [bank.short, bank.full.split(':')[1]]))].map(escapeRe);
const ACCOUNT_SOURCE = '계좌|(?<![\\p{L}])(?:[가-힣A-Za-z0-9]+(?:저축은행|은행|증권|뱅크)|' + FINANCIAL_NAMES.join('|') + ')(?![\\p{L}])';
const ACCOUNT_CUE = new RegExp(ACCOUNT_SOURCE, 'iu');
const NON_ACCOUNT = '금액|합계|문서\\s*번호|일자|날짜';
const NON_ACCOUNT_LABEL = new RegExp('(?:' + NON_ACCOUNT + ')\\s*[:：]?\\s*$');
const NUMBER = `(?<![\\d${DASH}])(?<!\\d[,.])\\d(?:[${DASH}]?\\d){9,15}(?![\\d${DASH}]|[,.]\\d)`;
const LICENSE = `(?<![\\d${DASH}])(?:${CAR_REGION}[ \\t]*)?\\d{2}[${DASH}]\\d{2}[${DASH}]\\d{6}[${DASH}]\\d{2}(?![\\d${DASH}])`;
const PASSPORT = '(?<![A-Za-z\\d])[MSRODG]\\d{3}(?:[A-Z]|\\d)\\d{4}(?![A-Za-z\\d])';
const HEALTH = `(?<![\\d${DASH}])\\d[${DASH}]\\d{10}(?![\\d${DASH}])`;

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const doubled = Number(digits[i]) * ((digits.length - i) % 2 ? 1 : 2);
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

export function literalRegex(text, caseSensitive) {
  const parts = text.trim().split(/\s+/).map(escapeRe);
  if (!parts.length || !parts[0]) return null;
  return new RegExp(parts.join('\\s*'), caseSensitive ? 'g' : 'gi');
}

// 통합 검색은 literal.text, 개인정보 삭제는 literal.texts를 사용한다.
export function findMatches(text, spec, accountInTable) {
  const out = [];
  const run = (type, re, kind = type, accept, overlapping = false) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      const s = m.index, e = s + m[0].length;
      if (accept && !accept(m[0], s, e)) continue;
      out.push({ s, e, type, kind });
      if (overlapping) re.lastIndex = s + 1;
    }
  };
  const literal = spec.literal;
  for (const value of literal?.texts || (literal?.text ? [literal.text] : [])) {
    const re = literalRegex(value, literal.caseSensitive);
    if (re) run('literal', re, 'literal', null, !!literal.texts);
  }
  if (literal?.texts) {
    out.sort((a, b) => a.s - b.s || b.e - a.e);
    let count = 0;
    for (const m of out) {
      const prev = out[count - 1];
      if (prev && m.s < prev.e) prev.e = Math.max(prev.e, m.e);
      else out[count++] = m;
    }
    out.length = count;
  }
  if (spec.rrn) run('rrn', new RegExp(PATTERN_SOURCES.rrn, 'g'));
  if (spec.phone) run('phone', new RegExp(PATTERN_SOURCES.phone, 'g'));
  if (spec.email) run('email', new RegExp(PATTERN_SOURCES.email, 'g'));
  if (spec.car) run('car', new RegExp(PATTERN_SOURCES.car, 'g'));
  const lineStart = s => s ? text.lastIndexOf('\n', s - 1) + 1 : 0;
  const lineEnd = e => { const end = text.indexOf('\n', e); return end < 0 ? text.length : end; };
  if (spec.identity) {
    run('identity', new RegExp(LICENSE, 'gu'), 'license');
    run('identity', new RegExp(PASSPORT, 'gu'), 'passport');
    run('identity', new RegExp(HEALTH, 'gu'), 'health', (_, s, e) => /건강보험/.test(text.slice(lineStart(s), lineEnd(e))));
  }
  if (spec.account) {
    const hasCue = ACCOUNT_CUE.test(text);
    const hasOtherLabel = new RegExp(NON_ACCOUNT).test(text);
    const number = (value, s, e) => {
      const start = lineStart(s), end = lineEnd(e);
      if (NON_ACCOUNT_LABEL.test(text.slice(start, s)) || /^\s*(?:[원년](?![가-힣]))/.test(text.slice(e, end))) return null;
      return value.replace(/\D/g, '');
    };
    const re = new RegExp(NUMBER, 'g');
    run('account', re, 'account', (value, s, e) => {
      const digits = number(value, s, e);
      if (!digits || digits.length > 14 || !hasCue) return false;
      const inline = ACCOUNT_CUE.test(text.slice(lineStart(s), lineEnd(e)));
      if (inline && !hasOtherLabel) return true;
      const table = accountInTable?.(s, e);
      return table !== false && (inline || table === true);
    });
    run('account', re, 'card', (value, s, e) => {
      const digits = number(value, s, e);
      return digits?.length >= 15 && luhn(digits);
    });
  }
  out.sort((a, b) => a.s - b.s || b.e - a.e);
  const res = [];
  let lastEnd = -1;
  for (const m of out) {
    if (m.s < lastEnd) continue;
    res.push(m);
    lastEnd = m.e;
  }
  return res;
}

// 한 줄에 여러 셀이 따로 추출되어도 표의 행과 해당 열 머리글에서 계좌 표시를 찾는다.
function accountTableContext(t, tables) {
  const positions = re => [...t.chars.matchAll(re)].flatMap(m => rangeRects(t, m.index, m.index + m[0].length));
  const cues = positions(new RegExp(ACCOUNT_SOURCE, 'giu'));
  const other = positions(new RegExp(NON_ACCOUNT, 'g'));
  const inBox = (box, rect) => {
    const x = (rect[0] + rect[2]) / 2, y = (rect[1] + rect[3]) / 2;
    return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
  };
  const relevant = tables.map(cells => ({ cells, labels: cells.filter(cell => cues.some(r => inBox(cell.box, r))),
    otherHeaders: cells.filter(cell => cell.row === 0 && other.some(r => inBox(cell.box, r))) }));
  const inColumn = (a, b) => a.col < b.col + b.colSpan && b.col < a.col + a.colSpan;
  return (s, e) => {
    const rect = rangeRects(t, s, e)[0];
    if (!rect) return null;
    for (const { cells, labels, otherHeaders } of relevant) {
      const cell = cells.find(c => inBox(c.box, rect));
      if (!cell) continue;
      if (otherHeaders.some(header => inColumn(cell, header))) return false;
      if (labels.some(label =>
        (cell.row < label.row + label.rowSpan && label.row < cell.row + cell.rowSpan) ||
        (label.row === 0 && inColumn(cell, label)))) return true;
    }
    return null;
  };
}

const SEPARATOR = /^[\s.＠@()（）\-‐–]$/u;
const WIDE = /^[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]$/u;

function partialPositions(text, kind) {
  const digits = [...text.matchAll(/\d/g)].map(m => m.index);
  switch (kind) {
    case 'phone': {
      const number = text.replace(/\D/g, '');
      const intl = /^\+82[-. \t]?(\d{1,2})[-. \t]/.exec(text);
      const prefix = intl ? 2 + intl[1].length : text.startsWith('+82') ? (number[2] === '2' ? 3 : 4)
        : number.length <= 8 ? number.length - 4 : number.startsWith('02') ? 2 : 3;
      return digits.slice(prefix, -4);
    }
    case 'rrn': return digits.slice(-6);
    case 'email': return [...text.slice(2, text.indexOf('@')).matchAll(/./gu)].map(m => m.index + 2);
    case 'car': case 'account': return digits.slice(-4);
    case 'card': return digits.slice(6, 12);
    case 'license': case 'health': case 'passport': {
      const letters = [...text.matchAll(/[\p{L}\p{N}]/gu)];
      return letters.slice(Math.floor(letters.length / 2)).map(m => m.index);
    }
    default: return /^[\p{Script=Hangul}]{2,4}$/u.test(text.replace(/\s/gu, ''))
      ? [...text.matchAll(/\p{Script=Hangul}/gu)].slice(1).map(m => m.index) : null;
  }
}

export function maskCharacters(text, kind, range, shape) {
  const positions = range === 'partial' ? partialPositions(text, kind) : null;
  const partial = positions && new Set(positions);
  return [...text.matchAll(/[^]/gu)].map(({ 0: char, index }) => {
    const masked = (!partial || partial.has(index)) && ((!partial && shape === 'fill') || !SEPARATOR.test(char));
    return { char, index, masked, glyph: masked ? (WIDE.test(char) ? '○' : '*') : char };
  });
}

const METRIC_SIZE = 6;

function scanMaskPoint(frame, x, y) {
  if (!frame.angle) return fromDisp(frame, x, y);
  const [width, height] = dispSize(frame);
  return fromDisp(frame, ...stampPoint([0, 0, width, height], frame.angle, [x, y]));
}

export function scanMaskRect(frame, [x0, y0, x1, y1]) {
  const points = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => scanMaskPoint(frame, x, y));
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// [기준점 x, y, 크기, 진행 방향 x, y, 글자 폭]을 같은 페이지 좌표로 보관한다.
function maskRun(t, i, text, rectIndex) {
  const metrics = t.maskMetrics, a = i * METRIC_SIZE;
  if (metrics?.[a + 2] > 0 && metrics[a + 5] > 0) {
    const [x, y, size, dx, dy, width] = metrics.subarray(a, a + METRIC_SIZE);
    return { text, x, y, size, dx, dy, width, rectIndex };
  }
  const rect = rangeRects(t, i, i + 1)[0];
  if (!rect) return null;
  const frame = t.maskOcrFrame;
  const [x0, y0, x1, y1] = frame ? rectToDisp(frame, rect) : rect;
  const size = y1 - y0, baseline = y0 + size * 0.85;
  const [x, y] = frame ? scanMaskPoint(frame, x0, baseline) : [x0, baseline];
  const [rx, ry] = frame ? scanMaskPoint(frame, x0 + 1, baseline) : [x + 1, y];
  return { text, x, y, size, dx: rx - x, dy: ry - y, width: x1 - x0, rectIndex };
}

function maskSample(t, first) {
  if (first == null) return null;
  let firstRect = Array.from(t.rects.subarray(first * 4, first * 4 + 4));
  const frame = t.maskOcrFrame;
  if (frame?.angle && first >= (t.maskMetrics?.length || 0) / METRIC_SIZE) {
    firstRect = scanMaskRect(frame, rectToDisp(frame, firstRect));
  }
  let firstColor = null;
  if (t.colors && first < t.colors.length) {
    const c = t.colors[first];
    firstColor = [(c >>> 16 & 255) / 255, (c >>> 8 & 255) / 255, (c & 255) / 255];
  }
  return { firstRect, firstColor };
}

function maskGeometry(t, m, range, rects) {
  const text = t.chars.slice(m.s, m.e);
  const chars = maskCharacters(text, m.kind, range, 'text');
  const mrects = [], replacement = [];
  const metricEnd = (t.maskMetrics?.length || 0) / METRIC_SIZE;
  const ocrSplit = t.maskOcrFrame?.angle ? metricEnd : -1;
  for (let a = 0; a < chars.length;) {
    if (!chars[a].masked) { a++; continue; }
    const start = m.s + chars[a].index;
    let b = a + 1;
    while (b < chars.length && chars[b].masked) {
      const index = m.s + chars[b].index;
      if (t.lineOf[index] !== t.lineOf[start] || index === ocrSplit) break;
      b++;
    }
    const end = b < chars.length ? m.s + chars[b].index : m.e;
    const [rect] = rects(start, end);
    if (rect) {
      for (let j = a; j < b; j++) {
        const run = maskRun(t, m.s + chars[j].index, chars[j].glyph, mrects.length);
        if (run) replacement.push(run);
      }
      mrects.push(rect);
    }
    a = b;
  }
  const allFill = range === 'all' || partialPositions(text, m.kind) === null;
  const first = chars.find(c => c.masked);
  return { fillRects: allFill ? rects(m.s, m.e, 0.6) : mrects, textRects: mrects, replacement,
    sample: maskSample(t, first && m.s + first.index) };
}

// 글자 범위를 줄 단위 사각형으로 합친다. t: {chars, rects(Float32Array 4n), lineOf(Int32Array)}
export function rangeRects(t, s, e, pad = 0) {
  const rects = [];
  let cur = null, curLine = -1;
  for (let i = s; i < e; i++) {
    const ch = t.chars[i];
    if (ch === '\n') continue;
    const x0 = t.rects[i * 4], y0 = t.rects[i * 4 + 1], x1 = t.rects[i * 4 + 2], y1 = t.rects[i * 4 + 3];
    if (x1 - x0 <= 0 && y1 - y0 <= 0) continue;
    const ln = t.lineOf[i];
    if (cur && ln === curLine) {
      if (x0 < cur[0]) cur[0] = x0;
      if (y0 < cur[1]) cur[1] = y0;
      if (x1 > cur[2]) cur[2] = x1;
      if (y1 > cur[3]) cur[3] = y1;
    } else {
      if (ch === ' ' && !cur) continue;
      cur = [x0, y0, x1, y1];
      curLine = ln;
      rects.push(cur);
    }
  }
  if (pad) for (const r of rects) { r[0] -= pad; r[1] -= pad; r[2] += pad; r[3] += pad; }
  return rects;
}

export function findText(t, spec, getTables) {
  if (!t.chars) return [];
  const around = (a, b) => t.chars.slice(Math.max(0, a), Math.max(0, b)).replace(/\s+/g, ' ');
  let tableContext;
  const inTable = getTables && ((s, e) => (tableContext ??= accountTableContext(t, getTables()))(s, e));
  const rects = (s, e, pad = 0) => {
    const frame = t.maskOcrFrame;
    if (!spec.maskRuns || !frame?.angle) return rangeRects(t, s, e, pad);
    const split = Math.min(e, Math.max(s, (t.maskMetrics?.length || 0) / METRIC_SIZE));
    return [...rangeRects(t, s, split, pad), ...rangeRects(t, split, e, pad).map(r => scanMaskRect(frame, rectToDisp(frame, r)))];
  };
  return findMatches(t.chars, spec, inTable).map(m => ({
    s: m.s, e: m.e, type: m.type, kind: m.kind, text: t.chars.slice(m.s, m.e).replace(/\n/g, ' '),
    // 검색 결과 목록의 앞뒤 문맥(통합 검색 창)
    before: around(m.s - 24, m.s), after: around(m.e, m.e + 24),
    rects: rects(m.s, m.e), mrects: rects(m.s, m.e, 0.6),
    ...(spec.maskRuns ? { mask: { all: maskGeometry(t, m, 'all', rects), partial: maskGeometry(t, m, 'partial', rects) } } : {})
  })).filter(m => m.rects.length);
}
