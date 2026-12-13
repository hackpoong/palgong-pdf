// 저장·내보내기·분할·인쇄 흐름. 진행률은 버튼(또는 알림 바)과 작업 표시줄에 표시하고, 버튼을 누르면 취소한다.
import { runJob } from './engine/client.js';
import { runHwpxJob } from './hwpx/run.js';
import {
  h, toast, progressToast, alertBox, errorBox, confirmBox, openDialog, progressOn, segmented, select,
  baseName, dirName, stripExt, fmtBytes, pdfPasswordForm
} from './ui.js';
import { dispSize } from './engine/shared.js';
import { telemetry, bucketCount, bucketRatio } from './telemetry.js';

const native = () => window.native;
const IMAGE_EXPORT_DPIS = [72, 96, 150, 200, 300, 600];
export const RASTER_REDUCED = '처리 한도에 맞춰 해상도를 낮췄습니다';

export function defaultSaveDir(app, fallbackDir) {
  const s = app?.settings;
  if (s && s.rememberDir !== false && s.lastDir) return s.lastDir;
  return fallbackDir;
}

export function defaultSavePath(app, fallbackDir, fileName) {
  return native().join(defaultSaveDir(app, fallbackDir), fileName);
}

export function rememberSaveDir(app, dir) {
  if (app?.settings?.rememberDir !== false && dir) app.saveSetting('lastDir', dir);
}

export function imageExportDefaults(app) {
  const saved = app?.settings?.imageExport || {};
  return {
    format: saved.format === 'jpg' ? 'jpg' : 'png',
    dpi: IMAGE_EXPORT_DPIS.includes(Number(saved.dpi)) ? Number(saved.dpi) : 150
  };
}

export function rememberImageExport(app, opt) {
  if (!app || !opt) return;
  app.saveSetting('imageExport', {
    format: opt.format === 'jpg' ? 'jpg' : 'png',
    dpi: Number(opt.dpi) || 150
  });
}

export function doneToast(tab, text, file, o = {}) {
  const app = tab ? tab.app : o.app;
  const actions = [];
  if (file) {
    if (o.showOpen !== false) {
      const isPdf = /\.pdf$/i.test(file);
      actions.push({ label: o.openLabel || '결과 열기', onClick: () => { if (isPdf && app) app.openPath(file); else native().openPath(o.openTarget || file); } });
    }
    actions.push({ label: '폴더 열기', onClick: () => native().reveal(file) });
  }
  toast(text, { actions, title: o.title || file || text, notes: o.notes });
  native().attention();
}

export { progressToast };

function progressFor(btn, title, onCancel) {
  const inner = btn ? progressOn(btn, onCancel) : progressToast(title, onCancel);
  let stage;
  native().progress(0);
  return {
    set(p, text) {
      inner.set(p, text);
      if (btn && text) {
        stage ??= progressToast(title, null, text);
        stage.set(p, text);
      } else if (stage) {
        stage.done();
        stage = null;
      }
      native().progress(p);
    },
    setCancelable(value) { inner.setCancelable(value); },
    done() { stage?.done(); inner.done(); native().progress(-1); }
  };
}

export function beginSave(tab, btn, title, feature, pages = tab.model?.pages.length, extraFeature) {
  let worker, canceled = false, writing = false, finish;
  const measure = telemetry?.begin(feature);
  const extraMeasure = extraFeature && telemetry?.begin(extraFeature);
  const settled = new Promise(resolve => { finish = resolve; });
  const cancel = () => {
    if (writing || canceled) return;
    canceled = true;
    worker?.cancel();
  };
  const prog = progressFor(btn, title, cancel);
  const job = {
    get writing() { return writing; },
    cancel, settled,
    check() {
      if (canceled) throw Object.assign(new Error('취소'), { code: 'CANCELED' });
    },
    run(cmd, spec, hooks) {
      this.check();
      worker = cmd === 'hwpx' ? runHwpxJob(spec, hooks) : runJob(cmd, spec, hooks);
      return worker.promise;
    },
    write() {
      this.check();
      writing = true;
      prog.setCancelable(false);
    },
    next() {
      writing = false;
      prog.setCancelable(true);
    },
    set(p, text) { prog.set(p, text); },
    record(result) {
      const size = tab.fileSize ?? tab.items?.reduce((sum, item) => sum + (item.size || 0), 0);
      measure?.(result, size, pages);
      if (extraMeasure) extraMeasure(result);
    },
    done() {
      this.record('cancel');
      tab.saving = false;
      tab.job = null;
      tab.jobEnd?.();
      prog.done();
      finish();
    }
  };
  tab.saving = true;
  tab.job = job;
  tab.jobBegin?.();
  return job;
}

export async function writeParts(job, command, spec, written, fileFor, onPart) {
  let queue = Promise.resolve(), failed;
  try {
    await job.run(command, spec, { onProgress: p => job.set(p), onPart: part => {
      onPart?.(part);
      queue = queue.then(async () => {
        if (failed) return;
        job.check();
        const file = await fileFor(part);
        job.write();
        try {
          const result = await native().write(file, part.bytes);
          if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
          written.push(file);
        } finally { job.next(); }
      }).catch(e => {
        failed ||= e;
        job.cancel();
      });
    } });
  } catch (e) { failed ||= e; }
  await queue;
  if (failed) throw failed;
  job.check();
}

export function reportPartial(title, error, written, literals) {
  const result = `파일 ${written.length}개를 저장했습니다.`;
  if (error.code === 'CANCELED') toast(`작업을 취소했습니다. ${result}`, { kind: 'plain' });
  else explainError(title, error, { result, literals });
}

const WRITE_CODES = ['EBUSY', 'EPERM', 'EACCES', 'EROFS'];

