import { glyphWidth } from './extract.js';

const pt = value => Math.round(value * 100) / 10000;
const bbox = bounds => bounds.map(pt);
const sorted = values => [...new Set(values)].sort((a, b) => a - b).map(pt);

function pattern(text) {
  return Array.from(text, char => {
    if (/\s/u.test(char)) return '_';
    if (/\p{Nd}/u.test(char)) return 'D';
    if (/\p{Script=Hangul}/u.test(char)) return 'H';
    if (/\p{Script=Latin}/u.test(char)) return 'L';
    return 'O';
  }).join('');
}

function union(a, b) {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function boundsOf(glyph) {
  if (glyph.picture?.bounds) return glyph.picture.bounds;
  const dx = glyphWidth(glyph) * glyph.dx;
  const dy = glyphWidth(glyph) * glyph.dy;
  const ax = glyph.dy * glyph.height, ay = -glyph.dx * glyph.height;
  return [glyph.x + Math.min(0, dx) + Math.min(0.85 * ax, -0.22 * ax),
    glyph.y + Math.min(0, dy) + Math.min(0.85 * ay, -0.22 * ay),
    glyph.x + Math.max(0, dx) + Math.max(0.85 * ax, -0.22 * ax),
    glyph.y + Math.max(0, dy) + Math.max(0.85 * ay, -0.22 * ay)];
}

// Device glyphs carry the converter's draw order. StructuredText supplies the
// PDF's original block/line indices and quads. Join by character and origin.
function sourcePositions(page) {
  const [x0, y0] = page.getBounds();
  const positions = new Map();
  const key = (x, y) => Math.floor(x / 25) + '/' + Math.floor(y / 25);
  const text = page.toStructuredText('preserve-whitespace,preserve-images');
  let block = 0, line = 0;
  try {
    text.walk({
      onImageBlock(_box, _matrix, image) { block++; image.destroy(); },
      beginTextBlock() { block++; line = 0; },
      beginLine() { line++; },
      onChar(char, [x, y], font, _size, quad) {
        font.destroy();
        const xs = [quad[0], quad[2], quad[4], quad[6]].map(value => (value - x0) * 100);
        const ys = [quad[1], quad[3], quad[5], quad[7]].map(value => (value - y0) * 100);
        x = (x - x0) * 100;
        y = (y - y0) * 100;
        const at = key(x, y);
        if (!positions.has(at)) positions.set(at, []);
        positions.get(at).push({ x, y, char, block, line,
          box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
      }
    });
  } finally { text.destroy(); }
  return glyph => {
    let match, distance = 16;
    for (const dx of [-25, 0, 25]) {
      for (const dy of [-25, 0, 25]) {
        for (const p of positions.get(key(glyph.x + dx, glyph.y + dy)) ?? []) {
          const gap = Math.hypot(p.x - glyph.x, p.y - glyph.y);
          if (gap <= distance && (!glyph.char || p.char === glyph.char)) {
            match = p;
            distance = gap;
          }
        }
      }
    }
    return match;
  };
}

function sourceGlyphs(page, glyphs) {
  const locate = sourcePositions(page);
  let previous;
  return glyphs.map(glyph => {
    // An explicit PDF space may be collapsed by StructuredText.
    const source = locate(glyph) ?? (previous?.glyph.drawing === glyph.drawing &&
      Math.abs(previous.glyph.y - glyph.y) < 16 && /^\s$/u.test(glyph.char) ? previous.source : null);
    const box = source?.box && source.char === glyph.char ? source.box : boundsOf(glyph);
    previous = { glyph, source };
    return {
      glyph, box, drawing: glyph.drawing, block: source?.block ?? null, line: source?.line ?? null,
      font: glyph.font, fontPrefix: Array.from(glyph.sourceFont || '')
        .slice(0, 6).join('').replace(/[\p{C}\p{Z}]/gu, '_'),
      fontSize: pt(glyph.height), color: /^#[0-9A-Fa-f]{6}$/.test(glyph.color) ? glyph.color : null,
      pattern: pattern(glyph.compose ? glyph.char + glyph.compose : glyph.char) || 'O'
    };
  });
}

export function createStructureTrace(hook, page, extracted, pageNumber) {
  const source = sourceGlyphs(page, extracted.glyphs);
  const sourceByOrder = new Map(source.map(item => [item.glyph.order, item]));
  const records = [], fragments = [];
  const tableIds = new WeakMap();
  const pictureIds = new WeakMap();
  let lineCount = 0, candidateCount = 0;
  const band = hook.band;
  const within = box => !band || box[1] <= band[1] * 100 && box[3] >= band[0] * 100;
  const emit = (stage, fields) => hook({ stage, page: pageNumber, ...fields });
  const record = (stage, fields, glyphs, box) => {
    records.push({ stage, fields, orders: glyphs.map(g => g.order), box });
  };
  const bandIds = orders => [...new Set(orders.map(order => sourceByOrder.get(order)?.fragmentId).filter(Boolean))];
  const tableId = table => {
    if (!tableIds.has(table)) tableIds.set(table, 'C' + ++candidateCount);
    return tableIds.get(table);
  };
  const place = (glyph, target) => {
    if (glyph.synthetic) return;
    const original = sourceByOrder.get(glyph.order);
    if (original) original.target = target;
  };
  function extraction(prepared) {
    const underlined = new Set(prepared.glyphs.filter(g => g.underline).map(g => g.order));
    let prior, fragment;
    for (const item of source) {
      const underline = underlined.has(item.glyph.order);
      const same = prior && prior.drawing === item.drawing && prior.block === item.block && prior.line === item.line &&
        prior.font === item.font && prior.fontSize === item.fontSize && prior.color === item.color &&
        fragment.underline === underline;
      if (same) {
        fragment.box = union(fragment.box, item.box);
        fragment.pattern += item.pattern;
        fragment.items.push(item);
      } else {
        fragment = { id: 'F' + (fragments.length + 1), box: item.box, pattern: item.pattern, underline,
          items: [item], first: item };
        fragments.push(fragment);
      }
      prior = item;
    }
    for (const { id, box, pattern, underline, items, first } of fragments) {
      if (!within(box)) continue;
      for (const item of items) item.fragmentId = id;
      emit('extract', { id, pattern, bbox: bbox(box), fontSize: first.fontSize, fontPrefix: first.fontPrefix,
        color: first.color, block: first.block, line: first.line, draw: first.drawing, underline });
    }
  }
  return {
    lines(pass, lines) {
      for (const line of lines) {
        const box = [line.x, line.y - line.height * 0.85, line.right, line.y + line.height * 0.22];
        record('line', { id: 'L' + ++lineCount, pass, baseline: pt(line.y) }, line.glyphs, box);
      }
    },
    reject(detector, reason, { glyphs = [], box, columns, rows, counts } = {}) {
      record('candidate', { id: 'C' + ++candidateCount, detector, decision: 'rejected', reason,
        ...(columns && { columns: columns.map(pt) }), ...(rows && { rows: rows.map(pt) }),
        ...(counts && { counts }) }, glyphs, box);
    },
    grid(detector, rows, columns, details) {
      const glyphs = rows.flatMap(row => row.parts.flatMap(part => part.glyphs));
      record('grid', { id: 'C' + ++candidateCount, detector, decision: 'accepted', columns: columns.map(pt),
        rows: rows.map(row => pt(row.line.y)), ...details }, glyphs);
    },
    table(table, detector, decision = 'accepted', reason) {
      const boxes = table.cells.map(cell => cell.box);
      record('table', { id: tableId(table), detector, decision, ...(reason && { reason }),
        columns: sorted(boxes.flatMap(([left, , right]) => [left, right])),
        rows: sorted(boxes.flatMap(([, top, , bottom]) => [top, bottom])) },
      table.cells.flatMap(cell => cell.glyphs ?? []), table.box);
    },
    outputTable(table, id) {
      record('output-table', { id, candidate: tableIds.get(table) ?? null },
        table.cells.flatMap(cell => cell.glyphs ?? []), table.box);
    },
    place,
    picture(shape, id) { pictureIds.set(shape, id); },
    finish(prepared) {
      const image = prepared.imagePage && prepared.layer.find(shape => pictureIds.has(shape));
      if (image) {
        const target = { kind: 'picture', id: pictureIds.get(image) };
        for (const glyph of extracted.glyphs) place(glyph, target);
        record('output-picture', { id: target.id }, [], image.bounds);
      }
      emit('page', { units: 'pt', width: pt(extracted.width), height: pt(extracted.height), band: band ?? null,
        layout: prepared.imagePage ? 'image' : prepared.fixedLayout ? 'fixed' : prepared.ocrLayout ? 'ocr' : 'flow',
        ...(prepared.scaledBy && { scale: prepared.scaledBy }) });
      // Extraction is emitted first, even though decoration is resolved during layout.
      extraction(prepared);
      for (const { stage, fields, orders, box } of records) {
        const ids = bandIds(orders);
        if (band && !ids.length && (!box || !within(box))) continue;
        emit(stage, { ...fields, ...(box && { bbox: bbox(box) }), fragments: ids });
      }
      for (const fragment of fragments) {
        if (!within(fragment.box)) continue;
        const destinations = new Map();
        for (const [i, { target, pattern }] of fragment.items.entries()) {
          const destination = target ?? { kind: pattern === '_' ? 'trimmed-space' : 'unplaced' };
          const key = JSON.stringify(destination);
          if (!destinations.has(key)) destinations.set(key, { ...destination, glyphs: [] });
          destinations.get(key).glyphs.push(i + 1);
        }
        emit('placement', { fragment: fragment.id, destinations: [...destinations.values()] });
      }
    }
  };
}
