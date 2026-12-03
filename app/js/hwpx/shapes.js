import { glyphWidth, intersect, overlaps, rasterGraphics } from './extract.js';

const width = box => box[2] - box[0];
const height = box => box[3] - box[1];
const center = (box, axis) => (box[axis] + box[axis + 2]) / 2;
const contains = (outer, inner, slack = 0) => inner.every((value, i) => i < 2
  ? value >= outer[i] - slack : value <= outer[i] + slack);
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const near = (a, b, slack) => a.every((value, i) => Math.abs(value - b[i]) <= slack);
const expand = ([x, y, right, bottom], n) => [x - n, y - n, right + n, bottom + n];
const contourBounds = graphic => graphic.commands.filter(([op]) => op !== 'Z').map(command => {
  const [x, y] = command.slice(-2);
  return [x, y, x, y];
}).reduce(union);
const glyphBox = g => [g.x, g.y - g.height * 0.85, g.x + Math.max(1, glyphWidth(g)), g.y + g.height * 0.15];
const glyphIn = (box, g) => {
  const b = glyphBox(g);
  const x = center(b, 0), y = center(b, 1);
  return x >= box[0] && x < box[2] && y >= box[1] && y < box[3];
};

function straightSegment(graphic) {
  const { kind, commands, bounds } = graphic;
  if (kind === 'stroke' && commands?.length === 2 && commands[0][0] === 'M' && commands[1][0] === 'L') {
    return commands.map(command => command.slice(1));
  }
  const thin = Math.min(width(bounds), height(bounds));
  const long = Math.max(width(bounds), height(bounds));
  if (kind === 'fill' && (thin <= 125 || thin <= 160 && long >= thin * 8) && rectangle(graphic) === 0) {
    const [x, y, right, bottom] = bounds;
    return width(bounds) >= height(bounds) ? [[x, center(bounds, 1)], [right, center(bounds, 1)]]
      : [[center(bounds, 0), y], [center(bounds, 0), bottom]];
  }
  return null;
}

function parallelRules(graphic) {
  if (graphic.kind !== 'fill' || !graphic.commands || height(graphic.bounds) > 500) return [];
  const paths = [];
  for (const command of graphic.commands) {
    if (command[0] === 'M') paths.push([]);
    if (command[0] !== 'Z') paths.at(-1)?.push(command);
  }
  if (paths.length < 2 || paths.length > 3) return [];
  const rules = paths.map(points => {
    if (points.length < 4 || points.length > 5 || points.some(([op]) => op !== 'M' && op !== 'L')) return null;
    const xs = [...new Set(points.map(point => point[1]))];
    const ys = [...new Set(points.map(point => point[2]))];
    if (xs.length !== 2 || ys.length !== 2) return null;
    const [x, right] = xs.sort((a, b) => a - b);
    const [y, bottom] = ys.sort((a, b) => a - b);
    return right - x > Math.max(800, (bottom - y) * 15) ? [x, y, right, bottom] : null;
  });
  return rules.every(rule => rule && Math.abs(rule[0] - graphic.bounds[0]) < 50 &&
    Math.abs(rule[2] - graphic.bounds[2]) < 50) ? rules : [];
}

