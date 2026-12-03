import { glyphWidth as span, overlaps } from './extract.js';
import { applyTextDecorations, blendedFills, isRoundedGraphic, restoreGraphics, separateDiagrams } from './shapes.js';
import { diagramTable, findTables } from './table.js';

const BULLET = /^(?:[□■○●◦•·※◇◆▷▶▸‣*①-⑳]|(?:[―–-]|(?:\d{1,3}|[가나다라마바사아자차카타파하A-Za-z])[.)])(?:\s|$))/u;
const BULLET_MARK = /^[□■○●◦•·※◇◆▷▶▸‣*]$/u;
const HANGUL = /^\p{Script=Hangul}$/u;
const SPACE = /^\s$/u;
const PAGE_NUMBER = /^([-–―])\s*(\d+)\s*[-–―]$/u;

export const median = values => quantile(values, 0.5);
function quantile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * fraction;
  const lower = Math.floor(at);
  return sorted[lower] + (sorted[Math.ceil(at)] - sorted[lower]) * (at - lower);
}
export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const end = glyph => glyph.x + span(glyph);
const ink = glyph => !SPACE.test(glyph.char);
const boxText = line => line.glyphs.map(glyph => glyph.char).join('').trim();
const startsWithBullet = line => BULLET_MARK.test(line.glyphs.find(ink)?.char ?? '') || BULLET.test(line.text);
const styleKey = g => [g.face, g.height, Math.round(g.ratio), g.bold, g.italic, g.color].join('/');
const lineStyle = line => {
  const weights = new Map();
  for (const glyph of line.glyphs.filter(ink)) {
    const key = styleKey(glyph);
    weights.set(key, (weights.get(key) || 0) + 1);
  }
  return [...weights].sort((a, b) => b[1] - a[1])[0]?.[0];
};

function lineOf(glyphs, preserveOrder = false) {
  const chars = preserveOrder ? glyphs : [...glyphs].sort((a, b) => a.x - b.x || a.order - b.order);
  const visible = chars.filter(ink);
  return {
    glyphs: chars,
    x: visible[0]?.x ?? chars[0].x,
    right: Math.max(...visible.map(end), end(chars.at(-1))),
    y: Math.round(median((visible.length ? visible : chars).map(g => g.y))),
    height: Math.max(...chars.map(g => g.height))
  };
}

const returns = (glyph, prior) => glyph.x < prior.x - Math.max(60, prior.height * 0.2);

// 글꼴이 바뀌며 왼쪽으로 되돌아가는 줄이 쪽의 4분의 1을 넘으면 글꼴 조각별로 그린 쪽이다.
function markFontRuns(glyphs, lines) {
  const rows = lines.filter(line => line.glyphs.filter(ink).length > 1);
  const split = rows.filter(line => {
    const drawn = line.glyphs.filter(ink).sort((a, b) => a.order - b.order);
    return drawn.some((g, i) => i && returns(g, drawn[i - 1]) && g.font !== drawn[i - 1].font);
  });
  if (split.length < 3 || split.length < rows.length * 0.25) return;
  for (const glyph of glyphs) glyph.fontRuns = true;
}

// cairo로 만든 PDF는 한 줄을 글꼴 조각별로 나눠 한글을 먼저, 숫자와 기호를 나중에 그린다.
// 글꼴이 바뀌며 되돌아온 조각이 같은 기준선에서 앞 조각의 빈자리나 바로 옆에 놓이면 한 줄로 합친다.
function joinFontRuns(fragments, rowOf) {
  if (!fragments.some(line => line.glyphs[0].fontRuns)) return fragments;
  const result = [];
  const groups = new Map();
  let joined = 0;
  for (const next of fragments) {
    const row = rowOf.get(next.glyphs[0]);
    const inkNext = next.glyphs.filter(ink);
    const join = (groups.get(row) || []).find(group => {
      const { line, last } = group;
      const size = Math.min(line.height, next.height);
      const marker = inkNext.length === 1 && BULLET.test(inkNext[0].char) &&
        next.right <= line.x + size * 0.3 && line.x - next.right <= size * 0.6;
      if (!last.font || last.font === inkNext[0].font && !marker) return false;
      if (Math.abs(next.y - line.y) > Math.max(8, size * 0.02)) return false;
      const overlap = Math.min(line.right, next.right) - Math.max(line.x, next.x);
      if (overlap < -size) return false;
      return inkNext.every(a => line.glyphs.every(b => !ink(b) ||
        Math.abs(a.x + end(a) - b.x - end(b)) / 2 >= Math.min(span(a), span(b)) * 0.4));
    });
    if (join) {
      join.line = lineOf([...join.line.glyphs, ...next.glyphs]);
      join.last = inkNext.at(-1);
      result[join.index] = join.line;
      joined++;
      continue;
    }
    const group = { line: next, last: inkNext.at(-1), index: result.push(next) - 1 };
    if (groups.has(row)) groups.get(row).push(group);
    else groups.set(row, [group]);
  }
  // 이런 PDF는 문단도 글꼴별로 앞뒤가 바뀌므로 그린 순서 대신 위에서 아래로 읽는다.
  if (!joined) return result;
  return result.sort((a, b) => rowOf.get(a.glyphs[0]).y - rowOf.get(b.glyphs[0]).y || a.x - b.x)
    .map(line => ({ ...line, visual: true }));
}

function joinLeftMarkers(fragments, rowOf, continued = false) {
  const rows = new Map();
  for (const [index, line] of fragments.entries()) {
    const row = rowOf.get(line.glyphs[0]);
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row).push({ index, line });
  }
  const removed = new Set();
  for (const parts of rows.values()) {
    if (parts.length < 2) continue;
    parts.sort((a, b) => a.line.x - b.line.x);
    const [{ index, line: marker }, { index: textIndex, line: text }] = parts;
    const startsMarker = BULLET_MARK.test(marker.glyphs.find(ink)?.char ?? '');
    const markerWithText = startsMarker && marker.right - marker.x <= text.height * 4 &&
      Math.abs(marker.y - text.y) <= text.height * 0.025 && text.x - marker.right <= text.height * 0.6;
    if (!(continued ? markerWithText : index > textIndex && BULLET_MARK.test(boxText(marker))) ||
        marker.right - text.x > text.height * 0.15 ||
        text.x - marker.right > text.height * 1.25 ||
        Math.abs(marker.y - text.y) > text.height * 0.18) continue;
    const merged = lineOf([...marker.glyphs, ...text.glyphs]);
    const drawOrder = Math.min(marker.drawOrder ?? marker.glyphs[0].order, text.drawOrder ?? text.glyphs[0].order);
    fragments[Math.min(index, textIndex)] = { ...merged, drawOrder, visual: marker.visual || text.visual };
    removed.add(Math.max(index, textIndex));
  }
  return fragments.filter((_, index) => !removed.has(index));
}

// 같은 기준선(글자 높이 15% 이내) 또는 같은 줄 높이 안의 작은 글자/첨자가 1.5배 이내 간격이면 그린 순서와 무관하게 한 줄로 모은다.
function joinBaselineRuns(fragments) {
  const orderOf = line => line.drawOrder ?? Math.min(...line.glyphs.map(g => g.order));
  const items = fragments.map((line, index) => ({ index, line, drawOrder: orderOf(line) }))
    .sort((a, b) => a.line.y - b.line.y || a.line.x - b.line.x || a.drawOrder - b.drawOrder);
  const removed = new Set();
  for (let i = 0; i < items.length; i++) {
    const current = items[i];
    if (removed.has(current.index)) continue;
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j];
      if (removed.has(next.index)) continue;
      const a = current.line;
      const b = next.line;
      const maxH = Math.max(a.height, b.height);
      const minH = Math.min(a.height, b.height);
      if (b.y - a.y > 0.54 * maxH) break;
      const gap = Math.max(b.x - a.right, a.x - b.right);
      const sameBaseline = Math.abs(b.y - a.y) <= Math.max(8, 0.15 * maxH);
      const inlineSmall = minH < maxH * 0.85 && Math.abs(b.y - a.y) <= 0.54 * maxH;
      const noCollision = b.glyphs.every(g => !ink(g) || a.glyphs.every(h => !ink(h) ||
        Math.abs(g.x + end(g) - h.x - end(h)) / 2 >= Math.min(span(g), span(h)) * 0.4));
      if ((sameBaseline || inlineSmall) && gap <= 1.5 * maxH && noCollision) {
        const large = a.height >= b.height ? a : b;
        const small = large === a ? b : a;
        const smallAdjusted = !sameBaseline && small.height < large.height * 0.85
          ? small.glyphs.map(g => ({ ...g, offset: clamp(Math.round((g.y - large.y) * 100 / g.height), -50, 50) }))
          : small.glyphs;
        const mergedGlyphs = large === a ? [...large.glyphs, ...smallAdjusted] : [...smallAdjusted, ...large.glyphs];
        const drawOrder = Math.min(current.drawOrder, next.drawOrder);
        const keepIndex = Math.min(current.index, next.index);
        const dropIndex = Math.max(current.index, next.index);
        const merged = { ...lineOf(mergedGlyphs), y: large.y, drawOrder,
          visual: a.visual || b.visual, inlineOffset: a.inlineOffset || b.inlineOffset || !sameBaseline };
        fragments[keepIndex] = merged;
        removed.add(dropIndex);
        current.index = keepIndex;
        current.line = merged;
        current.drawOrder = drawOrder;
      }
    }
  }
  return fragments.filter((_, index) => !removed.has(index));
}

function readingLines(lines) {
  const rowOf = new Map();
  for (const line of lines) for (const glyph of line.glyphs) rowOf.set(glyph, line);
  // PDF는 대체 기호를 마지막에 그린다. 인접한 원래 글자 사이로 다시 넣는다.
  const replacementOrder = new Map();
  for (const { glyphs } of lines) {
    for (let start = 0; start < glyphs.length; start++) {
      if (!glyphs[start].maskReplacement || glyphs[start].dx < 0.9 || glyphs[start].wmode) continue;
      let stop = start + 1;
      while (glyphs[stop]?.maskReplacement) stop++;
      const left = glyphs[start - 1], right = glyphs[stop];
      const near = (a, b) => a && b && b.x - end(a) <= Math.max(a.height, b.height) * 0.8;
      const before = near(glyphs[stop - 1], right);
      const anchor = before ? right : near(left, glyphs[start]) ? left : null;
      if (anchor) for (let i = start; i < stop; i++) {
        replacementOrder.set(glyphs[i], anchor.order + (i - start + 1) / (stop - start + 1) - Number(before));
      }
      start = stop - 1;
    }
  }
  const order = glyph => replacementOrder.get(glyph) ?? glyph.order;
  const fragments = [];
  let current = [];
  for (const glyph of [...rowOf.keys()].sort((a, b) => order(a) - order(b))) {
    const prior = current.at(-1);
    const movingBack = prior && returns(glyph, prior);
    if (prior && (rowOf.get(glyph) !== rowOf.get(prior) || movingBack)) {
      if (current.some(ink)) fragments.push(lineOf(current, true));
      current = [];
    }
    current.push(glyph);
  }
  if (current.some(ink)) fragments.push(lineOf(current, true));
  const result = [];
  const joined = joinFontRuns(joinLeftMarkers(fragments, rowOf), rowOf);
  for (const next of joinLeftMarkers(joined, rowOf, true)) {
    const previous = result.at(-1);
    const marker = previous && /^[○●◦•□■▷▸‣*]$/u.test(boxText(previous));
    if (previous && next.x >= previous.right - Math.min(previous.height, next.height) * 0.25 &&
        next.x - previous.right <= Math.max(previous.height, next.height) * 1.8 &&
        Math.abs(next.y - previous.y) <= 0.54 * Math.max(previous.height, next.height) &&
        (marker || previous.inlineOffset ||
          Math.min(previous.height, next.height) < Math.max(previous.height, next.height) * 0.82)) {
      const large = previous.height > next.height ? previous : next;
      const small = large === previous ? next : previous;
      const adjusted = small.glyphs.map(g => ({ ...g, offset: clamp(Math.round((g.y - large.y) * 100 / g.height), -50, 50) }));
      result[result.length - 1] = { ...lineOf(large === previous ? [...large.glyphs, ...adjusted] :
        [...adjusted, ...large.glyphs], true), y: large.y, drawOrder: previous.drawOrder ?? next.drawOrder, inlineOffset: true };
    } else result.push(next);
  }
  return joinBaselineRuns(result);
}

