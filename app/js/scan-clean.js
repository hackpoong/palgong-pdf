import { Engine, jobTransfers } from './engine/client.js';
import { h, button, numField, segmented, collapsible, debounce, progressOn, toastError } from './ui.js';
import { telemetry, bucketCount } from './telemetry.js';

function runScanClean(makeSpec, onProgress) {
  const engine = new Engine();
  let canceled = false, rejectStop;
  const stopped = new Promise((_, reject) => { rejectStop = reject; });
  const canceledError = () => Object.assign(new Error('취소되었습니다.'), { code: 'CANCELED' });
  const check = () => {
    if (canceled) throw canceledError();
  };
  const cancel = () => {
    if (canceled) return;
    canceled = true;
    rejectStop(canceledError());
  };
  const run = async () => {
    const spec = await makeSpec();
    check();
    await engine.call('scanCleanOpen', { spec }, jobTransfers(spec));
    const { options, pages } = spec, ocr = window.native.ocr;
    const rotations = options.orient ? [0, 90, 180, 270] : options.deskew ? [0] : [];
    let available, text = 0, protectedPages = 0, resetOcr = 0, scanned = 0, preview = null;
    const blank = [];
    for (const [index, p] of pages.entries()) {
      const type = await engine.call('scanCleanPage', { index });
      if (type === 'text') text++;
      else if (type === 'protected') protectedPages++;
      else {
        scanned++;
        const results = [];
        if (rotations.length && available === undefined) {
          const status = await ocr?.available().catch(() => null);
          available = !!status?.available;
        }
        for (const [i, rotation] of rotations.entries()) {
          check();
          if (!available) break;
          const bytes = await engine.call('scanCleanOcr', { rotation });
          const result = await ocr.recognize(bytes.buffer).catch(() => null);
          results.push({ rotation, result });
          if (result?.available === false) available = false;
          if (!canceled) onProgress((index + (i + 1) / (rotations.length + 1)) / pages.length * 0.96);
        }
        check();
        const result = await engine.call('scanCleanApply', { results });
        if (result.blank) blank.push({ id: p.id, bytes: result.blank });
        if (result.preview) preview = result.preview;
        if (result.resetOcr) resetOcr++;
      }
      onProgress((index + 1) / pages.length * 0.96);
    }
    const result = await engine.call('scanCleanFinish');
    return { ...result, preview, blank, scanned, resetOcr, text, protectedPages, noOcr: options.orient && available === false };
  };
  const promise = Promise.race([run(), stopped]).finally(() => engine.terminate());
  return { promise, cancel, check };
}

const pngUrl = bytes => URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));

// 이름과 고르는 칸을 한 줄에
const inline = (label, control) => h('div', { class: 'sc-inline' }, h('span', { class: 'nf-label' }, label), control);

// 스캔 문서 정리(파워포인트 「그림 서식」처럼 접는 묶음): 자동 정리 · 방향·기울기 · 색·밝기 · 빈 쪽 찾기.
// 값을 바꾸면 지금 쪽에 바로 어림해 보이고(돌리기·CSS 필터), 잠시 뒤 실제 결과 그림으로 바꿔 보인다. 「적용」으로 확정.
const DEFAULTS = { angle: 0, zoom: 100, color: 'keep', white: 0, bright: 0, contrast: 0, sharp: 0 };
const SHARP = [null, 'weak', 'normal', 'strong'];

