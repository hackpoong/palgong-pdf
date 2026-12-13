// 빠른 도구 탭: 파일을 받아 바로 처리하거나, 해당 도구가 열린 문서 탭으로 넘긴다.
import { Engine, runJob } from './engine/client.js';
import {
  h, icon, clear, clamp, uid, button, iconButton, segmented, select, checkbox, alertBox, errorBox, confirmBox, passwordPrompt, toast, dragTrack,
  baseName, dirName, stripExt, fmtBytes, isImagePath, isPdfPath, IMAGE_EXTS, isHwpPath, HWP_EXTS, HWP_FILTER, HWP_ERRORS, pdfPasswordForm, startHwpConversion
} from './ui.js';
import { fetchFile } from './doc.js';
import { doneToast, defaultSaveDir, defaultSavePath, rememberSaveDir, imageExportDefaults, rememberImageExport,
  outputSecurity, beginSave, writeParts, reportPartial, explainError, RASTER_REDUCED, hwpxDone,
  recordCompressMetrics, recordHwpxMetrics } from './save.js';
import { telemetry, canReport, bucketCount } from './telemetry.js';

export const QUICK = [
  { id: 'merge', group: 'page', icon: 'docMulti', title: 'PDF 병합', desc: '여러 PDF와 이미지를 순서대로 한 파일로 합칩니다.', accept: 'both', multi: true },
  { id: 'split', group: 'page', icon: 'cut', title: 'PDF 분할', desc: '페이지 사이를 잘라 여러 파일로 나눕니다.', accept: 'pdf', open: { grid: 'split' } },
  { id: 'organize', group: 'page', icon: 'grid', title: '페이지 정리', desc: '삽입·복제·회전·삭제·순서 변경을 한 화면에서 합니다.', accept: 'pdf', open: { mode: 'grid' } },
  { id: 'scanClean', group: 'page', icon: 'sparkle', title: '스캔 문서 정리', desc: '방향·기울기·밝기를 맞추고 글자를 선명하게 합니다.', accept: 'pdf', open: { tool: 'scanClean' } },
  { id: 'extract', group: 'page', icon: 'docArrow', title: '페이지 추출', desc: '고른 페이지만 새 PDF로 저장합니다.', accept: 'pdf', open: { grid: 'extract' } },
  { id: 'compress', group: 'size', icon: 'compress', title: 'PDF 압축', desc: '이미지를 줄여 파일 용량을 낮춥니다.', accept: 'pdf' },
  { id: 'img2pdf', group: 'convert', icon: 'imageAdd', title: '이미지 → PDF', desc: '사진과 스캔 이미지를 PDF로 만듭니다.', accept: 'image', multi: true },
  { id: 'hwp2pdf', group: 'convert', icon: 'pdf', title: 'HWP → PDF', desc: '한글 문서를 PDF로 바꿔 원본과 같은 폴더에 저장합니다.', accept: 'hwp', multi: true },
  { id: 'pdf2hwpx', group: 'convert', icon: 'doc', title: 'PDF → 한글', desc: 'PDF를 한글 문서(HWPX)로 바꿉니다.', accept: 'pdf', multi: true },
  { id: 'pdf2img', group: 'convert', icon: 'image', title: 'PDF → 이미지', desc: '페이지를 PNG·JPEG 이미지로 저장합니다.', accept: 'pdf' },
  { id: 'images', group: 'convert', icon: 'imageMulti', title: '이미지 추출', desc: '문서에 들어 있는 사진을 골라 저장합니다.', accept: 'pdf', open: { tool: 'images' } },
  { id: 'watermark', group: 'decorate', icon: 'drop', title: '워터마크', desc: '페이지 위에 글자를 겹쳐 표시합니다.', accept: 'pdf', open: { tool: 'watermark' } },
  { id: 'crop', group: 'decorate', icon: 'crop', title: '페이지 자르기', desc: '페이지 가장자리를 잘라 냅니다.', accept: 'pdf', open: { tool: 'crop' } },
  { id: 'pnum', group: 'decorate', icon: 'pageNumber', title: '페이지 번호', desc: '페이지 번호를 매깁니다.', accept: 'pdf', open: { tool: 'pnum' } },
  { id: 'mask', group: 'security', icon: 'mask', title: '개인정보 삭제', desc: '개인정보를 가리고 내용을 실제로 삭제합니다.', accept: 'pdf', open: { tool: 'mask', drawTool: 'mask' } },
  { id: 'protect', group: 'security', icon: 'lock', title: '암호 설정', desc: '문서를 열 때 암호를 묻게 합니다.', accept: 'pdf' },
  { id: 'unlock', group: 'security', icon: 'unlock', title: '암호 해제', desc: '암호를 알고 있는 문서의 암호를 해제합니다.', accept: 'pdf' },
  // 업무자동화(홈 맨 끝 묶음)
  { id: 'gwannae', group: 'auto', icon: 'car', title: '관내출장 서류', desc: '인사랑 출장내역서로 여비 지급명세서와 e호조 업로드 파일(CustForm)을 만듭니다.', accept: 'pdf', multi: true },
  { id: 'gwanoe', group: 'auto', icon: 'train', title: '관외출장 서류', desc: '준비 중', preparing: true },
  { id: 'nameplate', group: 'auto', icon: 'contactCard', title: '직원명패', desc: '사진·이름·업무로 직원명패를 만듭니다.', accept: 'image', multi: true }
];
// 홈 빠른 도구에서 소제목을 따로 다는 묶음
export const QUICK_GROUP_TITLES = { auto: '업무자동화' };