function hasDisplacedBody(lines, tables, pageHeight) {
  if (tables.some(table => table.form)) return false;
  const body = lines.flatMap(line => {
    const letters = line.glyphs.filter(ink);
    if (letters.length < 4 || PAGE_NUMBER.test(boxText(line))) return [];
    return [{ line: true, y: line.y - line.height * 0.85, height: line.height,
      order: Math.min(...letters.map(g => g.order)) }];
  });
  if (!body.length) return false;
  const movesUp = (from, to) => from && from.y - to.y > 2 * Math.max(from.height, to.height);
  const byOrder = (a, b) => a.order - b.order;
  body.sort(byOrder);
  if (body.length >= 3 && body.some((next, i) => movesUp(body[i - 1], next))) return true;
  const typicalHeight = median(body.map(row => row.height));
  const blocks = [...body, ...tables.filter(table => Number.isFinite(table.order)).map(table =>
    ({ y: table.box[1], height: typicalHeight, order: table.order,
      ruled: !table.textLayout && table.rows >= 3 }))].sort(byOrder);
  return blocks.some((next, i) => {
    const prior = blocks[i - 1];
    return body.length >= 5 && prior?.line && movesUp(prior, next) ||
      body.length >= 5 && prior?.y > pageHeight * 0.9 && next.y < pageHeight * 0.7 ||
      prior?.ruled && next.line && prior.y - next.y > next.height &&
      prior.y - next.y < next.height * 4;
  });
}

function visualBodyLines(lines) {
  const rows = [];
  for (const line of [...lines].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.at(-1);
    if (row && line.order == null && row[0].order == null &&
        line.y - row[0].y <= Math.min(line.height, row[0].height) * 0.12) row.push(line);
    else rows.push([line]);
  }
  return rows.flatMap(row => {
    const position = Math.min(...row.map(line => line.y - line.height * 0.85));
    const combined = [];
    for (const line of row.sort((a, b) => a.x - b.x)) {
      const prior = combined.at(-1);
      const size = Math.min(line.height, prior?.height ?? 0);
      const gap = line.x - (prior?.right ?? 0);
      if (prior && gap >= -size * 0.12 && gap <= size * 0.8) {
        combined[combined.length - 1] = { ...lineOf([...prior.glyphs, ...line.glyphs]), position };
      } else combined.push({ ...line, position });
    }
    return combined;
  });
}

function regionLines(rows) {
  const drawn = readingLines(rows);
  const outOfOrder = drawn.some((line, i) => i && drawn[i - 1].y - line.y >
    Math.min(drawn[i - 1].height, line.height) * 0.15);
  return { lines: outOfOrder ? visualBodyLines(drawn) : drawn, outOfOrder };
}

export function baselineLines(glyphs) {
  const sorted = glyphs.filter(g => g.char || g.picture).sort((a, b) => a.y - b.y || a.order - b.order);
  const rows = [];
  for (const glyph of sorted) {
    const row = rows.at(-1);
    const limit = Math.max(155, 0.15 * Math.min(glyph.height, row?.height ?? 0));
    if (row && glyph.y - row.y <= clamp(0.18 * Math.min(glyph.height, row.height), 65, limit)) {
      row.glyphs.push(glyph);
    } else {
      rows.push({ y: glyph.y, height: glyph.height, glyphs: [glyph] });
    }
  }
  return rows.map(row => lineOf(row.glyphs)).filter(line => line.glyphs.some(ink));
}

function withSpaces(line) {
  // Leading and trailing PDF spaces already contribute to the measured indent and line bounds.
  const first = line.glyphs.findIndex(ink);
  const last = line.glyphs.findLastIndex(ink);
  if (first > 0 || last < line.glyphs.length - 1) line = lineOf(line.glyphs.slice(first, last + 1), true);
  const tight = [];
  for (let i = 1; i < line.glyphs.length; i++) {
    const a = line.glyphs[i - 1];
    const b = line.glyphs[i];
    if (styleKey(a) === styleKey(b) && HANGUL.test(a.char) && HANGUL.test(b.char)) {
      const fraction = (b.x - end(a)) / a.height;
      if (fraction >= -0.16 && fraction <= 0.25) tight.push(fraction);
    }
  }
  const track = tight.length >= 2 ? Math.max(0, quantile(tight, 0.25)) : 0;
  const chars = [];
  for (const glyph of line.glyphs) {
    const prior = chars.at(-1);
    if (prior && ink(glyph) && ink(prior) && !glyph.wmode && Math.abs(glyph.dy) < 0.2) {
      const gap = glyph.x - end(prior);
      const size = Math.min(glyph.height, prior.height);
      if (gap > size * (0.22 + track)) {
        const attached = line.inlineOffset && Math.abs(glyph.y - prior.y) > size * 0.2 &&
          gap < Math.max(glyph.height, prior.height) * 0.95;
        const char = gap > size * 0.92 && !attached ? '\t' : ' ';
        chars.push({ ...prior, picture: null, underline: undefined, strike: undefined,
          char, x: end(prior), advance: gap * 100 / prior.ratio,
          synthetic: true, measuredSpace: attached ? gap : 0 });
      }
    }
    chars.push(glyph);
  }
  return { ...line, glyphs: chars, text: chars.map(g => g.char).join('') };
}

function columnSplit(page, lines) {
  if (page.width < page.height * 1.15) return null;
  const mid = page.width / 2;
  const long = lines.filter(line => line.glyphs.filter(ink).length >= 4);
  const left = [];
  const right = [];
  let crossing = 0;
  for (const line of long) {
    const leftInk = line.glyphs.filter(g => ink(g) && end(g) <= mid);
    const rightInk = line.glyphs.filter(g => ink(g) && g.x >= mid);
    if (line.glyphs.some(g => ink(g) && (g.x < mid && end(g) > mid || Math.abs(g.x - mid) < page.width * 0.007))) {
      crossing++;
      continue;
    }
    if (leftInk.length >= 4) left.push(end(leftInk.at(-1)));
    if (rightInk.length >= 4) right.push(rightInk[0].x);
  }
  if (Math.min(left.length, right.length) < 3 || crossing > long.length * 0.2) return null;
  const leftEnd = quantile(left, 0.95);
  const rightStart = quantile(right, 0.05);
  if (rightStart - leftEnd < page.width * 0.022) return null;
  return { mid, gap: Math.min(rightStart - leftEnd, page.width * 0.16) };
}

function getColumns(lines, split) {
  if (!split) return [lines];
  const columns = [[], []];
  for (const line of lines) {
    const halves = [[], []];
    for (const glyph of line.glyphs) halves[glyph.x + span(glyph) * 0.5 < split.mid ? 0 : 1].push(glyph);
    for (let i = 0; i < 2; i++) if (halves[i].some(ink)) columns[i].push(lineOf(halves[i]));
  }
  return columns;
}

function measureMargins(pages, count, gap, header, footer) {
  const left = [];
  const right = [];
  const tops = [];
  const bottoms = [];
  for (const page of pages) {
    for (const [index, lines] of page.columns.entries()) {
      if (!lines.length) continue;
      // Model both columns with the same left/right inset against their half-page edges.
      const offset = index * page.width / count;
      const edge = offset + page.width / count;
      left.push(Math.min(...lines.map(l => l.x - offset)));
      right.push(edge - Math.max(...lines.map(l => l.right)));
      const first = lines.reduce((a, b) => a.y <= b.y ? a : b);
      tops.push(first.y - 0.85 * first.height);
      const last = lines.reduce((a, b) => a.y > b.y ? a : b);
      bottoms.push(page.height - last.y - 0.25 * last.height);
    }
  }
  const margins = {
    left: Math.max(0, Math.round(quantile(left, 0.1) - gap / 2)),
    right: Math.max(0, Math.round(quantile(right, 0.1) - gap / 2 - 380)),
    top: Math.max(0, Math.round(quantile(tops, 0))),
    bottom: Math.max(0, Math.round(quantile(bottoms, count === 1 && !footer ? 0 : 0.05) - 1800)),
    header: header ? Math.max(0, Math.round(header.y - 0.85 * header.height)) : 0,
    footer: footer ? Math.max(0, Math.round(pages[0].height - footer.y - 0.2 * footer.height)) : 0
  };
  if (margins.top + margins.bottom >= pages[0].height * 0.92) margins.bottom = 0;
  return margins;
}

function recurringMatter(pages, count) {
  if (count !== 1 || pages.length < 2) return {};
  const candidates = pages.map(page => page.lines.filter(line => {
    if (line.glyphs.some(g => page.owned.has(g))) return false;
    const atTop = line.y < page.height * 0.1;
    const atBottom = line.y > page.height * 0.9;
    return atTop || atBottom;
  }));
  const numbers = candidates.map((lines, i) => lines.filter(line => {
    const page = pages[i];
    return line.y > page.height * 0.85 && PAGE_NUMBER.test(boxText(line)) &&
      Math.abs((line.x + line.right) / 2 - page.width / 2) < page.width * 0.06;
  }));
  let numbering;
  if (numbers.every(lines => lines.length === 1)) {
    const first = boxText(numbers[0][0]).match(PAGE_NUMBER);
    if (numbers.every(([line], i) => +boxText(line).match(PAGE_NUMBER)[2] === +first[2] + i &&
      Math.abs(line.y - numbers[0][0].y) < 240)) {
      numbering = { first: +first[2], side: first[1], lines: numbers.map(lines => lines[0]) };
    }
  }
  const recurrent = position => {
    const near = (line, i) => position === 'header' ? line.y < pages[i].height * 0.1 : line.y > pages[i].height * 0.9;
    const matches = pages.map(() => []);
    for (const line of candidates[0]) {
      const text = boxText(line);
      if (!near(line, 0) || text.length < 2 || PAGE_NUMBER.test(text)) continue;
      const repeat = candidates.map((lines, i) => lines.find(item => near(item, i) && boxText(item) === text &&
        Math.abs(item.x - line.x) < 240 && Math.abs(item.y - line.y) < 160));
      if (repeat.every(Boolean)) repeat.forEach((item, i) => matches[i].push(item));
    }
    return matches;
  };
  return { numbering, header: recurrent('header'), footer: recurrent('footer') };
}

