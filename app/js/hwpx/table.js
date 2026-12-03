import { glyphWidth } from './extract.js';

const SNAP = 120;
const AXIS = 18;
const MIN_CELL = 200;
const mid = (a, b) => (a + b) / 2;
const fits = (a, b) => b[0] >= a[0] && b[1] >= a[1] && b[2] <= a[2] && b[3] <= a[3];
const area = ([x, y, r, b]) => (r - x) * (b - y);
const visible = g => g.char.trim() || g.picture;
function contains([left, top, right, bottom], g) {
  const x = g.x + glyphWidth(g) * 0.5;
  const y = g.y - g.height * 0.32;
  return left <= x && x < right && top <= y && y < bottom;
}

function collect(graphics) {
  const segments = [];
  const fills = [];
  function add(a, b, style, clip, filled = false) {
    for (const axis of [0, 1]) {
      if (Math.abs(a[1 - axis] - b[1 - axis]) > AXIS) continue;
      const cross = Math.round(mid(a[1 - axis], b[1 - axis]));
      const start = Math.max(clip[axis], Math.min(a[axis], b[axis]));
      const end = Math.min(clip[axis + 2], Math.max(a[axis], b[axis]));
      if (end - start < 10 || cross < clip[1 - axis] - AXIS || cross > clip[3 - axis] + AXIS) continue;
      segments.push({ axis, cross, start, end, style, filled });
    }
  }
  let filledRule;
  for (const graphic of graphics) {
    const { kind, commands, color, clip, alpha, width, bounds, dashes, drawing } = graphic;
    if (!commands || !alpha) continue;
    if (kind === 'stroke') {
      if (filledRule && filledRule.drawing + 1 === drawing && width <= filledRule.thin / 2 &&
          commands.length === filledRule.commands.length && commands.every(([op, x, y]) => op === 'Z' ||
            (op === 'M' || op === 'L') && filledRule.commands.some(([, px, py]) =>
              Math.abs(px - x) <= AXIS && Math.abs(py - y) <= AXIS))) continue;
      const polygon = commands.length > 16 && commands.filter(([op]) => op === 'M').length === 1;
      if (polygon && commands.some(([op, x, y], i) => {
        const prior = commands[i - 1];
        return op === 'C' || op === 'L' && prior && Math.abs(x - prior[1]) > AXIS && Math.abs(y - prior[2]) > AXIS;
      })) continue;
      const type = !dashes?.some(Boolean) ? 'SOLID' : dashes[0] * 100 <= Math.max(width * 1.8, 115) ? 'DOT' : 'DASH';
      let previous;
      let start;
      for (const [op, x, y, , , endX, endY] of commands) {
        if (op === 'M') start = previous = [x, y];
        else if (op === 'C') previous = [endX, endY];
        else if (op === 'L' || op === 'Z') {
          const next = op === 'Z' ? start : [x, y];
          if (previous && next) add(previous, next, { type, width, color }, clip);
          previous = next;
        }
      }
      continue;
    }
    if (kind !== 'fill' || !/^MLLLL?Z?$/.test(commands.map(([op]) => op).join(''))) continue;
    const [x, y, r, b] = bounds;
    // MuPDF bounds and transformed path points can round to neighboring hundredths of a point.
    if (!commands.every(([op, px, py]) => op === 'Z' ||
      Math.min(Math.abs(px - x), Math.abs(px - r)) <= 1 && Math.min(Math.abs(py - y), Math.abs(py - b)) <= 1)) continue;
    const w = r - x;
    const h = b - y;
    const thin = Math.min(w, h);
    const long = Math.max(w, h);
    if (thin > 0 && (thin <= SNAP && long >= thin * 4 || thin <= 160 && long >= thin * 8)) {
      const a = w > h ? [x, mid(y, b)] : [mid(x, r), y];
      const z = w > h ? [r, mid(y, b)] : [mid(x, r), b];
      add(a, z, { type: 'SOLID', width: thin, color }, clip, true);
      filledRule = { drawing, thin, commands };
    } else if (w >= MIN_CELL && h >= MIN_CELL) {
      const box = [Math.max(x, clip[0]), Math.max(y, clip[1]), Math.min(r, clip[2]), Math.min(b, clip[3])];
      fills.push({ box, color });
      if (color !== '#FFFFFF') {
        const corners = [[x, y], [r, y], [r, b], [x, b]];
        corners.forEach((point, i) => add(point, corners[(i + 1) % 4], null, clip));
      }
    }
  }
  return { segments, fills };
}

function bands(lines, tolerance) {
  const groups = [];
  for (const line of [...lines].sort((a, b) => a.cross - b.cross)) {
    const group = groups.at(-1);
    if (group && line.cross - group[0].cross <= tolerance) group.push(line);
    else groups.push([line]);
  }
  return groups;
}

function stitch(segments, axis) {
  const result = [];
  for (const band of bands(segments.filter(s => s.axis === axis), AXIS)) {
    band.sort((a, b) => a.start - b.start || b.end - a.end);
    let run;
    const flush = () => {
      if (!run || run.end - run.start < MIN_CELL) return;
      if (run.gaps >= 2 && run.style?.type === 'SOLID') {
        const dot = run.mark <= Math.max(30, run.style.width);
        run.style = { ...run.style, type: dot ? 'DOT' : 'DASH' };
      }
      result.push(run);
    };
    for (const line of band) {
      const gap = run ? line.start - run.end : Infinity;
      const short = line.end - line.start <= 360 && run?.mark <= 360;
      if (!run || Boolean(run.style) !== Boolean(line.style) || run.style?.color !== line.style?.color ||
        run.style?.type !== line.style?.type || Math.abs((run.style?.width ?? 0) - (line.style?.width ?? 0)) > 10 ||
        gap > (short ? 180 : 28)) {
        flush();
        run = { ...line, gaps: 0, mark: line.end - line.start };
      } else {
        if (gap > 28) run.gaps++;
        run.end = Math.max(run.end, line.end);
        run.filled ||= line.filled;
      }
    }
    flush();
  }
  return result.sort((a, b) => a.cross - b.cross);
}

function components(horizontal, vertical) {
  const all = [...horizontal, ...vertical];
  const parent = all.map((_, i) => i);
  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  const join = (a, b) => { parent[root(b)] = root(a); };
  const between = (n, a, b) => a - SNAP <= n && n <= b + SNAP;
  for (const [i, h] of horizontal.entries()) {
    for (const [j, v] of vertical.entries()) {
      if (between(h.cross, v.start, v.end) && between(v.cross, h.start, h.end)) join(i, j + horizontal.length);
    }
  }
  for (const [offset, list] of [[0, horizontal], [horizontal.length, vertical]]) {
    for (const [i, a] of list.entries()) {
      for (let j = i + 1; j < list.length && list[j].cross - a.cross <= SNAP; j++) {
        const b = list[j];
        if (a.start <= b.end + SNAP && b.start <= a.end + SNAP) join(i + offset, j + offset);
      }
    }
  }
  const groups = new Map();
  all.forEach((line, i) => {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  });
  return [...groups.values()];
}

function coordinates(lines) {
  return bands(lines, SNAP).map(group => {
    const weights = group.map(line => (line.end - line.start) * (line.style ? 1 : 0.2));
    return Math.round(group.reduce((sum, line, i) => sum + line.cross * weights[i], 0) /
      weights.reduce((sum, weight) => sum + weight, 0));
  });
}

function edge(lines, cross, start, end) {
  const length = line => Math.min(end, line.end) - Math.max(start, line.start);
  const marks = lines.filter(line => Math.abs(line.cross - cross) <= SNAP && length(line) > 10)
    .sort((a, b) => a.start - b.start);
  let covered = 0;
  let position = start;
  for (const line of marks) {
    const to = Math.min(end, line.end);
    covered += Math.max(0, to - Math.max(position, line.start));
    position = Math.max(position, to);
  }
  const width = end - start;
  if (covered < width * 0.65 || width - covered > Math.max(SNAP * 2, width * 0.16)) return null;
  const strokes = marks.filter(line => line.style).sort((a, b) => length(b) - length(a));
  const first = strokes.find(line => line.filled && length(line) >= width * 0.88 &&
    line.style.width >= (strokes[0]?.style.width ?? Infinity) * 1.3) ?? strokes[0];
  if (!first) return { style: null };
  const second = strokes.find(line => {
    const separation = Math.abs(line.cross - first.cross);
    const sharesInk = (first.filled || line.filled) && separation <= (first.style.width + line.style.width) / 2 + 18;
    return separation >= 25 && !sharesInk && line.style.color === first.style.color &&
      length(line) >= width * 0.8 && line.style.type === 'SOLID' && first.style.type === 'SOLID';
  });
  if (!second) return { style: first.style };
  const [a, b] = [first, second].sort((a, b) => a.cross - b.cross);
  const type = a.style.width > b.style.width * 1.7 ? 'THICK_SLIM' :
    b.style.width > a.style.width * 1.7 ? 'SLIM_THICK' : 'DOUBLE_SLIM';
  return { style: { ...first.style, type, width: b.cross - a.cross + mid(a.style.width, b.style.width) } };
}