// 열기·저장 실패를 원인과 다음 행동으로 안내한다. o.saveAs: '다른 이름으로 저장' 버튼에서 부를 함수
export async function explainError(title, e, o = {}) {
  const code = e && e.code;
  let text = (e && e.message) || String(e || '알 수 없는 오류');
  let hint = '';
  if (WRITE_CODES.includes(code)) { text = '파일을 쓸 수 없습니다. 다른 프로그램에서 열려 있거나, 읽기 전용이거나, 이 폴더에 쓸 권한이 없습니다.'; hint = '파일을 연 프로그램을 닫거나 다른 이름으로 저장해 보세요.'; }
  else if (code === 'ENOSPC') { text = '디스크 공간이 부족합니다.'; hint = '필요 없는 파일을 삭제하거나 다른 드라이브에 저장하세요.'; }
  else if (code === 'ENOENT' || code === 'READ') { hint = '파일이 옮겨졌거나 삭제되었는지 확인하세요.'; }
  else if (code === 'BADPDF') { hint = '다른 PDF 프로그램에서는 열리는지 확인해 보세요. 내려받다 끊긴 파일일 수 있습니다.'; }
  else if (code === 'NOFONT') { hint = '프로그램을 다시 설치해 보세요.'; }
  const canRetry = o.saveAs && (WRITE_CODES.includes(code) || code === 'ENOSPC' || code === 'WRITE_PATH');
  const content = h('div', null, h('p', { class: 'dlg-text' }, text), hint ? h('p', { class: 'dlg-sub' }, hint) : null,
    o.result ? h('p', { class: 'dlg-text' }, o.result) : null);
  if (!canRetry) return errorBox(title, e, { text, content, literals: o.literals });
  const v = await openDialog({ title, width: 440, content,
    buttons: [{ label: '다른 이름으로 저장…', value: 'as', kind: 'primary' }, { label: '닫기', value: null }] }).result;
  if (v === 'as') return o.saveAs();
  return null;
}

function reportError(title, e) {
  if (e && e.code === 'CANCELED') { toast('작업을 취소했습니다', { kind: 'plain' }); return; }
  explainError(title, e);
}

function countMasks(pages) {
  let n = 0;
  for (const p of pages) for (const m of p.marks || []) if (m.type === 'mask') n++;
  return n;
}

export async function outputSecurity(title = '암호 없이 저장됩니다') {
  const choice = await openDialog({ title, width: 440, buttons: [
    { label: '암호 걸기', value: 'set', kind: 'primary' },
    { label: '암호 없이 저장', value: 'remove' },
    { label: '취소', value: null }
  ] }).result;
  if (choice === 'remove') return { mode: 'remove' };
  if (choice !== 'set') return null;
  const form = pdfPasswordForm();
  return openDialog({ title: '암호 설정', width: 400,
    content: h('div', { class: 'form' }, form.password, form.confirm, form.show, form.error,
      h('p', { class: 'dlg-sub' }, 'AES-256으로 암호화합니다. 암호를 잊으면 문서를 열 수 없습니다.')),
    buttons: [{ label: '암호 걸기', kind: 'primary', before: () => form.read() }, { label: '취소', value: null }]
  }).result;
}

function hasProtectedPages(tab, pages) {
  return pages.some(page => tab.sources.get(page.src)?.encrypted || tab.sources.get(page.scanOrigin?.src)?.encrypted);
}

async function confirmMasks(n, overwrite, summary) {
  if (!n) return true;
  return confirmBox('마스킹한 내용을 삭제하고 저장합니다',
    h('div', null,
      h('p', { class: 'dlg-text' }, `마스킹 ${n}곳의 글자와 이미지가 저장 파일에서 완전히 삭제됩니다. `, h('b', null, '저장한 뒤에는 복구할 수 없습니다.')),
      summary && summary.length ? h('p', { class: 'dlg-sub chg' }, '저장할 변경: ' + summary.join(' · ')) : null,
      h('p', { class: 'dlg-sub' }, overwrite ? '기존 파일에 덮어쓰면 원본도 남지 않습니다.' : '취소하면 마스킹 초안 상태로 돌아갑니다.')),
    '삭제하고 저장', { danger: true, width: 460 });
}

// 저장 결과를 파일에 쓰고 탭을 그 파일 기준으로 다시 연다.
export async function resolveOverwriteConflict(tab, file, saveAsDialog, requireExisting = false) {
  if (!tab || tab.hwpSource || !tab.fileStamp || !tab.path) return { action: 'write', file };
  if (file.toLowerCase() !== tab.path.toLowerCase()) return { action: 'write', file };
  const stat = await native().stat(file);
  if (!stat?.exists || !stat.isFile) {
    if (!requireExisting) return { action: 'write', file };
    const picked = await saveAsDialog();
    return picked ? { action: 'write', file: picked } : { action: 'cancel' };
  }
  if (stat.size === tab.fileStamp.size && stat.mtime === tab.fileStamp.mtime) return { action: 'write', file };
  const choice = await openDialog({
    title: '다른 곳에서 파일이 바뀌었습니다',
    width: 440,
    content: h('p', { class: 'dlg-text' }, h('b', null, baseName(file)), '를 연 뒤에 다른 곳에서 저장했습니다. 덮어쓰면 그 변경이 사라집니다.'),
    buttons: [
      { label: '다른 이름으로 저장', value: 'as', kind: 'primary' },
      { label: '덮어쓰기', value: 'overwrite', kind: 'danger' },
      { label: '취소', value: 'cancel' }
    ]
  }).result;
  if (choice === 'overwrite') {
    telemetry?.metric('use', 'save.conflict.overwrite');
    return { action: 'write', file };
  }
  if (choice === 'as') {
    const picked = await saveAsDialog();
    if (!picked) {
      telemetry?.metric('use', 'save.conflict.cancel');
      return { action: 'cancel' };
    }
    telemetry?.metric('use', 'save.conflict.rename');
    return { action: 'write', file: picked };
  }
  telemetry?.metric('use', 'save.conflict.cancel');
  return { action: 'cancel' };
}

export async function commitSaved(tab, file, bytes, password) {
  const w = await native().write(file, bytes);
  telemetry?.metric('use', w.ok ? 'save.write.done' : 'save.write.fail');
  if (!w.ok) throw Object.assign(new Error(w.message), { code: w.code });
  try {
    await tab.reloadFrom(file, bytes, password);
    telemetry?.metric('use', 'save.reload.done');
  } catch (e) {
    telemetry?.metric('use', 'save.reload.fail');
    throw e;
  }
  tab.sessionSavePath = file;
  tab.fileSize = w.size;
  tab.app.addRecent(file, tab.model.pages.length, w.size);
  tab.app.updateTab(tab);
  return w.size;
}