function rectangle(graphic) {
  const { commands } = graphic;
  if (!commands || commands[0][0] !== 'M' || commands.slice(1).some(c => c[0] === 'M')) return null;
  const points = commands.flatMap(command => command[0] === 'Z' ? [] : [command.slice(-2)]);
  if (points.length < 4 || commands.at(-1)[0] !== 'Z' && !near(points[0], points.at(-1), 35)) return null;
  const box = points.reduce((bounds, [x, y]) => union(bounds, [x, y, x, y]),
    [...points[0], ...points[0]]);
  const [x, y, right, bottom] = box;
  const short = Math.min(width(box), height(box));
  if (!short) return null;
  const onX = px => Math.min(px - x, right - px);
  const onY = py => Math.min(py - y, bottom - py);
  if (commands.every(c => c[0] !== 'C') && points.every(([px, py]) => onX(px) <= 15 && onY(py) <= 15)) return 0;
  if (short < 450 || !points.every(([px, py]) => onX(px) <= short * 0.52 && onY(py) <= short * 0.52 ||
      onX(px) <= 25 || onY(py) <= 25)) return null;
  const side = (axis, at) => points.filter(p => Math.abs(p[axis] - at) <= 25).map(p => p[1 - axis]);
  const edges = [side(1, y), side(1, bottom), side(0, x), side(0, right)];
  const isLong = (values, length) => Math.max(...values) - Math.min(...values) >= length * 0.35;
  const horizontal = edges.slice(0, 2).every(edge => isLong(edge, width(box)));
  const vertical = edges.slice(2).every(edge => isLong(edge, height(box)));
  if (!horizontal && !vertical) return null;
  const radii = (horizontal ? edges.slice(0, 2).map(xs => Math.min(Math.min(...xs) - x, right - Math.max(...xs))) :
    edges.slice(2).map(ys => Math.min(Math.min(...ys) - y, bottom - Math.max(...ys))));
  const radius = (radii[0] + radii[1]) / 2;
  return radius >= 35 && radius <= short * 0.54 ? Math.min(50, Math.round(radius * 100 / short)) : null;
}

export const isRoundedGraphic = graphic => rectangle(graphic) > 0;

function diagramRegions(page) {
  const boxes = [];
  const lines = [];
  for (const graphic of page.graphics) {
    const b = graphic.bounds;
    if (height(b) >= 950 && width(b) >= 1200 && rectangle(graphic) != null && !boxes.some(other => near(other, b, 130))) boxes.push(b);
    const segment = straightSegment(graphic);
    if (segment) {
      const [[x0, y0], [x1, y1]] = segment;
      if (Math.abs(x1 - x0) <= 40 || Math.abs(y1 - y0) <= 40) lines.push([
        Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)
      ]);
    }
  }
  const horizontal = [];
  for (const line of lines.filter(line => width(line) >= 300 && height(line) <= 40).sort((a, b) => a[0] - b[0])) {
    const joined = horizontal.find(other => Math.abs(center(line, 1) - center(other, 1)) <= 70 &&
      line[0] <= other[2] + 90 && line[2] >= other[0] - 90);
    if (joined) joined[2] = Math.max(joined[2], line[2]);
    else horizontal.push([...line]);
  }
  const vertical = lines.filter(line => height(line) >= 450 && width(line) <= 40);
  // 분기선과 연결선 양쪽에 놓인 상자를 찾는다. 가로선 하나로 이어진 표의 칸은 제외한다.
  const regions = [];
  for (const bus of horizontal.filter(line => width(line) >= 3500)) {
    const y = center(bus, 1);
    const legs = vertical.filter(leg => center(leg, 0) >= bus[0] - 160 && center(leg, 0) <= bus[2] + 160);
    const attached = boxes.filter(box => box[1] > y + 450 && box[1] < y + 6500 &&
      legs.some(leg => Math.abs(leg[1] - y) <= 150 && Math.abs(leg[3] - box[1]) <= 150 &&
        center(leg, 0) > box[0] + 160 && center(leg, 0) < box[2] - 160));
    if (attached.length < 2) continue;
    // 표 격자처럼 분기선 자리나 위·아래 칸 사이에 다른 상자가 맞닿아 있으면 도해가 아니다.
    if (boxes.some(box => !attached.includes(box) && box[2] > bus[0] + 100 && box[0] < bus[2] - 100 &&
      box[1] < y + 400 && box[3] > y - 350)) continue;
    const below = boxes.filter(box => attached.includes(box) || center(box, 0) >= bus[0] && center(box, 0) <= bus[2] &&
      attached.some(peer => Math.abs(peer[1] - box[1]) <= 120 && Math.abs(peer[3] - box[3]) <= 120 &&
        width(box) >= width(peer) * 0.65 && width(box) <= width(peer) * 1.5));
    if (below.some((a, i) => below.slice(i + 1).some(b =>
      Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 100 &&
      (Math.abs(a[2] - b[0]) <= 35 || Math.abs(b[2] - a[0]) <= 35)))) continue;
    const above = boxes.find(box => box[3] < y - 380 && box[3] > y - 6500 &&
      legs.some(leg => Math.abs(leg[3] - y) <= 150 && Math.abs(leg[1] - box[3]) <= 150 &&
        center(leg, 0) > box[0] + 160 && center(leg, 0) < box[2] - 160));
    if (!above) continue;
    // 자식 상자 바로 아래, 같은 폭의 설명 상자도 도해에 속한다.
    const children = below.map(box => {
      const edges = vertical.filter(line => line[1] >= box[3] - 100 &&
        line[1] < box[3] + Math.max(1400, height(box) * 0.6));
      const left = edges.find(line => Math.abs(center(line, 0) - box[0]) <= 120);
      const right = edges.find(line => left && Math.abs(center(line, 0) - box[2]) <= 120 &&
        Math.abs(line[1] - left[1]) <= 120 && Math.abs(line[3] - left[3]) <= 120);
      return right ? [left[0], left[1], right[2], right[3]] : null;
    }).filter(Boolean);
    let nodes = [above, ...below, ...children];
    let bounds = nodes.reduce(union);
    const previous = regions.find(region => overlaps(region.bounds, bounds));
    if (previous) {
      nodes = [...previous.nodes, ...nodes.filter(b => !previous.nodes.some(q => near(q, b, 130)))];
      bounds = union(previous.bounds, bounds);
      Object.assign(previous, { nodes, bounds });
    } else regions.push({ nodes, bounds });
  }
  return regions;
}

