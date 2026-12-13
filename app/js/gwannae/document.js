import { runJob } from '../engine/client.js';
import { alertBox, dirName, h, openDialog, toast, toastError } from '../ui.js';
import { personKey } from './model.js';
import { GwannaeSession, parseTripFiles } from './session.js';
import { GwannaeOverlay } from './document-overlay.js';
import { pdfPaths, readReports } from './input.js';
import { unpackPdfState } from './pdf-state.js';
import { exportGwannae } from './export.js';
import { telemetry } from '../telemetry.js';

let statementFonts;
export function fontBytes() {
  const ocr = window.native.ocr;
  statementFonts ||= Promise.all([ocr.font(), ocr.font(true).catch(() => null)]).then(([font, boldFont]) => ({ font, boldFont })).catch(error => {
    statementFonts = null;
    throw error;
  });
  return statementFonts;
}

const evidenceKey = (file, index) => file.fileIndex + ':' + index;
const evidencePages = (session, sheet) => session.orderedSources(sheet).flatMap(file =>
  Array.from({ length: file.pageCount }, (_, index) => ({ file, index, key: evidenceKey(file, index) })));

function buildEvidencePlan(entries, excluded, attachLayout) {
  const slots = entries.map(({ file, index, key }) => ({
    key,
    fileIndex: file.fileIndex,
    index,
    strikes: file.trips.filter(trip => trip.pageIndex === index && trip.rect && excluded.has(trip.key)).map(trip => trip.rect)
  }));
  const per = attachLayout === 'portrait2' ? 2 : 1;
  const plan = [];
  for (let i = 0; i < slots.length; i += per) plan.push({ slots: slots.slice(i, i + per) });
  return plan;
}

const evidenceSourcesFor = session => session.data.sources.map(f => ({
  fileIndex: f.fileIndex, bytes: f.bytes, password: f.password
}));

const attachEvidenceIds = (evidence, pageIds) => (evidence || []).map((ev, i) => ({
  ...ev, id: ev.id || pageIds[i]
}));

const slotSignature = slots => (slots || []).map(slot => slot.key).join('\0');

const DROPPED_EDIT_LABELS = [
  ['mask', '마스킹'],
  ['stamp', '도장'],
  ['note', '메모'],
  ['ink', '그리기'],
  ['hl', '형광펜'],
  ['ul', '밑줄'],
  ['st', '취소선'],
  ['shape', '도형'],
  ['text', '글 상자'],
  ['textedit', '글자 수정'],
  ['bdel', '기존 주석 삭제'],
  ['rot', '회전'],
  ['crop', '자르기']
];

function summarizeDroppedEdits(pages) {
  const counts = new Map();
  const inc = (type, n = 1) => counts.set(type, (counts.get(type) || 0) + n);
  for (const page of pages) {
    for (const mark of page.marks || []) inc(mark.type);
    if (page.bdel) {
      const deleted = Object.values(page.bdel).filter(Boolean).length;
      if (deleted) inc('bdel', deleted);
    }
    if (page.rot) inc('rot');
    if (page.crop) inc('crop');
  }
  return DROPPED_EDIT_LABELS.flatMap(([type, label]) => {
    const count = counts.get(type) || 0;
    return count ? [`${label} ${count}개`] : [];
  });
}

const pickState = (session, layout) => ({ settings: session.settings, record: session.toJSON(), layout });

// Merge only changed fields so another open trip document can remember its own edits.
function changedEntries(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]);
}