function alignment(lines, left, right) {
  const [first] = lines;
  if (lines.length === 1 && /^[Ⅰ-Ⅻ]$/u.test(first.text)) return 'LEFT';
  const x0 = Math.min(...lines.map(line => line.x));
  const x1 = Math.max(...lines.map(line => line.right));
  const tolerance = Math.max(first.height * 0.65, 300);
  if (lines.length > 1 && right - x1 < tolerance) return 'JUSTIFY';
  if (lines.length === 1 && !first.text.includes('\t') && !BULLET.test(first.text)) {
    const gaps = first.glyphs.filter(g => g.char === ' ' && g.synthetic).map(span);
    if (first.glyphs.length < 14 && gaps.length >= 2 && median(gaps) > first.height * 0.48 &&
      right - x1 < tolerance && x0 - left < tolerance) return 'DISTRIBUTE';
    if (x0 - left > tolerance && Math.abs((x0 + x1) - (left + right)) < tolerance) return 'CENTER';
    if (x0 - left > tolerance && Math.abs(right - x1) < tolerance) return 'RIGHT';
  }
  return 'LEFT';
}

function joinable(lines, next, right) {
  const first = lines[0];
  const previous = lines.at(-1);
  const gap = next.y - previous.y;
  const tolerance = previous.height * 0.33;
  const bullet = startsWithBullet(first);
  const splitSentence = /^\d{1,3}[.)]\s/u.test(first.text) &&
    /^[가-힣][.!?]\s+[가-힣]/u.test(next.text) && /[가-힣]$/u.test(previous.text) &&
    Math.abs(next.x - previous.x) <= previous.height * 0.2 && right - previous.right <= previous.height * 1.5;
  const knownIndent = bullet && next.x >= first.x && next.x - first.x <= first.height * 7.3;
  if (gap < previous.height * 0.87 || gap > previous.height * 2.25 ||
    Math.abs(next.height - previous.height) > 25 || !knownIndent && Math.abs(next.x - first.x) > first.height * 1.7 ||
    (lines.length >= 2 && (Math.abs(gap - previous.y + lines.at(-2).y) > tolerance || Math.abs(next.x - previous.x) > tolerance)) ||
    startsWithBullet(next) && !splitSentence || (previous.text.includes('\t') && !knownIndent) || next.text.includes('\t') ||
    /^(?:\S{1,2}(?:\s+|\t)){3,}\S{1,2}$/u.test(previous.text.trim()) || /^[\d\s\t.]+$/u.test(previous.text.trim()) ||
    lineStyle(previous) !== lineStyle(next)) return false;
  return right - previous.right < Math.max(previous.height * 1.8, 1050) && previous.text.trim().length >= 12;
}

function paraTracking(lines, twoColumns) {
  const spacings = new Map();
  for (const line of lines) {
    for (let i = 1; i < line.glyphs.length; i++) {
      const a = line.glyphs[i - 1];
      const b = line.glyphs[i];
      if (!ink(a) || !ink(b) || !a.char || !b.char || styleKey(a) !== styleKey(b)) continue;
      const measured = (b.x - end(a)) / a.height * 100;
      if (Math.abs(measured) > 54) continue;
      const key = styleKey(a);
      if (!spacings.has(key)) spacings.set(key, { hangul: [], other: [] });
      const pairs = spacings.get(key);
      (HANGUL.test(a.char) && HANGUL.test(b.char) ? pairs.hangul : pairs.other).push({ measured, a });
    }
  }
  const result = new Map();
  for (const [key, { hangul, other }] of spacings) {
    const pairs = hangul.length ? hangul : other;
    const measured = median(pairs.map(pair => pair.measured));
    const ratio = median(pairs.map(pair => pair.a.ratio));
    // 모아찍기에서 출력 폭을 조금 줄인 장평은 인접한 장평으로 복원하고
    // 자간에 반대 방향 보정을 넣어 원래 글자 원점 사이 간격을 보존한다.
    const nearby = (twoColumns ? Math.ceil(Math.round(ratio) / 5) : Math.round(ratio / 5)) * 5;
    const revised = median(pairs.map(({ measured, a }) => measured + (a.ratio - nearby) * a.advance / a.height));
    const adjust = twoColumns ? hangul.length && Math.abs(ratio - nearby) <= 4.5 && Math.abs(revised) <= 50 :
      Math.abs(ratio - nearby) <= (hangul.length ? 2.45 : 2.15) &&
      (Math.abs(revised) < Math.abs(measured) ||
        (!hangul.length && pairs.length >= 2 && Math.abs(revised) <= 0.55 && Math.abs(measured) >= 0.68));
    result.set(key, { styleRatio: adjust ? nearby : Math.round(ratio),
      spacing: clamp(Math.round(adjust ? revised : measured), -50, 50) });
  }
  return result;
}

function fitLineWidth(glyphs, target) {
  const letters = glyphs.filter(g => ink(g) && g.char && !g.picture);
  if (!letters.length || target <= 0 || !letters.some(g => g.substituted ||
    Math.abs((g.outputAdvance ?? g.advance) - g.advance) >= g.height * 0.014)) return;
  const ending = letters.at(-1);
  const width = g => g.char === '\t' || g.picture || g.synthetic ? span(g) :
    (g.outputAdvance ?? g.advance) * (g.styleRatio ?? g.ratio) / 100 + (g === ending ? 0 : g.height * g.spacing / 100);
  const error = target - glyphs.reduce((sum, g) => sum + width(g), 0);
  if (Math.abs(error) <= target * 0.01 ||
      error > 0 && letters.some(g => g.substituted && HANGUL.test(g.char) && g.spacing <= -8)) return;
  const spacers = letters.slice(0, -1);
  const step = spacers.reduce((sum, g) => sum + g.height / 100, 0);
  if (step) {
    const shift = Math.round(error / step);
    for (const g of spacers) g.spacing = clamp(g.spacing + shift, -50, 50);
  }
  const remainder = target - glyphs.reduce((sum, g) => sum + width(g), 0);
  if (Math.abs(remainder) <= target * 0.01) return;
  const advance = letters.reduce((sum, g) => sum + (g.outputAdvance ?? g.advance), 0);
  const shift = advance > 0 ? Math.round(remainder / advance * 100) : 0;
  for (const g of letters) g.styleRatio = clamp(Math.round(g.styleRatio ?? g.ratio) + shift, 50, 200);
}

function fitMeasuredRuns(glyphs, line, target) {
  const width = line.right - line.x;
  if (width <= 0 || target <= 0 || glyphs.some(g => g.picture || g.compose || g.wmode || Math.abs(g.dy) > 0.2)) return false;
  const letters = glyphs.filter(ink);
  const mixed = letters.some(g => g.substituted) && letters.some((g, i) => i &&
    (g.font !== letters[i - 1].font || g.underline !== letters[i - 1].underline ||
      g.drawing !== letters[i - 1].drawing && g.height !== letters[i - 1].height));
  const spaces = glyphs.filter(g => g.char === ' ' && !g.synthetic);
  if (!mixed && (spaces.length < 2 || spaces.some(g => g.substituted))) return false;
  // 한글 기본 공백은 글꼴의 공백 폭과 관계없이 글자 높이의 절반이다.
  const outputAdvance = g => g.char === ' ' ? g.height * 0.5 : g.outputAdvance ?? g.advance;
  const steps = glyphs.map((g, i) => {
    if (g.char === '\t') return null;
    const next = glyphs[i + 1];
    return { g, next, advance: outputAdvance(g), desired: (next ? next.x - g.x : span(g)) * target / width };
  });
  if (steps.some(step => step && (!(step.advance > 0) || !(step.desired > 0)))) return false;
  let drift = 0;
  let largest = 0;
  for (const step of steps) {
    if (!step) {
      drift = 0;
      continue;
    }
    const { g, next, advance, desired } = step;
    drift += advance * (g.styleRatio ?? g.ratio) / 100 + (next ? g.height * g.spacing / 100 : 0) - desired;
    largest = Math.max(largest, Math.abs(drift));
  }
  if (largest < line.height * (mixed ? 0.22 : 0.65)) return false;
  if (!mixed) fitLineWidth(glyphs, target);
  for (const step of steps) {
    if (!step) continue;
    const { g, next, advance, desired } = step;
    if (!mixed && (g.char !== ' ' || g.synthetic)) continue;
    const current = Math.round(g.styleRatio ?? g.ratio);
    const spacing = Math.round((desired - advance * current / 100) * 100 / g.height);
    // 글꼴·밑줄 조각 끝에서는 자간에만 기대면 다음 조각이 밀릴 수 있다.
    const rangeEnd = !next || next.char === '\t' || styleKey(g) !== styleKey(next) || g.underline !== next.underline;
    const useRatio = g.char === ' ' || rangeEnd || mixed && !HANGUL.test(g.char) || Math.abs(spacing) > 50;
    const ratio = useRatio ? clamp(Math.round(desired * 100 / advance), 50, 200) : current;
    g.styleRatio = ratio;
    g.spacing = next && next.char !== '\t' ? clamp(Math.round((desired - advance * ratio / 100) * 100 / g.height), -50, 50) : 0;
    g.outputAdvance = advance;
  }
  return true;
}

function leaveWrapRoom(glyphs, available, limit) {
  const width = glyphs.reduce((total, glyph) => total + (glyph.picture ? span(glyph) :
    (glyph.outputAdvance ?? glyph.advance) * (glyph.styleRatio ?? glyph.ratio) / 100 +
    glyph.height * glyph.spacing / 100), 0);
  const unit = glyphs.reduce((total, glyph) => total + (glyph.picture ? 0 : glyph.height / 100), 0);
  if (!unit) return;
  const reserve = clamp(Math.ceil((width - available + 35) / unit), 0, limit);
  for (const glyph of glyphs) {
    if (!glyph.picture) glyph.spacing = Math.max(-50, glyph.spacing - reserve);
  }
}

function assignLanguageFaces(lines, useContext) {
  for (const { glyphs } of lines) {
    const korean = glyphs.filter(g => HANGUL.test(g.char) && !g.substituted);
    const latin = glyphs.filter(g => /^[A-Za-z0-9]$/.test(g.char));
    if (!korean.length || !latin.length) continue;
    const nearest = (g, entries) => entries.reduce((best, other) => {
      const distance = Math.abs(g.x - other.x);
      if (distance > g.height * 2.65 || Math.abs(g.height - other.height) > g.height * 0.045 ||
          g.color !== other.color || g.bold !== other.bold) return best;
      return !best || distance < Math.abs(g.x - best.x) ? other : best;
    }, null);
    for (const glyph of latin) {
      const anchor = nearest(glyph, korean);
      if (!anchor) continue;
      if (useContext && glyph.substituted && /^(?:T\d+|CairoFont-)/i.test(glyph.sourceFont) &&
          /명조|바탕|batang|myeongjo/i.test(anchor.face)) glyph.face = anchor.face;
      if (glyph.face !== anchor.face) glyph.hangulFace = anchor.face;
    }
    for (const glyph of korean) {
      const anchor = nearest(glyph, latin);
      if (anchor && anchor.face !== glyph.face && !anchor.substituted) glyph.latinFace = anchor.face;
    }
  }
}