export async function doSave(tab, file, btn, extra = {}, overwrite = false, requireExisting = false) {
  if (tab.job) return false;
  tab.stopOcr();
  tab.viewer.an.commitEdit();
  const job = beginSave(tab, btn, '저장 중…', 'save', undefined, extra.compress ? 'compress' : null);
  const origSize = tab.fileSize || 0;
  const hadMasks = tab.maskCount() > 0;
  try {
    const main = tab.sources.get(tab.mainSrc);
    if (main?.encrypted && !main.password && !extra.security) {
      const security = await outputSecurity('원본 PDF의 암호를 확인할 수 없습니다');
      if (!security) return false;
      extra = { ...extra, security };
    }
    let usedInc = false;
    const prepare = async () => {
      usedInc = false;
      const spec = await tab.buildSpec(tab.model.pages, extra);
      const saved = tab.saved.pages;
      if (overwrite && main?.kind === 'pdf' && !main.encrypted && !spec.wm.length && !spec.pnum && !spec.hf &&
          !extra.compress && !extra.security && !extra.clean && spec.pages.length === saved.length) {
        const additions = [];
        const canAppend = spec.pages.every((p, i) => {
          const before = saved[i];
          if (p.ocr || p.id !== before.id || p.src !== main.id || p.src !== before.src || p.idx !== before.idx ||
              p.rot !== (before.rot || 0) || JSON.stringify(p.crop) !== JSON.stringify(before.crop) ||
              JSON.stringify(p.bdel) !== JSON.stringify(before.bdel)) return false;
          const existing = new Set(before.marks);
          if (!before.marks.every(m => p.marks.includes(m))) return false;
          const added = p.marks.filter(m => !existing.has(m));
          if (added.some(m => m.type === 'mask' || m.type === 'stamp' || m.type === 'textedit')) return false;
          additions.push(added);
          return true;
        });
        if (canAppend) {
          spec.pages.forEach((p, i) => { p.marks = additions[i]; });
          spec.incremental = true;
          usedInc = true;
          telemetry?.metric('use', 'save.inc.req');
        }
      }
      return job.run('save', spec, { onProgress: p => job.set(p * 0.94) });
    };
    let r;
    try { r = await prepare(); }
    catch (e) {
      if (e.code !== 'KEEP_ENCRYPTION') throw e;
      job.check();
      const security = await outputSecurity('원본 PDF의 암호를 유지하지 못했습니다');
      if (!security) return false;
      extra = { ...extra, security };
      r = await prepare();
    }
    if (usedInc) telemetry?.metric('use', r.incremental ? 'save.inc.inc' : 'save.inc.full');
    job.check();
    let pw = main?.password;
    if (extra.security && extra.security.mode === 'set') pw = extra.security.user || null;
    if (extra.security && extra.security.mode === 'remove') pw = null;
    const conflict = await resolveOverwriteConflict(tab, file, async () =>
      native().saveDialog({ title: '다른 이름으로 저장', defaultPath: await saveDefault(tab) }), requireExisting);
    if (conflict.action === 'cancel') return false;
    file = conflict.file;
    telemetry?.metric('use', 'save.kind.' + (overwrite ? 'overwrite' : 'new'));
    job.write();
    job.set(0.97);
    await commitSaved(tab, file, r.bytes, pw);
    if (hadMasks) telemetry?.metric('use', 'mask.res.exported');
    if (extra.compress) recordCompressMetrics(extra.compress, origSize, r.bytes.length, r.reduced);
    job.set(1);
    if (tab.app.settings.rememberDir !== false) rememberSaveDir(tab.app, dirName(file));
    doneToast(tab, '저장했습니다 · ' + baseName(file) + (r.reduced ? ' · ' + RASTER_REDUCED : ''), file, { showOpen: false });
    job.record('done');
    return true;
  } catch (e) {
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    if (e.code === 'CANCELED') toast('저장을 취소했습니다. 편집 내용은 그대로 남아 있습니다.', { kind: 'plain' });
    else explainError('저장하지 못했습니다', e, { saveAs: () => saveAs(tab, btn, extra), literals: [file, baseName(file)] });
    return false;
  } finally {
    job.done();
  }
}

// 저장 패널이 열려 있으면 그 옵션(압축·암호·정리)을 함께 쓴다.
function panelExtra(tab, extra) {
  if (extra !== undefined) return extra;
  return tab.panel ? tab.panel.saveExtra() : undefined;
}

async function saveDefault(tab) {
  if (tab.hwpSource) return native().join(dirName(tab.hwpSource), tab.name);
  return defaultSavePath(tab.app, dirName(tab.path), tab.name);
}

export async function saveAs(tab, btn, extra) {
  if (tab.job || tab.loading) return false;
  extra = panelExtra(tab, extra);
  if (extra === false) return false;
  tab.viewer.an.commitEdit();
  if (!(await confirmMasks(tab.maskCount(), false, tab.changeSummary()))) return false;
  const file = await native().saveDialog({ title: '다른 이름으로 저장', defaultPath: await saveDefault(tab) });
  if (!file) return false;
  return doSave(tab, file, btn, extra || {});
}

export function recordCompressMetrics(level, origSize, outSize, reduced) {
  telemetry?.metric('use', 'compress.preset.' + (level === 'strong' ? 'strong' : 'basic'));
  if (origSize > 0 && outSize > 0) {
    let ratio = 'grow';
    if (outSize < origSize) {
      const pct = (origSize - outSize) / origSize * 100;
      ratio = pct < 20 ? '0-20' : pct < 50 ? '20-50' : '50+';
    }
    telemetry?.metric('use', 'compress.ratio.' + ratio);
  }
  if (reduced) telemetry?.metric('use', 'compress.dpi_down');
}