function syncRemembered(app, before, after) {
  const current = app.settings.gwannae || {};
  const patch = {};
  for (const group of ['people', 'checkersByTeam']) {
    const old = before[group] || {}, next = after[group] || {};
    const changed = changedEntries(old, next);
    if (!changed.length) continue;
    const merged = { ...current[group] };
    for (const key of changed) {
      const values = next[key] || {};
      const fields = changedEntries(old[key] || {}, values);
      if (!fields.length) continue;
      const row = { ...merged[key] };
      for (const field of fields) {
        if (Object.hasOwn(values, field)) row[field] = values[field];
        else delete row[field];
      }
      if (Object.keys(row).length) Object.defineProperty(merged, key, { value: row, writable: true, enumerable: true, configurable: true });
      else delete merged[key];
    }
    patch[group] = merged;
  }
  if (before.teamName !== after.teamName) patch.teamName = after.teamName;
  if (before.orientation !== after.orientation) patch.orientation = after.orientation;
  if (before.attachLayout !== after.attachLayout) patch.attachLayout = after.attachLayout;
  const oldTeams = before.teamsByOrg || {}, nextTeams = after.teamsByOrg || {};
  const changedOrgs = changedEntries(oldTeams, nextTeams);
  if (changedOrgs.length) {
    const mergedTeams = { ...current.teamsByOrg };
    for (const org of changedOrgs) {
      if (Object.hasOwn(nextTeams, org)) mergedTeams[org] = nextTeams[org];
      else delete mergedTeams[org];
    }
    patch.teamsByOrg = mergedTeams;
  }
  if (Object.keys(patch).length) app.saveSetting('gwannae', { ...current, ...patch });
}

export async function openGwannaeDocument(app, session) {
  try {
    const sheet = session.buildSheet();
    const entries = evidencePages(session, sheet);
    const plan = buildEvidencePlan(entries, session.excluded, session.attachLayout);
    const result = await runJob('statement', {
      sheet, ...await fontBytes(),
      attachLayout: session.attachLayout,
      evidenceSources: evidenceSourcesFor(session),
      evidencePlan: plan
    }).promise;
    const title = session.month + '월 여비 지급 명세서';
    const tab = await app.openBytes(result.bytes, title + '.pdf', dirName(session.data.sources[0].path), { title, gwannae: true });
    if (!tab) return null;
    result.layout.evidence = attachEvidenceIds(result.layout.evidence, tab.model.pages.slice(1).map(p => p.id));
    tab.gwannae = new GwannaeDocument(tab, session, result.layout);
    showDocument(tab);
    return tab;
  } catch (error) {
    if (error.code !== 'ENGINE_TIMEOUT') await alertBox('관내출장 서류를 만들지 못했습니다', error.message);
    return null;
  }
}

function showDocument(tab, tour = true) {
  tab.panel.enableGwannae();
  tab.viewer.redrawAll();
  tab.app.updateGwannaeBar();
  if (tour) tab.gwannae.overlay.startTour();
}

const marksFor = marks => Array.isArray(marks) ? marks.filter(mark =>
  mark && typeof mark === 'object' && ['stamp', 'ink', 'text', 'textedit', 'note', 'hl', 'ul', 'st', 'shape', 'mask'].includes(mark.type)
) : [];