function paragraph(lines, left, right, top, twoColumns, inCell, diagramCell) {
  const [first] = lines;
  const align = alignment(lines, left, right);
  const ordinary = align === 'JUSTIFY' || align === 'LEFT';
  const following = lines[1]?.x ?? (ordinary ? first.x : left);
  const indent = ordinary ? Math.round(first.x - following) : 0;
  // HWP hangs following lines to the right of a negative indent's first line.
  const inset = Math.max(0, Math.round((ordinary ? Math.min(first.x, following) : left) - left));
  const mixedSizes = lines.some(line => line.glyphs.some(g => Math.abs(g.height - first.height) > 35));
  const step = lines.length > 1 ? Math.round(median(lines.slice(1).map((line, i) => line.y - lines[i].y))) :
    Math.round(first.height * 1.02);
  const lineSpacing = mixedSizes ? { type: 'FIXED', value: step } :
    { type: 'PERCENT', value: Math.round(step / first.height * 100) };
  const vertical = Math.max(0, first.y - Math.round(first.height * 0.85) - top);
  const tracking = paraTracking(lines, twoColumns);
  const tabs = new Set();
  const runs = [];
  const segments = [];
  const condense = inCell || lines.length > 1 || right - first.right < first.height * 1.35 ? 20 : 0;
  const lineWrap = lines.length === 1 ? 'SQUEEZE' : 'BREAK';
  const segmentInset = ordinary && lines.length > 1 ? Math.max(inset, ...lines.map(line => line.x - left)) : inset;
  // 한글에서 줄 정보가 본문 또는 칸의 사용 폭 끝을 넘으면 다음 줄을 누락할 수 있다.
  const sentenceContinues = lines.slice(1).some(line => /^[가-힣][.!?]\s+[가-힣]/u.test(line.text)) &&
    /^\d{1,3}[.)]\s/u.test(first.text);
  const rightInset = inCell && align === 'RIGHT' ? Math.max(0, Math.round(right - first.right)) :
    sentenceContinues ? Math.round(first.height * 0.55) : 0;
  const cacheInset = lines.length > 1 ? Math.round(first.height * 0.3) : 0;
  let textpos = 0;
  for (const [index, line] of lines.entries()) {
    const adjusted = [...line.glyphs];
    const next = lines[index + 1];
    const wordEnd = next?.glyphs.findIndex(glyph => !ink(glyph)) ?? 0;
    const prefixWidth = next ? end(wordEnd > 0 ? next.glyphs[wordEnd - 1] : next.glyphs[0]) - next.x : 0;
    if (next && !SPACE.test(adjusted.at(-1).char) && !SPACE.test(next.glyphs[0].char)) {
      const last = adjusted.at(-1);
      if (!(HANGUL.test(last.char) && HANGUL.test(next.glyphs[0].char)) ||
          prefixWidth > right - line.right) {
        adjusted.push({ ...last, char: ' ', synthetic: true, picture: null, advance: last.height * 0.25 });
      }
    }
    const x = Math.round(line.x - left);
    const hangingCellLine = inCell && segmentInset - x > first.height * 0.6 &&
      line.right - line.x > right - left - segmentInset;
    const segmentWidth = (hangingCellLine ? right - line.x : right - left - segmentInset) - cacheInset - rightInset;
    segments.push({
      textpos, vertical: Math.max(0, line.y - Math.round(line.height * 0.85) - top),
      height: line.height, spacing: step - line.height,
      x, width: Math.round(segmentWidth)
    });
    const glyphs = adjusted.map((glyph, i) => {
      // 탭 좌표는 문단 들여쓰기 전의 본문 또는 칸 왼쪽을 기준으로 한다.
      if (glyph.char === '\t' && adjusted[i + 1]) tabs.add(Math.round(adjusted[i + 1].x - left));
      if (glyph.measuredSpace) {
        const originalSpace = adjusted.find(g => !g.synthetic && g.char === ' ' && g.face === glyph.face);
        const base = originalSpace?.outputAdvance ?? originalSpace?.advance ?? glyph.height / 3;
        return { ...glyph, spacing: 0, offset: 0, styleRatio: clamp(Math.round(glyph.measuredSpace * 100 / base), 50, 200) };
      }
      return { ...glyph, spacing: 0, ...tracking.get(styleKey(glyph)) };
    });
    let tightening = 0;
    if (lines.length > 1 && ordinary) {
      const width = glyphs.reduce((total, g) => total + span(g) + g.height * g.spacing / 100, 0);
      const available = right - line.x;
      const nextWord = (lines[index + 1]?.glyphs || []).find(ink);
      const delta = width > available + 35 ? -1 :
        nextWord && width + span(nextWord) + first.height * 0.25 < available - 35 ? 1 : 0;
      tightening = Math.max(0, -delta);
      for (const glyph of glyphs) glyph.spacing = clamp(glyph.spacing + delta, -50, 50);
    }
    const originalGlyphs = glyphs.slice(0, line.glyphs.length);
    const available = right - (ordinary ? line.x : left);
    const width = line.right - line.x;
    const preserveWrap = lines.length > 1 && ordinary && !line.text.includes('\t') &&
      (inCell || originalGlyphs.some(g => g.unnamedFont && g.substituted));
    const usable = available - rightInset;
    const wrapsAtNextWord = next && prefixWidth > 0 && width + prefixWidth >= usable - 35;
    const target = preserveWrap && (wrapsAtNextWord || width > usable) ?
      clamp(width, wrapsAtNextWord ? Math.max(0, usable - prefixWidth + 25) : 0, usable - 35) : width;
    if (lines.length > 1 || line.fixedPosition || align === 'DISTRIBUTE' || !fitMeasuredRuns(originalGlyphs, line, target)) {
      fitLineWidth(originalGlyphs, target);
    }
    const compactAnnotation = !inCell && lines.length === 1 && glyphs.length >= 30 &&
      right - line.right <= line.height * 0.85 &&
      glyphs.filter(g => g.height < line.height * 0.86).length > glyphs.length * 0.45;
    if (compactAnnotation) {
      for (const glyph of originalGlyphs) {
        if (glyph.height < line.height * 0.86) {
          glyph.styleRatio = clamp(Math.round((glyph.styleRatio ?? glyph.ratio) * 0.92), 50, 200);
        }
      }
    }
    if (inCell && !line.text.includes('\t') && width > available - line.height * 0.85) {
      const limit = available - line.height * (hangingCellLine ? 0.55 : 0.12);
      const shrink = Math.max(0, Math.min(13, Math.ceil((1 - limit / width) * 100)));
      for (const glyph of originalGlyphs) {
        const ratio = glyph.styleRatio ?? glyph.ratio;
        // 좁은 도해 칸의 장평과 음수 자간은 함께 적용된다.
        if (diagramCell && glyph.spacing < 0 && ratio < 100) {
          glyph.spacing = clamp(Math.round(glyph.spacing * 100 / ratio) - 1, -50, 50);
        }
        glyph.styleRatio = clamp(Math.round(ratio * (100 - shrink) / 100), 50, 200);
      }
    }
    if (lines.length > 1 && ordinary && (line.right <= right + 35 || preserveWrap)) {
      leaveWrapRoom(originalGlyphs, available - rightInset, 3 - tightening);
    }
    const marker = originalGlyphs[0];
    if (!twoColumns && marker?.char === '○' && marker.inkWidth && marker.outputInkWidth - marker.inkWidth > 0.035) {
      marker.styleRatio = clamp(Math.round(marker.ratio * marker.inkWidth / marker.outputInkWidth), 50, 200);
    }
    for (const glyph of glyphs) {
      runs.push(glyph);
      textpos += glyph.picture || glyph.compose || glyph.char === '\t' ? 8 : glyph.char.length;
    }
  }
  return { runs, segments, align, inset, rightInset, indent, before: vertical, lineSpacing, lineWrap, step, condense,
    tabs: [...tabs].sort((a, b) => a - b) };
}

function fitFlow(items, available, needed) {
  if (!items.length) return;
  const crowded = needed > available * 1.045;
  const spare = Math.max(0, needed - available + (crowded ? 1600 : 0));
  const spaces = items.reduce((sum, item) => sum + item.before, 0);
  const factor = spaces ? Math.max(crowded ? 0.52 : 0.66, 1 - spare / spaces) : 1;
  const unfilled = Math.max(0, spare - spaces * (1 - factor));
  const textHeight = items.reduce((sum, item) => sum + (item.table ? 0 : item.consume), 0);
  const lineFactor = textHeight ? Math.max(0.85, 1 - unfilled / textHeight) : 1;
  let removed = 0;
  for (const item of items) {
    if (item.table?.floating) continue;
    const before = Math.round(item.before * factor);
    removed += item.before - before;
    if (item.segments) {
      const start = item.segments[0].vertical;
      const compact = item.consume * (1 - lineFactor);
      item.lineSpacing = { ...item.lineSpacing, value: Math.max(1, Math.round(item.lineSpacing.value * lineFactor)) };
      item.segments = item.segments.map(seg => ({ ...seg,
        vertical: Math.max(0, Math.round(start - removed + (seg.vertical - start) * lineFactor)),
        spacing: Math.round((seg.height + seg.spacing) * lineFactor - seg.height) }));
      removed += compact;
    }
    item.before = before;
  }
}

function decorateCells(page, table) {
  for (const cell of table.cells) {
    const [x, y, right, bottom] = cell.box;
    const graphics = page.graphics.filter(g => g.bounds[0] >= x - 20 && g.bounds[2] <= right + 20 &&
      g.bounds[1] >= y - 20 && g.bounds[3] <= bottom + 20 &&
      !(g.bounds[2] - g.bounds[0] >= right - x - 120 &&
        (Math.abs(g.bounds[1] - y) <= 60 || Math.abs(g.bounds[3] - bottom) <= 60)));
    applyTextDecorations({ graphics }, baselineLines(cell.glyphs));
    for (const child of cell.tables || []) decorateCells(page, child);
  }
}