function makeTable(xs, ys, horizontal, vertical, fills) {
  const rows = ys.length - 1;
  const columns = xs.length - 1;
  if (rows < 1 || columns < 1 || rows * columns > 12_000) return null;
  const h = ys.map(y => xs.slice(1).map((x, i) => edge(horizontal, y, xs[i], x)));
  const v = ys.slice(1).map((y, i) => xs.map(x => edge(vertical, x, ys[i], y)));
  const used = Array.from({ length: rows }, () => new Uint8Array(columns));
  const cells = [];
  const pick = edges => edges.find(item => item?.style)?.style ?? null;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      if (used[row][col]) continue;
      let right = col + 1;
      while (right < columns && !used[row][right] && !v[row][right]) right++;
      let bottom = row + 1;
      while (bottom < rows && !h[bottom].slice(col, right).some(Boolean) &&
        !used[bottom].slice(col, right).some(Boolean) && !v[bottom].slice(col + 1, right).some(Boolean) &&
        (col === 0 || v[bottom][col]) && (right === columns || v[bottom][right])) bottom++;
      for (let r = row; r < bottom; r++) used[r].fill(1, col, right);
      const box = [xs[col], ys[row], xs[right], ys[bottom]];
      const borders = {
        left: pick(v.slice(row, bottom).map(list => list[col])), right: pick(v.slice(row, bottom).map(list => list[right])),
        top: pick(h[row].slice(col, right)), bottom: pick(h[bottom].slice(col, right))
      };
      const fill = fills.findLast(({ box: [x, y, r, b] }) =>
        x <= box[0] + SNAP && y <= box[1] + SNAP && r >= box[2] - SNAP && b >= box[3] - SNAP &&
        (Math.abs(y - box[1]) <= SNAP && Math.abs(b - box[3]) <= SNAP ||
         Math.abs(x - box[0]) <= SNAP && Math.abs(r - box[2]) <= SNAP));
      const cellFill = fill && fill.color !== '#FFFFFF' ? fill.color : undefined;
      const hasInnerFill = cellFill && !Object.values(borders).some(Boolean) &&
        fills.some(f => f.color !== '#FFFFFF' && f.color !== cellFill &&
          fits([fill.box[0] - SNAP, fill.box[1] - SNAP, fill.box[2] + SNAP, fill.box[3] + SNAP], f.box) &&
          area(f.box) < area(fill.box) * 0.92 && overlapsBox(box, f.box));
      cells.push({ row, col, rowSpan: bottom - row, colSpan: right - col, box, borders, fill: hasInnerFill ? undefined : cellFill });
    }
  }
  return { rows, columns, cells, box: [xs[0], ys[0], xs.at(-1), ys.at(-1)] };
}

export function diagramTable({ nodes, graphics, labels, bounds }, trace) {
  const reject = trace && (reason => trace.reject('diagram-table', reason,
    { box: bounds, glyphs: labels.flatMap(label => label.glyphs) }));
  if (graphics.some(g => !g.commands || g.commands.some(([op, x, y], i) =>
    op === 'C' || op === 'L' && Math.abs(x - g.commands[i - 1][1]) > AXIS &&
      Math.abs(y - g.commands[i - 1][2]) > AXIS))) return reject?.('non-orthogonal-or-unsupported-graphics') ?? null;
  const { segments, fills } = collect(graphics);
  const rules = segments.filter(s => s.style);
  const near = (a, b) => Math.abs(a - b) <= SNAP;
  const connectors = rules.filter(s => !nodes.some(box =>
    (near(s.cross, box[1 - s.axis]) || near(s.cross, box[3 - s.axis])) &&
    s.start >= box[s.axis] - SNAP && s.end <= box[s.axis + 2] + SNAP));
  if (!connectors.length || rules.some(s => s.style.type !== 'SOLID')) return reject?.('no-connectors-or-nonsolid-rules') ?? null;
  const cuts = axis => {
    const positions = [...nodes.flatMap(box => [box[axis], box[axis + 2]]),
      ...connectors.flatMap(s => s.axis === axis ? [s.start, s.end] : [s.cross])];
    const result = [];
    for (const pos of positions.sort((a, b) => a - b)) {
      if (!result.length || !near(result.at(-1), pos)) result.push(pos);
    }
    return result;
  };
  const xs = cuts(0);
  const ys = cuts(1);
  const cols = xs.length - 1;
  const rows = ys.length - 1;
  if (rows * cols > 450) return reject?.('cell-count-limit') ?? null;
  const at = (cuts, n) => cuts.findIndex(v => near(v, n));
  const nodeCells = nodes.map(box => {
    const [col, row, right, bottom] = [at(xs, box[0]), at(ys, box[1]), at(xs, box[2]), at(ys, box[3])];
    return { col, row, colSpan: right - col, rowSpan: bottom - row,
      box: [xs[col], ys[row], xs[right], ys[bottom]] };
  });
  if (nodeCells.some((cell, i) => cell.colSpan < 1 || cell.rowSpan < 1 ||
    nodeCells.slice(0, i).some(other => overlapsBox(cell.box, other.box)))) return reject?.('invalid-or-overlapping-cells') ?? null;
  const horizontal = stitch(rules, 0);
  const vertical = stitch(rules, 1);
  const h = (y, a, b) => edge(horizontal, y, a, b)?.style;
  const v = (x, a, b) => edge(vertical, x, a, b)?.style;
  for (const cell of nodeCells) {
    const [x, y, right, bottom] = cell.box;
    cell.borders = { left: v(x, y, bottom), right: v(right, y, bottom),
      top: h(y, x, right), bottom: h(bottom, x, right) };
    const fill = fills.findLast(f => f.box.every((p, i) => near(p, cell.box[i])));
    cell.fill = fill && fill.color !== '#FFFFFF' ? fill.color : undefined;
    if (!cell.fill && !Object.values(cell.borders).every(Boolean)) return reject?.('cell-without-fill-or-complete-border') ?? null;
    cell.glyphs = labels.filter(label => label.bounds.every((p, i) => near(p, cell.box[i])))
      .flatMap(label => label.glyphs);
  }
  const cells = [...nodeCells];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (nodeCells.some(cell => cell.row <= row && row < cell.row + cell.rowSpan &&
        cell.col <= col && col < cell.col + cell.colSpan)) continue;
      const [x, y, right, bottom] = [xs[col], ys[row], xs[col + 1], ys[row + 1]];
      cells.push({ row, col, rowSpan: 1, colSpan: 1, box: [x, y, right, bottom], glyphs: [],
        borders: { left: v(x, y, bottom), top: h(y, x, right),
          right: col === cols - 1 ? v(right, y, bottom) : undefined,
          bottom: row === rows - 1 ? h(bottom, x, right) : undefined } });
    }
  }
  const order = Math.min(...labels.flatMap(label => label.glyphs.map(g => g.order)));
  return { box: [xs[0], ys[0], xs.at(-1), ys.at(-1)], rows, columns: cols,
    cells: cells.sort((a, b) => a.row - b.row || a.col - b.col), order, diagram: true };
}