export function separateDiagrams(page) {
  const regions = diagramRegions(page);
  const diagrams = [];
  const graphicSet = new Set();
  const glyphSet = new Set();
  for (const { bounds, nodes } of regions) {
    const graphics = page.graphics.filter(g => contains(bounds, g.bounds, 155));
    const labels = [];
    for (const box of nodes) {
      const glyphs = page.glyphs.filter(g => !glyphSet.has(g) && glyphIn(box, g));
      if (!glyphs.some(g => g.char.trim() || g.picture)) continue;
      labels.push({ bounds: box, glyphs });
      for (const glyph of glyphs) glyphSet.add(glyph);
    }
    for (const graphic of graphics) graphicSet.add(graphic);
    diagrams.push({ bounds, graphics, labels, nodes });
  }
  return { diagrams, graphicSet, glyphSet };
}

function tableGraphic(graphic, tables) {
  const segment = straightSegment(graphic);
  const box = graphic.bounds;
  if (!segment && rectangle(graphic) == null && !graphic.commands?.every(c => c[0] !== 'C')) return false;
  return tables.some(table => {
    if (!contains(table.box, box, 210)) return false;
    const positions = segment && [0, 1].map(axis => [segment[0][axis], segment[1][axis]]);
    if (table.cells.some(cell => cell.fill === graphic.color && near(cell.box, box, 160))) return true;
    if (graphic.kind === 'fill') {
      const covered = table.cells.filter(cell => {
        const inter = intersect(box, cell.box);
        return overlaps(box, cell.box) && width(inter) * height(inter) >= width(cell.box) * height(cell.box) * 0.8;
      });
      if (covered.length && covered.every(cell => cell.fill === graphic.color)) return true;
    }
    if (!positions) return graphic.kind === 'stroke' && near(box, table.box, 180) &&
      table.cells.some(cell => Object.values(cell.borders || {}).some(Boolean));
    return [0, 1].some(axis => {
      const [first, last] = positions[axis];
      if (Math.abs(first - last) > 65) return false;
      const edges = axis ? [[1, 'top'], [3, 'bottom']] : [[0, 'left'], [2, 'right']];
      return table.cells.some(cell => edges.some(([index, side]) => cell.borders?.[side] &&
        Math.abs(first - cell.box[index]) <= 115));
    });
  });
}