export function recordHwpxMetrics(results) {
  for (const r of results) {
    const total = r.pages || 0;
    telemetry?.metric('use', 'hwpx.img.' + bucketRatio(r.imagePages || 0, total));
    telemetry?.metric('use', 'hwpx.ocr.' + bucketRatio((r.ocrPages || []).length, total));
    telemetry?.metric('use', 'hwpx.tables.' + bucketCount(r.tableCount || 0));
    if (r.complexTable) telemetry?.metric('use', 'hwpx.complex_table');
    if (r.substitutedFonts || r.fontChanges?.length) telemetry?.metric('use', 'hwpx.font_sub');
  }
}

export function hwpxNotice(results) {
  const notes = [];
  if (results.some(r => r.ocrPages.length)) notes.push('스캔 문서에서 글자를 읽어 바꿨어요. 모양이나 글자가 다를 수 있어요.');
  if (results.some(r => r.unreadPages.length)) notes.push('글자를 읽지 못한 쪽은 그림으로 넣었어요.');
  if (results.some(r => r.complexTable)) notes.push('복잡한 표가 있는 문서라 모양이 다를 수 있어요.');
  const fonts = [...new Set(results.flatMap(r => r.fontChanges))];
  if (fonts.length) notes.push('없는 글꼴은 비슷한 글꼴로 바꿨어요.');
  return { notes: notes.slice(0, 2), title: fonts.length ? fonts.join('\n') : undefined };
}

export function hwpxDone(file, results) {
  doneToast(null, '한글 파일로 저장했습니다', file, { openLabel: '열기', ...hwpxNotice(results) });
}

export async function saveHwpx(tab, btn, ids) {
  if (tab.job || tab.loading || tab.disposed || !tab.model.pages.length) return false;
  tab.viewer.an.commitEdit();
  const pages = pagesOf(tab, ids);
  if (!pages.length || !await confirmMasks(countMasks(pages), false, ids ? undefined : tab.changeSummary())) return false;
  const source = tab.hwpSource || tab.path;
  const stem = stripExt(baseName(source || tab.name));
  const path = await defaultSavePath(tab.app, dirName(source), stem + (ids ? '_' + rangeLabel(tab, pages) : '') + '.hwpx');
  const title = '한글(HWPX)로 저장…';
  const file = await native().saveDialog({ title, defaultPath: path,
    filters: [{ name: '한글 문서', extensions: ['hwpx'] }] });
  if (!file || tab.job || tab.loading || tab.disposed) return false;
  const target = /\.hwpx$/i.test(file) ? file : file + '.hwpx';
  tab.stopOcr();
  tab.viewer.an.commitEdit();
  const currentPages = pagesOf(tab, ids);
  if (!currentPages.length) return false;
  const job = beginSave(tab, btn, '한글로 저장하는 중…', 'pdf2hwpx', currentPages.length);
  try {
    const spec = await tab.buildSpec(currentPages, { hwpx: true });
    const count = spec.pages.length;
    const result = await job.run('hwpx', spec, {
      onProgress: p => job.set(p * 0.96),
      onOcr: (p, index) => job.set(p * 0.96, `글자를 읽는 중… ${index + 1}/${count}쪽`)
    });
    job.write();
    const written = await native().write(target, result.bytes);
    if (!written.ok) throw Object.assign(new Error(written.message), { code: written.code });
    rememberSaveDir(tab.app, dirName(target));
    job.set(1);
    job.record('done');
    recordHwpxMetrics([result]);
    if (countMasks(currentPages) > 0) telemetry?.metric('use', 'mask.res.exported');
    hwpxDone(target, [result]);
    return true;
  } catch (e) {
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    if (e.code === 'CANCELED') toast('작업을 취소했습니다', { kind: 'plain' });
    else explainError('한글 문서로 저장하지 못했습니다', e, { literals: [target, baseName(target)] });
    return false;
  } finally {
    job.done();
  }
}

export async function saveCurrent(tab, btn) {
  if (tab.job || tab.loading) return false;
  const file = tab.sessionSavePath;
  if (!file) return saveAs(tab, btn);
  tab.viewer.an.commitEdit();
  const extra = panelExtra(tab);
  if (extra === false) return false;
  const stat = await native().stat(file);
  if (!stat?.isFile) return saveAs(tab, btn, extra);
  const stamp = tab.fileStamp;
  const unchanged = stamp && stat.size === stamp.size && stat.mtime === stamp.mtime;
  if (!tab.dirty && unchanged && !extra?.compress && !extra?.security && !extra?.clean) {
    telemetry?.metric('use', 'save.kind.unchanged');
    toast('이미 저장되어 있습니다', { kind: 'plain' });
    return true;
  }
  if (!(await confirmMasks(tab.maskCount(), true, tab.changeSummary()))) return false;
  return doSave(tab, file, btn, extra || {}, true, true);
}

export async function saveOverwrite(tab, btn, extra) {
  if (tab.hwpSource) return saveAs(tab, btn, extra);
  if (tab.job || tab.loading) return false;
  extra = panelExtra(tab, extra);
  if (extra === false) return false;
  tab.viewer.an.commitEdit();
  const n = tab.maskCount();
  const sum = tab.changeSummary();
  if (n) {
    if (!(await confirmMasks(n, true, sum))) return false;
  } else {
    const okv = await confirmBox('기존 파일에 저장',
      h('div', null, h('p', { class: 'dlg-text' }, h('b', null, tab.name), ' 파일을 지금 내용으로 덮어씁니다. 계속할까요?'),
        sum.length ? h('p', { class: 'dlg-sub chg' }, sum.join(' · ')) : null), '덮어쓰기');
    if (!okv) return false;
  }
  return doSave(tab, tab.path, btn, extra || {}, true);
}

function pagesOf(tab, ids) {
  if (!ids) return tab.model.pages;
  const set = new Set(ids);
  return tab.model.pages.filter(p => set.has(p.id));
}

function rangeLabel(tab, pages) {
  const nums = pages.map(p => tab.indexOf(p.id) + 1);
  if (nums.length === 1) return 'p' + nums[0];
  const contiguous = nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  return contiguous ? `p${nums[0]}-${nums[nums.length - 1]}` : `추출${nums.length}페이지`;
}

export function printDpi(tab) {
  return Math.round(Math.min(450, Math.max(96, tab.app.settings.print?.dpi || 200)));
}