export async function restoreGwannaeDocument(tab) {
  const exported = await tab.engine.call('gwannaeExport', { src: tab.mainSrc });
  if (!exported || tab.engine.dead) {
    if (exported) telemetry?.metric('use', 'gwannae.restore.cancel');
    return false;
  }
  const { state, files } = exported;
  const { data, settings, record } = unpackPdfState(state, files);
  const session = new GwannaeSession(data, { settings, record });
  const sheet = session.buildSheet();
  const rendered = await runJob('statement', { sheet, ...await fontBytes() }).promise;
  if (tab.engine.dead) return false;
  const source = await tab.addSourceBytes(rendered.bytes, { path: tab.path, name: tab.name, kind: 'pdf' });
  const original = tab.model.pages[state.sheetIndex];
  const page = { ...original, src: source.id, idx: 0, w: source.sizes[0], h: source.sizes[1],
    marks: marksFor(state.sheet?.marks), rot: [0, 90, 180, 270].includes(state.sheet?.rot) ? state.sheet.rot : 0,
    crop: Array.isArray(state.sheet?.crop) && state.sheet.crop.length === 4 && state.sheet.crop.every(Number.isFinite) ? state.sheet.crop : null };
  const byOutIdx = new Map();
  session.data.sources.forEach((file, i) => {
    const fileState = state.files[i];
    if (!fileState) return;
    if (Array.isArray(fileState.slots) && fileState.slots.length === fileState.pages.length) {
      fileState.slots.forEach((s, pageIndex) => {
        if (!byOutIdx.has(s.page)) byOutIdx.set(s.page, []);
        byOutIdx.get(s.page).push({
          slotOrder: s.slot,
          key: evidenceKey(file, pageIndex), fileIndex: file.fileIndex, index: pageIndex,
          dx: s.dx, dy: s.dy, scale: s.scale, srcW: s.w, srcH: s.h, m: s.m
        });
      });
    } else {
      fileState.pages.forEach((outIdx, pageIndex) => {
        if (!byOutIdx.has(outIdx)) byOutIdx.set(outIdx, []);
        byOutIdx.get(outIdx).push({
          slotOrder: 0, key: evidenceKey(file, pageIndex), fileIndex: file.fileIndex, index: pageIndex,
          dx: 0, dy: 0, scale: 1
        });
      });
    }
  });
  rendered.layout.evidence = [...byOutIdx.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([outIdx, slots]) => ({
      id: tab.model.pages[outIdx].id,
      slots: slots.sort((a, b) => a.slotOrder - b.slotOrder).map(({ slotOrder, ...rest }) => rest)
    }));
  tab.model = { ...tab.model, pages: tab.model.pages.map(p => p === original ? page : p) };
  tab.name = session.month + '월 여비 지급 명세서';
  Object.assign(tab.view, { mode: 'page', two: false, cont: true });
  tab.gwannae = new GwannaeDocument(tab, session, rendered.layout, {
    sheetId: page.id, missingEvidence: state.kind === 'sheet' || !rendered.layout.evidence.length
  });
  tab.emit('model');
  showDocument(tab, false);
  tab.app.updateTab(tab);
  telemetry?.metric('use', 'gwannae.restore.done');
  return true;
}

class GwannaeDocument {
  constructor(tab, session, layout, { sheetId = tab.model.pages[0].id, missingEvidence = false } = {}) {
    this.tab = tab;
    this.data = session.data;
    this.newTripKeys = session.newTripKeys;
    this.sheetId = sheetId;
    this.missingEvidence = missingEvidence;
    this.tripsByPerson = new Map();
    for (const trip of this.data.trips) {
      const key = personKey(trip);
      if (!this.tripsByPerson.has(key)) this.tripsByPerson.set(key, []);
      this.tripsByPerson.get(key).push(trip);
    }
    this.saveQueue = Promise.resolve();
    this.observed = pickState(session, layout);
    tab.model = { ...tab.model, gwannae: this.observed };
    tab.saved = tab.model;
    this.lastExportedModel = tab.model;
    this.lastExportedAt = session.lastExportedAt;
    this.overlay = new GwannaeOverlay(this);
    this.offModel = tab.on('model', () => this.onModel());
    this.enqueueSave(this.observed.record);
  }

  get layoutMap() {
    if (this._mapState === this.state) return this._map;
    this._mapState = this.state;
    const ids = new Map(), slotByKey = new Map(), evidenceIds = new Set(), tripsByPage = new Map();
    const bySlotKey = new Map();
    for (const file of this.data.sources) {
      for (const trip of file.trips) {
        const k = evidenceKey(file, trip.pageIndex);
        if (!bySlotKey.has(k)) bySlotKey.set(k, []);
        bySlotKey.get(k).push(trip);
      }
    }
    for (const ev of this.state?.layout?.evidence || []) {
      if (!ev?.id) continue;
      evidenceIds.add(ev.id);
      const list = [];
      (ev.slots || []).forEach((slot, slotIndex) => {
        ids.set(slot.key, ev.id);
        slotByKey.set(slot.key, { ...slot, pageId: ev.id, slotIndex });
        const dx = slot.dx || 0, dy = slot.dy || 0, s = slot.scale || 1;
        for (const trip of bySlotKey.get(slot.key) || []) {
          const rect = trip.rect ? {
            x0: dx + trip.rect.x0 * s, y0: dy + trip.rect.y0 * s,
            x1: dx + trip.rect.x1 * s, y1: dy + trip.rect.y1 * s
          } : null;
          list.push({ ...trip, rect });
        }
      });
      tripsByPage.set(ev.id, list);
    }
    this._map = { ids, slotByKey, evidenceIds, tripsByPage };
    return this._map;
  }

