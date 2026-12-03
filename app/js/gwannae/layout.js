// 관내출장 서류: 지급명세서 한 장 배치(순수 함수).
// 확정 시안 travel_expense_final.pdf의 내용 스트림에서 잰 값(pt, 왼쪽 위 원점).
// 사람이 적으면 줄을 높여 쪽을 채우고, 많으면 줄 높이 → 배율 순으로 줄인다.

export const A4 = { w: 595.28, h: 841.89 };
const COLS_PORTRAIT = [25, 24, 36, 109, 21, 25, 25, 27, 53, 88, 49.5, 52.5];
const COLS_LANDSCAPE = [4.5, 4.75, 7.875, 34, 4.5, 4.5, 4.5, 4.5, 9.875, 19, 9.375, 16].map(w => w * 5.6);
const H = { lead: 88, title: 29.28, head1: 21, head2: 30, data: 52, blank: 46, total: 32, check: 30, foot: 103 };
const FONT = { title: 23, section: 11.5, unit: 9, group: 9.5, head: 9.2, headSmall: 8.5,
  data: 9.4, detail: 8.7, team: 8, total: 10.2, totalAmount: 10.8, check: 9.6, confirm: 13, foot: 12 };
const LINE = 1.37;
const PAD = 3;
const DATES_WIDTH = 83.5288, DATES_LINE = 12.2;
const rgb = (...values) => values.map(v => v / 255);
const INK = rgb(32, 38, 44), MUTED = rgb(111, 106, 99), BROWN = rgb(119, 91, 64);
const RULE = rgb(121, 107, 93), LIGHT_RULE = rgb(178, 167, 153);
const FILL_HEAD = rgb(243, 236, 226), FILL_TOTAL = rgb(240, 232, 218);

export const won = n => n ? n.toLocaleString('ko-KR') : '-';
const cnt = n => n ? String(n) : '-';

// 글자를 폭에 맞춰 줄로 나눈다. 사용자 줄바꿈(\n)은 지키고, 「, 」·공백에서 먼저 끊고, 그래도 길면 글자 단위.
export function wrap(text, width, size, measure) {
  const out = [];
  for (const para of String(text ?? '').split('\n')) {
    const tokens = para.match(/[^ ,]+,? ?|[ ,]+/g) || [''];
    let line = '';
    for (const tok of tokens) {
      const next = line + tok;
      if (measure(next.trimEnd(), size) <= width) { line = next; continue; }
      if (line) out.push(line.trimEnd());
      line = '';
      // 한 덩어리도 칸을 넘을 때는 현재 줄이 차는 곳까지 글자 단위로 나눈다.
      for (const ch of tok.trimStart()) {
        if (measure((line + ch).trimEnd(), size) > width && line) { out.push(line.trimEnd()); line = ''; }
        line += ch;
      }
    }
    out.push(line.trimEnd());
  }
  while (out.length > 1 && !out[out.length - 1]) out.pop();
  return out;
}

// 직급 칸은 줄바꿈(\n)을 유지하고, 「임기제」처럼 24pt 칸보다 넓은 줄은 글자 크기를 줄여 한 줄에 맞춘다.
function gradeLayout(text, colWidth, baseSize, measure) {
  const pad = 1.5, width = colWidth - 2 * pad;
  const raw = String(text ?? '').split('\n');
  while (raw.length > 1 && !raw[raw.length - 1]) raw.pop();
  const maxW = Math.max(0, ...raw.map(line => measure(line, baseSize)));
  if (maxW <= width) return { lines: raw, size: baseSize, pad };
  const fitted = Math.max(5.5, baseSize * (width / maxW));
  if (raw.every(line => measure(line, fitted) <= width + 0.1)) return { lines: raw, size: fitted, pad };
  return { lines: wrap(text, width, fitted, measure), size: fitted, pad };
}