export async function copyPageImage(tab, id) {
  if (tab.job || tab.loading || tab.disposed) return;
  tab.viewer.an.commitEdit();
  const page = tab.pageById(id);
  if (!page) return;
  const job = beginSave(tab, null, '이미지 복사 준비 중…');
  telemetry?.metric('use', 'images.act.copypage');
  try {
    const spec = await tab.buildSpec([page], { raster: { dpi: printDpi(tab), format: 'png', print: true } });
    let bytes;
    await job.run('raster', spec, { onPart: part => { bytes = part.bytes; } });
    job.write();
    if (bytes && await native().copyImage(bytes)) {
      telemetry?.metric('use', 'images.res.done');
      toast('이미지를 복사했습니다');
    } else {
      telemetry?.metric('use', 'images.res.fail');
      toastError('이미지를 복사하지 못했습니다');
    }
  } catch (e) {
    telemetry?.metric('use', e.code === 'CANCELED' ? 'images.res.cancel' : 'images.res.fail');
    if (e.code !== 'CANCELED') explainError('이미지를 복사하지 못했습니다', e);
  } finally {
    job.done();
  }
}

// 선택한 페이지를 새 PDF로 바로 출력(일반 저장을 기다리지 않는다)
export async function exportPdf(tab, ids, btn) {
  if (tab.job) return false;
  tab.viewer.an.commitEdit();
  const pages = pagesOf(tab, ids);
  if (!pages.length) { alertBox('저장할 페이지가 없습니다', '페이지를 먼저 선택하세요.'); return false; }
  if (!(await confirmMasks(countMasks(pages), false))) return false;
  const security = hasProtectedPages(tab, pages) ? await outputSecurity() : undefined;
  if (security === null) return false;
  const def = await defaultSavePath(tab.app, dirName(tab.path), `${stripExt(tab.name)}_${rangeLabel(tab, pages)}.pdf`);
  const file = await native().saveDialog({ title: '선택한 페이지를 PDF로 저장', defaultPath: def });
  if (!file) return false;
  if (tab.job) return false;
  tab.stopOcr();
  const job = beginSave(tab, btn, 'PDF로 저장하는 중…', 'extract', pages.length);
  try {
    const spec = await tab.buildSpec(pages, { graftOnly: true, security });
    const r = await job.run('save', spec, { onProgress: p => job.set(p * 0.96) });
    job.check();
    const conflict = await resolveOverwriteConflict(tab, file, async () =>
      native().saveDialog({ title: '선택한 페이지를 PDF로 저장', defaultPath: def }));
    if (conflict.action === 'cancel') return false;
    const dest = conflict.file;
    job.write();
    const w = await native().write(dest, r.bytes);
    if (!w.ok) throw Object.assign(new Error(w.message), { code: w.code });
    if (!tab.hwpSource && dest.toLowerCase() === tab.path.toLowerCase()) {
      const stat = await native().stat(dest);
      tab.fileStamp = stat?.isFile && stat.size === r.bytes.length ? { size: stat.size, mtime: stat.mtime } : null;
    }
    rememberSaveDir(tab.app, dirName(dest));
    doneToast(tab, `${pages.length}페이지를 저장했습니다 · ${baseName(dest)}`, dest);
    job.record('done');
    telemetry?.metric('use', 'export.pages.' + bucketCount(pages.length));
    telemetry?.metric('use', 'export.res.all');
    if (countMasks(pages) > 0) telemetry?.metric('use', 'mask.res.exported');
    return true;
  } catch (e) {
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    telemetry?.metric('use', 'export.res.zero');
    reportError('저장하지 못했습니다', e);
    return false;
  } finally {
    job.done();
  }
}

// 이미지 저장 창: 형식과 해상도를 고른다.
export function imageOptionsDialog(title, pages, okLabel = '저장 위치 선택…', app = null) {
  const st = imageExportDefaults(app);
  const info = h('p', { class: 'dlg-sub' });
  const upd = () => {
    const [w, hh] = pages.length ? dispSize(pages[0]) : [595, 842];
    const px = v => Math.round(v / 72 * st.dpi);
    info.textContent = `${pages.length}페이지 · ${pages.length > 1 ? '첫 페이지 ' : ''}${px(w)} × ${px(hh)}px` + (st.format === 'jpg' ? ' · JPEG 품질 90' : ' · 무손실');
  };
  const fmt = segmented([{ value: 'png', label: 'PNG' }, { value: 'jpg', label: 'JPEG' }], st.format, v => { st.format = v; upd(); });
  const dpi = select(IMAGE_EXPORT_DPIS.map(v => ({ value: v, label: v + ' dpi' + (v === 150 ? ' (화면·문서용)' : v === 300 ? ' (인쇄용)' : '') })), st.dpi, v => { st.dpi = Number(v); upd(); });
  upd();
  return openDialog({
    title, width: 420,
    content: h('div', { class: 'form' },
      h('div', { class: 'form-row' }, h('span', { class: 'form-l' }, '형식'), fmt.el),
      h('div', { class: 'form-row' }, h('span', { class: 'form-l' }, '해상도'), dpi),
      info),
    buttons: [{ label: okLabel, value: 'ok', kind: 'primary' }, { label: '취소', value: null }]
  }).result.then(v => {
    if (v !== 'ok') return null;
    rememberImageExport(app, st);
    return st;
  });
}

