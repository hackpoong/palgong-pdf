// OCR의 글자 상자는 이미 기울기를 바로잡은 그림의 좌표다.
export function scanTransform(mupdf, width, height, angle, rotation = 0) {
  const sideways = rotation === 90 || rotation === 270;
  const w = sideways ? height : width, h = sideways ? width : height;
  const { Matrix } = mupdf;
  const matrix = Matrix.concat(Matrix.translate(-width / 2, -height / 2), Matrix.rotate(-(angle || 0) - rotation));
  return { w, h, matrix: Matrix.concat(matrix, Matrix.translate(w / 2, h / 2)) };
}

export function renderScan(mupdf, page, angle, rotation) {
  const [left, top, right, bottom] = page.getBounds();
  const { w, h, matrix } = scanTransform(mupdf, right - left, bottom - top, angle, rotation);
  const scale = 2800 / Math.max(w, h);
  const { Matrix } = mupdf;
  const transform = Matrix.concat(Matrix.concat(Matrix.translate(-left, -top), matrix), Matrix.scale(scale, scale));
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, Math.ceil(w * scale), Math.ceil(h * scale)], false);
  try {
    const device = new mupdf.DrawDevice(transform, pixmap);
    try {
      pixmap.clear(255);
      page.run(device, Matrix.identity);
      device.close();
    } finally { device.destroy(); }
    return { pixmap, scale, w, h, matrix };
  } catch (error) {
    pixmap.destroy();
    throw error;
  }
}

function ruledLines(dark, width, height, scale, paper) {
  const graphics = [];
  const unit = n => Math.round(n * 100 / scale);
  const min = Math.max(12, Math.round(18 * scale));
  const gap = Math.max(1, Math.round(scale));
  for (const vertical of [false, true]) {
    const along = vertical ? height : width;
    const across = vertical ? width : height;
    let active = [];
    const add = ({ start, end, first, last }) => {
      if (last - first + 1 > 4 * scale) return;
      const cross = unit((first + last + 1) / 2);
      const a = vertical ? [cross, unit(start)] : [unit(start), cross];
      const b = vertical ? [cross, unit(end)] : [unit(end), cross];
      graphics.push({ kind: 'stroke', alpha: 1, color: '#000000',
        width: unit(last - first + 1), bounds: [...a, ...b], clip: paper,
        drawing: graphics.length, commands: [['M', ...a], ['L', ...b]] });
    };
    for (let row = 0; row < across; row++) {
      const next = [];
      let first = -1, last = -1, count = 0;
      for (let col = 0; col <= along; col++) {
        const pixel = vertical ? col * width + row : row * width + col;
        if (col < along && dark[pixel]) {
          if (first < 0) first = col;
          last = col;
          count++;
        } else if (first >= 0 && (col === along || col - last > gap)) {
          if (last + 1 - first >= min && count >= (last + 1 - first) * 0.8) {
            const prior = active.find(line => !line.joined &&
              Math.min(last + 1, line.end) - Math.max(first, line.start) >= 0.8 * Math.max(last + 1 - first, line.end - line.start));
            if (prior) {
              prior.joined = true;
              next.push({ ...prior, joined: false, last: row,
                start: Math.min(first, prior.start), end: Math.max(last + 1, prior.end) });
            } else next.push({ start: first, end: last + 1, first: row, last: row });
          }
          first = -1;
          count = 0;
        }
      }
      active.filter(line => !line.joined).forEach(add);
      active = next;
    }
    active.forEach(add);
  }
  return graphics;
}

function colorRegions(tiles, columns, rows) {
  const regions = [];
  for (let tile = 0; tile < tiles.length; tile++) {
    if (tiles[tile] < 4) continue;
    const queue = [tile];
    tiles[tile] = 0;
    let left = columns, right = 0, top = rows, bottom = 0;
    for (let i = 0; i < queue.length; i++) {
      const y = Math.floor(queue[i] / columns), x = queue[i] % columns;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      for (let yy = Math.max(0, y - 1); yy <= Math.min(rows - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(columns - 1, x + 1); xx++) {
          const neighbor = yy * columns + xx;
          if (tiles[neighbor] >= 4) { queue.push(neighbor); tiles[neighbor] = 0; }
        }
      }
    }
    if (queue.length >= 3) regions.push([left, top, right, bottom]);
  }
  return regions;
}

