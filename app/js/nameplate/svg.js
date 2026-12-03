// 직원명패 ops → SVG 변환 및 Canvas 기반 글자 폭 측정.

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

let measureCtx = null;
let clipSeq = 0;

const num = v => (Math.abs(v) < 1e-9 ? '0' : String(Math.round(v * 10000) / 10000));

function getMeasureCtx() {
  if (!measureCtx) {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  }
  return measureCtx;
}

export function measureTextMm(text, sizeMm, bold = true) {
  if (!text || !(sizeMm > 0)) return 0;
  const ctx = getMeasureCtx();
  const refPx = 200;
  ctx.font = `${bold ? 700 : 400} ${refPx}px "Malgun Gothic", sans-serif`;
  return ctx.measureText(String(text)).width * (sizeMm / refPx);
}

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v != null && v !== false) el.setAttribute(k, String(v));
    }
  }
  return el;
}

function pathData(d) {
  let out = '';
  for (const seg of d) {
    if (seg.op === 'M') out += `M${num(seg.x)} ${num(seg.y)}`;
    else if (seg.op === 'L') out += `L${num(seg.x)} ${num(seg.y)}`;
    else if (seg.op === 'Q') out += `Q${num(seg.cx)} ${num(seg.cy)} ${num(seg.x)} ${num(seg.y)}`;
    else if (seg.op === 'Z') out += 'Z';
  }
  return out;
}

function renderOpsInto(parent, ops, defs, photos, interactive) {
  for (const op of ops) {
    if (op.t === 'group') {
      const tf = op.rotate
        ? `translate(${num(op.tx)} ${num(op.ty)}) rotate(${num(op.rotate)})`
        : `translate(${num(op.tx)} ${num(op.ty)})`;
      const g = svgEl('g', { transform: tf });
      renderOpsInto(g, op.ops, defs, photos, interactive);
      parent.appendChild(g);
    } else if (op.t === 'poly') {
      parent.appendChild(svgEl('polygon', {
        points: op.points.map(([x, y]) => `${num(x)},${num(y)}`).join(' '),
        fill: op.fill || 'none'
      }));
    } else if (op.t === 'path') {
      parent.appendChild(svgEl('path', {
        d: pathData(op.d),
        fill: op.fill || 'none',
        stroke: op.stroke || 'none',
        'stroke-width': op.lw != null ? num(op.lw) : null,
        'stroke-linecap': op.stroke ? 'round' : null,
        'stroke-linejoin': op.stroke ? 'round' : null
      }));
    } else if (op.t === 'line') {
      parent.appendChild(svgEl('line', {
        x1: num(op.x),
        y1: num(op.y),
        x2: num(op.x2),
        y2: num(op.y2),
        stroke: op.stroke || '#000000',
        'stroke-width': num(op.lw ?? 0.3),
        'stroke-linecap': 'butt'
      }));
    } else if (op.t === 'rect') {
      parent.appendChild(svgEl('rect', {
        x: num(op.x),
        y: num(op.y),
        width: num(op.w),
        height: num(op.h),
        fill: op.fill || 'none',
        stroke: op.lw ? (op.stroke || '#000000') : 'none',
        'stroke-width': op.lw ? num(op.lw) : null
      }));
    } else if (op.t === 'text') {
      const anchor = op.align === 'center' ? 'middle' : op.align === 'right' ? 'end' : 'start';
      const attrs = {
        x: num(op.x),
        y: num(op.y),
        fill: op.color || '#000000',
        'font-family': '"Malgun Gothic", sans-serif',
        'font-weight': op.bold === false ? '400' : '700',
        'font-size': num(op.size),
        'text-anchor': anchor,
        'xml:space': 'preserve'
      };
      if (op.rotate) {
        attrs.transform = `rotate(${num(op.rotate)} ${num(op.x)} ${num(op.y)})`;
      }
      const t = svgEl('text', attrs);
      t.textContent = op.text;
      parent.appendChild(t);
    } else if (op.t === 'image') {
      const src = photos?.[op.personIndex];
      if (!src) continue;
      const [cx, cy, cw, ch] = op.crop || [0, 0, 1, 1];
      const cid = 'np-clip-' + (++clipSeq);
      const cp = svgEl('clipPath', { id: cid });
      cp.appendChild(svgEl('rect', {
        x: num(op.x),
        y: num(op.y),
        width: num(op.w),
        height: num(op.h)
      }));
      defs.appendChild(cp);

      const imgW = op.w / Math.max(1e-6, cw);
      const imgH = op.h / Math.max(1e-6, ch);
      const imgX = op.x - cx * imgW;
      const imgY = op.y - cy * imgH;
      const img = svgEl('image', {
        href: src,
        x: num(imgX),
        y: num(imgY),
        width: num(imgW),
        height: num(imgH),
        preserveAspectRatio: 'none',
        'clip-path': `url(#${cid})`
      });
      img.setAttributeNS(XLINK_NS, 'xlink:href', src);
      if (interactive) img.dataset.role = 'photo-img';
      parent.appendChild(img);
    }
  }
}

export function renderOpsSvg(ops, { viewBoxW, viewBoxH, width, height, photos = [], className = '', interactive = false } = {}) {
  const svg = svgEl('svg', {
    xmlns: SVG_NS,
    viewBox: `0 0 ${num(viewBoxW)} ${num(viewBoxH)}`,
    width: width || null,
    height: height || null,
    class: className || null
  });
  svg.setAttribute('xmlns:xlink', XLINK_NS);
  const defs = svgEl('defs');
  svg.appendChild(defs);
  renderOpsInto(svg, ops, defs, photos, interactive);
  return svg;
}