export async function exportImages(tab, ids, btn) {
  if (tab.job) return false;
  tab.viewer.an.commitEdit();
  const pages = pagesOf(tab, ids);
  if (!pages.length) return false;
  const opt = await imageOptionsDialog(ids ? '선택한 페이지를 이미지로 저장' : '페이지를 이미지로 저장', pages, '저장 위치 선택…', tab.app);
  if (!opt) return false;
  if (!(await confirmMasks(countMasks(pages), false))) return false;
  const ext = opt.format === 'jpg' ? 'jpg' : 'png';
  const stem = stripExt(tab.name);
  let single = null, folder = null;
  if (pages.length === 1) {
    const def = await defaultSavePath(tab.app, dirName(tab.path), `${stem}_p${tab.indexOf(pages[0].id) + 1}.${ext}`);
    single = await native().saveDialog({ title: '이미지 저장', defaultPath: def, filters: [{ name: ext === 'jpg' ? 'JPEG 이미지' : 'PNG 이미지', extensions: [ext] }] });
    if (!single) return false;
  } else {
    folder = await native().folderDialog({ title: '이미지를 저장할 폴더 선택', defaultPath: defaultSaveDir(tab.app, dirName(tab.path)) });
    if (!folder) return false;
  }
  if (tab.job) return false;
  tab.stopOcr();
  const job = beginSave(tab, btn, '이미지로 저장하는 중…', 'pdf2img', pages.length);
  telemetry?.metric('use', 'pdf2img.fmt.' + (opt.format === 'jpg' ? 'jpeg' : 'png'));
  const written = [];
  let reduced = false;
  try {
    const spec = await tab.buildSpec(pages, { raster: { dpi: opt.dpi, format: opt.format, quality: 90 } });
    const digits = String(tab.model.pages.length).length;
    await writeParts(job, 'raster', spec, written, async part => {
      if (single) return single;
      const no = String(tab.indexOf(pages[part.index].id) + 1).padStart(Math.max(3, digits), '0');
      return native().unique(await native().join(folder, `${stem}_${no}.${ext}`));
    }, part => { reduced ||= part.meta.reduced; });
    rememberSaveDir(tab.app, single ? dirName(single) : folder);
    const result = written.length === 1 ? `이미지를 저장했습니다 · ${baseName(written[0])}` : `이미지 ${written.length}개를 저장했습니다`;
    doneToast(tab, result + (reduced ? ' · ' + RASTER_REDUCED : ''), written[0]);
    job.record('done');
    if (reduced) telemetry?.metric('use', 'pdf2img.dpi_down');
    telemetry?.metric('use', 'pdf2img.files.' + bucketCount(written.length));
    if (countMasks(pages) > 0) telemetry?.metric('use', 'mask.res.exported');
    return true;
  } catch (e) {
    if (written.length > 0) telemetry?.metric('use', 'pdf2img.files.' + bucketCount(written.length));
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    reportPartial('이미지로 저장하지 못했습니다', e, written);
    return false;
  } finally {
    job.done();
  }
}

// parts: [{name, ids}]
export async function splitSave(tab, parts, btn) {
  if (tab.job || !parts.length) return false;
  tab.viewer.an.commitEdit();
  const all = [];
  for (const p of parts) all.push(...pagesOf(tab, p.ids));
  if (!(await confirmMasks(countMasks(all), false))) return false;
  const security = hasProtectedPages(tab, all) ? await outputSecurity() : undefined;
  if (security === null) return false;
  const folder = await native().folderDialog({ title: '나눈 파일을 저장할 폴더 선택', defaultPath: defaultSaveDir(tab.app, dirName(tab.path)) });
  if (!folder) return false;
  if (tab.job) return false;
  tab.stopOcr();
  const job = beginSave(tab, btn, '나누는 중…', 'split', all.length);
  telemetry?.metric('use', 'export.pages.' + bucketCount(all.length));
  const written = [];
  try {
    const spec = await tab.buildSpec(all, { security });
    const byId = new Map(spec.pages.map(p => [p.id, p]));
    spec.parts = parts.map(p => ({ pages: pagesOf(tab, p.ids).map(q => byId.get(q.id)) }));
    spec.pages = [];
    await writeParts(job, 'split', spec, written, async part => native().unique(await native().join(folder, parts[part.index].name)));
    tab.split.dirty = false;
    rememberSaveDir(tab.app, folder);
    doneToast(tab, `파일 ${written.length}개로 나누어 저장했습니다`, written[0]);
    job.record('done');
    telemetry?.metric('use', 'export.files.' + bucketCount(written.length));
    telemetry?.metric('use', 'export.res.' + (written.length === parts.length ? 'all' : written.length > 0 ? 'partial' : 'zero'));
    if (countMasks(all) > 0) telemetry?.metric('use', 'mask.res.exported');
    return true;
  } catch (e) {
    telemetry?.metric('use', 'export.files.' + bucketCount(written.length));
    telemetry?.metric('use', 'export.res.' + (written.length > 0 ? 'partial' : 'zero'));
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    reportPartial('나누어 저장하지 못했습니다', e, written);
    return false;
  } finally {
    job.done();
  }
}

// keys: 저장할 이미지(없으면 전부)
export async function extractImages(tab, btn, keys) {
  if (tab.job) return false;
  const folder = await native().folderDialog({ title: '이미지를 저장할 폴더 선택', defaultPath: defaultSaveDir(tab.app, dirName(tab.path)) });
  if (!folder) return false;
  if (tab.job) return false;
  tab.stopOcr();
  const job = beginSave(tab, btn, '이미지를 꺼내는 중…', 'images');
  telemetry?.metric('use', 'images.act.extract');
  const written = [];
  const stem = stripExt(tab.name);
  try {
    const spec = await tab.buildSpec(tab.model.pages, keys ? { only: keys } : {});
    delete spec.font;
    await writeParts(job, 'images', spec, written, async ({ meta: m }) => {
      return native().unique(await native().join(folder, `${stem}_p${String(m.page).padStart(3, '0')}_${m.n}.${m.ext}`));
    });
    rememberSaveDir(tab.app, folder);
    if (!written.length) alertBox('이미지가 없습니다', '이 문서에는 꺼낼 수 있는 이미지가 없습니다.');
    else doneToast(tab, `문서 안의 이미지 ${written.length}개를 저장했습니다`, written[0]);
    job.record('done');
    telemetry?.metric('use', 'images.res.done');
    return true;
  } catch (e) {
    job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
    telemetry?.metric('use', e.code === 'CANCELED' ? 'images.res.cancel' : 'images.res.fail');
    reportPartial('이미지를 저장하지 못했습니다', e, written);
    return false;
  } finally {
    job.done();
  }
}