const native = () => window.native;
const FILTERS = {
  pdf: [{ name: 'PDF 문서', extensions: ['pdf'] }],
  image: [{ name: '이미지', extensions: IMAGE_EXTS }],
  hwp: [HWP_FILTER],
  both: [{ name: '모든 지원 파일', extensions: ['pdf', ...IMAGE_EXTS, ...HWP_EXTS] },
    { name: 'PDF·이미지', extensions: ['pdf', ...IMAGE_EXTS] }, HWP_FILTER]
};
const MM = 72 / 25.4;
const THUMB_W = 44, THUMB_H = 56;

export class QuickTab {
  constructor(app, id) {
    this.app = app;
    this.kind = 'tool';
    this.def = QUICK.find(q => q.id === id);
    this.id = uid('tab');
    this.items = [];
    this.opt = {};
    this.job = null;
    this.jobs = [];
    this.engine = null;
    this.body = h('div', { class: 'q-body' });
    this.el = h('div', { class: 'quick', hidden: true },
      h('div', { class: 'q-card' },
        h('div', { class: 'q-head' }, h('span', { class: `q-ic q-tone-${this.def.group}` }, icon(this.def.icon, 28)), h('div', null, h('h2', null, this.def.title), h('p', null, this.def.desc))),
        this.body));
    this.render();
    if (id === 'hwp2pdf') {
      native().hwp.available().then(ok => { this.hwpOk = !!ok; if (!this.disposed && !this.items.length) this.render(); }).catch(error => {
        if (!this.disposed && error.message === HWP_ERRORS['helper-changed']) toast(error.message, { kind: 'error' });
      });
    }
  }

  get title() { return this.def.title; }
  get icon() { return this.def.icon; }
  get dirty() { return false; }
  get name() { return this.def.title; }

  onActivate() { this.el.hidden = false; }
  onDeactivate() { this.el.hidden = true; }
  handleKey() { return false; }
  tabMenu() { return []; }

  async requestClose() {
    if (this.job) {
      if (this.job.writing) return false;
      const okv = await confirmBox('작업 중입니다', `${this.def.title} 작업을 취소하고 닫을까요?`, '취소하고 닫기', { danger: true });
      if (!okv) return false;
      const job = this.job;
      if (job?.writing) return false;
      job?.cancel();
      await job?.settled;
    }
    return true;
  }

  cancelJobs() {
    for (const j of this.jobs) j.cancel();
    this.jobs = [];
  }

  dispose() {
    this.disposed = true;
    this.cancelJobs();
    if (this.engine) this.engine.terminate();
    this.el.remove();
  }

  accepts(path) {
    const a = this.def.accept;
    if (a === 'hwp') return isHwpPath(path);
    return (a !== 'image' && isPdfPath(path)) || (a !== 'pdf' && isImagePath(path)) || (a === 'both' && isHwpPath(path));
  }

  async pick() {
    const paths = await native().openDialog({ title: this.def.title + ' — 파일 선택', multi: !!this.def.multi, filters: FILTERS[this.def.accept] });
    if (paths.length) this.addFiles(paths);
  }

  async probe(path, kind) {
    if (!this.engine || this.engine.dead) this.engine = new Engine();
    let password = null;
    for (;;) {
      const bytes = await fetchFile(path);
      const size = bytes.length;
      try {
        const r = await this.engine.call('probe', { bytes, kind, password }, [bytes.buffer]);
        return { pageCount: r.pageCount, password, size, encrypted: r.encrypted };
      } catch (e) {
        if (e.code === 'PASSWORD' || e.code === 'PASSWORD_WRONG') {
          password = await passwordPrompt(baseName(path), e.code === 'PASSWORD_WRONG');
          if (password == null) return null;
        } else throw e;
      }
    }
  }

  async addFiles(paths) {
    if (this.saving) return;
    const ok = paths.filter(p => this.accepts(p));
    if (!ok.length) {
      alertBox('사용할 수 없는 파일입니다', this.def.accept === 'hwp' ? '한글 문서(HWP, HWPX)를 선택해 주세요.' : this.def.accept === 'image' ? '이미지 파일(PNG, JPG 등)을 선택해 주세요.' : this.def.accept === 'pdf' ? 'PDF 파일을 선택해 주세요.' : 'PDF, 이미지 또는 한글 문서를 선택해 주세요.');
      return;
    }
    if (this.def.id === 'hwp2pdf') return this.convertHwp(ok);
    if (this.def.open) {
      this.app.replaceTab(this, ok[0], this.def.open);
      for (const p of ok.slice(1)) this.app.openPath(p, this.def.open);
      return;
    }
    let addedCount = 0, failedCount = 0;
    for (const path of (this.def.multi ? ok : ok.slice(0, 1))) {
      if (this.disposed) return;
      if (isHwpPath(path)) {
        if (await this.addHwp(path)) addedCount++; else failedCount++;
        continue;
      }
      const kind = isImagePath(path) ? 'image' : 'pdf';
      try {
        const info = await this.probe(path, kind);
        if (!info || this.disposed || this.saving) continue;
        const item = Object.assign({ id: uid('f'), path, name: baseName(path), kind, rot: 0 }, info);
        if (this.def.multi) this.items.push(item); else this.items = [item];
        addedCount++;
      } catch (e) {
        failedCount++;
        if (e.code === 'FILE_TOO_LARGE') toast(e.message, { kind: 'error' });
        else if (e.code !== 'ENGINE_TIMEOUT') await alertBox('파일을 열 수 없습니다', `${baseName(path)}\n${e.message}`);
      }
    }
    if (this.def.id === 'merge' && (addedCount > 0 || failedCount > 0)) {
      telemetry?.metric('use', 'merge.add.' + (failedCount === 0 ? 'all' : addedCount > 0 ? 'partial' : 'fail'));
    }
    this.cancelJobs();
    this.estimates = null;
    if (!this.disposed) this.render();
  }