function paperColor(pixels, width, height) {
  const samples = [];
  for (const x of [0, Math.max(0, width - 12)]) {
    for (const y of [0, Math.max(0, height - 12)]) {
      for (let row = y; row < Math.min(height, y + 12); row += 2) {
        for (let col = x; col < Math.min(width, x + 12); col += 2) {
          const i = 3 * (row * width + col);
          const color = [pixels[i], pixels[i + 1], pixels[i + 2]];
          if (Math.min(...color) >= 140) samples.push(color);
        }
      }
    }
  }
  return [0, 1, 2].map(channel =>
    samples.map(color => color[channel]).sort((a, b) => a - b)[samples.length >> 1] ?? 255);
}

function isPaper(r, g, b, paper) {
  return Math.abs(r - paper[0]) < 18 && Math.abs(g - paper[1]) < 18 && Math.abs(b - paper[2]) < 18;
}

function colorPictures(mupdf, pixels, width, height, scale, tileSize, regions, background) {
  const pictures = [];
  for (const region of regions) {
    const [left, top, right, bottom] = region.map((n, i) => n * tileSize + (i < 2 ? -2 : 2))
      .map((n, i) => Math.min(i % 2 ? height : width, Math.max(0, n)));
    const w = right - left, h = bottom - top;
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
    try {
      const crop = pixmap.getPixels();
      // 흰 종이 성분을 알파로 옮겨 그 위에 놓인 색을 투명 PNG로 담는다.
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const src = 3 * ((y + top) * width + x + left), dst = 4 * (y * w + x);
          const r = pixels[src], g = pixels[src + 1], b = pixels[src + 2];
          const min = Math.min(r, g, b);
          const paper = min >= 244 || isPaper(r, g, b, background) ? 255 : min;
          crop[dst] = Math.max(0, r - paper);
          crop[dst + 1] = Math.max(0, g - paper);
          crop[dst + 2] = Math.max(0, b - paper);
          crop[dst + 3] = 255 - paper;
        }
      }
      pictures.push({ kind: 'picture', behind: true, bytes: pixmap.asPNG().slice(),
        bounds: [left, top, right, bottom].map(n => Math.round(n * 100 / scale)) });
    } finally { pixmap.destroy(); }
  }
  return pictures;
}

export function scanArtwork(mupdf, page, { lines, angle, rotation }, includeColors = true) {
  const { pixmap, scale, w, h, matrix } = renderScan(mupdf, page, angle, rotation);
  try {
    const width = pixmap.getWidth(), height = pixmap.getHeight();
    const pixels = pixmap.getPixels();
    const dark = new Uint8Array(width * height);
    const tileSize = Math.max(8, Math.min(32, Math.round(scale * 3)));
    const columns = Math.ceil(width / tileSize), rows = Math.ceil(height / tileSize);
    const tiles = includeColors ? new Uint16Array(columns * rows) : null;
    const background = includeColors ? paperColor(pixels, width, height) : null;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const r = pixels[i * 3], g = pixels[i * 3 + 1], b = pixels[i * 3 + 2];
        const low = Math.min(r, g, b), chroma = Math.max(r, g, b) - low;
        if (includeColors && low < 225 && chroma >= 24 && !isPaper(r, g, b, background)) {
          tiles[Math.floor(y / tileSize) * columns + Math.floor(x / tileSize)]++;
        }
        else if (Math.max(r, g, b) < 176) dark[i] = 1;
      }
    }
    const paper = [0, 0, Math.round(w * 100), Math.round(h * 100)];
    const layer = includeColors
      ? colorPictures(mupdf, pixels, width, height, scale, tileSize, colorRegions(tiles, columns, rows), background) : [];
    return { lines, matrix, width: paper[2], height: paper[3], layer,
      graphics: ruledLines(dark, width, height, scale, paper) };
  } finally { pixmap.destroy(); }
}
