// 도장 그림 편집과 서명 그리기. 두 창 모두 투명 여백을 잘라 PNG로 저장한다.
import {
  h, button, icon, iconButton, isTextTarget, colorSwatch, paintSwatch, segmented, showMenu, closeMenu,
  openDialog, dragTrack, clamp, extOf, stripExt, toastError
} from './ui.js';
import { strokeMidpoint } from './engine/shared.js';

export const STAMP_EXTS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'];
const MAX_SIDE = 2000;
const PREVIEW_SIDE = 720;
const MAX_DISTANCE = 255 * Math.sqrt(3);

export function pngURL(bytes) {
  const array = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < array.length; i += 16384) binary += String.fromCharCode(...array.subarray(i, i + 16384));
  return 'data:image/png;base64,' + btoa(binary);
}

function canvas(w, hgt, cls) {
  return h('canvas', { width: w, height: hgt, class: cls });
}

function cropPng(pixels) {
  const { data, width: w, height: hgt } = pixels;
  let x0 = w, x1 = -1, y0 = hgt, y1 = -1;
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) {
    if (!data[(y * w + x) * 4 + 3]) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (x1 < x0) return null;
  const out = canvas(x1 - x0 + 1, y1 - y0 + 1);
  out.getContext('2d').putImageData(pixels, -x0, -y0);
  return new Promise((resolve, reject) => out.toBlob(async blob => {
    try {
      if (!blob) throw new Error('PNG 그림을 만들 수 없습니다.');
      resolve(await blob.arrayBuffer());
    } catch (err) { reject(err); }
  }, 'image/png'));
}

function namedDialog(title, width, content, initialName, getPixels, autofocus = true) {
  const name = h('input', { class: 'inp', type: 'text', value: initialName, autofocus });
  let busy = false;
  const save = { label: '저장', kind: 'primary', before: async () => {
    if (busy) return false;
    if (!name.value.trim()) { name.focus(); toastError('이름을 입력하세요'); return false; }
    const value = name.value.trim();
    busy = save.el.disabled = true;
    try {
      const png = await cropPng(getPixels());
      if (png) return { name: value, png };
      toastError('저장할 그림이 없습니다');
    } catch (err) { toastError(err.message); }
    finally { busy = save.el.disabled = false; }
    return false;
  } };
  const dialog = openDialog({
    title, width, content: h('div', { class: 'stamp-form' }, content,
      h('label', { class: 'stamp-name' }, '이름', name)),
    buttons: [save, { label: '취소' }]
  });
  return { ...dialog, name, save };
}

function removalMask({ data, width: w, height: hgt }, seed, rgb, tolerance, all) {
  const mask = new Uint8Array(w * hgt);
  const limit = (tolerance * MAX_DISTANCE / 100) ** 2;
  const matches = i => {
    const p = i * 4;
    return data[p + 3] > 0 && (data[p] - rgb[0]) ** 2 + (data[p + 1] - rgb[1]) ** 2 + (data[p + 2] - rgb[2]) ** 2 <= limit;
  };
  if (all) {
    for (let i = 0; i < mask.length; i++) if (matches(i)) mask[i] = 1;
  } else {
    // 누른 점에 이어진 픽셀만 네 방향으로 찾는다.
    const queue = new Int32Array(mask.length);
    let head = 0, tail = 0;
    const add = i => {
      if (mask[i]) return;
      if (!matches(i)) { mask[i] = 2; return; }
      mask[i] = 1;
      queue[tail++] = i;
    };
    add(seed);
    while (head < tail) {
      const i = queue[head++], x = i % w;
      if (x > 0) add(i - 1);
      if (x < w - 1) add(i + 1);
      if (i >= w) add(i - w);
      if (i < w * (hgt - 1)) add(i + w);
    }
  }
  return mask;
}