  get ids() { return this.layoutMap.ids; }
  get slotByKey() { return this.layoutMap.slotByKey; }
  get evidenceIds() { return this.layoutMap.evidenceIds; }
  get tripsByPage() { return this.layoutMap.tripsByPage; }

  get state() { return this.tab.model.gwannae; }

  sessionFor(state) {
    const session = new GwannaeSession(this.data, { settings: state.settings, record: state.record });
    session.newTripKeys = this.newTripKeys;
    return session;
  }

  get session() {
    if (this._sessionState !== this.state) {
      this._sessionState = this.state;
      this._session = this.state ? this.sessionFor(this.state) : null;
    }
    return this._session;
  }

  get sheet() {
    if (this._sheetState !== this.state) {
      this._sheetState = this.state;
      this._sheet = this.session?.buildSheet();
    }
    return this._sheet;
  }

  enqueueSave(record) {
    const store = window.native.gwannaeDocs;
    if (!store) return;
    const current = { ...record, lastExportedAt: this.lastExportedAt };
    this.saveQueue = this.saveQueue.then(() => store.write(current)).then(() => {
      this.saveFailed = false;
    }, () => {
      if (this.tab.active && !this.saveFailed) toastError('관내출장 상태를 저장하지 못했습니다');
      this.saveFailed = true;
    });
  }

  export(kind) { return exportGwannae(this, kind); }

  recordExport(model, at) {
    this.lastExportedModel = model;
    this.lastExportedAt = at;
    if (this.newTripKeys.size) {
      this.newTripKeys.clear();
      this._sessionState = null;
      this._sheetState = null;
      this.tab.emit('model');
      this.tab.viewer.redrawAll();
    }
    this.enqueueSave(this.state.record);
  }

  async requestClose() {
    this.enqueueSave(this.state.record);
    const changed = this.tab.model !== this.lastExportedModel;
    if (changed) {
      this.tab.app.activate(this.tab);
      const choice = await openDialog({ title: '내보내지 않았습니다. 닫을까요?', ariaLabel: '내보내지 않았습니다. 닫을까요?', width: 400,
        buttons: [{ label: '닫기', value: true, kind: 'primary' }, { label: '취소', value: false }] }).result;
      if (choice !== true) return false;
    }
    await this.saveQueue;
    return true;
  }

  async loadEvidence() {
    if (!this.missingEvidence || this.loadingEvidence || this.busy) return;
    this.loadingEvidence = true;
    const tab = this.tab;
    try {
      const paths = await pdfPaths(dirName(tab.path));
      if (!paths.length || this.closed) return;
      const { files, errors } = await readReports(paths);
      if (errors.length) await alertBox('출장내역서를 읽지 못했습니다', errors.join('\n\n'));
      if (!files.length || this.closed) return;
      const data = parseTripFiles(files);
      const session = new GwannaeSession(data, { settings: this.state.settings,
        record: { ...this.state.record, lastExportedAt: this.lastExportedAt } });
      const initial = this.state;
      const entries = evidencePages(session, session.buildSheet());
      const plan = buildEvidencePlan(entries, session.excluded, session.attachLayout);
      const result = await runJob('statement', {
        sheet: session.buildSheet(), ...await fontBytes(),
        attachLayout: session.attachLayout,
        evidenceSources: evidenceSourcesFor(session),
        evidencePlan: plan
      }).promise;
      if (this.closed || this.state !== initial) return;
      const source = await tab.addSourceBytes(result.bytes, { path: tab.path, name: tab.name, kind: 'pdf' });
      if (this.closed || this.state !== initial) return;
      const pages = tab.makePages(source), oldSheet = tab.pageById(this.sheetId);
      pages[0] = { ...oldSheet, src: source.id, idx: 0, w: pages[0].w, h: pages[0].h };
      result.layout.evidence = attachEvidenceIds(result.layout.evidence, pages.slice(1).map(p => p.id));
      this.dispose();
      tab.undoStack = [];
      tab.redoStack = [];
      tab.model = { ...tab.model, pages };
      tab.gwannae = new GwannaeDocument(tab, session, result.layout, { sheetId: oldSheet.id });
      tab.gwannae.lastExportedModel = null;
      tab.cur = 0;
      tab.emit('model');
      showDocument(tab, false);
      tab.panel.show('gwannae');
    } catch (error) {
      if (!this.closed && error.code !== 'ENGINE_TIMEOUT') await alertBox('출장내역서를 불러오지 못했습니다', error.message);
    } finally { this.loadingEvidence = false; }
  }