function tableContent(table, twoColumns, scan = false) {
  for (const cell of table.cells) {
    const [x, y, right, bottom] = cell.box;
    const rows = baselineLines(cell.glyphs);
    if (scan) {
      cell.margin = { left: 0, right: 0, top: 0, bottom: 0 };
      cell.align = 'TOP';
      cell.paragraphs = scanParagraphs(rows, x, right, y, true);
      for (const nested of cell.tables || []) {
        const anchor = { runs: [], table: tableContent(nested, false, true), align: 'LEFT',
          inset: nested.box[0] - x, indent: 0, before: 0, tabs: [],
          lineSpacing: { type: 'PERCENT', value: 100 } };
        cell.paragraphs.push(anchor);
      }
      continue;
    }
    const { lines, outOfOrder } = regionLines(rows);
    const leftInk = lines.length ? Math.min(...lines.map(l => l.x)) : x;
    const rightInk = lines.length ? Math.max(...lines.map(l => l.right)) : right;
    const first = lines.length ? Math.min(...lines.map(l => l.y - l.height * 0.85)) : y;
    const last = lines.length ? Math.max(...lines.map(l => l.y + l.height * 0.15)) : bottom;
    const above = Math.max(0, Math.round(first - y));
    const below = Math.max(0, Math.round(bottom - last));
    if (table.fixedTextRows?.includes(cell.row) && lines.length) {
      const left = Math.max(0, Math.round(leftInk - x));
      cell.margin = { left, right: 0, top: above, bottom: 0 };
      cell.align = 'TOP';
      const top = y + above;
      let cursor = 0;
      cell.paragraphs = lines.sort((a, b) => a.y - b.y).map(line => {
        const p = paragraph([withSpaces(line)], x + left, right, top, twoColumns, true);
        const start = p.segments[0].vertical;
        p.align = 'LEFT';
        p.inset = Math.round(line.x - leftInk);
        p.segments[0].x = p.inset;
        p.segments[0].width = right - x - left - p.inset;
        p.before = Math.max(0, start - cursor);
        cursor = start + p.step;
        return p;
      });
      continue;
    }
    const sides = Math.max(0, Math.min(Math.round(leftInk - x), Math.round(right - rightInk), 550));
    const centered = lines.length && !cell.tables?.length && above >= 100 && below >= 100 &&
      Math.abs(above - below) <= Math.max(140, lines[0].height * 0.22);
    const marginTop = centered ? Math.min(140, above, below) : Math.min(550, above);
    const single = lines.length === 1 && lines[0];
    const short = single && /^[\p{N}\p{S}\p{Pd}\s.,]+$/u.test(boxText(single));
    const leftGap = leftInk - x;
    const rightGap = right - rightInk;
    const centerShort = short && Math.min(leftGap, rightGap) > single.height * 0.38 &&
      Math.abs(leftGap - rightGap) <= single.height * 0.4;
    const rightShort = short && !centerShort && rightGap >= 0 && rightGap <= single.height &&
      leftGap > Math.max(single.height, rightGap * 2);
    const leftMargin = centerShort ? Math.max(0, sides - Math.round(single.height * 0.22)) : sides;
    const rightMargin = centerShort ? leftMargin : rightShort ? Math.round(rightGap) :
      Math.max(0, Math.min(sides, Math.round(rightGap - (lines[0]?.height || 0) * 0.35)));
    cell.margin = { left: leftMargin, right: rightShort ? 0 : rightMargin, top: marginTop,
      bottom: centered ? marginTop : Math.min(110, below) };
    cell.align = centered ? 'CENTER' : 'TOP';
    cell.paragraphs = paragraphs(lines, x + leftMargin, right - rightMargin,
      centered ? Math.max(y + marginTop, Math.round(first)) : y + marginTop,
      { tables: cell.tables || [], twoColumns, inCell: true, diagramCell: table.diagram, visualBody: outOfOrder,
        flowLimit: bottom - y - marginTop - cell.margin.bottom });
    if ((centerShort || rightShort) && cell.paragraphs.length === 1) {
      const p = cell.paragraphs[0];
      p.align = centerShort ? 'CENTER' : 'RIGHT';
      p.inset = 0;
      p.rightInset = rightShort ? rightMargin : 0;
      p.segments[0].x = 0;
      p.segments[0].width = right - x - leftMargin - rightMargin;
    }
    const [p] = cell.paragraphs;
    if (single && p?.align === 'CENTER' && !p.tabs.length && !table.textLayout && !table.diagram) {
      const offset = Math.round(leftGap - cell.margin.left - rightGap + cell.margin.right);
      p.inset = Math.max(0, offset);
      p.rightInset = Math.max(0, -offset);
      p.segments[0].width = right - x - cell.margin.left - cell.margin.right - Math.abs(offset);
    }
  }
  return table;
}

function printedNumbers(lines) {
  if (!lines.length) return null;
  const ordered = [...lines].sort((a, b) => a.x - b.x);
  const x = ordered[0].x - 140;
  const y = Math.round(Math.min(...ordered.map(line => line.y - line.height * 0.85)) - 60);
  const right = ordered.at(-1).right + 140;
  const bottom = Math.round(Math.max(...ordered.map(line => line.y + line.height * 0.4)) + 90);
  const breaks = [x, ...ordered.slice(1).map((line, i) => Math.round((line.x + ordered[i].right) / 2)), right];
  return tableContent({
    box: [x, y, right, bottom], rows: 1, columns: ordered.length, floating: true,
    cells: ordered.map((line, col) => ({ box: [breaks[col], y, breaks[col + 1], bottom],
      row: 0, col, rowSpan: 1, colSpan: 1, borders: {}, glyphs: line.glyphs }))
  }, true);
}

function paragraphs(lines, left, right, top, { columnBreak = false, flowLimit = 0, twoColumns = false, inCell = false,
  diagramCell = false, visualBody = false,
  tables = [], inline = [], labels = [] } = {}) {
  const visual = visualBody || lines.some(line => line.visual);
  let rowTop = -Infinity;
  const lineOrder = line => line.order ?? (visualBody ? line.position :
    visual ? (rowTop = Math.max(rowTop, line.y - line.height * 0.85)) : line.drawOrder ?? line.glyphs[0].order);
  const blocks = [
    ...lines.map(line => ({ order: lineOrder(line), x: line.x, line: withSpaces(line) })),
    ...tables.map(table => ({ order: visual ? table.box[1] : table.order, x: table.box[0], table: tableContent(table, twoColumns) })),
    ...labels.map(label => ({ order: visual ? label.bounds[1] : label.glyphs[0].order, x: label.bounds[0], shape: label })),
    ...inline.map(shape => ({ order: visual ? shape.bounds[1] : lines.find(row => row.y > shape.bounds[3])?.order - 0.5 || Infinity,
      x: shape.bounds[0], shape }))
  ].sort((a, b) => a.order - b.order || (visualBody ? a.x - b.x : 0));
  const items = [];
  let group = [];
  let cursor = 0;

  function push(item, y, consume) {
    item.top = y;
    item.before = item.table?.floating ? 0 : Math.max(0, y - top - cursor);
    item.consume = consume;
    item.columnBreak = columnBreak && !items.length;
    items.push(item);
    if (!item.table?.floating) cursor = Math.max(cursor, y - top) + consume;
  }

  function flush() {
    if (!group.length) return;
    const item = paragraph(group, left, right, top, twoColumns, inCell, diagramCell);
    const first = item.segments[0];
    const last = item.segments.at(-1);
    push(item, top + first.vertical, last.vertical - first.vertical + item.step);
    group = [];
  }

  for (const { line, table, shape } of blocks) {
    if (shape) {
      flush();
      const [x, y, end, bottom] = shape.bounds;
      const standAlone = !shape.glyphs && x >= left && end <= right && y - top >= cursor - 120 &&
        bottom - top < flowLimit - 150;
      if (shape.glyphs) {
        const { lines, outOfOrder } = regionLines(baselineLines(shape.glyphs));
        shape.paragraphs = paragraphs(lines, x, end, y, { flowLimit: bottom - y, visualBody: outOfOrder });
      }
      if (!standAlone && items.length) {
        (items.at(-1).shapes ??= []).push(shape);
        continue;
      }
      shape.inline = standAlone;
      push({ runs: [], shapes: [shape], inset: standAlone ? x - left : 0, align: 'LEFT', indent: 0, tabs: [],
        lineSpacing: standAlone && bottom - y >= 1000 ? { type: 'PERCENT', value: 100 } :
          { type: 'FIXED', value: standAlone ? Math.max(100, bottom - y) : 100 } },
      standAlone ? y : top, standAlone ? bottom - y : 100);
    } else if (table) {
      flush();
      const [x, y, end, bottom] = table.box;
      const tallAtEnd = flowLimit && bottom - y > flowLimit * 0.76 && bottom - top > flowLimit * 0.89;
      const nearEnd = flowLimit && cursor > flowLimit * 0.45 && bottom - top > flowLimit * 0.89;
      const collidesAtEnd = nearEnd && (cursor + bottom - y > flowLimit * 0.91 && bottom - y > flowLimit * 0.23 ||
        labels.length && Math.max(cursor, y - top) + bottom - y > flowLimit * 0.91 && bottom - y > flowLimit * 0.12);
      table.floating = table.diagram || table.footerForm || table.outsideFlow || tallAtEnd || collidesAtEnd ||
        x < left - 120 || end > right + 120 || y - top < cursor - 180 || lines.some(row =>
        row.y - row.height * 0.75 < bottom && row.y + row.height * 0.18 > y &&
        row.glyphs.some(g => ink(g) && (g.x < x - 120 || g.x >= end + 120)));
      if (table.floating && items.length) {
        (items.at(-1).anchoredTables ??= []).push(table);
        continue;
      }
      push({ table, inset: Math.max(0, x - left), align: 'LEFT', indent: 0, tabs: [],
        lineSpacing: table.floating ? { type: 'FIXED', value: 100 } : { type: 'PERCENT', value: 100 } },
      y, table.floating ? 100 : bottom - y);
      if (table.floating) cursor += 100;
    } else {
      if (group.length && !joinable(group, line, right)) flush();
      group.push(line);
    }
  }
  flush();
  if (flowLimit) {
    const last = items.findLast(item => !item.table?.floating);
    const lastLine = last?.segments?.at(-1);
    // 마지막 줄 아래의 줄 간격은 칸 안에 남겨 둘 필요가 없다.
    const trailing = inCell && lastLine ? Math.max(0, last.step - lastLine.height) : 0;
    fitFlow(items, flowLimit, cursor - trailing);
  }
  return items;
}

function buildSection(pages, activity, traces) {
  const split = pages.map(page => {
    activity?.();
    return columnSplit(page, page.lines);
  });
  const detected = split.filter(Boolean);
  const count = detected.length >= Math.max(1, Math.ceil(pages.length / 4)) ? 2 : 1;
  const chosen = count === 2 ? { mid: pages[0].width / 2, gap: median(detected.map(s => s.gap)) } : null;
  const matter = recurringMatter(pages, count);
  const gap = chosen ? Math.max(0, Math.round(chosen.gap - 1300)) : 0;
  const positioned = pages.map((page, i) => {
    const excluded = [matter.numbering?.lines[i], ...(matter.header?.[i] ?? []), ...(matter.footer?.[i] ?? [])];
    const lines = page.lines.filter(line => !excluded.includes(line));
    return { ...page, columns: getColumns(lines, chosen), numberText: matter.numbering ? boxText(matter.numbering.lines[i]) : '' };
  });
  const header = matter.header?.[0] ?? [];
  const footer = matter.footer?.[0] ?? [];
  const bottomMatter = [footer.at(-1), matter.numbering?.lines[0]].filter(Boolean).sort((a, b) => b.y - a.y)[0];
  const margins = measureMargins(positioned, count, gap, header[0], bottomMatter);
  const { width, height } = pages[0];
  const columnWidth = Math.round((width - margins.left - margins.right - gap) / count);
  const flowLimit = Math.max(1, height - margins.top - margins.bottom - 900);
  const renderMatter = rows => {
    if (!rows.length) return null;
    const first = rows[0];
    const last = rows.at(-1);
    const top = Math.max(0, Math.round(first.y - 0.85 * first.height));
    return {
      paragraphs: paragraphs(rows, margins.left, width - margins.right, top),
      height: Math.round(last.y - top + 0.25 * last.height)
    };
  };
  return {
    width, height, margins, gap, count, columnWidth,
    numbering: matter.numbering ? { first: matter.numbering.first, side: matter.numbering.side } : null,
    header: renderMatter(header),
    footer: renderMatter(footer),
    pages: positioned.map((page, pageIndex) => {
      const trace = traces?.[pageIndex];
      activity?.();
      const floating = new Set(page.layer);
      const crowded = page.labels.length || page.tables.some(table => table.box[3] - table.box[1] > page.height * 0.7);
      const oneSided = page.columns.some(lines => !lines.some(line => !PAGE_NUMBER.test(boxText(line))));
      const numberLines = count === 2 && (crowded || oneSided) ? page.columns.flat().filter(line => line.y >= page.height * 0.92 &&
        PAGE_NUMBER.test(boxText(line))) : [];
      const bodyParagraphs = page.columns.flatMap((lines, i) => {
        const left = margins.left + i * (columnWidth + gap);
        const tables = page.tables.filter(table => !chosen || Number((table.box[0] + table.box[2]) / 2 >= chosen.mid) === i);
        const body = lines.filter(line => !numberLines.includes(line))
          .map(line => line.glyphs.filter(g => !page.owned.has(g))).filter(glyphs => glyphs.some(ink))
          .map(glyphs => lineOf(glyphs));
        const order = readingLines(body);
        trace?.lines('body-reading', order);
        const marginNotes = order.filter((line, index) => line.y > page.height * 0.94 &&
          !PAGE_NUMBER.test(boxText(line)) && order.slice(index + 1).filter(l => l.y < page.height * 0.7).length >= 3);
        for (const note of marginNotes) {
          const table = printedNumbers([note]);
          table.order = note.glyphs[0].order;
          table.outsideFlow = true;
          tables.push(table);
        }
        const ordered = order.filter(line => !marginNotes.includes(line)).map(line =>
          line.y >= page.height * 0.88 && PAGE_NUMBER.test(boxText(line))
          ? { ...line, order: Infinity } : line);
        const labels = page.labels.filter(label => !chosen || Number((label.bounds[0] + label.bounds[2]) / 2 >= chosen.mid) === i);
        const inline = page.layer.filter(shape => {
          const [x, y, end, bottom] = shape.bounds;
          return shape.kind === 'picture' && !shape.behind && (count === 1 || !page.columns[1]?.length) &&
            x >= left && end <= left + columnWidth &&
            y >= margins.top && bottom <= margins.top + flowLimit &&
            !page.lines.some(row => row.y - row.height * 0.85 < bottom && row.y + row.height * 0.15 > y) &&
            !tables.some(table => overlaps(table.box, shape.bounds)) &&
            !page.layer.some(other => other !== shape && other.kind === 'picture' &&
              other.bounds[0] >= left && other.bounds[1] < bottom && other.bounds[3] > y && other.bounds[2] <= left + columnWidth);
        });
        for (const shape of inline) floating.delete(shape);
        if (!body.length && !tables.length && !inline.length && !labels.length && i === 0 && page.columns[1]?.length) return [null];
        const visualBody = count === 1 && hasDisplacedBody(order, tables, page.height);
        if (visualBody && footer.length) {
          const footerTop = footer[0].y - footer[0].height;
          for (const table of tables) {
            if (table.box[1] > page.height * 0.9 && table.box[3] >= footerTop) table.outsideFlow = true;
          }
        }
        return paragraphs(visualBody ? visualBodyLines(ordered) : ordered, left, left + columnWidth, margins.top, {
          columnBreak: i > 0, flowLimit, twoColumns: count > 1,
          visualBody, tables, inline, labels
        });
      });
      const numbers = printedNumbers(numberLines);
      if (numbers) {
        const anchor = bodyParagraphs.at(-1);
        if (anchor) (anchor.anchoredTables ??= []).push(numbers);
        else bodyParagraphs.push({ runs: [], anchoredTables: [numbers] });
      }
      if (page.textBoxes?.length) {
        const anchor = bodyParagraphs[0] ??= { runs: [] };
        (anchor.shapes ??= []).push(...page.textBoxes);
      }
      return { numberText: page.numberText, paragraphs: bodyParagraphs, floating: [...floating] };
    })
  };
}