// sheet(model.buildSheet 결과) → { w, h, ops }
export function layoutStatement(sheet, measure) {
  const landscape = sheet.orientation === 'landscape';
  const page = landscape ? { w: A4.h, h: A4.w } : { ...A4 };
  const margin = landscape ? { l: 30, r: 30, t: 40, b: 30 } : { l: 30.1378, r: 30.1422, t: 55, b: 90 };
  const colW = landscape ? COLS_LANDSCAPE : COLS_PORTRAIT;
  const availW = page.w - margin.l - margin.r, availH = page.h - margin.t - margin.b;
  const tableW = colW.reduce((a, b) => a + b, 0);
  let scale = availW / tableW;
  const rowsN = Math.max(sheet.rows.length, sheet.minRows);

  const dates = sheet.rows.map(r => wrap(r.dates, colW[3] * DATES_WIDTH / COLS_PORTRAIT[3], FONT.detail, measure));
  const grades = sheet.rows.map(r => gradeLayout(r.grade, colW[1], FONT.data, measure));
  const need = sheet.rows.map((r, i) => {
    const detail = wrap(accountText(r), colW[9] - 2 * PAD, FONT.detail, measure).length * FONT.detail * LINE;
    const lines = Math.max(wrap(r.note, colW[11] - 2 * PAD, FONT.data, measure).length,
      wrap(r.name, colW[2] - 2 * PAD, FONT.data, measure).length,
      r.sosok ? wrap(r.sosok, colW[0] - 2 * PAD, FONT.data, measure).length : 1);
    const gradeH = grades[i].lines.length * grades[i].size * LINE;
    return Math.max(detail, lines * FONT.data * LINE, gradeH, dates[i].length * DATES_LINE) + 8;
  });
  const fixed = H.lead + H.head1 + H.head2 + H.total + H.check + H.foot;
  const preferred = (availH / scale - fixed - sheet.rows.length * (H.data - H.blank)) / rowsN;
  const fill = Math.min(Math.max(0, preferred * 0.92 - H.blank), H.blank * 0.9);
  const heights = Array.from({ length: rowsN }, (_, i) => Math.max(fill + (sheet.rows[i] ? H.data : H.blank), need[i] || 0));
  const total = fixed + heights.reduce((a, b) => a + b, 0);
  if (total * scale > availH) {
    const minimum = heights.map((_, i) => Math.max(need[i] || 0, 22));
    const minTotal = fixed + minimum.reduce((a, b) => a + b, 0);
    if (minTotal * scale > availH) scale = availH / minTotal;
    const remaining = Math.max(0, availH / scale - minTotal);
    const fraction = Math.min(1, remaining / (total - minTotal || 1));
    for (let i = 0; i < rowsN; i++) heights[i] = minimum[i] + (heights[i] - minimum[i]) * fraction;
  }
  const S = v => v * scale;
  const xs = [margin.l + (availW - S(tableW)) / 2];
  for (const w of colW) xs.push(xs[xs.length - 1] + S(w));
  const X0 = xs[0], X1 = xs[xs.length - 1];
  const ops = [], fields = [], rows = [];
  const field = (key, label, value, x, y, w, h, person = null, editable = true) => {
    const id = person ? key + ':' + person : key;
    fields.push({ id, key, label, value: String(value ?? ''), person, editable, rect: [x, y, x + w, y + h] });
  };
  const text = (t, x, y, w, h, size, { align = 'center', bold = false, color = INK, pad = PAD,
    lineHeight = size * LINE, lines = String(t).split('\n'), spacing = 0 } = {}) => {
    const lh = S(lineHeight);
    let baseline = y + h / 2 + S(size * 0.32) - (lines.length - 1) * lh / 2;
    const anchor = align === 'left' ? x + S(pad) : align === 'right' ? x + w - S(pad) : x + w / 2;
    for (const line of lines) {
      if (line) ops.push({ t: 'text', text: line, x: anchor, y: baseline, size: S(size), align, bold, color, spacing: S(spacing) });
      baseline += lh;
    }
  };
  const cellText = (t, x, y, w, h, size, lineHeight) => {
    const lines = wrap(t, w / scale - 2 * PAD, size, measure);
    text(t, x, y, w, h, size, { lines, lineHeight });
  };
  const amount = (value, y, h, size, color = INK) => {
    const label = won(value);
    const pad = 5;
    const fitted = size * Math.min(1, (colW[8] - pad - 2) / measure(label, size, true));
    text(label, xs[8], y, xs[9] - xs[8], h, fitted, { align: value ? 'right' : 'center', bold: true, color, pad });
  };
  const box = (x, y, w, h, { lw = 0, fill = null, stroke = RULE } = {}) => ops.push({ t: 'rect', x, y, w, h, lw: S(lw), fill, stroke });
  const rule = (x, y, x2, y2, lw = 0.5, stroke = LIGHT_RULE) => ops.push({ t: 'line', x, y, x2, y2, lw: S(lw), stroke });
  const span = (a, b) => [xs[a], xs[b + 1] - xs[a]];

  let y = margin.t;
  // 제목·소제목·단위
  field('title', '제목', sheet.title, X0, y, X1 - X0, S(H.title));
  text(sheet.title, X0, y, X1 - X0, S(H.title), FONT.title, { bold: true });
  y += S(H.lead);
  const baselineText = (t, base, size, style) => text(t, X0, base - S(size * 0.32), X1 - X0, 0, size, style);
  baselineText('청구 및 영수내역', y - S(10), FONT.section, { align: 'left', bold: true, pad: 0 });
  baselineText('(단위: 일, 원)', y - S(10), FONT.unit, { align: 'right', color: MUTED, pad: 0 });

  // 머리(두 줄)
  const top = y, h1 = S(H.head1), h2 = S(H.head2);
  box(X0, top, X1 - X0, h1 + h2, { fill: FILL_HEAD });
  const head = (a, b, row, label) => {
    const [x, w] = span(a, b);
    const yy = row === 1 ? top : row === 2 ? top + h1 : top, hh = row === 'both' ? h1 + h2 : row === 1 ? h1 : h2;
    const size = row === 1 ? FONT.group : row === 2 ? FONT.headSmall : FONT.head;
    text(label, x, yy, w, hh, size, { bold: true, color: row === 1 ? BROWN : INK });
  };
  head(0, 2, 1, '출장자');
  head(3, 3, 'both', '출장일자');
  head(4, 7, 1, '출장일수');
  head(8, 8, 'both', '청구 및\n지급금액');
  head(9, 9, 'both', '입금계좌');
  head(10, 10, 'both', '청구 및\n영수인');
  head(11, 11, 'both', '비고');
  head(0, 0, 2, '소속'); head(1, 1, 2, '직급'); head(2, 2, 2, '성명'); head(4, 4, 2, '계');
  head(5, 5, 2, '4시간\n이상'); head(6, 6, 2, '4시간\n미만'); head(7, 7, 2, '관용차\n이용');
  y = top + h1 + h2;
  rule(X0, top + h1, xs[3], top + h1);
  rule(xs[4], top + h1, xs[8], top + h1);
  rule(X0, y, X1, y, 0.75, RULE);

  // 데이터 줄
  const bodyTop = y;
  const firstMerged = sheet.rows.findIndex(r => !r.sosok);
  const mergeFrom = firstMerged < 0 ? sheet.rows.length : firstMerged;
  for (let i = 0; i < rowsN; i++) {
    const r = sheet.rows[i], h = S(heights[i]);
    if (i > 0) rule(i <= mergeFrom ? X0 : xs[1], y, X1, y);
    if (r) {
      rows.push({ key: r.key, rect: [r.sosok ? X0 : xs[1], y, X1, y + h] });
      if (r.sosok) cellText(r.sosok, xs[0], y, xs[1] - xs[0], h, FONT.data);
      const gl = grades[i];
      text(r.grade, xs[1], y, xs[2] - xs[1], h, gl.size, { lines: gl.lines, pad: gl.pad });
      cellText(r.name, xs[2], y, xs[3] - xs[2], h, FONT.data);
      text(r.dates, xs[3], y, xs[4] - xs[3], h, FONT.detail, { lines: dates[i], lineHeight: DATES_LINE });
      [r.total, r.over, r.under, r.car].forEach((v, k) => text(cnt(v), xs[4 + k], y, xs[5 + k] - xs[4 + k], h, FONT.data));
      amount(r.amount, y, h, FONT.data);
      cellText(accountText(r), xs[9], y, xs[10] - xs[9], h, FONT.detail, 11.919);
      cellText(r.note, xs[11], y, xs[12] - xs[11], h, FONT.data);
    } else if (i === sheet.rows.length) {
      // 시안에서 잰 문구 폭: 맑은 고딕의 기본 자간을 보정한다.
      const label = '이 하 빈 칸';
      const spacing = Math.min(0, (36.889 - measure(label, FONT.detail)) / (label.length - 1));
      text(label, xs[3], y, xs[4] - xs[3], h, FONT.detail, { color: MUTED, spacing });
    }
    y += h;
  }
  // 소속의 마지막 말(팀)만 한 글자씩 세로로 쓴다.
  const mTop = bodyTop + heights.slice(0, mergeFrom).reduce((a, b) => a + S(b), 0);
  if (mTop < y) {
    field('teamName', '소속', sheet.dept, xs[0], mTop, xs[1] - xs[0], y - mTop);
    const deptWord = (sheet.dept || '').trim().split(/\s+/).at(-1) || '';
    const lines = Array.from(deptWord.replace(/\s+/g, ''));
    const size = Math.min(FONT.team, (y - mTop) / scale / (Math.max(1, lines.length) * LINE));
    text(deptWord, xs[0], mTop, xs[1] - xs[0], y - mTop, size, { lines });
  }

  // 합계
  const totalTop = y;
  const ht = S(H.total);
  box(X0, y, X1 - X0, ht, { fill: FILL_TOTAL });
  text('합계', X0, y, xs[4] - X0, ht, FONT.total, { bold: true, color: BROWN });
  amount(sheet.totalAmount, y, ht, FONT.totalAmount, BROWN);
  y += ht;
  rule(X0, totalTop, X1, totalTop, 0.8, RULE);
  for (const c of [1, 2, 5, 6, 7]) rule(xs[c], top + h1, xs[c], c < 4 ? totalTop : y);
  for (const c of [3, 4, 8, 9, 10, 11]) rule(xs[c], top, xs[c], c < 4 ? totalTop : y, 0.68, RULE);
  box(X0, top, X1 - X0, y - top, { lw: 0.9 });

  // 출장명령부 대조필
  const hc = S(H.check);
  box(X0, y, X1 - X0, hc, { lw: 0.65 });
  const checkerName = sheet.checkerNameSpaced || '';
  const checkerValue = sheet.checkerName ?? checkerName.replace(/\s+/g, '');
  const compareSpaced = sheet.comparisonNameSpaced ?? checkerName;
  const compareValue = sheet.comparisonName ?? compareSpaced.replace(/\s+/g, '');
  const compareTail = ' (인)';
  const comparePad = 12;
  field('comparisonName', '출장명령부 대조필', compareValue, X0, y, X1 - X0, hc);
  baselineText(`출장명령부 대조필 : ${compareSpaced}${compareTail}`, y + S(19), FONT.check, { align: 'right', pad: comparePad });
  y += hc;

  // 아래: 확인 문구·날짜·확인자
  baselineText('위 사실을 확인합니다.', y + S(37), FONT.confirm, { bold: true });
  field('dateText', '날짜', sheet.dateText, X0, y + S(47), X1 - X0, S(24));
  baselineText(sheet.dateText || '', y + S(62), FONT.foot);
  const checker = [sheet.checkerTitle, checkerName].filter(Boolean).join('  ');
  const footer = `${checker}  (인)`;
  field('checker', '확인자', checkerValue, X0, y + S(76), X1 - X0, S(24));
  baselineText(footer, y + S(91), FONT.foot, { bold: true });
  return { w: page.w, h: page.h, ops, scale, fields, rows };
}

export const accountText = r => [r.bankShort, r.account].filter(Boolean).join('\n');

// 엔진이 글꼴에 담을 글자 모음
export function statementTexts(sheet) {
  const out = [sheet.title, '청구 및 영수내역', '(단위: 일, 원)', '출장자출장일자출장일수청구 및지급금액입금계좌영수인비고소속직급성명계4시간이상미만관용차이용',
    '합계이 하 빈 칸출장명령부 대조필 : (인)위 사실을 확인합니다.', sheet.dept, sheet.checkerTitle, sheet.checkerNameSpaced,
    sheet.comparisonNameSpaced, sheet.dateText, '0123456789,-.'];
  for (const r of sheet.rows) out.push(r.sosok || '', r.grade, r.name, r.dates, accountText(r), r.note);
  return out.filter(Boolean);
}