export function editStamp(app, blob, fileName) {
  const src = canvas(1, 1);
  const original = src.getContext('2d', { willReadFrequently: true });
  const view = canvas(1, 1, 'stamp-picture');
  const ctx = view.getContext('2d', { willReadFrequently: true });
  const sizer = h('div', { class: 'stamp-size', hidden: true });
  const cursor = h('div', { class: 'stamp-cursor', hidden: true });
  const toleranceLabel = h('output', { class: 'stamp-tolerance', hidden: true });
  const history = [];
  const redoHistory = [];
  let initial, pixels, worker, closed = false, loading = false, dragging = false, atInitial = true;
  let mode = 'wand', all = true, quarter = 0, fine = 0, zoom = 1, panX = 0, panY = 0;
  let alt = false, space = false, pointer = null;
  const modes = ['붙어 있는 부분만', '같은 색 전체'];
  const tips = {
    wand: '지울 색을 누른 채 끌면 지울 범위가 넓어집니다. 손을 떼면 지워집니다.',
    brush: '칠한 곳이 원래대로 되살아납니다.',
    eraser: '칠한 곳이 지워집니다.'
  };
  const pick = button('파일 선택', { onClick: async () => {
    if (loading) return;
    loading = true;
    refresh();
    try {
      const file = await window.native.pickStampImage();
      if (file && !closed) await loadImage(new Blob([file.bytes]), file.name);
    } catch (err) { if (!closed) toastError(err.message); }
    finally { loading = false; refresh(); }
  } });
  pick.setAttribute('autofocus', '');
  const empty = h('div', { class: 'stamp-empty-picture' }, icon('image', 32),
    h('span', null, '사진을 여기에 끌어다 놓으세요'), pick,
    h('span', { class: 'stamp-paste-tip' }, 'Ctrl+V로 붙여넣을 수도 있습니다'));
  const pushUndo = (before, wasInitial = atInitial) => {
    history.push({ pixels: before, atInitial: wasInitial });
    redoHistory.length = 0;
    atInitial = false;
  };
  const undo = iconButton('undo', '되돌리기 (Ctrl+Z)', () => {
    if (undo.disabled) return;
    const before = history.pop();
    if (!before) return;
    redoHistory.push({ pixels: copy(), atInitial });
    pixels = before.pixels;
    atInitial = before.atInitial;
    paint();
    refresh();
  });
  const redo = iconButton('redo', '다시 실행 (Ctrl+Y)', () => {
    if (redo.disabled) return;
    const next = redoHistory.pop();
    if (!next) return;
    history.push({ pixels: copy(), atInitial });
    pixels = next.pixels;
    atInitial = next.atInitial;
    paint();
    refresh();
  });
  const reset = iconButton('refresh', '원본으로 되돌리기', () => {
    if (reset.disabled) return;
    if (!atInitial) {
      history.push({ pixels: copy(), atInitial });
      redoHistory.length = 0;
      pixels = new ImageData(new Uint8ClampedArray(initial.data), initial.width, initial.height);
      atInitial = true;
      paint();
    }
    if (angleOf()) { quarter = 0; turn(0, 0); }
    refresh();
  });
  const remove = iconButton('dismiss', '사진 빼기', () => {
    worker?.terminate();
    worker = null;
    clearImage();
    dialog.name.value = '도장';
    refresh();
    pick.focus();
  });
  const actions = h('div', { class: 'stamp-actions' }, undo, redo, reset, remove);
  const stage = h('div', { class: 'stamp-stage', tabIndex: -1 }, sizer, empty, view, toleranceLabel, cursor, actions);
  const tip = h('div', { class: 'stamp-tip' });
  const auto = button('자동', { icon: 'sparkle', kind: 'primary', onClick: runAuto });
  const wand = button('배경 지우기', { icon: 'wand', kind: 'split-main', onClick: () => setMode('wand') });
  const brush = button('브러시', { icon: 'brush', onClick: () => setMode('brush') });
  const eraser = button('지우개', { icon: 'eraser', onClick: () => setMode('eraser') });
  const scope = button('', { icon: 'chevDown', kind: 'split-arrow', onClick: () => {
    if (scope.getAttribute('aria-expanded') === 'true') { closeMenu(); return; }
    scope.setAttribute('aria-expanded', 'true');
    showMenu(modes.map((label, i) => ({ label, checked: all === Boolean(i), onClick: () => {
      all = Boolean(i); scope.title = modes[i]; setMode('wand');
    } })), { anchor: scope }, {
      label: '배경 지우기 범위', toggle: scope, onClose: () => scope.setAttribute('aria-expanded', 'false')
    });
  } });
  scope.title = modes[1];
  scope.setAttribute('aria-label', '배경 지우기 범위');
  scope.setAttribute('aria-haspopup', 'menu');
  scope.setAttribute('aria-expanded', 'false');
  const size = h('input', { type: 'range', min: 4, max: 60, value: app.settings.stampBrushSize ?? 16, 'aria-label': '굵기' });
  const sizeValue = h('output');
  const sizeField = h('label', { class: 'stamp-range' }, '굵기', size, sizeValue);
  const angle = h('input', { type: 'range', min: -45, max: 45, step: 0.5, value: 0, 'aria-label': '회전' });
  const angleValue = h('output');
  const angleField = h('label', { class: 'stamp-range' }, '회전', angle, angleValue);
  const ccw = button('90°', { icon: 'rotateCcw', title: '왼쪽으로 90° 회전', onClick: () => turn(-90) });
  const cw = button('90°', { icon: 'rotateCw', title: '오른쪽으로 90° 회전', onClick: () => turn(90) });
  for (const b of [ccw, cw]) b.setAttribute('aria-label', b.title);
  const toolbar = h('div', { class: 'stamp-toolbar' }, auto, h('div', { class: 'split' }, wand, scope), brush, eraser, sizeField,
    h('div', { class: 'stamp-rotation' }, angleField, ccw, cw));
  const dialog = namedDialog('새 도장', 720, [toolbar, tip, stage], '도장', stampPixels, false);
  const controls = [auto, wand, scope, brush, eraser, size, angle, ccw, cw];
  const angleOf = () => quarter + fine;
  const radians = () => angleOf() * Math.PI / 180;
  const copy = () => new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height);
  const isOpen = () => !closed && dialog.el.closest('.dlg-back.show');

  function clearImage() {
    initial = pixels = null;
    history.length = 0;
    redoHistory.length = 0;
    atInitial = true;
    quarter = fine = panX = panY = 0;
    zoom = 1;
    pointer = null;
    angle.value = 0;
    angleValue.value = '0°';
  }

  function refresh() {
    const ready = Boolean(pixels);
    const blocked = Boolean(worker || loading || dragging);
    for (const control of controls) control.disabled = !ready || blocked;
    dialog.save.el.disabled = !ready || blocked;
    pick.disabled = loading;
    undo.disabled = !ready || blocked || !history.length;
    redo.disabled = !ready || blocked || !redoHistory.length;
    reset.disabled = !ready || blocked || (atInitial && !angleOf());
    remove.disabled = dragging;
    view.hidden = sizer.hidden = actions.hidden = tip.hidden = !ready;
    empty.hidden = ready;
    stage.classList.toggle('empty', !ready);
    stage.setAttribute('aria-busy', String(Boolean(worker || loading)));
    sizeField.hidden = mode === 'wand';
    showCursor();
  }

  function setMode(next) {
    mode = next;
    for (const [name, button] of Object.entries({ wand, brush, eraser })) {
      button.classList.toggle('on', mode === name);
      button.setAttribute('aria-pressed', String(mode === name));
    }
    tip.textContent = tips[mode];
    refresh();
  }

  function paint() {
    original.putImageData(pixels, 0, 0);
    ctx.clearRect(0, 0, view.width, view.height);
    ctx.drawImage(src, 0, 0, view.width, view.height);
  }

  function positionView() {
    const cos = Math.abs(Math.cos(radians())), sin = Math.abs(Math.sin(radians()));
    const w = view.width, hgt = view.height;
    const rw = cos * w + sin * hgt, rh = sin * w + cos * hgt;
    view.style.width = `min(${w}px, ${100 * w / rw}cqw, ${48 * w / rh}vh, ${400 * w / rh}px)`;
    sizer.style.height = `max(96px, min(${rh}px, ${100 * rh / rw}cqw, 400px, 48vh))`;
    view.style.transform = `translate(-50%, -50%) translate(${panX}px, ${panY}px) scale(${zoom}) rotate(${angleOf()}deg)`;
    showCursor();
  }

  function turn(delta, value = fine) {
    quarter = (quarter + delta) % 360;
    fine = clamp(value, -45, 45);
    angle.value = fine;
    angleValue.value = angleOf() + '°';
    positionView();
    if (pixels) reset.disabled = Boolean(worker || loading || dragging) || (atInitial && !angleOf());
  }

  async function loadImage(file, name) {
    const url = URL.createObjectURL(file);
    const img = h('img', { src: url });
    try {
      await img.decode();
      if (closed) return;
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const hgt = Math.max(1, Math.round(img.naturalHeight * scale));
      clearImage();
      src.width = w;
      src.height = hgt;
      original.drawImage(img, 0, 0, w, hgt);
      initial = original.getImageData(0, 0, w, hgt);
      pixels = new ImageData(new Uint8ClampedArray(initial.data), w, hgt);
      const preview = Math.min(1, PREVIEW_SIDE / Math.max(w, hgt));
      view.width = Math.max(1, Math.round(w * preview));
      view.height = Math.max(1, Math.round(hgt * preview));
      dialog.name.value = stripExt(name) || '도장';
      setMode('wand');
      paint();
      turn(0);
      if (isOpen()) stage.focus({ preventScroll: true });
    } catch (err) { if (!closed) toastError('그림을 열 수 없습니다.'); }
    finally { URL.revokeObjectURL(url); }
  }

  async function importImage(file, name) {
    if (loading || pixels || closed) return;
    loading = true;
    refresh();
    try { await loadImage(file, name); }
    finally { loading = false; refresh(); }
  }

  function stampPixels() {
    if (!angleOf()) return pixels;
    const rad = radians(), cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
    const size = n => Math.ceil(n - 1e-8);
    const out = canvas(size(src.width * cos + src.height * sin), size(src.width * sin + src.height * cos));
    const g = out.getContext('2d', { willReadFrequently: true });
    g.translate(out.width / 2, out.height / 2);
    g.rotate(rad);
    g.drawImage(src, -src.width / 2, -src.height / 2);
    return g.getImageData(0, 0, out.width, out.height);
  }

  function runAuto() {
    const before = pixels;
    const input = new Uint8ClampedArray(before.data);
    try {
      const current = worker = new Worker(new URL('./stamp-auto-worker.js', import.meta.url), { type: 'module' });
      const finish = () => { current.terminate(); worker = null; refresh(); };
      current.addEventListener('message', ({ data }) => {
        if (worker !== current || closed) return;
        pushUndo(before);
        pixels = new ImageData(data, before.width, before.height);
        paint();
        finish();
      });
      current.addEventListener('error', e => {
        e.preventDefault();
        if (worker !== current || closed) return;
        finish();
        toastError('도장 사진을 자동으로 처리하지 못했습니다.');
      });
      current.postMessage({ data: input, width: before.width, height: before.height }, [input.buffer]);
      refresh();
    } catch (err) {
      worker?.terminate();
      worker = null;
      refresh();
      toastError('도장 사진을 자동으로 처리하지 못했습니다.');
    }
  }

  function point(ev, w, hgt) {
    const box = view.getBoundingClientRect();
    const x = ev.clientX - box.left - box.width / 2, y = ev.clientY - box.top - box.height / 2;
    const cos = Math.cos(radians()), sin = Math.sin(radians());
    return [w * (0.5 + (x * cos + y * sin) / (view.clientWidth * zoom)),
      hgt * (0.5 + (y * cos - x * sin) / (view.clientHeight * zoom))];
  }

  function effectiveMode(reverse) {
    return reverse && mode !== 'wand' ? (mode === 'brush' ? 'eraser' : 'brush') : mode;
  }

  function showCursor() {
    const tool = effectiveMode(alt);
    const canPaint = pixels && !worker && !space && tool !== 'wand';
    stage.classList.toggle('stamp-pan', space && Boolean(pixels));
    view.classList.toggle('erasing', tool === 'wand');
    view.classList.toggle('stamp-painting', Boolean(canPaint));
    cursor.hidden = true;
    if (!canPaint || !pointer) return;
    const [x, y] = point(pointer, src.width, src.height);
    if (x < 0 || x >= src.width || y < 0 || y >= src.height) return;
    const box = stage.getBoundingClientRect();
    const diameter = Number(size.value) * view.clientWidth * zoom / src.width;
    Object.assign(cursor.style, { left: (pointer.clientX - box.left) + 'px', top: (pointer.clientY - box.top) + 'px',
      width: diameter + 'px', height: diameter + 'px' });
    cursor.classList.toggle('restore', tool === 'brush');
    cursor.hidden = false;
  }

  function wandStroke(e) {
    const seedFor = ({ width: w, height: hgt }) => {
      const [x, y] = point(e, w, hgt);
      return clamp(Math.floor(y), 0, hgt - 1) * w + clamp(Math.floor(x), 0, w - 1);
    };
    const seed = seedFor(pixels);
    if (!pixels.data[seed * 4 + 3]) { endGesture(); return; }
    const rgb = pixels.data.slice(seed * 4, seed * 4 + 3);
    const sample = view.width === pixels.width && view.height === pixels.height ? pixels : ctx.getImageData(0, 0, view.width, view.height);
    const bounds = stage.getBoundingClientRect();
    toleranceLabel.style.left = clamp(e.clientX - bounds.left + 12, 0, Math.max(0, bounds.width - 110)) + 'px';
    toleranceLabel.style.top = Math.max(0, e.clientY - bounds.top - 32) + 'px';
    toleranceLabel.hidden = false;
    let tolerance = 0;
    const preview = () => {
      frame = 0;
      toleranceLabel.value = '허용 오차 ' + Math.round(tolerance) + '%';
      const mask = removalMask(sample, seedFor(sample), rgb, tolerance, all);
      const overlay = ctx.createImageData(view.width, view.height);
      for (let i = 0; i < mask.length; i++) if (mask[i] === 1) {
        const p = i * 4;
        overlay.data[p] = 15; overlay.data[p + 1] = 108;
        overlay.data[p + 2] = 189; overlay.data[p + 3] = 120;
      }
      ctx.putImageData(overlay, 0, 0);
      ctx.globalCompositeOperation = 'destination-over';
      ctx.drawImage(src, 0, 0, view.width, view.height);
      ctx.globalCompositeOperation = 'source-over';
    };
    const update = (dx, dy) => { tolerance = clamp(Math.hypot(dx, dy) / 2, 0, 100); };
    let frame = requestAnimationFrame(preview);
    dragTrack(e, {
      cursor: 'crosshair',
      move: (ev, dx, dy) => { update(dx, dy); if (!frame) frame = requestAnimationFrame(preview); },
      end: (ev, started, dx, dy) => {
        cancelAnimationFrame(frame);
        toleranceLabel.hidden = true;
        if (isOpen()) {
          if (ev.type !== 'pointercancel') {
            update(dx, dy);
            const mask = removalMask(pixels, seed, rgb, tolerance, all);
            if (mask.includes(1)) {
              pushUndo(copy());
              for (let i = 0; i < mask.length; i++) if (mask[i] === 1) pixels.data[i * 4 + 3] = 0;
            }
          }
          paint();
        }
        endGesture();
      }
    });
  }

  function brushStroke(e) {
    const before = copy();
    const { data, width: w, height: hgt } = pixels;
    const paintPixels = new Uint32Array(data.buffer);
    const sourcePixels = new Uint32Array(initial.data.buffer);
    const queue = [];
    let last = point(e, w, hgt), frame = 0, changed = false;
    const flush = () => {
      frame = 0;
      if (!isOpen()) return;
      let dirty = false;
      for (const { next, restore } of queue) {
        const radius = Number(size.value) / 2;
        const dx = next[0] - last[0], dy = next[1] - last[1];
        const distance = dx * dx + dy * dy;
        const x0 = Math.max(0, Math.floor(Math.min(next[0], last[0]) - radius));
        const x1 = Math.min(w - 1, Math.ceil(Math.max(next[0], last[0]) + radius));
        const y0 = Math.max(0, Math.floor(Math.min(next[1], last[1]) - radius));
        const y1 = Math.min(hgt - 1, Math.ceil(Math.max(next[1], last[1]) + radius));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const ax = x + 0.5 - last[0], ay = y + 0.5 - last[1];
          const t = distance ? clamp((ax * dx + ay * dy) / distance, 0, 1) : 0;
          if ((ax - t * dx) ** 2 + (ay - t * dy) ** 2 > radius ** 2) continue;
          const i = y * w + x;
          const value = restore ? sourcePixels[i] : 0;
          if (paintPixels[i] !== value) { paintPixels[i] = value; dirty = true; }
        }
        last = next;
      }
      queue.length = 0;
      if (dirty) { changed = true; paint(); }
    };
    const enqueue = ev => {
      queue.push({ next: point(ev, w, hgt), restore: effectiveMode(ev.altKey) === 'brush' });
      if (!frame) frame = requestAnimationFrame(flush);
    };
    enqueue(e);
    dragTrack(e, {
      move: ev => {
        pointer = ev;
        showCursor();
        const samples = ev.getCoalescedEvents?.();
        for (const sample of samples?.length ? samples : [ev]) enqueue(sample);
      },
      end: ev => {
        cancelAnimationFrame(frame);
        if (isOpen()) {
          if (ev.type === 'pointercancel') { pixels = before; paint(); }
          else {
            queue.push({ next: point(ev, w, hgt), restore: effectiveMode(ev.altKey) === 'brush' });
            flush();
            if (changed) pushUndo(before);
          }
        }
        endGesture();
      }
    });
  }

  function endGesture() {
    dragging = false;
    refresh();
  }

  stage.addEventListener('pointerdown', e => {
    if (auto.disabled || e.button !== 0 || (e.target !== view && !(space && e.target === stage))) return;
    e.preventDefault();
    dragging = true;
    refresh();
    if (space) {
      const x = panX, y = panY;
      dragTrack(e, { cursor: 'grabbing', move: (ev, dx, dy) => { panX = x + dx; panY = y + dy; positionView(); }, end: endGesture });
    } else if (mode === 'wand') wandStroke(e);
    else brushStroke(e);
  });
  stage.addEventListener('pointermove', e => { pointer = e.target.closest('button') ? null : e; alt = e.altKey; showCursor(); });
  stage.addEventListener('pointerleave', () => { pointer = null; showCursor(); });
  stage.addEventListener('wheel', e => {
    if (auto.disabled || (!e.ctrlKey && !e.shiftKey)) return;
    e.preventDefault();
    const delta = e.deltaY || e.deltaX;
    if (!delta) return;
    if (e.ctrlKey) {
      const next = clamp(zoom * (delta < 0 ? 1.2 : 1 / 1.2), 1, 8);
      const r = stage.getBoundingClientRect();
      const x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
      panX = next === 1 ? 0 : x - (x - panX) * next / zoom;
      panY = next === 1 ? 0 : y - (y - panY) * next / zoom;
      zoom = next;
      positionView();
    } else turn(0, fine + (delta < 0 ? -0.5 : 0.5));
  }, { passive: false });

  size.addEventListener('input', () => {
    sizeValue.value = size.value + 'px';
    app.saveSetting('stampBrushSize', Number(size.value));
    showCursor();
  });
  sizeValue.value = size.value + 'px';
  angle.addEventListener('input', () => turn(0, Number(angle.value)));
  angle.addEventListener('dblclick', () => { quarter = 0; turn(0, 0); });

  const fileDrag = e => {
    if (!e.dataTransfer?.types.includes('Files')) return false;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = pixels || loading ? 'none' : 'copy';
    app.hideDropNow();
    return true;
  };
  const dragOver = e => {
    if (fileDrag(e) && !pixels && !loading) stage.classList.add('file-over');
  };
  stage.addEventListener('dragenter', dragOver);
  stage.addEventListener('dragover', dragOver);
  stage.addEventListener('dragleave', e => {
    if (!stage.contains(e.relatedTarget)) stage.classList.remove('file-over');
  });
  stage.addEventListener('drop', e => {
    stage.classList.remove('file-over');
    if (!fileDrag(e) || pixels || loading) return;
    const file = [...e.dataTransfer.files].find(f => STAMP_EXTS.includes(extOf(f.name)));
    if (file) importImage(file, file.name);
    else toastError('지원하는 이미지 파일을 선택하세요');
  });
  const paste = e => {
    if (!isOpen() || pixels || loading) return;
    const image = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
    if (image) { e.preventDefault(); importImage(image, '도장'); }
  };
  const keydown = e => {
    if (!isOpen()) return;
    const text = isTextTarget(e.target);
    if (e.ctrlKey && e.key.toLowerCase() === 'v' && !pixels && !loading) {
      window.native.stampClipboard(false).then(image => {
        if (image && isOpen()) importImage(new Blob([image.bytes], { type: image.type }), '도장');
      }).catch(err => { if (isOpen()) toastError(err.message); });
    }
    if (e.key === 'Alt' && pixels && mode !== 'wand') { alt = true; e.preventDefault(); showCursor(); }
    if (!text && e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'z' && !undo.disabled) { e.preventDefault(); undo.click(); }
    if (!text && e.ctrlKey && ((e.key.toLowerCase() === 'y' && !e.shiftKey) || (e.shiftKey && e.key.toLowerCase() === 'z')) && !redo.disabled) { e.preventDefault(); redo.click(); }
    if (!pixels || text) return;
    if (e.code === 'Space' && (!e.target.closest?.('button') || pointer)) {
      space = true; e.preventDefault(); showCursor();
    }
    if (!size.disabled && mode !== 'wand' && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === '[' || e.key === ']')) {
      e.preventDefault();
      size.value = Number(size.value) + (e.key === '[' ? -1 : 1);
      size.dispatchEvent(new Event('input'));
    }
  };
  const keyup = e => {
    if (e.key === 'Alt') alt = false;
    if (e.code === 'Space') space = false;
    showCursor();
  };
  const blur = () => { space = alt = false; showCursor(); };
  window.addEventListener('paste', paste, true);
  window.addEventListener('keydown', keydown, true);
  window.addEventListener('keyup', keyup, true);
  window.addEventListener('blur', blur);
  clearImage();
  setMode('wand');
  if (blob) importImage(blob, fileName);
  return dialog.result.finally(() => {
    closed = true;
    worker?.terminate();
    window.removeEventListener('paste', paste, true);
    window.removeEventListener('keydown', keydown, true);
    window.removeEventListener('keyup', keyup, true);
    window.removeEventListener('blur', blur);
  });
}