  async addHwp(path) {
    const item = { id: uid('f'), path, name: baseName(path), kind: 'pdf', rot: 0, converting: true };
    this.items.push(item);
    this.render();
    let failure;
    let added = false;
    try {
      const task = startHwpConversion(path);
      item.cancelConversion = task.cancel;
      const result = await task.promise;
      delete item.cancelConversion;
      if (this.disposed || !this.items.includes(item)) return false;
      if (result.ok) {
        const info = await this.probe(result.pdfPath, 'pdf');
        if (!info) throw new Error(HWP_ERRORS.open);
        Object.assign(item, info, { pdfPath: result.pdfPath });
        added = true;
      } else if (result.error === 'canceled') {
        this.items = this.items.filter(it => it !== item);
        this.render();
      } else {
        item.error = HWP_ERRORS[result.error] || HWP_ERRORS.worker;
        failure = Object.assign(new Error(item.error), { code: result.error });
      }
    } catch (e) {
      item.error = e.message || HWP_ERRORS.worker;
      failure = e;
    } finally {
      item.converting = false;
      if (!this.disposed && this.items.includes(item)) this.render();
    }
    if (failure && !this.disposed && (failure.code === 'nohwp' || canReport(failure))) {
      await errorBox('변환 실패', failure, { literals: [path, baseName(path)] });
    }
    return added;
  }

  // ───────────── HWP → PDF ─────────────
  async convertHwp(paths) {
    for (const path of paths) {
      if (!this.items.some(it => it.path === path && it.state !== 'error' && it.state !== 'canceled')) {
        this.items.push({ id: uid('f'), path, name: baseName(path), state: 'wait' });
      }
    }
    this.render();
    if (this.converting) return; // 진행 중인 차례에 이어서 처리한다.
    this.converting = true;
    let stopped = false;
    let task;
    let failure;
    this.job = { cancel: () => { stopped = true; task?.cancel(); } };
    try {
      for (let it; !stopped && !this.disposed && (it = this.items.find(x => x.state === 'wait'));) {
        it.state = 'busy';
        this.render();
        let r;
        try { task = startHwpConversion(it.path, { beside: true }); r = await task.promise; }
        catch (e) { r = { ok: false, error: 'worker', cause: e }; }
        if (this.disposed) return;
        if (r.ok) Object.assign(it, { state: 'ok', out: r.pdfPath });
        else Object.assign(it, { state: r.error === 'canceled' ? 'canceled' : 'error', error: HWP_ERRORS[r.error] || HWP_ERRORS.worker });
        if (!r.ok) {
          const error = r.cause || Object.assign(new Error(it.error), { code: r.error });
          if (!failure && canReport(error)) failure = error;
        }
        if (r.error === 'nohwp') {
          for (const x of this.items) if (x.state === 'wait') Object.assign(x, { state: 'error', error: HWP_ERRORS.nohwp });
          this.hwpOk = false;
        }
        this.render();
      }
    } finally {
      this.converting = false;
      this.job = null;
    }
    const done = this.items.filter(x => x.state === 'ok');
    if (!this.disposed && done.length && !this.items.some(x => x.state === 'wait' || x.state === 'busy')) {
      toast(`PDF로 변환했습니다 (${done.length}개)`, { actions: [{ label: '폴더 열기', onClick: () => native().reveal(done.at(-1).out) }] });
    }
    if (failure && !this.disposed) errorBox('변환 실패', failure);
  }

  renderHwp(b) {
    const list = h('div', { class: 'q-files' });
    for (const it of this.items) {
      const status = it.state === 'busy' ? h('small', { role: 'status' }, 'PDF로 바꾸는 중…')
        : it.state === 'wait' ? h('small', null, '차례를 기다리는 중')
        : it.state === 'ok' ? h('small', { class: 'q-ok' }, '저장했습니다 · ' + baseName(it.out))
        : it.state === 'canceled' ? h('small', { role: 'status' }, HWP_ERRORS.canceled)
        : h('small', { class: 'q-convert-error', role: 'status' }, '변환 실패 · ' + it.error);
      list.appendChild(h('div', { class: 'q-file' },
        icon(it.state === 'ok' ? 'pdf' : 'doc', 20),
        h('div', { class: 'q-fn' }, h('b', { title: it.path }, it.name), status),
        it.state === 'ok' ? button('열기', { onClick: () => this.app.openPath(it.out) }) : null,
        it.state === 'ok' ? iconButton('folderOpen', '폴더에서 보기', () => native().reveal(it.out)) : null,
        it.state === 'busy' ? null : iconButton('dismiss16', '목록에서 빼기', () => { this.items.splice(this.items.indexOf(it), 1); this.render(); })));
    }
    const hasDone = this.items.some(it => it.state === 'ok');
    b.appendChild(list);
    b.appendChild(h('div', { class: 'q-add' },
      button('파일 추가', { icon: 'add', disabled: this.hwpOk === false, onClick: () => this.pick() }),
      button('완료 항목 지우기', { disabled: !hasDone, onClick: () => { this.items = this.items.filter(it => it.state !== 'ok'); this.render(); } }),
      h('span', { class: 'q-note' }, 'PDF는 원본과 같은 폴더에 저장됩니다.')));
  }

