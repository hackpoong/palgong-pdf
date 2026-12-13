import { runJob } from '../engine/client.js';
import { alertBox, dirName, openDialog } from '../ui.js';
import { fontBytes } from '../gwannae/document.js';
import { GwannaeOverlay } from '../gwannae/document-overlay.js';
import { editTravelInput, editTravelOrganization } from './input.js';
import { exportTravel } from './export.js';
import { TITLE } from './layout.js';
import { buildSheet, rememberTrip } from './model.js';
import { telemetry } from '../telemetry.js';

const annotations = new Set(['stamp', 'ink', 'text', 'textedit', 'note', 'hl', 'ul', 'st', 'shape', 'mask']);
const isSheet = key => key?.startsWith('sheet:');
const isAttachment = key => key?.startsWith('source:');
const layoutByKey = pages => Object.fromEntries(pages.filter(page => isSheet(page.key)).map(page => [page.key, page]));
const pageKeys = (pages, layouts) => Object.fromEntries(pages.map((page, i) => [page.id, layouts[i].key]));

async function render(trip, source) {
  return runJob('travel', { sheet: buildSheet(trip), source, ...await fontBytes() }).promise;
}

function attach(tab, state) {
  tab.name = TITLE;
  Object.assign(tab.view, { mode: 'page', two: false, cont: true });
  tab.model = { ...tab.model, gwanoe: state };
  tab.saved = tab.model;
  tab.gwanoe = new TravelDocument(tab);
  tab.gwanoeHint = false;
  tab.panel.setGwanoeHint(false);
  tab.panel.show('gwanoe');
  tab.emit('model');
  tab.app.updateTab(tab);
}

export async function openTravelDocument(app, { trip, source }) {
  try {
    const result = await render(trip, source);
    const tab = await app.openBytes(result.bytes, TITLE + '.pdf', dirName(source.path), { title: TITLE, gwannae: true });
    if (!tab) return null;
    attach(tab, { trip, layout: layoutByKey(result.pages), byId: pageKeys(tab.model.pages, result.pages),
      known: result.pages.map(page => page.key) });
    rememberTrip(app, trip);
    return tab;
  } catch (error) {
    if (error.code !== 'ENGINE_TIMEOUT') await alertBox('관외출장 서류를 만들지 못했습니다', error.message);
    return null;
  }
}

function readState(state) {
  const trip = state.trip;
  if (!trip || !['place', 'purpose', 'team', 'start', 'end', 'region'].every(key => typeof trip[key] === 'string') ||
      !['seoul', 'metropolitan', 'other'].includes(trip.region) || !trip.checker ||
      !Array.isArray(trip.people) || !trip.people.length || !Array.isArray(trip.cards) ||
      !trip.people.every(person => person && typeof person.key === 'string' &&
        ['name', 'title', 'start', 'end', 'account'].every(key => typeof person[key] === 'string') &&
        person.choices && person.notes && person.touched) ||
      !trip.cards.every(card => card && typeof card.id === 'string' && typeof card.label === 'string' &&
        /^data:image\/jpeg;base64,/.test(card.image) && Number.isFinite(card.width) && card.width > 0 &&
        Number.isFinite(card.height) && card.height > 0 && card.confidence)) {
    throw new Error('관외출장 상태를 읽을 수 없습니다.');
  }
  return trip;
}

export async function restoreTravelDocument(tab) {
  const state = await tab.engine.call('gwanoeExport', { src: tab.mainSrc });
  if (!state || tab.disposed || tab.engine.dead) {
    if (state) telemetry?.metric('use', 'gwanoe.restore.cancel');
    return false;
  }
  const trip = readState(state);
  const result = await render(trip);
  if (tab.disposed || tab.engine.dead) return false;
  const rendered = await tab.addSourceBytes(result.bytes, { path: tab.path, name: tab.name, kind: 'pdf' });
  const indexByKey = new Map(result.pages.map((page, i) => [page.key, i]));
  const byId = {};
  const pages = tab.model.pages.map((page, i) => {
    const saved = state.pages[i];
    if (!saved) return page;
    if (isAttachment(saved.key)) { byId[page.id] = saved.key; return page; }
    const idx = indexByKey.get(saved.key);
    if (idx === undefined) return page;
    byId[page.id] = saved.key;
    return { ...page, src: rendered.id, idx, w: rendered.sizes[idx * 2], h: rendered.sizes[idx * 2 + 1],
      marks: Array.isArray(saved.marks) ? saved.marks.filter(mark => annotations.has(mark?.type)) : [],
      rot: [0, 90, 180, 270].includes(saved.rot) ? saved.rot : 0,
      crop: Array.isArray(saved.crop) && saved.crop.length === 4 && saved.crop.every(Number.isFinite) ? saved.crop : null };
  });
  tab.model = { ...tab.model, pages };
  const known = [...result.pages.map(page => page.key), ...Object.values(byId).filter(isAttachment)];
  attach(tab, { trip, byId, known, layout: layoutByKey(result.pages) });
  telemetry?.metric('use', 'gwanoe.restore.done');
  return true;
}