  onModel() {
    const state = this.state;
    if (!state || this.observed === state) return;
    const before = this.observed;
    this.observed = state;
    syncRemembered(this.tab.app, before.settings, state.settings);
    const sheet = this.tab.pageById(this.sheetId);
    if (sheet?.marks.some(mark => mark.type === 'stamp') && JSON.stringify(before.layout.rows) !== JSON.stringify(state.layout.rows)) {
      toast('도장 위치를 확인하세요', { kind: 'plain' });
    }
    this.enqueueSave(state.record);
  }

  async change(label, mutate) {
    if (!this.state || this.closed || this.busy || this.loadingEvidence) return false;
    const before = this.state;
    const session = this.sessionFor(before);
    if (mutate(session) === false) return false;
    this.tab.viewer.an.commitEdit();
    const sheet = session.buildSheet();
    const entries = evidencePages(session, sheet);
    const nextPlan = this.missingEvidence ? [] : buildEvidencePlan(entries, session.excluded, session.attachLayout);
    const beforeEv = before.layout?.evidence || [];
    const beforeLayout = before.record.attachLayout || 'landscape';
    const afterLayout = session.attachLayout || 'landscape';
    const existing = new Map(this.tab.model.pages.map(p => [p.id, p]));
    const canKeepLayout = !this.missingEvidence && beforeLayout === afterLayout;
    const oldBySig = new Map();
    if (canKeepLayout) {
      for (const ev of beforeEv) {
        if (ev.slots?.length) oldBySig.set(slotSignature(ev.slots), ev);
      }
    }
    const entryByKey = new Map(entries.map(e => [e.key, e]));
    const prior = new Set(before.record.excluded);
    const matchedOldIds = new Set();
    const planMatches = nextPlan.map(item => oldBySig.get(slotSignature(item.slots)));
    const runJobs = [];
    nextPlan.forEach((item, planIndex) => {
      const oldEv = planMatches[planIndex];
      if (!oldEv) {
        runJobs.push({ planIndex, item });
        return;
      }
      matchedOldIds.add(oldEv.id);
      if (!existing.has(oldEv.id)) return;
      const dirty = item.slots.some(s => {
        const e = entryByKey.get(s.key);
        return e && e.file.trips.some(t => t.pageIndex === e.index && prior.has(t.key) !== session.excluded.has(t.key));
      });
      if (dirty) runJobs.push({ planIndex, item });
    });
    const droppedPages = this.missingEvidence ? [] : beforeEv
      .filter(ev => !matchedOldIds.has(ev.id))
      .map(ev => existing.get(ev.id))
      .filter(Boolean);
    const droppedSummary = summarizeDroppedEdits(droppedPages);
    this.busy = true;
    try {
      if (droppedSummary.length) {
        const ok = await openDialog({
          title: '붙임 페이지의 편집이 사라집니다',
          width: 440,
          content: h('p', { class: 'dlg-text' }, `${droppedSummary.join(', ')}가 사라집니다. 되돌리기(Ctrl+Z)로 되살릴 수 있습니다.`),
          buttons: [
            { label: '계속', value: true, kind: 'danger' },
            { label: '취소', value: false }
          ]
        }).result;
        if (ok !== true || this.closed || this.state !== before) return false;
      }
      const runPlan = runJobs.map(entry => entry.item);
      const fonts = await fontBytes();
      if (this.closed || this.state !== before) return false;
      this.job = runJob('statement', {
        sheet, ...fonts,
        attachLayout: afterLayout,
        evidenceSources: runPlan.length ? evidenceSourcesFor(session) : [],
        evidencePlan: runPlan
      });
      const result = await this.job.promise;
      if (this.closed || this.state !== before) return false;
      const source = await this.tab.addSourceBytes(result.bytes, { path: this.tab.path, name: this.tab.name, kind: 'pdf' });
      if (this.closed || this.state !== before) return false;
      const oldEvIds = this.evidenceIds;
      const runByPlanIdx = new Map(runJobs.map((entry, j) => [entry.planIndex, j + 1]));
      this.tab.groupUndo(() => this.tab.commit(model => {
        const livePages = new Map(model.pages.map(p => [p.id, p]));
        const nextEvidence = [];
        const replaceMap = new Map([[this.sheetId, 0]]);
        const firstAttachments = [], insertAfter = new Map();
        let pending = firstAttachments;
        let created;
        nextPlan.forEach((_, i) => {
          const oldEv = planMatches[i];
          const srcIdx = runByPlanIdx.get(i);
          if (oldEv) {
            nextEvidence.push(srcIdx ? { ...oldEv, slots: result.layout.evidence[srcIdx - 1].slots } : oldEv);
            if (livePages.has(oldEv.id)) {
              if (srcIdx) replaceMap.set(oldEv.id, srcIdx);
              pending = [];
              insertAfter.set(oldEv.id, pending);
            }
          } else {
            created ||= this.tab.makePages(source);
            const page = created[srcIdx];
            pending.push(page);
            nextEvidence.push({ ...result.layout.evidence[srcIdx - 1], id: page.id });
          }
        });
        const firstEv = model.pages.findIndex(p => oldEvIds.has(p.id));
        const pages = [];
        model.pages.forEach((page, i) => {
          if (i === firstEv) pages.push(...firstAttachments);
          if (oldEvIds.has(page.id) && !matchedOldIds.has(page.id)) return;
          const idx = replaceMap.get(page.id);
          pages.push(idx === undefined ? page : {
            ...page, src: source.id, idx, w: source.sizes[idx * 2], h: source.sizes[idx * 2 + 1]
          });
          const additions = insertAfter.get(page.id);
          if (additions) pages.push(...additions);
        });
        if (firstEv < 0) pages.push(...firstAttachments);
        return { ...model, pages, gwannae: pickState(session, { ...result.layout, evidence: nextEvidence }) };
      }), false, label);
      if (this.tab.cur >= this.tab.model.pages.length) this.tab.setCur(this.tab.model.pages.length - 1);
      return true;
    } catch (error) {
      if (!this.closed && error.code !== 'ENGINE_TIMEOUT') toastError('관내출장 서류를 갱신하지 못했습니다');
      return false;
    } finally {
      this.job = null;
      this.busy = false;
    }
  }

  async toggleTrip(key, trip) {
    const beforeTotal = this.sheet.totalAmount;
    const changed = await this.change('출장 제외 변경', session => session.setExcluded(key, !session.excluded.has(key)));
    if (!changed || !trip || this.closed) return changed;
    const delta = this.sheet.totalAmount - beforeTotal;
    const excluded = this.session.excluded.has(key);
    const date = (trip.start.getMonth() + 1) + '/' + trip.start.getDate();
    const sign = delta < 0 ? '−' : delta > 0 ? '+' : '';
    const amount = sign + Math.abs(delta).toLocaleString('ko-KR') + '원';
    const mark = this.tab.model;
    toast(`${trip.name} ${date} ${excluded ? '제외' : '다시 넣음'} · ${amount}`, {
      kind: 'plain', timeout: 3000,
      actions: [{ label: '실행 취소', onClick: () => { if (this.tab.model === mark) this.tab.undo(); } }]
    });
    return true;
  }

  movePerson(key, target) {
    return this.change('명세서 줄 순서 변경', session => session.movePerson(key, target));
  }

  dispose() {
    this.closed = true;
    this.job?.cancel();
    this.offModel();
    this.overlay.dispose();
  }
}