function overlapsBox(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function inferRowBoundaries(table, glyphs) {
  if (table.rows < 3 || table.columns < 4) return [];
  const heights = [...new Set(table.cells.filter(c => c.rowSpan === 1).map(c => c.box[3] - c.box[1]))]
    .sort((a, b) => a - b);
  if (heights.length < 3) return [];
  const typical = heights[Math.floor((heights.length - 1) / 2)];
  const lines = [];
  for (let row = 0; row < table.rows; row++) {
    const cells = table.cells.filter(c => c.row === row && c.rowSpan === 1 && c.colSpan === 1);
    if (cells.length < Math.max(4, table.columns * 0.6)) continue;
    const [left, top, , bottom] = cells[0].box;
    if (bottom - top < typical * 1.65 || bottom - top > typical * 2.35) continue;
    const split = Math.round(mid(top, bottom));
    const support = cells.filter(cell => {
      const content = glyphs.filter(g => visible(g) && contains(cell.box, g));
      const above = content.filter(g => g.y - g.height * 0.32 < split);
      const below = content.filter(g => g.y - g.height * 0.32 >= split);
      return above.length && below.length && above.length <= 8 && below.length <= 8 &&
        Math.min(...below.map(g => g.y)) - Math.max(...above.map(g => g.y)) >= typical * 0.57;
    }).length;
    if (support >= Math.max(4, cells.length * 0.65)) {
      lines.push({ axis: 0, cross: split, start: left, end: cells.at(-1).box[2], style: null });
    }
  }
  return lines;
}

function ruled(group, fills, glyphs, allowBlank = false, trace) {
  const horizontal = group.filter(line => line.axis === 0);
  const vertical = group.filter(line => line.axis === 1);
  if (horizontal.length < 2 || !vertical.length) {
    if (trace) {
      const xs = group.flatMap(line => line.axis === 0 ? [line.start, line.end] : [line.cross]);
      const ys = group.flatMap(line => line.axis === 1 ? [line.start, line.end] : [line.cross]);
      trace.reject('ruled-table', 'fewer-than-two-horizontal-rules-or-no-vertical-rule',
        { box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
    }
    return null;
  }
  const ys = coordinates(horizontal);
  const xs = coordinates(vertical);
  for (const x of [Math.min(...horizontal.map(l => l.start)), Math.max(...horizontal.map(l => l.end))]) {
    if (!xs.some(at => Math.abs(at - x) <= SNAP) &&
      horizontal.filter(l => Math.abs(l.start - x) <= SNAP || Math.abs(l.end - x) <= SNAP).length >= 2) xs.push(x);
  }
  xs.sort((a, b) => a - b);
  const reject = trace && (reason => trace.reject('ruled-table', reason, {
    columns: xs, rows: ys, box: [xs[0], ys[0], xs.at(-1), ys.at(-1)]
  }));
  if (xs.length < 2 || ys.length < 2 || xs.at(-1) - xs[0] < 850 || ys.at(-1) - ys[0] < 450) {
    return reject?.('insufficient-boundaries-or-minimum-size') ?? null;
  }
  if (!edge(horizontal, ys[0], xs[0], xs.at(-1)) || !edge(horizontal, ys.at(-1), xs[0], xs.at(-1))) {
    return reject?.('incomplete-top-or-bottom-edge') ?? null;
  }
  let table = makeTable(xs, ys, horizontal, vertical, fills);
  if (!table) return reject?.('invalid-cell-count') ?? null;
  if (!(allowBlank && table.cells.length > 1) && !glyphs.some(g => visible(g) && contains(table.box, g))) {
    return reject?.('no-visible-glyphs') ?? null;
  }
  const inferred = inferRowBoundaries(table, glyphs);
  if (inferred.length) table = makeTable(xs, [...ys, ...inferred.map(line => line.cross)].sort((a, b) => a - b),
    [...horizontal, ...inferred], vertical, fills) || table;
  const [first] = table.cells;
  if (table.cells.length === 1 && !first.fill && !Object.values(first.borders).every(Boolean)) {
    return reject?.('single-cell-without-fill-or-complete-border') ?? null;
  }
  return table;
}

function columnsWithoutRules(box, glyphs, ys) {
  const ink = glyphs.filter(g => visible(g) && contains(box, g)).sort((a, b) => a.x - b.x);
  if (!ink.length) return [];
  const size = ink[Math.floor(ink.length / 2)].height;
  const columns = [];
  let right = ink[0].x;
  for (const g of ink) {
    if (g.x - right >= size * 0.63) {
      const cross = Math.round(mid(right, g.x));
      const support = ys.slice(1).filter((bottom, i) => {
        const row = ink.filter(g => g.y - g.height * 0.32 >= ys[i] && g.y - g.height * 0.32 < bottom);
        return row.some(g => g.x < cross) && row.some(g => g.x > cross);
      });
      if (support.length >= Math.max(2, Math.ceil((ys.length - 1) * 0.6))) {
        columns.push({ axis: 1, cross, start: box[1], end: box[3], style: null });
      }
    }
    right = Math.max(right, g.x + glyphWidth(g));
  }
  return columns.length <= 8 ? columns : [];
}

function horizontalFrames(horizontal, vertical, tables, glyphs, trace) {
  const added = [];
  const long = horizontal.filter(line => line.style && line.end - line.start >= 5000);
  for (const [i, top] of long.entries()) {
    const width = top.end - top.start;
    const bottom = long.slice(i + 1).find(line => line.cross > top.cross + 600 &&
      line.cross - top.cross <= width * 1.25 && Math.abs(top.start - line.start) <= SNAP &&
      Math.abs(top.end - line.end) <= SNAP && top.style.type === line.style.type &&
      top.style.color === line.style.color && Math.abs(top.style.width - line.style.width) <= 12);
    if (!bottom) continue;
    const box = [top.start, top.cross, top.end, bottom.cross];
    const reject = trace && (reason => trace.reject('horizontal-frame-table', reason, { box }));
    if (top.style.width < 65 && top.style.type === 'SOLID' &&
      (bottom.cross - top.cross > width * 0.14 || bottom.cross - top.cross > 3500)) {
      reject?.('thin-solid-frame-too-tall');
      continue;
    }
    if (vertical.some(line => (Math.abs(line.cross - box[0]) <= SNAP * 2 || Math.abs(line.cross - box[2]) <= SNAP * 2) &&
      ((Math.abs(line.end - box[1]) <= SNAP && line.start < box[1] - SNAP) ||
       (Math.abs(line.end - box[3]) <= SNAP && line.start > box[1] + SNAP)))) {
      reject?.('conflicting-vertical-rule');
      continue;
    }
    if ([...tables, ...added].some(table => {
      const other = table.box;
      const intersection = [Math.max(box[0], other[0]), Math.max(box[1], other[1]),
        Math.min(box[2], other[2]), Math.min(box[3], other[3])];
      return intersection[0] < intersection[2] - SNAP && intersection[1] < intersection[3] - SNAP;
    })) {
      reject?.('overlaps-existing-table');
      continue;
    }
    if (!glyphs.some(g => visible(g) && contains(box, g))) {
      reject?.('no-visible-glyphs');
      continue;
    }
    const atSide = vertical.filter(line => (Math.abs(line.cross - box[0]) <= SNAP || Math.abs(line.cross - box[2]) <= SNAP) &&
      line.start <= box[1] + SNAP && line.end >= box[3] - SNAP);
    const boundaries = horizontal.filter(line => (Math.abs(line.cross - top.cross) <= SNAP ||
      Math.abs(line.cross - bottom.cross) <= SNAP) &&
      Math.abs(line.start - top.start) <= SNAP && Math.abs(line.end - top.end) <= SNAP);
    const interior = horizontal.filter(line => line.style && line.cross > top.cross + 450 &&
      line.cross < bottom.cross - 450 && line.start >= top.start - SNAP && line.end <= top.end + SNAP);
    const rows = coordinates(interior).filter(y => edge(interior, y, top.start, top.end));
    const grid = !atSide.length && rows.length >= 2;
    const ys = grid ? [box[1], ...rows, box[3]] : [box[1], box[3]];
    const columns = grid ? columnsWithoutRules(box, glyphs, ys) : [];
    const table = makeTable([box[0], ...columns.map(line => line.cross), box[2]], ys,
      grid ? [...boundaries, ...interior] : boundaries, [...atSide, ...columns], []);
    if (table) added.push(table);
    else reject?.('invalid-cell-count');
  }
  return added;
}

function fractions(horizontal, tables, lines, trace) {
  const result = [];
  for (const rule of horizontal) {
    if (!rule.filled || rule.style?.type !== 'SOLID') continue;
    const { start, end, cross, style } = rule;
    const width = end - start;
    const onBorder = tables.some(table => table.cells.some(cell =>
      Math.min(cell.box[2], end) - Math.max(cell.box[0], start) >= width * 0.8 &&
      (cell.borders.top && Math.abs(cell.box[1] - cross) <= SNAP ||
        cell.borders.bottom && Math.abs(cell.box[3] - cross) <= SNAP)));
    if (onBorder) continue;
    const parent = tables.some(table => table.cells.some(cell =>
      fits(cell.box, [start - SNAP, cross - 500, end + SNAP, cross + 500])));
    if (!parent) continue;
    const reject = trace && (reason => trace.reject('fraction-table', reason, { box: [start, cross, end, cross] }));
    const candidates = lines.flatMap(line => {
      if (Math.abs(line.y - cross) > line.height * 1.65 || width < line.height * 3.5) return [];
      const glyphs = line.glyphs.filter(g => visible(g) && g.x >= start - 50 && g.x + glyphWidth(g) <= end + 50);
      if (glyphs.length < 2) return [];
      const x = leftInk(glyphs);
      const right = rightInk(glyphs);
      if (right - x < width * 0.2 || Math.abs(mid(x, right) - mid(start, end)) > width * 0.16) return [];
      return [{ line, glyphs }];
    });
    const numerator = candidates.find(({ line }) => line.y <= cross - line.height * 0.18);
    const denominator = candidates.find(({ line }) => line.y >= cross + line.height * 0.68);
    if (!numerator || !denominator ||
        Math.abs(mid(leftInk(numerator.glyphs), rightInk(numerator.glyphs)) -
          mid(leftInk(denominator.glyphs), rightInk(denominator.glyphs))) > width * 0.14) {
      reject?.('missing-or-misaligned-fraction-rows');
      continue;
    }
    const top = Math.round(numerator.line.y - numerator.line.height);
    const bottom = Math.round(denominator.line.y + denominator.line.height * 0.22);
    const box = [start, top, end, bottom];
    if (result.some(table => overlapsBox(box, table.box))) {
      reject?.('overlaps-existing-fraction');
      continue;
    }
    result.push({ rows: 2, columns: 1, box, textLayout: true, cells: [
      { box: [start, top, end, cross], row: 0, col: 0, rowSpan: 1, colSpan: 1,
        borders: { bottom: style }, glyphs: numerator.glyphs },
      { box: [start, cross, end, bottom], row: 1, col: 0, rowSpan: 1, colSpan: 1,
        borders: { top: style }, glyphs: denominator.glyphs }
    ] });
  }
  return result;
}

function interruptedFrames(horizontal, vertical, tables, glyphs, fills, trace) {
  const frames = [];
  for (const left of vertical.filter(line => line.style && line.end - line.start >= 3500)) {
    const right = vertical.find(line => line.cross - left.cross >= 6000 && line.style &&
      Math.abs(line.start - left.start) <= SNAP && Math.abs(line.end - left.end) <= SNAP);
    if (!right) continue;
    const box = [left.cross, left.start, right.cross, left.end];
    const reject = trace && (reason => trace.reject('interrupted-frame-table', reason, { box }));
    if (tables.some(table => table.box.every((at, i) => Math.abs(at - box[i]) <= SNAP))) {
      reject?.('duplicates-existing-table');
      continue;
    }
    const width = right.cross - left.cross;
    const top = horizontal.filter(line => line.style && Math.abs(line.cross - left.start) <= SNAP &&
      line.start >= left.cross - SNAP && line.end <= right.cross + SNAP);
    if (top.length < 2 || top.reduce((total, line) => total + line.end - line.start, 0) < width * 0.55 ||
      !edge(horizontal, left.end, left.cross, right.cross)) {
      reject?.('insufficient-interrupted-top-or-bottom-edge');
      continue;
    }
    if (!tables.some(table => fits(box, table.box)) || !glyphs.some(g => visible(g) && contains(box, g))) {
      reject?.('no-contained-table-or-visible-glyphs');
      continue;
    }
    const cap = fills.find(({ box: [x, y, end, bottom] }) => x > box[0] + SNAP && end < box[2] - SNAP &&
      y < box[1] && bottom > box[1] + SNAP && bottom - y < (box[3] - box[1]) * 0.2 &&
      top.some(rule => Math.abs(rule.end - x) <= SNAP) && top.some(rule => Math.abs(rule.start - end) <= SNAP));
    if (cap) {
      const [x, y, end, bottom] = cap.box;
      const solid = top[0].style;
      const cells = [
        { row: 0, col: 0, rowSpan: 1, colSpan: 1, box: [box[0], y, x, box[1]], borders: { bottom: solid } },
        { row: 0, col: 1, rowSpan: 2, colSpan: 1, box: [x, y, end, bottom], borders: {}, fill: cap.color },
        { row: 0, col: 2, rowSpan: 1, colSpan: 1, box: [end, y, box[2], box[1]], borders: { bottom: solid } },
        { row: 1, col: 0, rowSpan: 1, colSpan: 1, box: [box[0], box[1], x, bottom], borders: { left: left.style } },
        { row: 1, col: 2, rowSpan: 1, colSpan: 1, box: [end, box[1], box[2], bottom], borders: { right: right.style } },
        { row: 2, col: 0, rowSpan: 1, colSpan: 3, box: [box[0], bottom, box[2], box[3]],
          borders: { left: left.style, right: right.style, bottom: edge(horizontal, box[3], box[0], box[2])?.style } }
      ];
      frames.push({ rows: 3, columns: 3, cells, box: [box[0], y, box[2], box[3]] });
    } else {
      const table = makeTable([left.cross, right.cross], [left.start, left.end], horizontal, [left, right], []);
      if (!table) {
        reject?.('invalid-cell-count');
        continue;
      }
      table.cells[0].borders.top = top[0].style;
      frames.push(table);
    }
  }
  return frames;
}

function attachTitle(table, lines, page, horizontal) {
  const [x, top, right] = table.box;
  if (top > page.height * 0.17 || table.rows < 8 || table.columns < 3 || right - x < page.width * 0.7) return table;
  const title = lines.find(line => line.y < top && top - line.y < line.height * 0.64 &&
    line.height > (table.cells[0].box[3] - top) * 0.59 &&
    Math.abs(mid(line.x, line.right) - mid(x, right)) <= (right - x) * 0.08 &&
    horizontal.some(rule => rule.cross > line.y && rule.cross < top && rule.start > x && rule.end < right &&
      rule.end - rule.start >= (line.right - line.x) * 0.8));
  if (!title) return table;
  const width = right - x;
  const titleTop = Math.max(0, Math.round(title.y - title.height * 0.91));
  const first = { row: 0, col: 0, rowSpan: 1, colSpan: table.columns,
    box: [x, titleTop, right, top], borders: { bottom: edge(horizontal, top, x, x + width)?.style } };
  return { ...table, rows: table.rows + 1, box: [x, titleTop, right, table.box[3]],
    cells: [first, ...table.cells.map(cell => ({ ...cell, row: cell.row + 1 }))] };
}

function bannerTables(page, lines, horizontal, vertical, tables, trace) {
  const result = [];
  for (const graphic of page.graphics) {
    if (graphic.kind !== 'image') continue;
    const [left, top, right, bottom] = graphic.bounds;
    const width = right - left;
    const height = bottom - top;
    if (height < 500 || width < height * 7 || width < page.width * 0.24) continue;
    const reject = trace && (reason => trace.reject('banner-table', reason, { box: graphic.bounds }));
    if (result.some(item => item.box.every((at, i) => Math.abs(at - graphic.bounds[i]) <= SNAP)) ||
      tables.some(item => fits(item.box, graphic.bounds))) {
      reject?.('duplicate-or-inside-existing-table');
      continue;
    }
    const rows = lines.map(line => line.glyphs.filter(g => visible(g) && contains(graphic.bounds, g))).filter(row => row.length);
    if (rows.length !== 1 || rows[0].length < 2 || rows[0].length > 38) {
      reject?.('unexpected-text-row-or-glyph-count');
      continue;
    }
    const row = rows[0];
    if (height < row[0].height * 0.9 || height > row[0].height * 3.5 || row[0].x - left > width * 0.15) {
      reject?.('text-height-or-left-inset-out-of-range');
      continue;
    }
    const index = row.findIndex((g, i) => i && g.x - row[i - 1].x - glyphWidth(row[i - 1]) >= g.height * 0.48);
    if (index < 1 || index > 3 || row[index].x - left > width * 0.3) {
      reject?.('no-valid-text-column-break');
      continue;
    }
    const split = Math.round(mid(row[index].x, row[index - 1].x + glyphWidth(row[index - 1])));
    const rule = horizontal.filter(line => (Math.abs(line.cross - top) <= SNAP || Math.abs(line.cross - bottom) <= SNAP) &&
      line.start >= left - SNAP && line.end <= right + SNAP);
    const side = vertical.filter(line => (Math.abs(line.cross - left) <= SNAP || Math.abs(line.cross - right) <= SNAP) &&
      line.start <= top + SNAP && line.end >= bottom - SNAP);
    if (!rule.length || !side.length) {
      reject?.('no-horizontal-rule-or-side-rule');
      continue;
    }
    const table = makeTable([left, split, right], [top, bottom], rule, [...side,
      { axis: 1, cross: split, start: top, end: bottom, style: null }], []);
    if (table) {
      const marks = page.graphics.filter(g => g.kind === 'stroke' && g.commands?.length === 2 &&
        g.width >= height * 0.08 && g.bounds[0] >= left - SNAP * 2 && g.bounds[2] <= right + SNAP * 3 &&
        Math.abs(mid(g.bounds[1], g.bounds[3]) - bottom) <= SNAP);
      if (marks.length) {
        for (const g of marks) g.headingRule = true;
        for (const cell of table.cells) delete cell.borders.bottom;
        table.fixedTextRows = [0];
      }
      result.push(table);
    } else reject?.('invalid-cell-count');
  }
  return result;
}

function extendLabels(tables, horizontal, lines) {
  return tables.map(table => {
    const [left, top, right, bottom] = table.box;
    if (table.cells.length !== 1 || right - left > 2850 || bottom - top > 2650 || !table.cells[0].fill) return table;
    const underline = horizontal.find(line => line.style && Math.abs(line.cross - bottom) <= SNAP &&
      line.start >= right + 80 && line.start - right <= 950 && line.end - line.start >= 6000);
    if (!underline) return table;
    const title = lines.find(line => line.y >= top && line.y < bottom &&
      line.glyphs.some(g => visible(g) && contains(table.box, g)));
    const next = title?.glyphs.filter(g => visible(g) && g.x >= right && g.x < underline.end) || [];
    if (!next.length || next[0].x - right > 1300) return table;
    const last = next.at(-1);
    const split = Math.min(underline.end - MIN_CELL, Math.round(last.x + glyphWidth(last) + Math.max(120, last.height * 0.15)));
    if (last.x + glyphWidth(last) > split + 80) return table;
    return { ...table, columns: 3, headingRule: underline, box: [left, top, underline.end, bottom], cells: [
      table.cells[0],
      { row: 0, col: 1, rowSpan: 1, colSpan: 1, box: [right, top, split, bottom], borders: {} },
      { row: 0, col: 2, rowSpan: 1, colSpan: 1, box: [split, top, underline.end, bottom], borders: {} }
    ] };
  });
}

function borderless(lines, occupied, blocked, trace) {
  const rows = lines.map(line => {
    const groups = [];
    for (const g of line.glyphs) {
      if (!visible(g) || occupied.has(g) || Math.abs(g.dy) > 0.2) continue;
      const group = groups.at(-1);
      const previous = group?.at(-1);
      if (!previous || g.x - previous.x - glyphWidth(previous) > line.height * 1.6) groups.push([g]);
      else group.push(g);
    }
    return groups.length >= 2 && groups.length <= 8 && groups.every(g => g.length <= 22) ? { line, groups } : null;
  });
  const tables = [];
  for (let i = 0; i + 2 < rows.length; i++) {
    const first = rows[i];
    if (!first) continue;
    const { groups, line } = first;
    const run = [first];
    let stop = 'end-of-page';
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j];
      if (!next || next.groups.length !== groups.length) {
        stop = 'column-count-changed';
        break;
      }
      const step = next.line.y - run.at(-1).line.y;
      if (step > line.height * 2.4 || step < line.height * 0.77) {
        stop = 'row-gap-out-of-range';
        break;
      }
      if (!next.groups.every((g, k) => Math.abs(g[0].x - groups[k][0].x) <= SNAP)) {
        stop = 'columns-do-not-align';
        break;
      }
      run.push(next);
    }
    if (run.length < 3) {
      trace?.reject('borderless-table', 'fewer-than-three-rows/' + stop,
        { glyphs: run.flatMap(row => row.groups.flat()), rows: run.map(row => row.line.y) });
      continue;
    }
    const xs = [groups[0][0].x - SNAP, ...groups.slice(1).map((g, k) =>
      Math.round(mid(g[0].x, Math.max(...run.map(({ groups }) => {
        const last = groups[k].at(-1);
        return last.x + glyphWidth(last);
      }))))), Math.ceil(Math.max(...run.map(({ line }) => line.right))) + SNAP];
    if (xs.some((x, k) => k && x - xs[k - 1] < MIN_CELL)) {
      trace?.reject('borderless-table', 'column-below-minimum-width',
        { glyphs: run.flatMap(row => row.groups.flat()), columns: xs });
      continue;
    }
    const ys = [line.y - line.height, ...run.slice(1).map((r, k) =>
      Math.round(mid(run[k].line.y + line.height * 0.2, r.line.y - r.line.height * 0.8))),
    run.at(-1).line.y + Math.round(line.height * 0.28)];
    const box = [xs[0], ys[0], xs.at(-1), ys.at(-1)];
    if (blocked.some(t => t.box[0] < box[2] && t.box[2] > box[0] && t.box[1] < box[3] && t.box[3] > box[1])) {
      trace?.reject('borderless-table', 'overlaps-existing-table', { box, columns: xs, rows: ys });
      continue;
    }
    const cells = ys.slice(1).flatMap((y, row) => xs.slice(1).map((x, col) => ({
      row, col, rowSpan: 1, colSpan: 1, box: [xs[col], ys[row], x, y], borders: {}
    })));
    tables.push({ rows: run.length, columns: xs.length - 1, box, cells });
    i += run.length - 1;
  }
  return tables;
}

const leftInk = glyphs => Math.min(...glyphs.filter(visible).map(g => g.x));
const rightInk = glyphs => Math.max(...glyphs.filter(visible).map(g => g.x + glyphWidth(g)));
const textOf = glyphs => glyphs.map(g => g.char).join('').trim();
const rowTop = glyphs => Math.min(...glyphs.filter(visible).map(g => g.y - g.height * 0.85));
const rowBottom = glyphs => Math.max(...glyphs.filter(visible).map(g => g.y + g.height * 0.22));

function textGroups(glyphs, threshold) {
  const parts = [];
  let right = -Infinity;
  for (const g of [...glyphs].filter(visible).sort((a, b) => a.x - b.x || a.order - b.order)) {
    if (g.x - right > threshold) parts.push([]);
    parts.at(-1).push(g);
    right = Math.max(right, g.x + glyphWidth(g));
  }
  for (const part of parts) {
    const [left, right] = [part[0].x, part.at(-1).x];
    part.push(...glyphs.filter(g => !visible(g) && g.x > left && g.x < right));
    part.sort((a, b) => a.x - b.x || a.order - b.order);
  }
  return parts;
}

function postalGroups(glyphs, size) {
  const ordered = [...glyphs].sort((a, b) => a.order - b.order);
  const site = ordered.findIndex((g, i) => g.char === '/' &&
    /^\/\s*(?:https?:\/\/|www\.)/iu.test(textOf(ordered.slice(i, i + 14))));
  if (site < 1) return textGroups(glyphs, size * 1.35);
  const address = textGroups(ordered.slice(0, site), size * 1.35);
  const url = ordered.slice(site);
  return leftInk(url) >= rightInk(address.at(-1)) ? [...address, url] : textGroups(glyphs, size * 1.35);
}

function textTable(rows, page, { form = false, trace, detector } = {}) {
  const ink = rows.map(parts => parts.flat());
  const left = Math.max(0, Math.floor(Math.min(...ink.map(leftInk)) - 40));
  const right = Math.min(page.width, Math.ceil(Math.max(...ink.map(rightInk)) + 180));
  const breaks = rows.map(parts => parts.slice(1).map((part, i) =>
    Math.round(mid(rightInk(parts[i]), leftInk(part)))));
  const xs = [left, ...new Set(breaks.flat().sort((a, b) => a - b)), right];
  const ys = [Math.max(0, Math.floor(rowTop(ink[0]))),
    ...ink.slice(1).map((row, i) => Math.round(mid(rowBottom(ink[i]), rowTop(row)))),
    Math.min(page.height, Math.ceil(rowBottom(ink.at(-1)) + 70))];
  const reject = trace && (reason => trace.reject(detector, reason, { glyphs: ink.flat(), columns: xs, rows: ys }));
  if (xs.length > 40 || rows.length * (xs.length - 1) > 280) return reject?.('column-or-cell-count-limit') ?? null;
  if (ys.some((v, i) => i && v <= ys[i - 1])) return reject?.('non-increasing-row-boundaries') ?? null;
  const cells = rows.flatMap((parts, row) => {
    const cuts = [left, ...breaks[row], right];
    return parts.map((part, i) => {
      const col = xs.indexOf(cuts[i]);
      return { col, row, colSpan: xs.indexOf(cuts[i + 1]) - col, rowSpan: 1,
        box: [cuts[i], ys[row], cuts[i + 1], ys[row + 1]], borders: {},
        glyphs: [...part].sort((a, b) => a.order - b.order) };
    });
  });
  if (cells.some(cell => cell.colSpan < 1)) return reject?.('empty-or-inverted-column-span') ?? null;
  return { rows: rows.length, columns: xs.length - 1, cells, form, textLayout: true,
    order: Math.min(...ink.flat().map(g => g.order)), box: [left, ys[0], right, ys.at(-1)] };
}

function headingLabels(page, lines, blocked, artwork, trace) {
  const tables = [];
  const groups = lines.flatMap(line => textGroups(line.glyphs, line.height * 3).map(part => ({
    height: line.height, part
  })));
  for (const { height, part } of groups) {
    const glyphs = part.filter(visible);
    const split = glyphs.findIndex(g => g.color !== '#FFFFFF');
    if (split < 1 || split > 4 || glyphs.length - split < 2) continue;
    const detector = 'heading-label-table';
    const reject = trace && (reason => trace.reject(detector, reason, { glyphs }));
    const label = glyphs.slice(0, split);
    const title = glyphs.slice(split);
    if (!/\p{Nd}$/u.test(textOf(label)) || !title.some(g => /\p{L}/u.test(g.char))) {
      reject?.('unexpected-label-or-title-character-class');
      continue;
    }
    const badge = artwork.find(g => {
      const [x, top, right, bottom] = g.bounds;
      return (g.kind === 'image' || g.kind === 'fill' && g.color !== '#FFFFFF') &&
        right - x < height * 5 && bottom - top >= height * 0.9 &&
        bottom - top < height * 2.6 && title[0].x >= right - 30 &&
        title[0].x - right < height * 1.6 &&
        label.every(letter => contains(g.bounds, letter));
    });
    if (!badge) {
      reject?.('no-matching-badge-artwork');
      continue;
    }
    if (glyphs.some(g => blocked.some(t => contains(t.box, g)))) {
      reject?.('glyphs-inside-existing-table');
      continue;
    }
    const parts = [part.filter(g => g.x <= label.at(-1).x), part.filter(g => g.x >= title[0].x)];
    const table = textTable([parts], page, { trace, detector });
    if (table) tables.push({ ...table, fixedTextRows: [0] });
  }
  return tables;
}

function approvalColumns(approval, size) {
  const parts = approval.flatMap(line => textGroups(line.glyphs, size * 0.63))
    .sort((a, b) => leftInk(a) - leftInk(b));
  const columns = [];
  for (const part of parts) {
    const previous = columns.at(-1);
    if (previous && leftInk(part) < rightInk(previous) + size * 0.08) previous.push(...part);
    else columns.push(part);
  }
  return columns;
}

function officialForm(page, lines, blocked, trace) {
  const tables = [];
  const detector = 'official-form-table';
  const labels = lines.map(l => textOf(l.glyphs).replace(/\s/gu, ''));
  const recipient = labels.findIndex((text, i) => /^수신/u.test(text) && lines[i].y < page.height * 0.29 &&
    /^\(?경유\)?/u.test(labels[i + 1] || '') && /^제목/u.test(labels[i + 2] || '') &&
    Math.abs(lines[i].x - lines[i + 2].x) < lines[i].height * 0.6);
  if (recipient > 0) {
    const first = lines[recipient];
    const institution = lines.slice(0, recipient).findLast(line =>
      first.y - line.y < first.height * 6.7 && line.height >= first.height &&
      Math.abs(mid(line.x, line.right) - page.width / 2) < page.width * 0.16);
    if (institution) {
      const rows = [[institution.glyphs], ...lines.slice(recipient, recipient + 3).map((line, i) => {
        if (i === 1) return [line.glyphs];
        const code = line.glyphs.filter(visible).slice(0, 2);
        const split = line.glyphs.indexOf(code[1]) + 1;
        return line.glyphs.slice(split).some(visible) ? [line.glyphs.slice(0, split), line.glyphs.slice(split)] : [line.glyphs];
      })];
      const table = textTable(rows, page, { form: true, trace, detector });
      if (table) tables.push(table);
    } else trace?.reject(detector, 'no-aligned-institution-row', { glyphs: first.glyphs });
  } else if (recipient === 0) {
    trace?.reject(detector, 'no-preceding-institution-row', { glyphs: lines[0].glyphs });
  }

  const dispatch = labels.findIndex((text, i) => /^시행.*접수/u.test(text) && lines[i].y > page.height * 0.5);
  const contact = labels.findIndex((text, i) => i > dispatch && /^전화/u.test(text) &&
    /전송|팩스|전자우편|공개/u.test(text));
  const postal = labels.findIndex((text, i) => i > dispatch && i < contact && /^우(?:편번호)?\d{5}/u.test(text));
  if (dispatch < 1 || contact < 0 || postal < 0) {
    if (dispatch >= 0) trace?.reject(detector, 'incomplete-footer-row-sequence', { glyphs: lines[dispatch].glyphs });
    return tables;
  }
  const size = lines[dispatch].height;
  if (lines[contact].y - lines[dispatch].y > size * 10) {
    trace?.reject(detector, 'footer-rows-too-far-apart', { glyphs: [...lines[dispatch].glyphs, ...lines[contact].glyphs] });
    return tables;
  }
  const band = page.graphics.filter(g => {
    const [x, y, right, bottom] = g.bounds;
    return (g.kind === 'fill' || g.kind === 'stroke') && right - x > page.width * 0.62 &&
      bottom - y < size * 1.7 && bottom < lines[dispatch].y && bottom > lines[dispatch].y - size * 10;
  }).sort((a, b) => b.bounds[3] - a.bounds[3])[0];
  const firstApproval = lines.findIndex(line => line.y >= (band?.bounds[3] ?? lines[dispatch].y - size * 7.8));
  const assistantRow = labels.findIndex((text, i) => i >= firstApproval && i < dispatch && /^협조/u.test(text));
  const approval = lines.slice(firstApproval, assistantRow >= 0 ? assistantRow : dispatch);
  const sender = lines.slice(0, firstApproval).findLast(line => lines[firstApproval].y - line.y <= size * 15 &&
    line.y > page.height * 0.52 && line.height >= size * 1.4 &&
    line.glyphs.some(g => g.x >= page.width * 0.35 && g.x <= page.width * 0.65) &&
    line.x >= page.width * 0.26);
  const rows = [];
  const cellsOutsideRules = glyphs => glyphs.filter(g => !blocked.some(t => contains(t.box, g)));
  if (sender) {
    const senderParts = textGroups(cellsOutsideRules(sender.glyphs), sender.height * 1.25);
    if (senderParts.length) rows.push(senderParts);
    for (let i = lines.indexOf(sender) + 1; i < firstApproval; i++) {
      if (/^수신자/u.test(labels[i])) rows.push(textGroups(lines[i].glyphs, size * 1.2));
    }
  }
  const approvalRow = rows.length;
  if (assistantRow >= 0) rows.push(textGroups(lines.slice(assistantRow, dispatch).flatMap(line => line.glyphs), size * 1.5));
  rows.push(textGroups(lines[dispatch].glyphs, size * 1.5));
  rows.push(postalGroups(lines.slice(dispatch + 1, contact).flatMap(line => line.glyphs), size));
  rows.push(textGroups(lines[contact].glyphs, size * 1.4));
  const passes = [];
  let prior;
  for (const glyph of approval.flatMap(line => line.glyphs).filter(visible).sort((a, b) => a.order - b.order)) {
    if (!prior || glyph.x + size * 1.3 < prior.x) passes.push(new Set());
    passes.at(-1).add(glyph);
    prior = glyph;
  }
  const lanes = passes.map(pass => {
    const ink = approval.map(line => ({ glyphs: line.glyphs.filter(g => pass.has(g)) }))
      .filter(line => line.glyphs.length);
    return approvalColumns(ink, size);
  });
  const footerParts = !lanes.length || lanes.length === 1
    ? [{ rows: [...rows.slice(0, approvalRow), ...lanes, ...rows.slice(approvalRow)],
      fixedTextRows: lanes.length ? [approvalRow] : [] }]
    : [{ rows: rows.slice(0, approvalRow), fixedTextRows: [] },
      ...lanes.map(columns => ({ rows: [columns], fixedTextRows: [0] })),
      { rows: rows.slice(approvalRow), fixedTextRows: [] }];
  const footer = footerParts.filter(part => part.rows.length).map(part => {
    const table = textTable(part.rows, page, { form: true, trace, detector });
    return table && { ...table, footerForm: true, fixedTextRows: part.fixedTextRows };
  });
  if (footer.every(table => table && !table.cells.some(cell =>
    cell.glyphs.some(g => blocked.some(t => contains(t.box, g)))))) {
    tables.push(...footer);
  } else if (trace) {
    for (const table of footer.filter(Boolean)) {
      trace.table(table, detector, 'rejected', 'footer-part-overlaps-existing-table-or-failed-construction');
    }
  }
  return tables;
}

function positionedRows(page, lines, occupied, blocked, trace) {
  const result = [];
  const candidates = [];
  const spansColumns = parts => page.width > page.height * 1.15 &&
    parts.some(part => rightInk(part) < page.width / 2) && parts.some(part => leftInk(part) > page.width / 2);
  const affected = new Set();
  if (page.width > page.height * 1.15) {
    for (const [i, raised] of lines.entries()) {
      const base = lines[i + 1];
      if (!base || raised.height >= base.height * 0.78 || base.y - raised.y > base.height * 0.55) continue;
      const main = textGroups(base.glyphs.filter(g => !occupied.has(g)), base.height * 5);
      const marks = textGroups(raised.glyphs.filter(g => !occupied.has(g)), raised.height);
      if (marks.length && marks.some(mark => mark.filter(visible).length <= 6 &&
          main.some(part => part.length >= 12 && leftInk(mark) > leftInk(part) && rightInk(mark) < rightInk(part)))) {
        affected.add(raised);
        affected.add(base);
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (affected.has(line)) continue;
    const free = line.glyphs.filter(g => !occupied.has(g));
    const lineText = textOf(free).replace(/\s/gu, '');
    if (/^(?:[-–―]\d+[-–―])+$/u.test(lineText) || /^\d{4}[./-]\d{1,2}[./-]\d{1,2}\.?$/u.test(lineText)) continue;
    const digits = free.findIndex(g => visible(g) && !/^\d$/u.test(g.char));
    const badge = digits > 0 && digits <= 3 && free[0].color === '#FFFFFF' && free[digits].color !== '#FFFFFF' &&
      free[digits].x - rightInk(free.slice(0, digits)) > line.height * 0.52;
    const badgeParts = badge ? [free.slice(0, digits), free.slice(digits)] : [];
    const crossCenter = badge && page.width > page.height * 1.15 &&
      leftInk(badgeParts[0]) < page.width / 2 && rightInk(badgeParts[1]) > page.width / 2;
    if (badge && !crossCenter) {
      candidates.push({ line, end: line, height: line.height, parts: badgeParts });
      continue;
    }
    const parts = textGroups(free, line.height * 1.28);
    if (!parts.length || parts.length > 6 || spansColumns(parts)) continue;
    const [a, b] = parts;
    const shortLabel = a.filter(visible).length <= 7 && /^(?:\(.+\)|[^\s]{1,7}[:：])$/u.test(textOf(a));
    const wideGap = b && leftInk(b) - rightInk(a) >= line.height * 2.05;
    if (parts.length === 2 && wideGap && a.length <= 25 && b.length <= 36 ||
        parts.length > 1 && (shortLabel || parts.length >= 3 && parts.every(part => part.length <= 18))) {
      candidates.push({ line, end: line, height: line.height, parts });
      continue;
    }
    const next = lines[i + 1];
    if (parts.length !== 1 || !next || affected.has(next) || next.y - line.y > Math.max(line.height, next.height) * 0.49) continue;
    const second = textGroups(next.glyphs.filter(g => !occupied.has(g)), next.height * 2.15);
    if (!second.length || second.length > 3 || parts[0].length > 18 || second.some(part => part.length > 43)) continue;
    const joined = [...parts, ...second].sort((a, b) => leftInk(a) - leftInk(b));
    if (spansColumns(joined) || joined.slice(1).some((part, k) =>
      leftInk(part) - rightInk(joined[k]) < Math.min(line.height, next.height) * 0.55)) continue;
    candidates.push({ line, end: next, height: Math.max(line.height, next.height), parts: joined });
    i++;
  }
  for (let i = 0; i < candidates.length; i++) {
    const first = candidates[i];
    const run = [first.parts];
    let next = i + 1;
    while (next < candidates.length) {
      const previous = candidates[next - 1];
      const step = candidates[next].line.y - previous.end.y;
      if (step > previous.height * 2.4 || lines.some(line => line.y > previous.end.y &&
        line.y < candidates[next].line.y)) break;
      run.push(candidates[next++].parts);
    }
    const table = textTable(run, page, { trace, detector: 'positioned-row-table' });
    if (table) {
      if ([...blocked, ...result].some(t => overlapsBox(t.box, table.box))) {
        trace?.table(table, 'positioned-row-table', 'rejected', 'overlaps-existing-table');
      } else if (page.glyphs.some(g => visible(g) && !occupied.has(g) && contains(table.box, g) &&
        !run.some(row => row.some(part => part.includes(g))))) {
        trace?.table(table, 'positioned-row-table', 'rejected', 'contains-unaccounted-glyphs');
      } else result.push({ ...table, positionedText: true });
    }
    i = next - 1;
  }
  return result;
}

// PDF가 같은 영역의 세로 글덩이를 열별로 그린 경우, 각 열을 한 칸의 문단 흐름으로 둔다.
function parallelText(lines, glyphs, ruledTables, trace) {
  const rowOf = new Map();
  for (const line of lines) for (const glyph of line.glyphs) rowOf.set(glyph, line);
  const fragments = [];
  for (const glyph of glyphs) {
    if (!visible(glyph) || !rowOf.has(glyph) || Math.abs(glyph.dy) > 0.2) continue;
    const last = fragments.at(-1);
    const line = rowOf.get(glyph);
    const end = glyph.x + glyphWidth(glyph);
    if (last?.line === line && glyph.x >= last.previousX - glyph.height * 0.18 &&
      glyph.x - last.right < glyph.height * 1.25) {
      last.right = Math.max(last.right, end);
      last.previousX = glyph.x;
      last.count++;
    } else fragments.push({ line, x: glyph.x, right: end, previousX: glyph.x, count: 1,
      y: glyph.y, height: glyph.height, order: glyph.order });
  }
  const tracks = [];
  for (const part of fragments) {
    const track = tracks.at(-1);
    const previous = track?.at(-1);
    const step = previous ? part.y - previous.y : 0;
    if (previous && step >= part.height * 0.74 && step <= part.height * 2.3 &&
      Math.abs(part.x - track[0].x) <= part.height * 0.65 &&
      part.right - part.x <= part.height * 7 && previous.right - previous.x <= previous.height * 7) track.push(part);
    else tracks.push([part]);
  }
  const layout = tracks.map(parts => {
    if (parts.length < 2 || parts.length > 14 || parts.some(part => part.count > 12)) return null;
    const first = parts[0];
    const last = parts.at(-1);
    return { x: Math.min(...parts.map(part => part.x)), right: Math.max(...parts.map(part => part.right)),
      top: Math.round(first.y - first.height * 0.89), bottom: Math.round(last.y + last.height * 0.22), size: first.height };
  });
  const result = [];
  for (let i = 0; i + 3 < layout.length; i++) {
    const first = layout[i];
    if (!first) continue;
    const run = [first];
    for (let j = i + 1; j < layout.length; j++) {
      const next = layout[j];
      const prev = run.at(-1);
      if (!next || next.x < prev.right + 60 || next.x - prev.right > first.size * 3.6 ||
        Math.abs(next.top - first.top) > first.size * 1.1 ||
        Math.min(next.bottom, first.bottom) - Math.max(next.top, first.top) <
          Math.min(next.bottom - next.top, first.bottom - first.top) * 0.68) break;
      run.push(next);
    }
    const box = [first.x, Math.min(...run.map(col => col.top)),
      run.at(-1).right, Math.max(...run.map(col => col.bottom))];
    if (run.length < 4) {
      trace?.reject('parallel-text-table', 'fewer-than-four-aligned-tracks', { box });
      continue;
    }
    const xs = [Math.max(0, Math.round(first.x - 140)),
      ...run.slice(1).map((next, j) => Math.round(mid(run[j].right, next.x))), Math.ceil(run.at(-1).right + 140)];
    const [, y, , bottom] = box;
    box[0] = xs[0];
    box[2] = xs.at(-1);
    const cells = xs.slice(1).map((right, col) => ({ row: 0, col, rowSpan: 1, colSpan: 1,
      box: [xs[col], y, right, bottom], borders: {} }));
    const clash = [...ruledTables, ...result].some(table => {
      const [x, top, right, end] = table.box;
      return x < box[2] - 60 && right > box[0] + 60 && top < bottom - 60 && end > y + 60 &&
        !cells.some(cell => fits(cell.box, table.box));
    });
    if (!clash) {
      result.push({ rows: 1, columns: run.length, box, cells });
      i += run.length - 1;
    } else trace?.reject('parallel-text-table', 'overlaps-existing-table', { box, columns: xs, rows: [y, bottom] });
  }
  return result;
}

function neighboringTables(tables, glyphs, trace) {
  const wrappers = [];
  const paired = new Set();
  const sorted = [...tables].sort((a, b) => a.box[0] - b.box[0] || a.box[1] - b.box[1]);
  for (const [i, left] of sorted.entries()) {
    if (paired.has(left)) continue;
    const [x, y, right, bottom] = left.box;
    const neighbor = sorted.slice(i + 1).find(table => {
      if (paired.has(table)) return false;
      const [a, b, end, lower] = table.box;
      const height = Math.min(bottom - y, lower - b);
      const gap = a - right;
      if (gap < 0 || gap > Math.min(right - x, end - a) * 0.23 ||
        Math.abs(y - b) > height * 0.36 || Math.min(bottom, lower) - Math.max(y, b) < height * 0.65) return false;
      const box = [x, Math.min(y, b), end, Math.max(bottom, lower)];
      if (tables.some(other => other !== left && other !== table && fits(box, other.box))) {
        trace?.reject('neighboring-tables', 'inside-existing-table', { box });
        return false;
      }
      const stray = glyphs.some(g => visible(g) && contains(box, g) && !contains(left.box, g) && !contains(table.box, g));
      if (stray) trace?.reject('neighboring-tables', 'unaccounted-glyphs-between-tables', { box });
      return !stray;
    });
    if (!neighbor) continue;
    const [a, b, end, lower] = neighbor.box;
    const split = Math.round(mid(right, a));
    const box = [x, Math.min(y, b), end, Math.max(bottom, lower)];
    wrappers.push({ rows: 1, columns: 2, box, cells: [
      { row: 0, col: 0, rowSpan: 1, colSpan: 1, box: [x, box[1], split, box[3]], borders: {} },
      { row: 0, col: 1, rowSpan: 1, colSpan: 1, box: [split, box[1], end, box[3]], borders: {} }
    ] });
    paired.add(left);
    paired.add(neighbor);
  }
  return wrappers;
}

export function findTables(page, lines, artwork = page.graphics, ruledOnly = false, trace, reservePositionedText) {
  const { segments, fills } = collect(page.graphics);
  const horizontal = stitch(segments, 0);
  const vertical = stitch(segments, 1);
  const grids = components(horizontal, vertical).map(group => ruled(group, fills, page.glyphs, ruledOnly, trace)).filter(Boolean);
  const ruledTables = ruledOnly ? grids : extendLabels(grids, horizontal, lines)
    .map(table => attachTitle(table, lines, page, horizontal));
  for (const { headingRule: rule } of ruledTables) {
    if (!rule) continue;
    for (const g of page.graphics) {
      if (g.kind === 'stroke' && g.commands?.length === 2 && g.color === rule.style.color &&
          Math.abs(mid(g.bounds[1], g.bounds[3]) - rule.cross) <= AXIS &&
          Math.abs(g.bounds[0] - rule.start) <= SNAP && Math.abs(g.bounds[2] - rule.end) <= SNAP) {
        g.headingRule = true;
      }
    }
  }
  const detectors = trace ? new Map(ruledTables.map(table => [table, 'ruled-table'])) : null;
  const extras = ruledOnly ? [] : extraTables(page, lines, artwork, ruledTables, horizontal, vertical, fills,
    trace, detectors, reservePositionedText);
  const tables = [...ruledTables, ...extras].sort((a, b) => area(a.box) - area(b.box));
  const owned = new Set();
  const nested = new Set();
  for (const [i, table] of tables.entries()) {
    const parent = tables.slice(i + 1).flatMap(t => t.cells).find(cell =>
      fits(cell.box, table.box) && area(cell.box) > area(table.box) * 1.02);
    if (parent) {
      (parent.tables ??= []).push(table);
      nested.add(table);
    }
    for (const cell of table.cells) {
      cell.glyphs = (table.textLayout ? cell.glyphs : page.glyphs.filter(g => contains(cell.box, g)))
        .filter(g => !owned.has(g));
      for (const g of cell.glyphs) owned.add(g);
    }
    table.order = table.cells.reduce((order, cell) => Math.min(order,
      ...cell.glyphs.filter(visible).map(g => g.order), ...(cell.tables || []).map(t => t.order)), Infinity);
    if (trace) trace.table(table, detectors.get(table));
  }
  return { tables: tables.filter(t => !nested.has(t)), owned };
}

function extraTables(page, lines, artwork, ruledTables, horizontal, vertical, fills, trace, detectors,
  reservePositionedText) {
  const name = (tables, detector) => {
    if (detectors) for (const table of tables) detectors.set(table, detector);
    return tables;
  };
  ruledTables.push(...name(interruptedFrames(horizontal, vertical, ruledTables, page.glyphs, fills, trace), 'interrupted-frame-table'));
  ruledTables.push(...name(horizontalFrames(horizontal, vertical, ruledTables, page.glyphs, trace), 'horizontal-frame-table'));
  ruledTables.push(...name(fractions(horizontal, ruledTables, lines, trace), 'fraction-table'));
  ruledTables.push(...name(bannerTables(page, lines, horizontal, vertical, ruledTables, trace), 'banner-table'));
  const occupied = new Set(page.glyphs.filter(g => ruledTables.some(table => contains(table.box, g))));
  const forms = name(officialForm(page, lines, ruledTables, trace), 'official-form-table');
  for (const g of forms.flatMap(t => t.cells.flatMap(c => c.glyphs))) occupied.add(g);
  const headings = name(headingLabels(page, lines, [...ruledTables, ...forms], artwork, trace), 'heading-label-table');
  for (const g of headings.flatMap(t => t.cells.flatMap(c => c.glyphs))) occupied.add(g);
  const aligned = name(borderless(lines, occupied, [...ruledTables, ...forms], trace), 'borderless-table');
  const parallel = name(parallelText(lines, page.glyphs, [...ruledTables, ...forms, ...headings, ...aligned], trace), 'parallel-text-table');
  const blocked = [...ruledTables, ...forms, ...headings, ...aligned, ...parallel];
  // Reserve regular fragment grids after the higher-confidence table detectors.
  // Re-run the positioned-row rules on the remaining baselines and glyphs.
  const reserved = reservePositionedText?.(new Set([...occupied,
    ...[...aligned, ...parallel].flatMap(table => table.cells.flatMap(cell => cell.glyphs))]));
  const positioned = name(positionedRows(page, reserved?.lines ?? lines,
    reserved ? new Set([...occupied, ...reserved.glyphs]) : occupied, blocked, trace), 'positioned-row-table');
  const neighbors = name(neighboringTables(ruledTables, page.glyphs, trace), 'neighboring-tables');
  return [...forms, ...headings, ...aligned, ...parallel, ...positioned, ...neighbors];
}