class TravelDocument {
  constructor(tab) {
    this.tab = tab;
    this.overlay = new GwannaeOverlay(this);
    this.overlay.detail = () => [];
    this.tripsByPage = new Map();
    this.session = { excluded: new Set() };
    this.lastExportedModel = tab.model;
    this.observedTrip = this.state.trip;
    this.offModel = tab.on('model', () => {
      const trip = this.state.trip;
      if (trip === this.observedTrip) return;
      rememberTrip(tab.app, trip, this.observedTrip);
      this.observedTrip = trip;
      tab.viewer.redrawAll();
    });
  }

  get state() { return this.tab.model.gwanoe; }
  get sheet() {
    if (this.cachedTrip !== this.state.trip) {
      this.cachedTrip = this.state.trip;
      this.cachedSheet = buildSheet(this.cachedTrip);
    }
    return this.cachedSheet;
  }
  get sheetId() { return this.tab.model.pages.find(page => this.isStatementPage(page.id))?.id; }
  isStatementPage(id) { return isSheet(this.state.byId[id]); }
  layoutForPage(id) { return this.state.layout[this.state.byId[id]]; }
  export(kind) { return exportTravel(this, kind); }

  pack(model) {
    return { version: 1, trip: model.gwanoe.trip, pages: model.pages.map(page => {
      const key = model.gwanoe.byId[page.id];
      if (!key) return null;
      return isAttachment(key) ? { key } : { key, marks: page.marks, rot: page.rot, crop: page.crop };
    }) };
  }

  async editPerson(key) {
    if (this.busy || this.exporting || this.editing) return;
    this.editing = true;
    try {
      const trip = await editTravelInput(this.tab.app, [structuredClone(this.state.trip)], { focusKey: key });
      if (trip) await this.change('출장자 정보 수정', trip);
    } finally { this.editing = false; }
  }

  async editOrganization(key) {
    if (this.busy || this.exporting || this.editing) return;
    this.editing = true;
    try {
      const trip = await editTravelOrganization(this.tab.app, this.state.trip, key);
      if (trip) await this.change('소속·확인자 수정', trip);
    } finally { this.editing = false; }
  }

  async change(label, trip) {
    const { tab, state } = this;
    if (JSON.stringify(state.trip) === JSON.stringify(trip)) return;
    this.busy = true;
    tab.emit('gwanoe');
    try {
      const result = await render(trip);
      if (this.closed || state !== this.state) return;
      const source = await tab.addSourceBytes(result.bytes, { path: tab.path, name: tab.name, kind: 'pdf' });
      const fresh = tab.makePages(source);
      const byKey = new Map(result.pages.map((page, i) => [page.key, fresh[i]]));
      const keys = result.pages.map(page => page.key);
      const sourceKeys = state.known.filter(isAttachment);
      const firstReceipt = keys.findIndex(key => !isSheet(key));
      keys.splice(firstReceipt < 0 ? keys.length : firstReceipt, 0, ...sourceKeys);
      if (this.closed || state !== this.state) return;
      tab.commit(model => {
        const byId = {};
        const pages = model.pages.flatMap(page => {
          const key = state.byId[page.id];
          const next = byKey.get(key);
          if (key && !next && !isAttachment(key)) return [];
          if (key) byId[page.id] = key;
          return [next ? { ...page, src: next.src, idx: next.idx, w: next.w, h: next.h } : page];
        });
        const previousKeys = new Set(state.known);
        for (const [i, key] of keys.entries()) {
          if (previousKeys.has(key)) continue;
          const next = byKey.get(key);
          const later = keys.slice(i + 1);
          const insertAt = pages.findIndex(page => later.includes(byId[page.id]));
          pages.splice(insertAt < 0 ? pages.length : insertAt, 0, next);
          byId[next.id] = key;
        }
        if (!pages.length) return model;
        return { ...model, pages, gwanoe: { trip, byId, known: keys, layout: layoutByKey(result.pages) } };
      }, false, label);
    } catch (error) {
      if (!this.closed && error.code !== 'ENGINE_TIMEOUT') await alertBox('관외출장 서류를 고치지 못했습니다', error.message);
    } finally {
      this.busy = false;
      tab.emit('gwanoe');
    }
  }

  async requestClose() {
    if (this.busy || this.exporting || this.editing) return false;
    if (this.lastExportedModel === this.tab.model) return true;
    this.tab.app.activate(this.tab);
    return !!await openDialog({ title: '내보내지 않았습니다. 닫을까요?', width: 400,
      buttons: [{ label: '닫기', value: true, kind: 'primary' }, { label: '취소', value: false }] }).result;
  }

  dispose() {
    this.closed = true;
    this.exportJob?.cancel();
    this.offModel();
    this.overlay.dispose();
  }
}