function collectTables(tables) {
  return tables.flatMap(table => [table, ...collectTables(table.cells.flatMap(cell => cell.tables || []))]);
}

const rgb = color => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
const colorDistance = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i])));

export function blendedFills(page) {
  const paper = [0, 0, page.width, page.height];
  const bands = [];
  let run = [];
  const flush = () => {
    if (run.length >= 12 && new Set(run.map(g => g.color)).size >= 8 &&
        colorDistance(rgb(run[0].color), rgb(run.at(-1).color)) >= 12) {
      bands.push({ graphics: run, bounds: run.map(g => intersect(g.bounds, g.clip)).reduce(union) });
    }
    run = [];
  };
  for (const graphic of page.graphics) {
    if (graphic.kind !== 'fill' || !graphic.commands || near(graphic.clip, paper, 20)) {
      flush();
      continue;
    }
    const prior = run.at(-1);
    if (prior && (graphic.drawing - prior.drawing > 2 || !near(graphic.clip, prior.clip, 20) ||
        colorDistance(rgb(graphic.color), rgb(prior.color)) > 12)) flush();
    run.push(graphic);
  }
  flush();
  return { bands, graphicSet: new Set(bands.flatMap(band => band.graphics)) };
}

export function restoreGraphics(mupdf, source, page, tables, diagramData, blends) {
  const paper = [0, 0, page.width, page.height];
  const tableList = collectTables(tables);
  const layer = [];
  const raster = [];
  const consumed = new Set([...diagramData.graphicSet, ...blends.graphicSet]);
  const glyphs = page.glyphs.filter(g => g.char.trim() || g.picture);
  const scan = page.graphics.some(g => g.kind === 'image' &&
    width(intersect(g.bounds, g.clip)) * height(intersect(g.bounds, g.clip)) >= page.width * page.height * 0.6);
  const imagePage = scan && !glyphs.some(g => g.char.trim());
  const ocrScan = scan && glyphs.some(g => g.kind === 'hidden' && g.char.trim());
  if (imagePage) {
    const picture = rasterGraphics(mupdf, source, paper, null, 300);
    return { imagePage, layer: [{ ...picture, kind: 'picture', behind: true }], labels: [] };
  }
  const makeRaster = (graphics, bounds, dpi, behind) => {
    const picture = rasterGraphics(mupdf, source, intersect(bounds, paper), new Set(graphics.map(g => g.drawing)), dpi);
    return picture && { ...picture, kind: 'picture', drawing: graphics[0].drawing, behind };
  };
  let diagramPicture = false;
  for (const diagram of diagramData.diagrams) {
    const picture = makeRaster(diagram.graphics, expand(diagram.bounds, 120), 300, true);
    if (picture) {
      layer.push(picture);
      diagramPicture ||= diagram.labels.length > 0;
    }
  }
  for (const blend of blends.bands) {
    const picture = makeRaster(blend.graphics, blend.bounds, 360, true);
    if (picture) layer.push(picture);
  }
  const paths = page.graphics.filter(g => (g.kind === 'fill' || g.kind === 'stroke') && !g.textDecoration);
  for (const graphic of page.graphics) {
    if (consumed.has(graphic) || graphic.textDecoration || !graphic.headingRule && tableGraphic(graphic, tableList)) continue;
    const bounds = intersect(graphic.bounds, graphic.clip);
    if (width(bounds) < 15 || height(bounds) < 15) continue;
    const coveringText = glyphs.filter(g => glyphIn(bounds, g));
    const behind = coveringText.some(g => g.drawing > graphic.drawing);
    const rules = parallelRules(graphic);
    if (rules.length) {
      for (const rule of rules) {
        const [x, y, right, bottom] = intersect(rule, graphic.clip);
        const middle = Math.round((y + bottom) / 2);
        if (right > x && bottom > y) layer.push({ kind: 'line', bounds: [x, middle, right, middle],
          stroke: { ...graphic, width: bottom - y }, behind, drawing: graphic.drawing });
      }
      for (const duplicate of paths) {
        if (duplicate.kind === 'stroke' && near(duplicate.bounds, bounds, 35) &&
          Math.abs(duplicate.drawing - graphic.drawing) <= 2) consumed.add(duplicate);
      }
      continue;
    }
    if (graphic.kind === 'image') {
      if (ocrScan && width(bounds) * height(bounds) >= page.width * page.height * 0.6) continue;
      const dpi = Math.min(600, Math.max(300, 7200 * Math.max(graphic.pixels[0] / width(bounds), graphic.pixels[1] / height(bounds))));
      const underBorder = tableList.some(table => contains(table.box, bounds, 210)) && paths.some(path =>
        path.drawing > graphic.drawing && overlaps(path.bounds, bounds) && tableGraphic(path, tableList));
      const picture = graphic.picture ? { ...graphic.picture, bounds, kind: 'picture', drawing: graphic.drawing,
        behind: behind || underBorder } : makeRaster([graphic], bounds, dpi, behind || underBorder);
      if (picture) layer.push(picture);
      continue;
    }
    const segment = straightSegment(graphic);
    const ratio = rectangle(graphic);
    const sizeable = width(bounds) >= 420 && height(bounds) >= 360;
    const horizontal = segment && Math.abs(segment[0][1] - segment[1][1]) <= 70 && width(bounds) >= 480;
    const vertical = segment && Math.abs(segment[0][0] - segment[1][0]) <= 70 && height(bounds) >= 480;
    const stripe = width(bounds) < 500 && height(bounds) >= 480 && paths.some(other => {
      if (other === graphic || other.kind !== graphic.kind || Math.abs(other.drawing - graphic.drawing) > 4) return false;
      const otherBounds = intersect(other.bounds, other.clip);
      const [x, top, right, bottom] = otherBounds;
      const distance = Math.abs(center(otherBounds, 0) - center(bounds, 0));
      return right - x < 500 && distance > 45 && distance < 420 &&
        Math.abs(top - bounds[1]) < 80 && Math.abs(bottom - bounds[3]) < 80;
    });
    if ((horizontal || vertical && !stripe) && !graphic.complex) {
      const axis = horizontal ? 0 : 1;
      const [start, end] = segment.sort((a, b) => a[axis] - b[axis]);
      const line = horizontal ? [Math.max(start[0], bounds[0]), start[1], Math.min(end[0], bounds[2]), end[1]]
        : [start[0], Math.max(start[1], bounds[1]), end[0], Math.min(end[1], bounds[3])];
      if (!layer.some(shape => shape.kind === 'line' && near(shape.bounds, line, 45) && shape.stroke.color === graphic.color)) {
        const stroke = graphic.kind === 'fill' ? { ...graphic, width: Math.min(width(bounds), height(bounds)) } : graphic;
        layer.push({ kind: 'line', bounds: line, stroke, behind, drawing: graphic.drawing });
      }
    } else if (ratio != null && sizeable && !graphic.complex && near(bounds, graphic.bounds, 10)) {
      const contour = contourBounds(graphic);
      const similar = paths.filter(other => !consumed.has(other) && Math.abs(graphic.drawing - other.drawing) <= 10 &&
        rectangle(other) != null && !other.complex && near(contourBounds(other), contour, 105) &&
        !tableGraphic(other, tableList));
      for (const part of similar) consumed.add(part);
      const fill = similar.filter(part => part.kind === 'fill').at(-1);
      const stroke = similar.filter(part => part.kind === 'stroke').at(-1);
      const frame = fill?.bounds || contour;
      layer.push({ kind: 'rect', bounds: frame, ratio, fill, stroke, behind: glyphs.some(g => glyphIn(frame, g)),
        drawing: graphic.drawing });
    } else if (stripe || sizeable || segment && Math.max(width(bounds), height(bounds)) >= 450 ||
        graphic.kind === 'fill' && graphic.commands?.some(([op]) => op === 'Z') &&
        Math.min(width(bounds), height(bounds)) >= 155 && Math.max(width(bounds), height(bounds)) >= 320) {
      const outlineText = width(bounds) <= 1700 && height(bounds) <= 1850 &&
        coveringText.some(g => g.ambiguousFont || !g.char.trim() || g.color === graphic.color);
      if (outlineText && !stripe) continue;
      const nearby = raster.find(group => overlaps(expand(group.bounds, 175), bounds) &&
        !layer.some(shape => shape.drawing > group.graphics[0].drawing && shape.drawing < graphic.drawing &&
          overlaps(shape.bounds, bounds)));
      if (nearby) {
        nearby.bounds = union(nearby.bounds, bounds);
        nearby.graphics.push(graphic);
        nearby.behind ||= behind || stripe;
      } else raster.push({ bounds, graphics: [graphic], behind: behind || stripe });
    }
  }
  for (const group of raster) {
    const picture = makeRaster(group.graphics, group.bounds, 300, group.behind);
    if (picture) layer.push(picture);
  }
  layer.sort((a, b) => a.drawing - b.drawing);
  return { imagePage, layer, labels: diagramData.diagrams.flatMap(diagram => diagram.labels), diagramPicture };
}