const A3_SHORT = Math.round(297.5 * 7200 / 25.4);
const A3_LONG = Math.round(420.5 * 7200 / 25.4);
const MAX_HWP_PAPER = 708661;

function hexLuma(hex, alpha = 1) {
  const rgb = [1, 3, 5].map(i => 255 + (parseInt(hex.slice(i, i + 2), 16) - 255) * (alpha ?? 1));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function ensureVisibleLightText(glyphs, layer, cellOf = null) {
  const darkShapes = layer.filter(shape => shape.kind === 'picture' ||
    shape.kind === 'rect' && shape.fill && hexLuma(shape.fill.color, shape.fill.alpha) < 235);
  for (const glyph of glyphs) {
    if (!ink(glyph) || hexLuma(glyph.color, glyph.alpha) < 220) continue;
    const cx = glyph.x + span(glyph) / 2;
    const cy = glyph.y - glyph.height * 0.35;
    const cell = cellOf?.get(glyph);
    if (cell?.fill && hexLuma(cell.fill) < 235) continue;
    const hasLayerBg = !cell?.fill && darkShapes.some(s =>
      cx >= s.bounds[0] && cx <= s.bounds[2] && cy >= s.bounds[1] && cy <= s.bounds[3]);
    if (!hasLayerBg) glyph.color = '#000000';
  }
}

function cellOwners(tables) {
  const map = new Map();
  const walk = list => {
    for (const table of list) {
      for (const cell of table.cells) {
        for (const glyph of cell.glyphs || []) map.set(glyph, cell);
        if (cell.tables?.length) walk(cell.tables);
      }
    }
  };
  walk(tables);
  return map;
}

function countFreeChunks(lines, owned) {
  let count = 0;
  for (const line of lines) {
    const free = line.glyphs.filter(g => ink(g) && !owned.has(g)).sort((a, b) => a.x - b.x);
    let prevEnd = -Infinity;
    for (const g of free) {
      if (g.x - prevEnd > g.height * 1.5) count++;
      prevEnd = Math.max(prevEnd, end(g));
    }
  }
  return count;
}

function scalePageData(page, scale) {
  const s = v => Math.round(v * scale);
  const scaleBox = box => box.map(s);
  const scaleCmd = cmd => [cmd[0], ...cmd.slice(1).map(s)];
  return {
    ...page,
    width: s(page.width),
    height: s(page.height),
    glyphs: page.glyphs.map(g => ({ ...g, x: s(g.x), y: s(g.y), height: Math.max(100, s(g.height)),
      advance: g.advance * scale, outputAdvance: g.outputAdvance ? g.outputAdvance * scale : undefined,
      picture: g.picture ? { ...g.picture, bounds: scaleBox(g.picture.bounds) } : null })),
    graphics: page.graphics.map(g => ({ ...g, bounds: scaleBox(g.bounds), clip: scaleBox(g.clip),
      width: g.width ? g.width * scale : 0, commands: g.commands?.map(scaleCmd),
      transform: g.transform ? g.transform.map((v, i) => i >= 4 ? v * scale : v) : undefined }))
  };
}

function splitLineChunks(lines, gapLimit = 1.5, splitSpaces = false) {
  const chunks = [];
  for (const line of lines) {
    const sorted = [...line.glyphs].sort((a, b) => a.x - b.x || a.order - b.order);
    let current = [];
    let prevEnd = -Infinity;
    let prevHeight = 0;
    for (const g of sorted) {
      if (!ink(g)) {
        if (current.length) current.push(g);
        continue;
      }
      const gap = g.x - prevEnd;
      if (current.length && (gap > Math.min(g.height, prevHeight) * gapLimit ||
          splitSpaces && !ink(current.at(-1)))) {
        const part = lineOf(current);
        if (splitSpaces) part.right = end(part.glyphs.findLast(ink));
        chunks.push({ ...part, y: line.y, inlineOffset: line.inlineOffset });
        current = [];
      }
      current.push(g);
      prevEnd = Math.max(prevEnd, end(g));
      prevHeight = g.height;
    }
    if (current.some(ink)) chunks.push({ ...lineOf(current), y: line.y, inlineOffset: line.inlineOffset });
  }
  return chunks;
}

const chunkCenter = part => (part.x + part.right) / 2;
const chunkRight = part => end(part.glyphs.findLast(ink));

function textGridColumns(columns, height, anchor = chunkCenter) {
  const gaps = columns.slice(1).map((part, i) => anchor(part) - anchor(columns[i]));
  const pitch = median(gaps);
  if (pitch > height * 2.5 || gaps.some(gap => Math.abs(gap - pitch) > height * 0.38) ||
      columns.some(part => chunkRight(part) - part.x > pitch * 0.95)) return null;
  const first = columns[0].x - pitch * 0.45;
  const last = chunkRight(columns.at(-1)) + pitch * 0.45;
  const columnOf = part => columns.findIndex(column => Math.min(
    Math.abs(chunkCenter(part) - chunkCenter(column)), Math.abs(chunkRight(part) - chunkRight(column))
  ) <= Math.min(pitch * 0.36, height * 0.5));
  return { columns, pitch, first, last, columnOf, anchor };
}

// Use the repeating rows to locate short headings and partial rows, even when
// the PDF draws them separately or gives a right-aligned cell a different width.
function completeTextGrid(grid, free, checkColumns, reject, model) {
  const reference = grid.reduce((a, b) => a.parts.length >= b.parts.length ? a : b);
  if (reference.parts.length < 5) return reject?.('fewer-than-five-reference-columns') ?? null;
  const height = median(grid.map(row => row.line.height));
  const step = median(grid.slice(1).map((row, i) => row.line.y - grid[i].line.y));
  model ??= textGridColumns(reference.parts, height);
  if (!model) return reject?.('irregular-column-pitch-or-cell-width') ?? null;
  const { columns, pitch, first, last, columnOf } = model;
  if (checkColumns && grid.some(({ parts }) => {
    const slots = new Set(parts.map(columnOf));
    return slots.has(-1) || slots.size !== parts.length;
  })) return reject?.('unmatched-or-duplicate-column') ?? null;
  const at = (used, y, tolerance, parts = []) => {
    const slots = new Set(parts.map(columnOf));
    const extra = [];
    for (const row of free) {
      if (Math.abs(row.line.y - y) > tolerance) continue;
      for (const part of row.parts) {
        if (used.has(part) || part.x < first || chunkRight(part) > last ||
            part.height < height * 0.65 || part.height > height * 1.35 ||
            chunkRight(part) - part.x > pitch * 0.95) continue;
        const column = columnOf(part);
        if (column < 0 || slots.has(column)) return parts;
        slots.add(column);
        extra.push(part);
      }
    }
    return [...parts, ...extra].sort((a, b) => a.x - b.x);
  };

  const extend = allowUnevenSteps => {
    const used = new Set(grid.flatMap(row => row.parts));
    const add = parts => {
      for (const part of parts) used.add(part);
      return parts;
    };
    const completed = grid.map(row => ({ ...row, parts: add(at(used, row.line.y, height * 0.32, row.parts)) }));
    for (const direction of [-1, 1]) {
      for (;;) {
        const edge = direction < 0 ? completed[0] : completed.at(-1);
        let parts;
        if (allowUnevenSteps) {
          // Follow neighboring baselines within the column band. A partial row
          // still needs multiple matching slots, especially across a wider gap.
          const neighbors = free.filter(({ line }) => {
            const gap = (line.y - edge.line.y) * direction;
            return gap >= step * 0.55 && gap <= step * 1.6;
          });
          if (direction < 0) neighbors.reverse();
          for (const { line: { y } } of neighbors) {
            const aligned = at(used, y, height * 0.25);
            const minimum = Math.abs(y - edge.line.y) > step * 1.35 ? Math.ceil(columns.length / 2) : 2;
            if (aligned.length >= minimum) {
              parts = aligned;
              break;
            }
          }
        } else parts = at(used, edge.line.y + direction * step, step * 0.23);
        if (!parts?.length) break;
        const line = lineOf(add(parts).flatMap(part => part.glyphs));
        if (direction < 0) completed.unshift({ line, parts });
        else completed.push({ line, parts });
      }
    }
    return { rows: completed, used };
  };

  const regular = extend(false);
  const outside = free.flatMap(({ parts }) => parts.filter(part =>
    (chunkRight(part) <= first - pitch || part.x >= last + pitch) && chunkRight(part) - part.x >= height * 1.5));
  if (!outside.length) return { rows: regular.rows, hasSideText: false };
  const nearby = extend(true);
  // Only use the more flexible row spacing when prose separately occupies
  // the same height. Keep that prose in the ordinary body flow.
  const hasSideText = nearby.rows.some(({ line }) => {
    const [, top, , bottom] = lineBounds(line);
    return outside.some(part => {
      const [, sideTop, , sideBottom] = lineBounds(part);
      return Math.min(bottom, sideBottom) - Math.max(top, sideTop) >= Math.min(line.height, part.height) * 0.5;
    });
  });
  return hasSideText && [...regular.used].every(part => nearby.used.has(part))
    ? { rows: nearby.rows, hasSideText }
    : { rows: regular.rows, hasSideText: false };
}

function fragmentTextGrid(lines, occupied, trace) {
  const detector = 'fragment-text-grid';
  const glyphs = new Set();
  const chunks = [];
  const fragments = lines.map(line => ({ line, parts: splitLineChunks([{
    ...line, glyphs: line.glyphs.filter(g => !occupied.has(g) && !g.picture && !g.wmode && Math.abs(g.dy) < 0.2)
  }], 0.25) })).filter(row => row.parts.length);
  const accepted = [];
  for (const [i, row] of fragments.entries()) {
    const runs = [];
    let run = [];
    for (const part of row.parts) {
      const previous = run.at(-1);
      if (previous && chunkCenter(part) - chunkCenter(previous) > previous.height * 2.5 &&
          chunkRight(part) - chunkRight(previous) > previous.height * 2.5) run = [];
      if (!run.length) runs.push(run);
      run.push(part);
    }
    for (const parts of runs) {
      // A space-separated continuation belongs to the ordinary text-grid pass.
      // Splitting the seed there can reserve only one side of that grid.
      if (parts.length < 5 || parts.slice(0, -1).some(part => !ink(part.glyphs.at(-1))) ||
          parts.some(part => part.glyphs.some(g => glyphs.has(g)))) continue;
      const line = lineOf(parts.flatMap(part => part.glyphs));
      const model = textGridColumns(parts, line.height) ?? textGridColumns(parts, line.height, chunkRight);
      if (!model) continue;
      const core = [{ line, parts }];
      const { first, last, columnOf } = model;
      for (let j = i + 1; j < fragments.length; j++) {
        const next = fragments[j];
        const step = next.line.y - core.at(-1).line.y;
        if (step > line.height * 1.6) break;
        if (step < line.height * 0.82) continue;
        const aligned = next.parts.filter(part => part.x >= first && chunkRight(part) <= last);
        if (aligned.length < 5 || aligned.some((part, k) =>
          Math.abs(part.height - line.height) > line.height * 0.08 ||
          k < aligned.length - 1 && !ink(part.glyphs.at(-1)) ||
          chunkRight(part) - part.x > model.pitch * 0.95 || part.glyphs.some(g => glyphs.has(g)))) continue;
        const slots = new Set(aligned.map(columnOf));
        if (!slots.has(-1) && slots.size === aligned.length) core.push({ line: next.line, parts: aligned });
      }
      if (core.length < 3) continue;
      const free = glyphs.size ? fragments.map(({ line, parts }) => ({
        line, parts: parts.filter(part => !part.glyphs.some(g => glyphs.has(g)))
      })) : fragments;
      const completed = completeTextGrid(core, free, true, null, model);
      if (!completed) continue;
      const { rows } = completed;
      const columns = parts.map(model.anchor);
      if (rows.length < 4) {
        trace?.reject(detector, 'fewer-than-four-rows-for-priority', {
          glyphs: rows.flatMap(row => row.parts.flatMap(part => part.glyphs)),
          rows: rows.map(row => row.line.y), columns
        });
        continue;
      }
      accepted.push({ rows, columns, details: { coreRows: core.length } });
      for (const { parts } of rows) for (const part of parts) {
        chunks.push(part);
        for (const glyph of part.glyphs) glyphs.add(glyph);
      }
    }
  }
  return { glyphs, chunks, accepted };
}

function positionedTextGrid(lines, owned, splitSpaces, trace, detector) {
  const free = lines.map(line => line.glyphs.filter(g => !owned.has(g))).filter(glyphs => glyphs.some(ink))
    .map(glyphs => lineOf(glyphs));
  const fragments = free.map(line => ({ line, parts: splitLineChunks([line], 0.25, splitSpaces) }));
  const rows = fragments
    .filter(({ parts }) => parts.length >= 4 && parts.every(part => part.right - part.x <= part.height * 3));
  const aligned = (previous, next) => {
    const { height, y } = previous.line;
    const step = next.line.y - y;
    return Math.abs(next.line.height - height) <= height * 0.08 && step >= height * 0.82 && step <= height * 1.6 &&
      next.parts.filter(part => previous.parts.some(other =>
        Math.abs(chunkCenter(part) - chunkCenter(other)) <= height * 0.35 ||
        Math.abs(chunkRight(part) - chunkRight(other)) <= height * 0.18)).length >= 4;
  };
  const detached = new Set();
  const overlapping = new Map();
  const positioned = [];
  const accepted = trace ? [] : null;
  if (rows.length < 3) trace?.reject(detector, 'fewer-than-three-eligible-seed-rows', {
    glyphs: fragments.flatMap(({ parts }) => parts.flatMap(part => part.glyphs)),
    counts: { baselineRows: fragments.length, seedRows: rows.length }
  });
  for (let i = 0; i < rows.length - 2; i++) {
    let j = i + 1;
    while (j < rows.length && aligned(rows[j - 1], rows[j])) j++;
    const core = rows.slice(i, j);
    const reject = trace && ((reason, candidate = core, phase = detector) => trace.reject(phase, reason, {
      glyphs: candidate.flatMap(row => row.parts.flatMap(part => part.glyphs)),
      rows: candidate.map(row => row.line.y)
    }));
    if (j - i < 3) {
      reject?.('fewer-than-three-consecutive-aligned-rows');
      continue;
    }
    if (core.some(row => row.line.glyphs.some(g => detached.has(g)))) {
      reject?.('overlaps-accepted-grid');
      continue;
    }
    const completed = completeTextGrid(core, fragments, splitSpaces,
      reject && (reason => reject(reason, core, detector + '-completion')));
    // A space can separate cells even when the measured gap is small. Use
    // those splits only when repeated rows confirm the same column positions.
    if (splitSpaces && !completed?.rows.some(({ parts }) => parts.slice(0, -1).some(part =>
      !ink(part.glyphs.at(-1))))) {
      reject?.('no-confirmed-space-separated-cells');
      continue;
    }
    const grid = completed?.rows ?? core;
    const larger = free.filter(line => line.height >= rows[i].line.height * 2.4 &&
      core.filter(row => overlaps(lineBounds(line), lineBounds(row.line))).length >= 2);
    const orders = grid.flatMap(row => row.parts.map(part => part.glyphs.find(ink).order));
    const displaced = completed && orders.some((order, k) => k > 0 && order < orders[k - 1]);
    if (!larger.length && !displaced && !completed?.hasSideText) {
      reject?.('no-large-overlap-draw-order-displacement-or-side-text', grid);
      continue;
    }
    const acceptedRows = accepted ? [] : null;
    for (const part of larger.flatMap(line => splitLineChunks([line], 0.9))) {
      overlapping.set(part.glyphs[0], lineOf(part.glyphs));
    }
    for (const row of grid) {
      const parts = row.parts.filter(part => !part.glyphs.some(g => detached.has(g)));
      if (parts.length) {
        const positionedRow = { ...row, parts };
        positioned.push(positionedRow);
        acceptedRows?.push(positionedRow);
      }
      for (const part of parts) for (const glyph of part.glyphs) detached.add(glyph);
    }
    if (acceptedRows?.length) {
      const reference = core.reduce((a, b) => a.parts.length >= b.parts.length ? a : b);
      accepted.push({ rows: acceptedRows, columns: reference.parts.map(chunkCenter),
        details: { coreRows: core.length, sideText: !!completed?.hasSideText, displaced: !!displaced,
          largerOverlap: !!larger.length } });
    }
    i = j - 1;
  }
  const decorations = [...overlapping.values()].flatMap(line => {
    const glyphs = line.glyphs.filter(g => !detached.has(g));
    return glyphs.some(ink) ? [lineOf(glyphs)] : [];
  }).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const line of decorations) for (const glyph of line.glyphs) detached.add(glyph);
  positioned.sort((a, b) => a.line.y - b.line.y || a.line.x - b.line.x);
  return { glyphs: detached, rows: positioned, chunks: [...decorations, ...positioned.flatMap(row => row.parts)], accepted };
}