  // ───────────── 화면 ─────────────
  render() {
    if (this.body.querySelector('.q-merge-files.reordering')) {
      this.renderAfterReorder = true;
      return;
    }
    const b = clear(this.body);
    const d = this.def;
    if (!this.items.length) {
      const dz = h('div', { class: 'dropzone' },
        icon(d.accept === 'image' ? 'image' : 'pdf', 36),
        button('파일 선택', { kind: 'primary', onClick: () => this.pick() }),
        h('p', null, d.accept === 'hwp' ? '또는 한글 문서(HWP·HWPX)를 여기에 끌어다 놓으세요' : d.accept === 'image' ? '또는 이미지를 여기에 끌어다 놓으세요' : d.accept === 'both' ? '또는 PDF·이미지·한글 문서를 여기에 끌어다 놓으세요' : '또는 PDF를 여기에 끌어다 놓으세요'));
      b.appendChild(dz);
      if (d.id === 'compress') {
        b.appendChild(h('div', { class: 'q-compare' },
          h('div', { class: 'q-cmp' }, h('b', null, '기본 압축'), h('span', { class: 'q-tag' }, '화질 유지'),
            h('p', null, '이미지를 150dpi로 맞춥니다. 화면에서 보거나 일반 인쇄를 할 때 차이를 느끼기 어렵습니다. 스캔 문서는 보통 30~60% 줄어듭니다.')),
          h('div', { class: 'q-cmp' }, h('b', null, '강력 압축'), h('span', { class: 'q-tag strong' }, '용량 최소'),
            h('p', null, '이미지를 96dpi로 낮추고 더 강하게 압축합니다. 사진과 작은 글자가 흐려질 수 있지만 용량이 가장 작습니다. 메일 첨부에 알맞습니다.'))));
        b.appendChild(h('p', { class: 'q-note' }, '파일을 고르면 두 방식의 예상 용량을 계산해 보여 줍니다. 글자와 도형은 두 방식 모두 그대로 유지됩니다.'));
      }
      if (d.open) b.appendChild(h('p', { class: 'q-note' }, '파일을 고르면 문서가 열리고 이 도구가 바로 준비됩니다.'));
      if (d.id === 'hwp2pdf') {
        if (this.hwpOk === false) {
          dz.querySelector('button').disabled = true;
          b.appendChild(h('p', { class: 'q-note q-warn', role: 'status' }, '한글 프로그램이 필요합니다. 이 PC에 한글(한컴오피스)을 설치하면 쓸 수 있습니다.'));
        } else b.appendChild(h('p', { class: 'q-note' }, '여러 파일을 한 번에 고를 수 있습니다. PDF는 원본과 같은 폴더에 같은 이름으로 저장됩니다(같은 이름이 있으면 「이름 (1).pdf」).'));
      }
      return;
    }
    if (d.id === 'hwp2pdf') return this.renderHwp(b);
    const merge = d.id === 'merge', hwpx = d.id === 'pdf2hwpx';
    const list = h('div', { class: merge ? 'q-files q-merge-files' : 'q-files' });
    this.items.forEach((it, i) => {
      const fileIcon = () => icon(it.kind === 'image' ? 'image' : 'pdf', 20);
      if (merge && !it.thumb) {
        it.thumb = h('div', { class: 'q-thumb', 'aria-hidden': 'true' }, fileIcon());
      }
      if (merge && !it.previewQueued && !it.converting && !it.error) {
        it.previewQueued = true;
        this.previewQueue = (this.previewQueue || Promise.resolve()).then(() => {
          if (!this.disposed && !this.engine.dead && this.items.includes(it)) return this.loadPreview(it);
        });
      }
      const status = it.converting ? h('small', { class: 'q-converting', role: 'status' }, icon('refresh', 12), '변환 중')
        : it.error ? h('small', { class: 'q-convert-error', role: 'status' }, '변환 실패 · ' + it.error)
        : hwpx && it.out ? h('small', { class: 'q-ok' }, baseName(it.out))
        : h('small', null, `${fmtBytes(it.size)}${it.kind === 'pdf' ? ' · ' + it.pageCount + '페이지' : ''}${it.encrypted ? ' · 암호 있음' : ''}`);
      const row = h('div', { class: 'q-file', 'data-file-id': it.id, tabIndex: merge ? 0 : null, 'aria-keyshortcuts': merge ? 'Alt+ArrowUp Alt+ArrowDown' : null },
        merge ? it.thumb : fileIcon(),
        h('div', { class: 'q-fn' }, h('b', { title: it.path }, it.name), status),
        merge ? iconButton('rotateCw', '회전', () => { it.rot = (it.rot + 90) % 360; this.paintPreview(it); }) : null,
        hwpx && it.out ? button('열기', { onClick: () => native().openPath(it.out) }) : null,
        hwpx && it.out ? iconButton('folderOpen', '폴더 열기', () => native().reveal(it.out)) : null,
        d.multi && !merge && !hwpx ? iconButton('arrowUp', '위로', () => this.moveItem(i, -1), i === 0 ? 'dim' : '') : null,
        d.multi && !merge && !hwpx ? iconButton('arrowDown', '아래로', () => this.moveItem(i, 1), i === this.items.length - 1 ? 'dim' : '') : null,
        iconButton('dismiss16', '목록에서 빼기', () => { if (this.saving) return; it.cancelConversion?.(); this.items.splice(this.items.indexOf(it), 1); this.cancelJobs(); this.estimates = null; this.render(); }));
      list.appendChild(row);
    });
    if (merge) this.bindMergeOrder(list);
    b.appendChild(list);
    if (d.multi) b.appendChild(h('div', { class: 'q-add' }, button('파일 추가', { icon: 'add', onClick: () => this.pick() }),
      hwpx ? null : h('span', { class: 'q-note' }, merge ? '끌어서 순서를 바꿀 수 있습니다. 위에서부터 순서대로 합칩니다.' : '위에서부터 순서대로 합칩니다.')));
    const optBox = h('div', { class: 'q-opts' });
    b.appendChild(optBox);
    const label = this['build_' + d.id](optBox);
    this.runBtn = button(label, { kind: 'primary big', icon: 'save', disabled: this.items.some(it => it.converting || it.error), onClick: () => this.run() });
    b.appendChild(h('div', { class: 'q-actions' }, this.runBtn));
  }