export function buildScanCleanPanel(t, body, foot, field, scopeControl) {
  let scope = 'cur', task = null, disposed = false, previewUrl = null, held = false, blanks = [], again = false;
  // 격자는 기울기·확대를 바꾸는 동안(끌거나 값을 고친 직후 잠깐)만 보인다
  let dragGrid = false, gridFlash = 0;
  const st = { ...DEFAULTS };
  const edited = () => !!(st.angle || st.zoom !== 100 || st.color !== 'keep' || st.white || st.bright || st.contrast || st.sharp);
  const curPage = () => t.model.pages[t.cur];

  // ── 자동 정리
  const autoBtn = button('자동 정리', { icon: 'sparkle', kind: 'primary', onClick: () => start('auto') });
  const autoBox = h('div', { class: 'sc-auto' }, autoBtn, h('span', { class: 'pf-h' }, '방향·기울기를 바로잡고 글자를 선명하게 합니다.'));

  // ── 방향·기울기
  const ccw = button('왼쪽 90°', { icon: 'rotateCcw', title: '왼쪽으로 90° 돌리기', onClick: () => t.rotate(t.scopeIds(scope), -90) });
  const cw = button('오른쪽 90°', { icon: 'rotateCw', title: '오른쪽으로 90° 돌리기', onClick: () => t.rotate(t.scopeIds(scope), 90) });
  const angleField = numField({ label: '기울기', min: -45, max: 45, step: 0.1, value: 0, unit: '°', onInput: v => { flashGrid(); setAngle(v); } });
  // 확대: 쪽 크기는 그대로 두고 안의 스캔 그림만 키운다(돌린 뒤 생기는 흰 모서리·검은 테두리를 밖으로 밀어냄)
  const zoomField = numField({ label: '확대', min: 100, max: 150, step: 1, value: 100, unit: '%', onInput: v => { flashGrid(); setZoom(v); } });
  const rotateBody = h('div', { class: 'sc-group' },
    h('div', { class: 'sc-row' }, ccw, cw),
    h('div', { class: 'sc-angle' }, angleField.el),
    h('div', { class: 'sc-angle' }, zoomField.el));
  for (const f of [angleField, zoomField]) {
    const range = f.el.querySelector('input[type="range"]');
    range.addEventListener('pointerdown', () => { dragGrid = true; paintLive(); });
    for (const ev of ['pointerup', 'pointercancel', 'blur']) range.addEventListener(ev, () => { if (dragGrid) { dragGrid = false; paintLive(); } });
  }
  function flashGrid() {
    clearTimeout(gridFlash);
    gridFlash = setTimeout(() => { gridFlash = 0; paintLive(); }, 900);
  }

  // ── 색·밝기
  const colorSeg = segmented([{ value: 'keep', label: '원본' }, { value: 'gray', label: '회색' }, { value: 'bw', label: '흑백' }],
    st.color, v => { st.color = v; changed(); });
  const whiteField = numField({ label: '배경 하얗게', min: 0, max: 100, value: 0, onInput: v => { st.white = v; changed(); } });
  const brightField = numField({ label: '밝기', min: -50, max: 50, value: 0, onInput: v => { st.bright = v; changed(); } });
  const contrastField = numField({ label: '대비', min: -50, max: 50, value: 0, onInput: v => { st.contrast = v; changed(); } });
  const sharpSeg = segmented([{ value: 0, label: '끔' }, { value: 1, label: '약' }, { value: 2, label: '보통' }, { value: 3, label: '강' }],
    st.sharp, v => { st.sharp = v; changed(); });
  const toneBody = h('div', { class: 'sc-group' },
    inline('색', colorSeg.el), whiteField.el, brightField.el, contrastField.el, inline('글자 선명하게', sharpSeg.el));

  // ── 빈 쪽 찾기
  const blankBtn = button('빈 쪽 찾기', { onClick: () => start('blank') });
  const removeBtn = button('빈 쪽 지우기', { onClick: () => {
    const ids = blanks.filter(item => item.check.checked).map(item => item.page.id);
    if (!ids.length) return;
    telemetry?.metric('use', 'scanclean.blank.' + bucketCount(ids.length));
    t.panel?.markApplied('scanClean');
    t.remove(ids);
  } });
  const blankCount = h('b'), list = h('div', { class: 'scan-clean-blanks' });
  const blankBox = h('div', { class: 'scan-clean-blank-box', hidden: true },
    h('div', { class: 'scan-clean-blank-head' }, blankCount, removeBtn), list);
  const blankBody = h('div', { class: 'sc-group' }, h('div', { class: 'pf-h' }, '고른 범위에서 아무것도 없는 쪽을 찾아 지울 수 있게 보여 줍니다.'), blankBtn, blankBox);

  const groups = [
    collapsible('방향·기울기', rotateBody, { open: true }),
    collapsible('색·밝기', toneBody, { open: true }),
    collapsible('빈 쪽 찾기', blankBody)
  ];
  const status = h('div', { class: 'scan-clean-status', role: 'status' });
  const picker = scopeControl(t, scope, value => { scope = value; });
  const resetBtn = button('처음 값', { title: '바꾼 값을 모두 처음으로', onClick: () => { setAll(DEFAULTS); changed(); } });
  const previewBtn = button('원본 보기', { title: '누르고 있는 동안 원본을 봅니다' });
  const applyBtn = button('적용', { kind: 'primary', onClick: () => start('apply') });
  body.classList.add('scan-clean-panel');
  foot.classList.add('scan-clean-panel');
  body.append(autoBox, ...groups.map(g => g.el), status);
  foot.append(h('div', { class: 'sc-foot' }, field('범위', picker.el), h('div', { class: 'sc-foot-btns' }, resetBtn, previewBtn, applyBtn)));

  function setAll(v) {
    Object.assign(st, v);
    angleField.set(st.angle);
    zoomField.set(st.zoom);
    colorSeg.set?.(st.color);
    whiteField.set(st.white); brightField.set(st.bright); contrastField.set(st.contrast);
    sharpSeg.set?.(st.sharp);
  }
  function setAngle(v) {
    st.angle = Math.max(-45, Math.min(45, Math.round(v * 10) / 10));
    angleField.set(st.angle);
    changed();
  }
  function setZoom(v) {
    st.zoom = Math.max(100, Math.min(150, Math.round(v)));
    zoomField.set(st.zoom);
    changed();
  }
  function cssFilter() {
    const parts = [];
    if (st.color !== 'keep') parts.push('grayscale(1)');
    if (st.color === 'bw') parts.push('contrast(4)');
    const b = 1 + st.bright / 100 + st.white / 500;
    if (b !== 1) parts.push(`brightness(${b})`);
    if (st.contrast) parts.push(`contrast(${(2 ** (st.contrast / 50)).toFixed(3)})`);
    if (st.white) parts.push(`contrast(${1 + st.white / 400})`);
    return parts.join(' ');
  }
  // 지금 쪽에 바로 보이기(정확한 그림이 오기 전). 정확한 그림이 있으면 돌리기·필터는 끄고 격자만
  function paintLive() {
    const p = curPage();
    if (!p || disposed) return;
    const exact = !!previewUrl;
    t.viewer.setScanLive({ id: p.id, angle: exact ? 0 : st.angle, zoom: exact ? 1 : st.zoom / 100, filter: exact ? '' : cssFilter(), grid: dragGrid || !!gridFlash });
  }
  const previewSoon = debounce(() => { if (!disposed && edited()) start('preview'); }, 450);
  function changed() {
    clearPreview();
    paintLive();
    if (task?.preview) { task.cancel(); again = true; }
    if (edited()) previewSoon();
    sync();
  }
  function bindRotate() {
    const p = curPage();
    t.viewer.setScanArc(p ? {
      id: p.id, get: () => st.angle, set: v => setAngle(v),
      dragging: on => { dragGrid = on; paintLive(); }
    } : null);
  }

  function sync() {
    const busy = !!task && !task.preview;
    for (const el of [autoBtn, ccw, cw, blankBtn, resetBtn]) el.disabled = busy;
    resetBtn.disabled = busy || !edited();
    applyBtn.disabled = busy || !edited();
    previewBtn.disabled = !previewUrl;
    removeBtn.disabled = busy || !blanks.some(item => item.check.checked);
  }
  function clearPreview() {
    t.viewer.setScanPreview(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    held = false;
  }
  function hold(value) {
    held = value;
    t.viewer.showScanOriginal(held);
    // 원본을 보는 동안은 어림 보이기도 끈다
    if (held) t.viewer.setScanLive(null); else paintLive();
  }
  previewBtn.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    previewBtn.setPointerCapture(event.pointerId);
    if (previewUrl) hold(true); else { t.viewer.setScanLive(null); held = true; }
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'keyup', 'blur']) {
    previewBtn.addEventListener(event, () => { if (held) hold(false); });
  }
  previewBtn.addEventListener('keydown', event => { if (event.key === ' ' || event.key === 'Enter') hold(true); });

  function clearBlanks() {
    for (const item of blanks) URL.revokeObjectURL(item.url);
    blanks = [];
    list.replaceChildren();
    blankBox.hidden = true;
    sync();
  }
  function syncBlanks() {
    blanks = blanks.filter(item => {
      const index = t.indexOf(item.page.id);
      if (index < 0 || t.model.pages[index] !== item.page) {
        URL.revokeObjectURL(item.url);
        item.el.remove();
        return false;
      }
      const label = `${index + 1}쪽`;
      item.label.textContent = label;
      item.check.setAttribute('aria-label', `빈 쪽 ${label} 선택`);
      return true;
    });
    blankBox.hidden = !blanks.length;
    blankCount.textContent = `빈 쪽 ${blanks.length}쪽`;
    sync();
  }
  function showBlanks(items) {
    for (const { id, bytes } of items) {
      const url = pngUrl(bytes), page = t.pageById(id);
      const check = h('input', { type: 'checkbox', onchange: sync }), label = h('span');
      const el = h('label', null, h('img', { src: url, alt: '' }), h('span', null, check, label));
      blanks.push({ url, page, check, label, el });
      list.appendChild(el);
    }
    syncBlanks();
  }

  // mode: preview(지금 쪽 결과 그림) · apply(정한 값으로) · auto(자동 정리) · blank(빈 쪽 찾기)
  async function start(mode) {
    // 열 때 뒤에서 하던 글자 인식은 멈추고 한다(정리한 쪽은 어차피 다시 인식해야 함)
    if (t.ocrTask?.auto && !task) { const running = t.ocrTask.promise; t.stopOcr(); await running?.catch(() => {}); }
    if (task || t.saving || t.ocrTask || t.loading || t.engine.dead || disposed) return;
    const preview = mode === 'preview';
    if (!preview) { t.endHistoryPreview(); t.viewer.an.commitEdit(); }
    const model = t.model;
    const pages = t.scopeIds(preview ? 'cur' : scope).map(id => t.pageById(id));
    if (!pages.length) return;
    if (!preview) { clearPreview(); status.replaceChildren(); }
    if (mode === 'blank') clearBlanks();
    const tone = { white: st.white, bright: st.bright, contrast: st.contrast, color: st.color };
    const opt = mode === 'auto' ? { deskew: true, orient: true, sharp: true, strength: 'normal', blank: false }
      : mode === 'blank' ? { deskew: false, orient: false, sharp: false, blank: true }
      : { deskew: false, orient: false, blank: false, angle: st.angle, zoom: st.zoom / 100, tone, sharp: !!st.sharp, strength: SHARP[st.sharp] || 'normal' };
    const btn = { preview: null, apply: applyBtn, auto: autoBtn, blank: blankBtn }[mode];
    if (preview) telemetry?.metric('use', 'scanclean.preview');
    const measure = !preview ? telemetry?.begin('scanclean') : null;
    let finish;
    const settled = new Promise(resolve => { finish = resolve; });
    const run = runScanClean(() => t.buildSpec(pages, { scanClean: true, options: opt, preview }), p => progress?.set(p));
    task = { ...run, preview: mode === 'preview', settled, title: '스캔 문서 정리' };
    const progress = btn ? progressOn(btn, run.cancel) : null;
    if (!preview) { t.job = task; t.saving = true; }
    t.jobBegin();
    sync();
    let result, source;
    try {
      result = await run.promise;
      run.check();
      if (disposed || t.model !== model || (preview && t.model.pages[t.cur] !== pages[0])) return;
      if (result.bytes) {
        source = await t.addSourceBytes(result.bytes, { name: '스캔 문서 정리' });
        run.check();
        if (disposed || t.model !== model) return;
        const replacements = new Map(result.changed.map((id, index) => [id, index]));
        t.saving = false;
        if (replacements.has(t.textSel?.pageId)) t.setTextSel(null);
        t.commit(m => ({ ...m, pages: m.pages.map(p => {
          const idx = replacements.get(p.id);
          if (idx === undefined) return p;
          return { ...p, scanOrigin: p.scanOrigin || { src: p.src, idx: p.idx },
            src: source.id, idx, w: source.sizes[2 * idx], h: source.sizes[2 * idx + 1],
            rot: 0, crop: null, marks: [], bdel: null };
        }) }), false, '스캔 문서 정리');
        source = null;
      }
      if (mode === 'blank') showBlanks(result.blank);
      if (mode === 'apply') { setAll(DEFAULTS); dragGrid = false; }
      if (!preview) {
        if (result.noOcr) telemetry?.metric('use', 'scanclean.ocr_unavail');
        if (mode === 'blank') {
          if (!result.blank?.length) telemetry?.metric('use', 'scanclean.blank.0');
        } else {
          telemetry?.metric('use', 'scanclean.apply');
          telemetry?.metric('use', result.changed?.length ? 'scanclean.changed' : 'scanclean.unchanged');
        }
        t.panel?.markApplied('scanClean');
        measure?.('done', t.fileSize, result.changed?.length ?? pages.length);
      }
      if (!preview) status.replaceChildren(...[
        result.changed.length ? h('div', null, `${result.changed.length}쪽을 정리했습니다`) : null,
        result.text ? h('div', null, `스캔이 아닌 쪽 ${result.text}쪽은 그대로 둡니다`) : null,
        result.protectedPages ? h('div', null, `주석·링크·입력 칸이 있는 쪽 ${result.protectedPages}쪽은 그대로 둡니다`) : null,
        result.resetOcr ? h('div', null, `${result.resetOcr}쪽의 글자 인식 결과를 초기화했습니다. 다시 인식할 수 있습니다.`) : null,
        result.noOcr ? h('div', null, '글자 인식을 사용할 수 없어 방향을 그대로 둡니다') : null,
        mode === 'blank' && result.scanned && !result.blank.length ? h('div', null, '빈 쪽을 찾지 못했습니다') : null,
        mode !== 'blank' && result.scanned && !result.changed.length && !result.noOcr ? h('div', null, '정리할 쪽이 없습니다') : null
      ].filter(Boolean));
      if (result.preview && mode === 'preview') {
        previewUrl = pngUrl(result.preview);
        t.viewer.setScanPreview({ id: pages[0].id, url: previewUrl });
      }
    } catch (error) {
      measure?.(error.code === 'CANCELED' ? 'cancel' : 'fail');
      if (!['CANCELED', 'ENGINE_TIMEOUT'].includes(error.code) && !disposed) toastError('스캔 문서 정리를 완료하지 못했습니다', error.message);
    } finally {
      if (source) {
        t.sources.delete(source.id);
        t.engine.call('close', { id: source.id }).catch(() => {});
      }
      if (!preview) { t.saving = false; t.job = null; }
      task = null;
      progress?.done();
      t.jobEnd();
      finish();
      if (!disposed) {
        paintLive();
        sync();
        if (again) { again = false; if (edited()) previewSoon(); }
      }
    }
  }

  const offModel = t.on('model', () => { clearPreview(); syncBlanks(); bindRotate(); paintLive(); if (edited()) previewSoon(); });
  const offCur = t.on('cur', () => {
    if (task?.preview) task.cancel();
    clearPreview();
    bindRotate();
    paintLive();
    if (edited()) previewSoon();
  });
  clearPreview();
  bindRotate();
  paintLive();
  sync();
  const off = () => {
    t.viewer.setScanArc(null);
    t.viewer.setScanLive(null);
  };
  return {
    dismissPreview() {
      if (!previewUrl && !task?.preview && !edited()) return false;
      if (task?.preview) task.cancel();
      clearPreview();
      setAll(DEFAULTS);
      paintLive();
      sync();
      return true;
    },
    deactivate() { if (task?.preview) task.cancel(); clearPreview(); off(); },
    activate() { bindRotate(); paintLive(); if (edited()) previewSoon(); },
    dispose() {
      disposed = true;
      clearTimeout(gridFlash);
      task?.cancel();
      offModel();
      offCur();
      picker.dispose();
      clearPreview();
      clearBlanks();
      off();
    }
  };
}