function gridAccountsForTable(table, glyphs, grid) {
  const residual = [...glyphs].filter(glyph => ink(glyph) && !grid.glyphs.has(glyph));
  if (table.rows === 1) {
    return !residual.length || grid.rows.some(({ parts }) => {
      const matched = parts.filter(part => part.glyphs.every(glyph => !ink(glyph) || glyphs.has(glyph)));
      return matched.length >= 4 && (residual.every(glyph => end(glyph) <= parts[0].x) ||
        residual.every(glyph => glyph.x >= chunkRight(parts.at(-1))));
    });
  }
  // Several neighboring baselines can be inferred as one table with side
  // text. Require each inferred row to contribute cells to the grid.
  const matched = [];
  for (let row = 0; row < table.rows; row++) {
    const rowGlyphs = new Set(table.cells.filter(cell => cell.row === row).flatMap(cell => cell.glyphs));
    const gridRow = grid.rows.find(({ parts }) => parts.filter(part =>
      part.glyphs.every(glyph => !ink(glyph) || rowGlyphs.has(glyph))).length >= 2);
    if (!gridRow) return false;
    matched.push(gridRow);
  }
  const left = Math.min(...matched.map(({ parts }) => parts[0].x));
  const right = Math.max(...matched.map(({ parts }) => chunkRight(parts.at(-1))));
  return residual.every(glyph => end(glyph) <= left) || residual.every(glyph => glyph.x >= right);
}

function detachTextGrid(lines, tables, owned, splitSpaces = false, trace) {
  const detector = splitSpaces ? 'space-split-text-grid' : 'gap-split-text-grid';
  const candidates = new Map(tables.filter(table => table.positionedText && (splitSpaces || table.rows === 1) &&
    table.cells.every(cell => !cell.tables?.length))
    .map(table => [table, new Set(table.cells.flatMap(cell => cell.glyphs))]));
  const reportGrid = grid => {
    for (const { rows, columns, details } of grid.accepted ?? []) trace.grid(detector, rows, columns, details);
    return grid;
  };
  if (!candidates.size) return reportGrid(positionedTextGrid(lines, owned, splitSpaces, trace, detector));
  const available = new Set(owned);
  for (const glyphs of candidates.values()) for (const glyph of glyphs) available.delete(glyph);
  let grid;
  for (;;) {
    grid = positionedTextGrid(lines, available, splitSpaces, trace, detector);
    const unmatched = [...candidates].filter(([table, glyphs]) => !gridAccountsForTable(table, glyphs, grid));
    if (!unmatched.length) break;
    for (const [table, glyphs] of unmatched) {
      trace?.table(table, detector, 'retained', 'grid-does-not-account-for-every-table-row');
      candidates.delete(table);
      for (const glyph of glyphs) available.add(glyph);
    }
  }
  reportGrid(grid);
  for (const [table, glyphs] of candidates) {
    trace?.table(table, detector, 'replaced', 'grid-accounts-for-table');
    tables.splice(tables.indexOf(table), 1);
    for (const glyph of glyphs) owned.delete(glyph);
  }
  return grid;
}