export function parseRange(text, n) {
  const out = [];
  const seen = new Set();
  for (const part of String(text || '').split(/[,\s]+/)) {
    if (!part) continue;
    const m = /^(\d+)(?:\s*[-~]\s*(\d+))?$/.exec(part);
    if (!m) return null;
    let a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
    if (a > b) [a, b] = [b, a];
    if (a < 1 || b > n) return null;
    for (let i = a; i <= b; i++) if (!seen.has(i)) { seen.add(i); out.push(i - 1); }
  }
  return out.length ? out : null;
}

// ───────────── 인쇄 배치 ─────────────
const PAPER = { a4: [595.28, 841.89], a3: [841.89, 1190.55], letter: [612, 792] };
const NUP = { 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3], 16: [4, 4] };
const MM = 72 / 25.4;

function sheetsFor(o, land) {
  const p = PAPER[o.paper] || PAPER.a4;
  return land ? [Math.max(p[0], p[1]), Math.min(p[0], p[1])] : [Math.min(p[0], p[1]), Math.max(p[0], p[1])];
}

// 모아 찍기: 용지 한 장의 칸 배치. 반환 {sheet, cells:[{x,y,w,h}]}
function nupPlan(o, ref) {
  const [a, b] = NUP[o.nup] || NUP[2];
  const m = 18, g = 8;
  const cands = [];
  for (const land of o.orient === 'auto' ? [false, true] : [o.orient === 'landscape']) {
    for (const [c, r] of a === b ? [[a, b]] : [[a, b], [b, a]]) {
      const sheet = sheetsFor(o, land);
      const cw = (sheet[0] - 2 * m - (c - 1) * g) / c, ch = (sheet[1] - 2 * m - (r - 1) * g) / r;
      cands.push({ sheet, c, r, cw, ch, s: Math.min(cw / ref[0], ch / ref[1]) });
    }
  }
  cands.sort((x, y) => y.s - x.s);
  const best = cands[0];
  const cells = [];
  for (let i = 0; i < best.c * best.r; i++) {
    const col = o.order === 'v' ? Math.floor(i / best.r) : i % best.c;
    const row = o.order === 'v' ? i % best.r : Math.floor(i / best.c);
    cells.push({ x: m + col * (best.cw + g), y: m + row * (best.ch + g), w: best.cw, h: best.ch });
  }
  return { sheet: best.sheet, cells, grid: [best.c, best.r] };
}

// 나눠 찍기: 한 쪽을 c×r장에 크게. 반환 {sheet, grid, s, ox, oy, m, ov}
function tilePlan(o, size) {
  const [a, b] = (o.tile || '2x2').split('x').map(Number);
  const m = 14, ov = (o.overlap || 0) * MM;
  const cands = [];
  for (const land of o.orient === 'auto' ? [false, true] : [o.orient === 'landscape']) {
    for (const [c, r] of a === b ? [[a, b]] : [[a, b], [b, a]]) {
      const sheet = sheetsFor(o, land);
      const tw = c * (sheet[0] - 2 * m) - (c - 1) * ov, th = r * (sheet[1] - 2 * m) - (r - 1) * ov;
      const s = Math.min(tw / size[0], th / size[1]);
      cands.push({ sheet, grid: [c, r], s, ox: (tw - size[0] * s) / 2, oy: (th - size[1] * s) / 2, m, ov });
    }
  }
  cands.sort((x, y) => y.s - x.s);
  return cands[0];
}

export function printPlan(o, sizes) {
  const ref = sizes[0] || [595, 842];
  return o.layout === 'tile' ? tilePlan(o, ref) : nupPlan(o, ref);
}

// 용지별 그림 배치. sizes: 쪽 크기(pt). 반환 [{w, h, items:[{page, x, y, w, h, clip?, border?}]}]
export function buildSheets(o, sizes) {
  const out = [];
  if (o.layout === 'nup') {
    const plan = nupPlan(o, sizes[0]);
    const per = plan.cells.length;
    for (let i = 0; i < sizes.length; i += per) {
      const items = [];
      for (let k = 0; k < per && i + k < sizes.length; k++) {
        const c = plan.cells[k], [pw, ph] = sizes[i + k];
        const s = Math.min(c.w / pw, c.h / ph);
        items.push({ page: i + k, x: c.x + (c.w - pw * s) / 2, y: c.y + (c.h - ph * s) / 2, w: pw * s, h: ph * s, border: !!o.border });
      }
      out.push({ w: plan.sheet[0], h: plan.sheet[1], items });
    }
  } else if (o.layout === 'tile') {
    sizes.forEach((size, i) => {
      const p = tilePlan(o, size);
      const [c, r] = p.grid;
      const bw = p.sheet[0] - 2 * p.m, bh = p.sheet[1] - 2 * p.m;
      for (let j = 0; j < r; j++) {
        for (let k = 0; k < c; k++) {
          out.push({ w: p.sheet[0], h: p.sheet[1], items: [{
            page: i, x: p.m + p.ox - k * (bw - p.ov), y: p.m + p.oy - j * (bh - p.ov), w: size[0] * p.s, h: size[1] * p.s,
            clip: [p.m, p.m, bw, bh]
          }] });
        }
      }
    });
  } else {
    sizes.forEach((s, i) => out.push({ w: s[0], h: s[1], items: [{ page: i, x: 0, y: 0, w: s[0], h: s[1] }] }));
  }
  return out;
}

const fmtPt = v => (Number.isFinite(v) ? v.toFixed(2) : '0.00') + 'pt';