export function drawSignature() {
  const W = 600, H = 220;
  const view = canvas(W * 2, H * 2, 'stamp-signature');
  const ctx = view.getContext('2d', { willReadFrequently: true });
  ctx.scale(2, 2);
  ctx.lineCap = ctx.lineJoin = 'round';
  const colors = [['검정', '#000000'], ['파랑', '#0f6cbd'], ['빨강', '#e81224']];
  let color = colors[0][1], width = 3, drawing = false;
  const swatches = colors.map(([label, c]) => colorSwatch(c, label, c === color, () => {
    color = c;
    swatches.forEach((b, i) => paintSwatch(b, colors[i][1] === color));
  }));
  const widths = segmented([
    { value: 1.5, label: '얇게' }, { value: 3, label: '보통' }, { value: 5, label: '굵게' }
  ], width, v => { width = v; });
  view.addEventListener('pointerdown', e => {
    if (drawing || e.button !== 0) return;
    e.preventDefault();
    drawing = true;
    const r = view.getBoundingClientRect();
    const point = ev => [clamp((ev.clientX - r.left) * W / r.width, 0, W), clamp((ev.clientY - r.top) * H / r.height, 0, H)];
    let last = point(e), anchor = last, at = e.timeStamp, weight = width;
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(...last, weight / 2, 0, Math.PI * 2);
    ctx.fill();
    const stroke = (control, to, size) => {
      ctx.lineWidth = size;
      ctx.beginPath();
      ctx.moveTo(...anchor);
      ctx.quadraticCurveTo(...control, ...to);
      ctx.stroke();
      anchor = to;
    };
    const add = ev => {
      const next = point(ev);
      const dist = Math.hypot(next[0] - last[0], next[1] - last[1]);
      if (dist < 0.1) return;
      const speed = dist / Math.max(1, ev.timeStamp - at);
      weight = weight * 0.65 + width * (1.15 - 0.35 * clamp(speed / 1.5, 0, 1)) * 0.35;
      stroke(last, strokeMidpoint(...last, ...next), weight);
      last = next; at = ev.timeStamp;
    };
    dragTrack(e, {
      cursor: 'crosshair',
      move: ev => {
        const samples = ev.getCoalescedEvents?.() || [];
        for (const p of samples.length ? samples : [ev]) add(p);
      },
      end: ev => {
        drawing = false;
        if (ev.type !== 'pointercancel') add(ev);
        stroke(last, last, weight);
      }
    });
  });
  const toolbar = h('div', { class: 'stamp-toolbar' }, h('div', { class: 'stamp-colors', role: 'group', 'aria-label': '서명 색' }, swatches),
    widths.el, button('다시 그리기', { onClick: () => ctx.clearRect(0, 0, W, H) }));
  const drawingArea = h('div', { class: 'stamp-pad' }, view);
  return namedDialog('서명 그리기', 648, [toolbar, drawingArea], '서명',
    () => ctx.getImageData(0, 0, view.width, view.height)).result;
}