  async loadPreview(it) {
    try {
      const bytes = await fetchFile(it.pdfPath || it.path);
      let bitmap;
      if (it.kind === 'image') {
        // 브라우저가 읽지 못하는 형식은 PDF와 같은 엔진에서 그린다.
        bitmap = await createImageBitmap(new Blob([bytes])).catch(() => null);
      }
      const limit = THUMB_H * 2;
      if (!bitmap) {
        if (!this.engine || this.engine.dead) this.engine = new Engine();
        const engine = this.engine;
        const { sizes } = await engine.call('open', { id: it.id, kind: it.kind, bytes, password: it.password, keepBytes: false, strip: false }, [bytes.buffer]);
        try {
          const [w, h] = sizes;
          const r = await engine.render({ src: it.id, idx: 0, box: [0, 0, w, h], scale: limit / Math.max(w, h) }).promise;
          bitmap = r.bitmap;
        } finally {
          await engine.call('close', { id: it.id }).catch(() => {});
        }
      }
      try {
        const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
        const canvas = h('canvas', { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        it.thumb.replaceChildren(canvas);
        this.paintPreview(it);
      } finally {
        bitmap.close();
      }
    } catch (e) { /* 미리보기를 만들지 못하면 파일 아이콘을 유지한다. */ }
  }

  paintPreview(it) {
    const el = it.thumb.firstElementChild;
    if (el instanceof HTMLCanvasElement) {
      const sideways = it.rot % 180 !== 0;
      const scale = Math.min((sideways ? THUMB_H : THUMB_W) / el.width, (sideways ? THUMB_W : THUMB_H) / el.height);
      el.style.width = `${el.width * scale}px`;
      el.style.height = `${el.height * scale}px`;
    }
    el.style.transform = `translate(-50%, -50%) rotate(${it.rot}deg)`;
  }

  bindMergeOrder(list) {
    const move = (from, to) => {
      if (from === to) return;
      const row = list.children[from], target = list.children[to];
      if (this.saving) return;
      const item = this.items.find(it => it.id === row.dataset.fileId);
      const targetItem = this.items.find(it => it.id === target.dataset.fileId);
      if (!item || !targetItem) return;
      const index = this.items.indexOf(targetItem);
      this.items.splice(index, 0, this.items.splice(this.items.indexOf(item), 1)[0]);
      list.insertBefore(row, from < to ? target.nextElementSibling : target);
      row.focus();
    };
    list.addEventListener('keydown', e => {
      if (!e.target.matches('.q-file') || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const from = Array.from(list.children).indexOf(e.target);
      if (!list.classList.contains('reordering')) move(from, clamp(from + (e.key === 'ArrowUp' ? -1 : 1), 0, list.children.length - 1));
    });
    list.addEventListener('pointerdown', e => {
      const row = e.target.closest('.q-file');
      if (e.button !== 0 || !e.isPrimary || !row || e.target.closest('button') || list.children.length < 2 || list.classList.contains('reordering')) return;
      e.preventDefault();
      row.focus({ preventScroll: true });
      const rows = Array.from(list.children);
      const from = rows.indexOf(row);
      const startTop = list.getBoundingClientRect().top;
      const height = row.offsetHeight;
      const centers = rows.map(r => r.offsetTop + r.offsetHeight / 2);
      let to = from, pointer = e, frame;
      const paint = () => {
        const dy = pointer.clientY - e.clientY + startTop - list.getBoundingClientRect().top;
        const center = centers[from] + dy;
        to = from;
        while (to > 0 && center <= centers[to - 1]) to--;
        while (to < rows.length - 1 && center >= centers[to + 1]) to++;
        row.style.transform = `translate(${pointer.clientX - e.clientX}px, ${dy}px)`;
        rows.forEach((r, i) => {
          if (i !== from) {
            const shift = i > from && i <= to ? -height : i < from && i >= to ? height : 0;
            r.style.transform = shift ? `translateY(${shift}px)` : '';
          }
        });
      };
      const scroll = () => {
        if (!list.isConnected || this.el.hidden) return;
        const bounds = this.el.getBoundingClientRect();
        const speed = pointer.clientY < bounds.top + 32 ? -10 : pointer.clientY > bounds.bottom - 32 ? 10 : 0;
        const prev = this.el.scrollTop;
        this.el.scrollTop += speed;
        if (prev !== this.el.scrollTop) paint();
        frame = requestAnimationFrame(scroll);
      };
      dragTrack(e, {
        threshold: 5, cursor: 'grabbing',
        move: ev => {
          if (!list.isConnected || this.el.hidden) return;
          pointer = ev;
          list.classList.add('reordering');
          row.classList.add('dragged');
          paint();
          if (!frame) frame = requestAnimationFrame(scroll);
        },
        end: (ev, started) => {
          cancelAnimationFrame(frame);
          list.classList.remove('reordering');
          row.classList.remove('dragged');
          for (const r of rows) r.style.transform = '';
          if (started && list.isConnected && !this.el.hidden && ev.type === 'pointerup') move(from, to);
          if (this.renderAfterReorder) {
            this.renderAfterReorder = false;
            this.render();
          }
        }
      });
    });
  }

  moveItem(i, d) {
    if (this.saving) return;
    const j = i + d;
    if (j < 0 || j >= this.items.length) return;
    [this.items[i], this.items[j]] = [this.items[j], this.items[i]];
    this.render();
  }

  row(label, control) {
    return h('div', { class: 'form-row' }, h('span', { class: 'form-l' }, label), control);
  }

  build_merge() {
    return '병합하여 저장';
  }

  build_img2pdf(box) {
    const o = this.opt = Object.assign({ size: 'image', orient: 'auto', margin: 0 }, this.opt);
    const orient = this.row('방향', segmented([{ value: 'auto', label: '자동' }, { value: 'portrait', label: '세로' }, { value: 'landscape', label: '가로' }], o.orient, v => { o.orient = v; }).el);
    orient.hidden = o.size === 'image';
    box.appendChild(this.row('페이지 크기', segmented([{ value: 'image', label: '이미지 크기' }, { value: 'a4', label: 'A4' }, { value: 'letter', label: 'Letter' }], o.size, v => { o.size = v; orient.hidden = v === 'image'; }).el));
    box.appendChild(orient);
    box.appendChild(this.row('여백', segmented([{ value: 0, label: '없음' }, { value: 10, label: '좁게' }, { value: 20, label: '넓게' }], o.margin, v => { o.margin = v; }).el));
    return 'PDF로 저장';
  }

  build_pdf2hwpx(box) {
    box.appendChild(this.row('저장 폴더', h('div', { class: 'q-add' },
      h('span', { class: 'q-note q-output-folder', title: this.opt.folder }, this.opt.folder || '원본과 같은 폴더'),
      button('변경…', { onClick: async () => {
        if (this.saving) return;
        const folder = await native().folderDialog({ title: '한글 문서를 저장할 폴더 선택',
          defaultPath: this.opt.folder || defaultSaveDir(this.app, dirName(this.items[0].path)) });
        if (!folder || this.saving || this.disposed) return;
        this.opt.folder = folder;
        this.render();
      } }),
      this.opt.folder ? button('원본 폴더 사용', { onClick: () => {
        if (this.saving) return;
        delete this.opt.folder;
        this.render();
      } }) : null)));
    return '한글로 저장';
  }

  build_pdf2img(box) {
    const o = this.opt = Object.assign(imageExportDefaults(this.app), this.opt);
    box.appendChild(this.row('형식', segmented([{ value: 'png', label: 'PNG' }, { value: 'jpg', label: 'JPEG' }], o.format, v => { o.format = v; rememberImageExport(this.app, o); }).el));
    box.appendChild(this.row('해상도', select([72, 96, 150, 200, 300, 600].map(v => ({ value: v, label: v + ' dpi' + (v === 150 ? ' (화면·문서용)' : v === 300 ? ' (인쇄용)' : '') })), o.dpi, v => { o.dpi = Number(v); rememberImageExport(this.app, o); })));
    return '이미지로 저장';
  }

  build_protect(box) {
    const form = this.passwordForm = pdfPasswordForm();
    box.append(this.row('암호', form.password), this.row('확인', form.confirm), form.show, form.error);
    box.appendChild(h('p', { class: 'q-note' }, 'AES-256으로 암호화합니다. 암호를 잊으면 문서를 열 수 없습니다.'));
    return '암호 설정하여 저장';
  }

  build_unlock(box) {
    const it = this.items[0];
    box.appendChild(h('p', { class: 'q-note' }, it.encrypted ? '암호를 확인했습니다. 암호 없이 열리는 사본을 저장합니다.' : '이 문서에는 암호가 없습니다. 그대로 사본을 저장할 수 있습니다.'));
    return '암호 해제하여 저장';
  }

  build_compress(box) {
    const o = this.opt = Object.assign({ level: 'basic' }, this.opt);
    const it = this.items[0];
    const defs = [
      { id: 'basic', title: '기본 압축', desc: '화질을 거의 유지합니다 (이미지 150dpi).' },
      { id: 'strong', title: '강력 압축', desc: '용량을 가장 작게 줄입니다 (이미지 96dpi, 사진이 흐려질 수 있음).' }
    ];
    const cards = {};
    const paint = () => { for (const k in cards) cards[k].el.classList.toggle('on', k === o.level); };
    box.appendChild(h('p', { class: 'q-note' }, '현재 용량 ' + fmtBytes(it.size)));
    for (const d of defs) {
      const est = h('div', { class: 'cc-est' }, '예상 용량 계산 중…');
      const el = h('button', { type: 'button', class: 'ccard', onclick: () => { o.level = d.id; paint(); } },
        h('span', { class: 'cc-radio' }), h('span', { class: 'cc-main' }, h('b', null, d.title), h('small', null, d.desc), est));
      cards[d.id] = { el, est };
      box.appendChild(el);
    }
    paint();
    const show = id => {
      const bts = this.estimates && this.estimates[id];
      if (!bts || !cards[id].est.isConnected) return;
      const pct = Math.round((1 - bts.length / it.size) * 100);
      cards[id].est.textContent = `예상 용량 ${fmtBytes(bts.length)} ` + (pct > 0 ? `(${pct}% 감소)` : '(줄어들지 않음)');
      cards[id].est.classList.toggle('good', pct > 0);
    };
    if (!this.estimates) {
      this.cancelJobs();
      this.estimates = {};
      const mine = this.estimates;
      (async () => {
        for (const d of defs) {
          if (this.disposed || this.estimates !== mine) return;
          try {
            const spec = await this.buildSpec({ compress: d.id });
            if (this.disposed || this.estimates !== mine) return;
            const job = runJob('save', spec, {});
            this.jobs.push(job);
            const r = await job.promise;
            if (this.disposed || this.estimates !== mine) return;
            mine[d.id] = { length: r.bytes.length };
            show(d.id);
          } catch (e) {
            if (e.code !== 'CANCELED' && this.estimates === mine) {
              mine[d.id] = null;
              if (cards[d.id]?.est.isConnected) cards[d.id].est.textContent = '예상 용량을 계산하지 못했습니다';
            }
          }
        }
      })();
    }
    show('basic'); show('strong');
    return '압축하여 저장';
  }

  // ───────────── 실행 ─────────────
  async buildSpec(extra) {
    const sources = [], pages = [];
    const o = this.opt;
    const items = this.items.map(it => ({ path: it.pdfPath || it.path, kind: it.kind, password: it.password, pageCount: it.pageCount, rot: it.rot }));
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      const id = 'q' + k;
      const bytes = await fetchFile(it.path);
      let imgOpts = null;
      if (it.kind === 'image') {
        imgOpts = this.def.id === 'img2pdf'
          ? { size: o.size === 'image' ? null : o.size, orient: o.orient === 'auto' ? null : o.orient, margin: (o.margin || 0) * MM }
          : { size: 'a4', margin: 0 };
      }
      sources.push({ id, kind: it.kind, bytes, password: it.password, imgOpts });
      for (let i = 0; i < it.pageCount; i++) pages.push({ id: id + '_' + i, src: id, idx: i, rot: it.rot });
    }
    const single = items.length === 1 && items[0].kind === 'pdf';
    return Object.assign({ sources, main: single ? 'q0' : null, pages }, extra);
  }

  async run() {
    if (this.job || !this.items.length || this.items.some(it => it.converting || it.error)) return;
    const d = this.def, first = this.items[0];
    if (d.id === 'pdf2hwpx') return this.runHwpx();
    const stem = stripExt(first.name), dir = dirName(first.path);
    let extra = {}, suffix = '', title = d.title;
    if (d.id === 'merge') {
      if (this.items.length < 2) return alertBox('파일이 더 필요합니다', '합칠 파일을 두 개 이상 추가해 주세요.');
      if (this.items.some(item => item.encrypted)) {
        const security = await outputSecurity();
        if (!security) return;
        extra.security = security;
      }
      suffix = '_병합';
    } else if (d.id === 'img2pdf') suffix = '';
    else if (d.id === 'compress') {
      extra.compress = this.opt.level;
      if (first.encrypted && !first.password) {
        extra.security = await outputSecurity('원본 PDF의 암호를 확인할 수 없습니다');
        if (!extra.security) return;
      }
      suffix = '_압축';
    }
    else if (d.id === 'protect') {
      extra.security = this.passwordForm.read();
      if (!extra.security) return;
      suffix = '_암호';
    } else if (d.id === 'unlock') { extra.security = { mode: 'remove' }; suffix = '_암호해제'; }
    if (d.id === 'pdf2img') return this.runImages(stem, dir);

    const def = await defaultSavePath(this.app, dir, `${stem}${suffix}.pdf`);
    const file = await native().saveDialog({ title, defaultPath: def });
    if (!file || this.job || this.disposed) return;
    this.cancelJobs();
    const job = beginSave(this, this.runBtn, '저장 중…', d.id, this.items.reduce((sum, item) => sum + item.pageCount, 0));
    if (d.id === 'merge') {
      telemetry?.metric('use', 'merge.files.' + bucketCount(this.items.length));
      const kinds = new Set(this.items.map(it => it.kind));
      telemetry?.metric('use', 'merge.mix.' + (kinds.size > 1 ? 'mixed' : kinds.has('image') ? 'img' : 'pdf'));
    } else if (d.id === 'img2pdf') {
      telemetry?.metric('use', 'img2pdf.files.' + bucketCount(this.items.length));
    }
    try {
      const prepare = async () => {
        const spec = await this.buildSpec(extra);
        return job.run('save', spec, { onProgress: p => job.set(p * 0.96) });
      };
      let result;
      try { result = await prepare(); }
      catch (e) {
        if (e.code !== 'KEEP_ENCRYPTION') throw e;
        job.check();
        extra.security = await outputSecurity('원본 PDF의 암호를 유지하지 못했습니다');
        if (!extra.security) return;
        result = await prepare();
      }
      job.write();
      const w = await native().write(file, result.bytes);
      if (d.id === 'merge') telemetry?.metric('use', w.ok ? 'merge.write.done' : 'merge.write.fail');
      if (!w.ok) throw Object.assign(new Error(w.message), { code: w.code });
      if (d.id === 'compress') recordCompressMetrics(extra.compress, first.size || 0, w.size || result.bytes.length, result.reduced);
      job.set(1);
      rememberSaveDir(this.app, dirName(file));
      doneToast(null, `${d.title} 완료 · ${baseName(file)} (${fmtBytes(w.size)})` + (result.reduced ? ' · ' + RASTER_REDUCED : ''), file, { app: this.app });
      job.record('done');
    } catch (e) {
      job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
      if (e.code === 'CANCELED') toast('작업을 취소했습니다', { kind: 'plain' });
      else explainError('작업을 마치지 못했습니다', e, { literals: [file, baseName(file)] });
    } finally {
      job.done();
    }
  }

  async runHwpx() {
    const folder = this.opt.folder;
    const total = this.items.reduce((sum, item) => sum + item.pageCount, 0);
    const job = beginSave(this, this.runBtn, '한글로 저장하는 중…', 'pdf2hwpx', total);
    const written = [];
    const results = [];
    let pages = 0;
    let item;
    try {
      for (item of this.items) {
        job.check();
        const open = this.app.tabs.find(tab => tab.kind === 'doc' && !tab.loading &&
          tab.path.toLowerCase() === item.path.toLowerCase() && tab.fileStamp && tab.ocrPages.size);
        const before = open && await native().stat(item.path);
        const bytes = await fetchFile(item.path);
        const after = before && await native().stat(item.path);
        const cached = after?.isFile && before.size === after.size && before.mtime === after.mtime &&
          open.fileStamp?.mtime === after.mtime && open.fileStamp?.size === bytes.byteLength;
        const spec = { sources: [{ id: 'pdf', kind: 'pdf', bytes, password: item.password }], main: 'pdf',
          pages: Array.from({ length: item.pageCount }, (_, idx) => ({
            id: 'p' + idx, src: 'pdf', idx, ...(cached ? open.hwpxOcrFor(open.mainSrc, idx) : {})
          })) };
        if (spec.pages.some(page => page.ocr)) spec.ocrFont = await native().ocr.font();
        const fraction = p => (pages + p * 0.96 * item.pageCount) / total;
        const result = await job.run('hwpx', spec, {
          onProgress: p => job.set(fraction(p)),
          onOcr: (p, index) => job.set(fraction(p), `글자를 읽는 중… ${pages + index + 1}/${total}쪽`)
        });
        const path = await native().join(folder || dirName(item.path), stripExt(item.name) + '.hwpx');
        for (;;) {
          const file = await native().unique(path);
          job.write();
          try {
            const saved = await native().write(file, result.bytes, true, folder ? undefined : item.path);
            if (saved.code === 'EEXIST') continue;
            if (!saved.ok) throw Object.assign(new Error(saved.message), { code: saved.code });
            item.out = file;
            written.push(item);
            const { bytes: _bytes, ...summary } = result;
            results.push(summary);
            break;
          } finally { job.next(); }
        }
        pages += item.pageCount;
        job.set(pages / total);
      }
      if (folder) rememberSaveDir(this.app, folder);
      hwpxDone(written.at(-1).out, results);
      recordHwpxMetrics(results);
      job.record('done');
    } catch (e) {
      job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
      reportPartial('한글 문서로 저장하지 못했습니다', e, written, item ? [item.path, item.name] : []);
    } finally {
      job.done();
      if (!this.disposed) this.render();
    }
  }

  async runImages(stem, dir) {
    const o = this.opt, it = this.items[0];
    const ext = o.format === 'jpg' ? 'jpg' : 'png';
    const folder = await native().folderDialog({ title: '이미지를 저장할 폴더 선택', defaultPath: defaultSaveDir(this.app, dir) });
    if (!folder || this.job || this.disposed) return;
    const job = beginSave(this, this.runBtn, '이미지로 저장하는 중…', 'pdf2img', it.pageCount);
    telemetry?.metric('use', 'pdf2img.fmt.' + (o.format === 'jpg' ? 'jpeg' : 'png'));
    const written = [];
    let reduced = false;
    try {
      const spec = await this.buildSpec({ raster: { dpi: o.dpi, format: o.format, quality: 90 } });
      const w = Math.max(3, String(it.pageCount).length);
      await writeParts(job, 'raster', spec, written,
        async part => native().unique(await native().join(folder, `${stem}_${String(part.index + 1).padStart(w, '0')}.${ext}`)),
        part => { reduced ||= part.meta.reduced; });
      rememberSaveDir(this.app, folder);
      doneToast(null, `이미지 ${written.length}개를 저장했습니다` + (reduced ? ' · ' + RASTER_REDUCED : ''), written[0], { app: this.app });
      if (reduced) telemetry?.metric('use', 'pdf2img.dpi_down');
      telemetry?.metric('use', 'pdf2img.files.' + bucketCount(written.length));
      job.record('done');
    } catch (e) {
      if (written.length > 0) telemetry?.metric('use', 'pdf2img.files.' + bucketCount(written.length));
      job.record(e.code === 'CANCELED' ? 'cancel' : 'fail');
      reportPartial('작업을 마치지 못했습니다', e, written);
    } finally {
      job.done();
    }
  }
}