function buildPrintDom(sheets, urls) {
  const stage = h('div', { class: 'print-stage', 'aria-hidden': 'true' });
  const styleEl = h('style', { id: 'print-page-style' });
  const sizes = new Map();
  let css = '';
  for (const sh of sheets) {
    const key = `${Math.round(sh.w * 10)}x${Math.round(sh.h * 10)}`;
    let cls = sizes.get(key);
    if (!cls) {
      cls = 's' + sizes.size;
      css += `@page ${cls}{size:${fmtPt(sh.w)} ${fmtPt(sh.h)};margin:0}.print-stage .${cls}{page:${cls};width:${fmtPt(sh.w)};height:${fmtPt(Math.max(1, sh.h - 0.3))}}`;
      sizes.set(key, cls);
    }
    const pageEl = h('div', { class: 'p ' + cls });
    for (const it of sh.items || []) {
      const src = urls[it.page];
      if (!src) continue;
      if (it.clip) {
        const [cx, cy, cw, ch] = it.clip;
        pageEl.appendChild(h('div', {
          class: 'c',
          style: { left: fmtPt(cx), top: fmtPt(cy), width: fmtPt(cw), height: fmtPt(ch) }
        }, h('img', {
          src, alt: '',
          style: { left: fmtPt(it.x - cx), top: fmtPt(it.y - cy), width: fmtPt(it.w), height: fmtPt(it.h) }
        })));
      } else {
        pageEl.appendChild(h('img', {
          src, alt: '', class: it.border ? 'b' : '',
          style: { left: fmtPt(it.x), top: fmtPt(it.y), width: fmtPt(it.w), height: fmtPt(it.h) }
        }));
      }
    }
    stage.appendChild(pageEl);
  }
  styleEl.textContent = css;
  return { stage, styleEl };
}

// 인쇄: 쪽을 이미지로 만들어 본 창 인쇄 영역에 배치한 뒤 Edge 인쇄 미리보기를 연다.
export async function printRun(tab, o, btn) {
  if (tab.job || tab.printing || tab.loading) return false;
  tab.viewer.an.commitEdit();
  const pages = o.idxs.map(i => tab.model.pages[i]).filter(Boolean);
  if (!pages.length) return false;
  const lay = o.layout || { layout: 'single' };
  let mult = 1;
  if (lay.layout === 'tile') mult = Math.max(...(lay.tile || '2x2').split('x').map(Number));
  else if (lay.layout === 'nup') mult = 0.75;
  const dpi = Math.round(Math.min(450, Math.max(96, o.dpi * mult)));
  const total = pages.length;
  const measure = telemetry?.begin('print');
  const printStart = performance.now();
  let job = null, done = 0, canceled = false, reduced = false, inUi = false;
  const prog = progressToast('인쇄 준비 중…', () => { canceled = true; if (job) job.cancel(); }, `인쇄 준비 중… 0/${total}페이지`);
  if (btn) btn.disabled = true;
  native().progress(0);
  tab.job = { cancel: () => { canceled = true; if (job) job.cancel(); } };
  tab.printing = true;
  tab.jobBegin();
  const urls = new Array(total);
  const sizes = new Array(total);
  let stage = null, styleEl = null, prevTitle = null;
  const cleanupPrint = () => {
    if (prevTitle != null) { document.title = prevTitle; prevTitle = null; }
    stage?.remove(); stage = null;
    styleEl?.remove(); styleEl = null;
    for (let i = 0; i < urls.length; i++) {
      if (urls[i]) { URL.revokeObjectURL(urls[i]); urls[i] = null; }
    }
  };
  try {
    const spec = await tab.buildSpec(pages, { raster: { dpi, format: 'jpg', quality: 88, print: true } });
    if (canceled) throw Object.assign(new Error('취소'), { code: 'CANCELED' });
    job = runJob('raster', spec, {
      onProgress: p => native().progress(p),
      onPart: part => {
        reduced ||= part.meta.reduced;
        sizes[part.index] = [part.meta.w, part.meta.h];
        urls[part.index] = URL.createObjectURL(new Blob([part.bytes], { type: 'image/jpeg' }));
        done++;
        prog.set(done / total, `인쇄 준비 중… ${done}/${total}페이지`);
        native().progress(done / total);
      }
    });
    tab.job = job;
    await job.promise;
    if (reduced) toast(RASTER_REDUCED, { kind: 'plain' });
    tab.job = null;
    const sheets = buildSheets(lay, sizes);
    ({ stage, styleEl } = buildPrintDom(sheets, urls));
    document.head.appendChild(styleEl);
    document.body.appendChild(stage);
    const imgs = [...stage.querySelectorAll('img')];
    await Promise.all(imgs.map(img => img.decode ? img.decode().catch(() => {}) : new Promise(r => {
      if (img.complete) r();
      else { img.onload = img.onerror = r; }
    })));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    prog.done();
    native().progress(-1);
    if (btn) btn.disabled = false;
    prevTitle = document.title;
    document.title = tab.name || '팔공PDF';
    let afterResolve;
    const afterDone = new Promise(r => { afterResolve = r; });
    const onAfter = () => {
      cleanupPrint();
      afterResolve();
    };
    window.addEventListener('afterprint', onAfter, { once: true });
    inUi = true;
    let r;
    if (native().printUi) {
      const first = sheets[0] ? [sheets[0].w, sheets[0].h] : null;
      r = await native().printUi(first);
    } else {
      window.print();
      r = { ok: true, waitAfterprint: false };
    }
    if (r.ok && r.waitAfterprint) {
      await afterDone;
    } else {
      window.removeEventListener('afterprint', onAfter);
      cleanupPrint();
    }
    const wasCanceled = r.canceled || /cancel/i.test(r.message || '');
    telemetry?.metric('use', 'print.layout.' + (lay.layout === 'nup' ? 'nup' : lay.layout === 'tile' ? 'tile' : 'single'));
    if (reduced) telemetry?.metric('use', 'print.dpi_down');
    if (r.ok) {
      telemetry?.metric('use', 'print.ui_closed');
      telemetry?.ms('print', performance.now() - printStart);
    } else {
      measure?.(wasCanceled ? 'cancel' : 'fail', tab.fileSize, total);
    }
    if (!r.ok && !wasCanceled && r.message) errorBox('인쇄하지 못했습니다', new Error(r.message));
    return r.ok;
  } catch (e) {
    measure?.(e.code === 'CANCELED' ? 'cancel' : 'fail');
    if (!inUi && e.code === 'CANCELED') telemetry?.metric('use', 'print.prep.cancel');
    cleanupPrint();
    reportError('인쇄하지 못했습니다', e);
    return false;
  } finally {
    prog.done();
    native().progress(-1);
    if (btn) btn.disabled = false;
    tab.job = null;
    tab.printing = false;
    tab.jobEnd();
  }
}

export { fmtBytes };