function horizontalMarks(graphics) {
  const candidates = [];
  for (const g of graphics) {
    if (g.headingRule) continue;
    const [x0, y0, x1, y1] = g.bounds;
    const isBar = g.kind === 'fill' && g.commands?.length >= 4 &&
      g.commands.filter(p => p[0] === 'M').length === 1 &&
      g.commands.every(([op, , py]) => op === 'Z' || (op === 'M' || op === 'L') && Math.min(Math.abs(py - y0), Math.abs(py - y1)) <= 5);
    if (isBar && y1 - y0 <= 105 && x1 - x0 > (y1 - y0) * 4) {
      candidates.push({ x0, x1, y: (y0 + y1) / 2, graphic: g });
    }
    if (g.kind !== 'stroke' || g.width > 105) continue;
    let previous;
    for (const [command, x, y] of g.commands) {
      if (command === 'L' && previous && Math.abs(y - previous[1]) <= 14 && Math.abs(x - previous[0]) >= 150) {
        candidates.push({ x0: Math.min(x, previous[0]), x1: Math.max(x, previous[0]),
          y: (y + previous[1]) / 2, graphic: g });
      }
      previous = command === 'M' || command === 'L' ? [x, y] : null;
    }
  }
  return candidates;
}

export function applyTextDecorations(page, lines) {
  for (const mark of horizontalMarks(page.graphics)) {
    for (const line of lines) {
      if (mark.y < line.y - 0.55 * line.height || mark.y > line.y + 0.3 * line.height) continue;
      const glyphs = line.glyphs.filter(g => g.char &&
        g.x + glyphWidth(g) * 0.55 >= mark.x0 && g.x + glyphWidth(g) * 0.45 <= mark.x1);
      if (!glyphs.length) continue;
      const x0 = glyphs[0].x;
      const last = glyphs.at(-1);
      const x1 = last.x + glyphWidth(last);
      const spanLimit = Math.min(line.height * 0.68, (x1 - x0) * 0.6);
      if (Math.abs(mark.x0 - x0) > spanLimit || Math.abs(mark.x1 - x1) > spanLimit ||
        mark.x1 - mark.x0 < (x1 - x0) * 0.55) continue;
      const dy = (mark.y - line.y) / line.height;
      const type = dy >= 0.015 && dy <= 0.28 ? 'underline' : dy >= -0.53 && dy <= -0.21 ? 'strike' : null;
      if (!type) continue;
      for (const glyph of glyphs) glyph[type] = mark.graphic.color;
      mark.graphic.textDecoration = true;
    }
  }
}
