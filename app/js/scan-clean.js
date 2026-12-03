import { Engine, jobTransfers } from './engine/client.js';
import { h, button, checkbox, select, progressOn, toastError } from './ui.js';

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

export function buildScanCleanPanel(t, body, foot, field, scopeControl) {
  let scope = 'all', task = null, disposed = false, previewUrl = null, held = false, blanks = [];
  const options = { deskew: true, orient: true, sharp: true, strength: 'normal', blank: true };
  const previewBtn = button('현재 쪽 미리 보기', { onClick: () => { if (!previewUrl) start(true); } });
  const applyBtn = button('정리하기', { kind: 'primary', onClick: () => start(false) });
  const removeBtn = button('빈 쪽 지우기', { onClick: () => t.remove(blanks.filter(item => item.check.checked).map(item => item.page.id)) });
  const status = h('div', { class: 'scan-clean-status', role: 'status' });
  const blankCount = h('b'), list = h('div', { class: 'scan-clean-blanks' });
  const blankBox = h('div', { class: 'scan-clean-blank-box', hidden: true },
    h('div', { class: 'scan-clean-blank-head' }, blankCount, removeBtn), list);
  const picker = scopeControl(t, scope, value => { scope = value; }, true);
  const change = (key, value) => {
    options[key] = value;
    clearPreview();
    sync();
  };
  const option = (key, label) => checkbox(label, options[key], value => change(key, value)).el;
  const strength = select([{ value: 'weak', label: '약' }, { value: 'normal', label: '보통' }, { value: 'strong', label: '강' }],
    options.strength, value => change('strength', value));
  strength.setAttribute('aria-label', '글자 선명하게 강도');
  const fields = h('fieldset', { class: 'scan-clean-options', 'aria-label': '스캔 정리 옵션' },
    field('범위', picker.el),
    option('deskew', '기울기 바로잡기'), option('orient', '방향 맞추기'),
    h('div', { class: 'scan-clean-strength' }, option('sharp', '글자 선명하게'), strength),
    option('blank', '빈 쪽 찾기'));
  body.classList.add('scan-clean-panel');
  foot.classList.add('scan-clean-panel');
  body.append(fields, status, blankBox);
  foot.append(previewBtn, applyBtn);

  function sync() {
    const edits = options.deskew || options.orient || options.sharp;
    fields.disabled = !!task;
    strength.disabled = !options.sharp;
    previewBtn.disabled = task ? !task.preview : !edits;
    applyBtn.disabled = task ? task.preview : !edits && !options.blank;
    removeBtn.disabled = !!task || !blanks.some(item => item.check.checked);
  }
  function clearPreview() {
    t.viewer.setScanPreview(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    held = false;
    previewBtn.setAttribute('aria-pressed', 'false');
    if (!task?.preview) previewBtn.removeAttribute('title');
  }
  function hold(value) {
    held = value;
    t.viewer.showScanOriginal(held);
  }
  previewBtn.addEventListener('pointerdown', event => {
    if (!previewUrl || event.button !== 0) return;
    previewBtn.setPointerCapture(event.pointerId);
    hold(true);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'keyup', 'blur']) {
    previewBtn.addEventListener(event, () => { if (held) hold(false); });
  }
  previewBtn.addEventListener('keydown', event => {
    if (previewUrl && (event.key === ' ' || event.key === 'Enter')) hold(true);
  });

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

  async function start(preview) {
    if (task || t.saving || t.ocrTask || t.loading || t.engine.dead || disposed) return;
    t.endHistoryPreview();
    t.viewer.an.commitEdit();
    const model = t.model;
    const pages = t.scopeIds(preview ? 'cur' : scope).map(id => t.pageById(id));
    if (!pages.length) return;
    clearPreview();
    if (!preview) clearBlanks();
    status.replaceChildren();
    const opt = { ...options };
    const btn = preview ? previewBtn : applyBtn;
    let finish;
    const settled = new Promise(resolve => { finish = resolve; });
    const run = runScanClean(() => t.buildSpec(pages, { scanClean: true, options: opt, preview }), p => progress.set(p));
    task = { ...run, preview, settled, title: '스캔 정리' };
    const progress = progressOn(btn, run.cancel);
    if (!preview) {
      t.job = task;
      t.saving = true;
    }
    t.jobBegin();
    sync();
    let result, source;
    try {
      result = await run.promise;
      run.check();
      if (disposed || t.model !== model || (preview && t.model.pages[t.cur] !== pages[0])) return;
      if (result.bytes) {
        source = await t.addSourceBytes(result.bytes, { name: '스캔 정리' });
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
        }) }), false, '스캔 정리');
        source = null;
      }
      if (!preview) showBlanks(result.blank);
      status.replaceChildren(...[
        result.changed.length ? h('div', null, `${result.changed.length}쪽을 정리했습니다`) : null,
        result.text ? h('div', null, `스캔이 아닌 쪽 ${result.text}쪽은 그대로 둡니다`) : null,
        result.protectedPages ? h('div', null, `주석·링크·입력 칸이 있는 쪽 ${result.protectedPages}쪽은 그대로 둡니다`) : null,
        result.resetOcr ? h('div', null, `${result.resetOcr}쪽의 글자 인식 결과를 초기화했습니다. 다시 인식할 수 있습니다.`) : null,
        result.noOcr ? h('div', null, '글자 인식을 사용할 수 없어 방향을 그대로 둡니다') : null,
        !preview && opt.blank && result.scanned && !result.blank.length ? h('div', null, '빈 쪽을 찾지 못했습니다') : null,
        !preview && !opt.blank && result.scanned && !result.changed.length && !result.noOcr ? h('div', null, '정리할 쪽이 없습니다') : null
      ].filter(Boolean));
      if (result.preview) {
        previewUrl = pngUrl(result.preview);
        t.viewer.setScanPreview({ id: pages[0].id, url: previewUrl });
        previewBtn.setAttribute('aria-pressed', 'true');
      }
    } catch (error) {
      if (!['CANCELED', 'ENGINE_TIMEOUT'].includes(error.code) && !disposed) toastError('스캔 정리를 완료하지 못했습니다', error.message);
    } finally {
      if (source) {
        t.sources.delete(source.id);
        t.engine.call('close', { id: source.id }).catch(() => {});
      }
      if (!preview) {
        t.saving = false;
        t.job = null;
      }
      task = null;
      progress.done();
      if (previewUrl) previewBtn.title = '누르고 있는 동안 원본 보기';
      t.jobEnd();
      finish();
      if (!disposed) sync();
    }
  }

  const offModel = t.on('model', () => { clearPreview(); syncBlanks(); });
  const offCur = t.on('cur', () => { if (task?.preview) task.cancel(); clearPreview(); });
  clearPreview();
  sync();
  return {
    dismissPreview() {
      if (!previewUrl && !task?.preview) return false;
      if (task?.preview) task.cancel();
      clearPreview();
      return true;
    },
    deactivate() { if (task?.preview) task.cancel(); clearPreview(); },
    dispose() {
      disposed = true;
      task?.cancel();
      offModel();
      offCur();
      picker.dispose();
      clearPreview();
      clearBlanks();
    }
  };
}