const lineBounds = line => [line.x, line.y - line.height * 0.85, line.right, line.y + line.height * 0.15];

function positionedTextBox(chunk, page) {
  const x = Math.max(0, Math.floor(chunk.x));
  const top = Math.max(0, Math.round(chunk.y - chunk.height * 0.85));
  const right = Math.min(page.width, Math.ceil(chunk.right + Math.max(80, chunk.height * 0.4)));
  const bottom = Math.min(page.height, Math.ceil(chunk.y + chunk.height * 0.35));
  const p = paragraph([{ ...withSpaces(chunk), fixedPosition: true }], x, right, top, false, true, false);
  p.align = 'LEFT';
  p.inset = 0;
  p.rightInset = 0;
  p.indent = 0;
  p.before = 0;
  p.segments[0].x = 0;
  p.segments[0].vertical = 0;
  p.segments[0].width = Math.max(1, right - x);
  return {
    kind: 'rect', bounds: [x, top, Math.max(x + 100, right), Math.max(top + 100, bottom)],
    ratio: 0, fill: null, stroke: null, behind: false, paragraphs: [p]
  };
}

function prepareFixedPage(mupdf, source, rawPage, fonts, trace) {
  const maxDim = Math.max(rawPage.width, rawPage.height);
  const scale = maxDim > MAX_HWP_PAPER ? MAX_HWP_PAPER / maxDim : 1;
  const cleaned = { ...rawPage, graphics: rawPage.graphics.map(g => ({ ...g, headingRule: false })) };
  const page = scale < 1 ? scalePageData(cleaned, scale) : cleaned;
  const blends = blendedFills(page);
  const graphics = page.graphics.filter(g => !blends.graphicSet.has(g));
  const body = { ...page, graphics };
  const lines = baselineLines(page.glyphs);
  trace?.lines('fixed-baseline', lines);
  if (fonts) {
    assignLanguageFaces(lines, false);
    for (const glyph of page.glyphs) {
      glyph.outputAdvance = fonts.measure(glyph);
      if (glyph.char === '○' && glyph.inkWidth) glyph.outputInkWidth = fonts.circleWidth(glyph);
    }
  }
  const chunks = splitLineChunks(readingLines(lines));
  trace?.lines('fixed-text-boxes', chunks);
  applyTextDecorations(body, chunks);
  const visuals = restoreGraphics(mupdf, source, page, [], { diagrams: [], graphicSet: new Set(), glyphSet: new Set() }, blends);
  for (const shape of visuals.layer) shape.behind = true;
  ensureVisibleLightText(page.glyphs, visuals.layer);
  const textBoxes = chunks.map(chunk => positionedTextBox(chunk, page));
  return {
    ...page, ...visuals, fixedLayout: true, scaledBy: scale < 1 ? scale : undefined,
    textBoxes, lines: [], tables: [], owned: new Set()
  };
}

export function preparePage(mupdf, source, page, fonts, trace) {
  const oversized = Math.min(page.width, page.height) > A3_SHORT || Math.max(page.width, page.height) > A3_LONG;
  if (oversized) return prepareFixedPage(mupdf, source, page, fonts, trace);
  const diagramData = separateDiagrams(page);
  const artwork = page.graphics.filter(g => !diagramData.graphicSet.has(g));
  const blends = blendedFills({ ...page, graphics: artwork });
  const text = page.glyphs.filter(g => !diagramData.glyphSet.has(g));
  const graphics = artwork.filter(g => !blends.graphicSet.has(g));
  const body = { ...page, glyphs: text, graphics };
  const lines = baselineLines(text);
  trace?.lines('baseline', lines);
  if (fonts) {
    assignLanguageFaces(lines, page.width < page.height * 1.15);
    for (const glyph of page.glyphs) {
      glyph.outputAdvance = fonts.measure(glyph);
      if (glyph.char === '○' && glyph.inkWidth) glyph.outputInkWidth = fonts.circleWidth(glyph);
    }
  }
  markFontRuns(text, lines);
  let fragmentGrid;
  let remaining = lines;
  // 가림 사각형은 배경 그림으로 두되 원본 표의 테두리와 셀로 해석하지 않는다.
  const tableGraphics = graphics.filter(g => !g.maskBackground);
  const { tables, owned } = findTables({ ...body, graphics: tableGraphics.filter(g => !isRoundedGraphic(g)) },
    lines, tableGraphics, false, trace, occupied => {
      fragmentGrid = fragmentTextGrid(lines, occupied, trace);
      const { glyphs } = fragmentGrid;
      if (!glyphs.size) return null;
      remaining = baselineLines(text.filter(g => !glyphs.has(g)));
      return { glyphs, lines: remaining };
    });
  diagramData.diagrams = diagramData.diagrams.filter(diagram => {
    const table = diagramTable(diagram, trace);
    if (!table) return true;
    trace?.table(table, 'diagram-table');
    tables.push(table);
    return false;
  });
  if (countFreeChunks(lines, owned) > 150) {
    trace?.reject('flow-layout', 'more-than-150-free-chunks', { box: [0, 0, page.width, page.height] });
    return prepareFixedPage(mupdf, source, page, fonts, trace);
  }
  for (const { rows, columns, details } of fragmentGrid.accepted) {
    trace?.grid('fragment-text-grid', rows, columns, details);
  }
  const spacedGrid = detachTextGrid(remaining, tables, owned, true, trace);
  const available = spacedGrid.glyphs.size
    ? baselineLines(text.filter(g => !fragmentGrid.glyphs.has(g) && !spacedGrid.glyphs.has(g))) : remaining;
  const grid = detachTextGrid(available, tables, owned, false, trace);
  for (const glyph of fragmentGrid.glyphs) grid.glyphs.add(glyph);
  for (const glyph of spacedGrid.glyphs) grid.glyphs.add(glyph);
  applyTextDecorations(body, baselineLines(text.filter(g => !owned.has(g))));
  for (const table of tables) decorateCells(body, table);
  const visuals = restoreGraphics(mupdf, source, page, tables, diagramData, blends);
  ensureVisibleLightText(text, visuals.layer, cellOwners(tables));
  const flowLines = grid.glyphs.size ? baselineLines(text.filter(g => !grid.glyphs.has(g))) : lines;
  if (grid.glyphs.size) trace?.lines('after-text-grids', flowLines);
  const textBoxes = [...fragmentGrid.chunks, ...spacedGrid.chunks, ...grid.chunks].map(chunk => positionedTextBox(chunk, page));
  return { ...page, ...visuals, textBoxes: visuals.imagePage ? [] : textBoxes, lines: visuals.imagePage ? [] : flowLines,
    tables: visuals.imagePage ? [] : tables, owned };
}

export function prepareScanPage(page, scan, fonts, trace) {
  const glyphs = page.glyphs.filter(g => g.kind !== 'hidden').map(g => {
    const [a, b, c, d, e, f] = scan.matrix;
    return { ...g, x: Math.round(a * g.x + c * g.y + 100 * e),
      y: Math.round(b * g.x + d * g.y + 100 * f) };
  });
  for (const words of scan.lines) {
    const height = Math.max(100, Math.round(100 * median(words.map(({ rect }) => rect[3] - rect[1]))));
    const y = Math.round(100 * median(words.map(({ rect }) => rect[1])) + 0.85 * height);
    for (const { text, rect } of words) {
      const letters = [...text.trim()];
      const glyph = { kind: 'ocr', face: '함초롬바탕', height, dx: 1, dy: 0, bidi: 0, wmode: 0,
        font: 'scan', ratio: 100, bold: false, italic: false, substituted: false, color: '#000000', alpha: 1 };
      const advances = letters.map(char => fonts.measure({ ...glyph, char, advance: height * 0.65 }));
      const total = advances.reduce((sum, advance) => sum + advance, 0);
      const ratio = 10000 * (rect[2] - rect[0]) / total;
      let x = rect[0] * 100;
      for (const [i, char] of letters.entries()) {
        const advance = advances[i];
        glyphs.push({ ...glyph, char, x: Math.round(x), y, ratio, advance, outputAdvance: advance,
          order: glyphs.length, drawing: glyphs.length });
        x += advance * ratio / 100;
      }
    }
  }
  const { width, height, layer, graphics } = scan;
  const body = { width, height, graphics, glyphs };
  const lines = baselineLines(glyphs);
  trace?.lines('ocr-baseline', lines);
  const { tables, owned } = findTables(body, lines, graphics, true, trace);
  return { ...body, lines, tables, owned, layer, labels: [], ocrLayout: true };
}

function scanParagraphs(lines, left, right, top, inCell = false) {
  let bottom = 0;
  return lines.map(raw => {
    const line = withSpaces(raw);
    const p = paragraph([line], Math.max(left, line.x), right, top, false, inCell, false);
    const y = p.segments[0].vertical;
    p.before = Math.max(0, y - bottom);
    p.align = 'LEFT';
    p.inset = Math.max(0, Math.round(line.x - left));
    p.indent = 0;
    p.segments[0].x = p.inset;
    bottom = Math.max(y, bottom) + p.step;
    return p;
  });
}

function scanSection(pages, activity) {
  const { width, height } = pages[0];
  return {
    width, height, count: 1, gap: 0, columnWidth: width,
    margins: { left: 0, right: 0, top: 0, bottom: 0 },
    pages: pages.map(page => {
      activity?.();
      const lines = page.lines.map(line => line.glyphs.filter(g => !page.owned.has(g)))
        .filter(glyphs => glyphs.some(ink)).map(glyphs => lineOf(glyphs));
      const paragraphs = scanParagraphs(lines, 0, width, 0);
      for (const table of page.tables) {
        table.outsideFlow = true;
        table.floating = true;
        const anchor = paragraphs.findLast(p => p.segments?.[0].vertical <= table.box[1]) ?? paragraphs[0];
        const p = anchor || { runs: [], align: 'LEFT', inset: 0, indent: 0, before: 0, tabs: [],
          lineSpacing: { type: 'FIXED', value: 100 } };
        (p.anchoredTables ??= []).push(tableContent(table, false, true));
        if (!anchor) paragraphs.push(p);
      }
      return { paragraphs, floating: page.layer };
    })
  };
}

function fixedSection(pages) {
  const { width, height } = pages[0];
  return {
    width, height, count: 1, gap: 0, columnWidth: width,
    margins: { left: 0, right: 0, top: 0, bottom: 0 },
    pages: pages.map(page => ({
      paragraphs: [{ runs: [], align: 'LEFT', inset: 0, rightInset: 0, indent: 0, before: 0,
        lineSpacing: { type: 'FIXED', value: 100 }, tabs: [] }],
      floating: [...page.layer, ...page.textBoxes]
    }))
  };
}

export function layoutDocument(pages, activity, traces) {
  const groups = [];
  for (const page of pages) {
    const group = groups.at(-1);
    const prior = group?.[0];
    if (!prior || prior.width !== page.width || prior.height !== page.height ||
        prior.ocrLayout !== page.ocrLayout || !!prior.fixedLayout !== !!page.fixedLayout) groups.push([]);
    groups.at(-1).push(page);
  }
  let nextTrace = 0;
  return groups.map(group => {
    activity?.();
    const pageTraces = traces?.slice(nextTrace, nextTrace + group.length);
    nextTrace += group.length;
    return group[0].ocrLayout ? scanSection(group, activity) :
      group[0].fixedLayout ? fixedSection(group) : buildSection(group, activity, pageTraces);
  });
}
