import { rectToDisp } from '../engine/shared.js';
import { personKey } from './model.js';

export const GWANNAE_ATTACHMENT = 'palgongpdf-gwannae.json';

function packTrip(trip) {
  const { start, key, name, empId, title, minutes, car, kind, status } = trip;
  return {
    key, name, empId, title, minutes, car, kind, status,
    date: [start.getFullYear(), start.getMonth(), start.getDate(), start.getHours(), start.getMinutes(), start.getSeconds(), start.getMilliseconds()]
  };
}

function unpackTrip({ date, ...trip }) {
  if (!Array.isArray(date) || date.length !== 7 || !date.every(Number.isInteger) ||
      !['key', 'name', 'empId', 'title', 'kind', 'status'].every(key => typeof trip[key] === 'string') ||
      !Number.isFinite(trip.minutes) || typeof trip.car !== 'boolean') throw new Error('출장 상태를 읽을 수 없습니다.');
  const start = new Date(...date);
  if (Number.isNaN(start.getTime())) throw new Error('출장 날짜를 읽을 수 없습니다.');
  return { ...trip, start };
}

export function packPdfState(doc, kind, pages, exportedAt) {
  const { session } = doc;
  const pageIndex = new Map(pages.map((page, index) => [page.id, index]));
  const sheetIndex = pageIndex.get(doc.sheetId);
  const page = pages[sheetIndex];
  const { dailyCap, generalCap, regularCap, regularThreshold } = session.settings;
  const people = Object.fromEntries([...session.prefs]);
  const attachLayout = session.attachLayout || 'landscape';
  const portraitMode = attachLayout === 'portrait1' || attachLayout === 'portrait2';
  const files = kind === 'full' ? session.data.sources.flatMap(file => {
    const indices = [], slots = [], mapped = new Map();
    for (let i = 0; i < file.pageCount; i++) {
      const slotInfo = doc.slotByKey.get(file.fileIndex + ':' + i);
      const index = slotInfo ? pageIndex.get(slotInfo.pageId) : undefined;
      if (index === undefined) continue;
      mapped.set(i, indices.length);
      indices.push(index);
      if (portraitMode) {
        slots.push({
          page: index, slot: slotInfo.slotIndex,
          w: slotInfo.srcW, h: slotInfo.srcH,
          dx: slotInfo.dx, dy: slotInfo.dy, scale: slotInfo.scale,
          m: slotInfo.m
        });
      }
    }
    if (!indices.length) return [];
    const rows = file.trips.filter(t => mapped.has(t.pageIndex)).map(t => ({
      trip: packTrip(t), page: mapped.get(t.pageIndex),
      box: t.rect ? (portraitMode ? [t.rect.x0, t.rect.y0, t.rect.x1, t.rect.y1]
        : rectToDisp(pages[indices[mapped.get(t.pageIndex)]], [t.rect.x0, t.rect.y0, t.rect.x1, t.rect.y1])) : null
    }));
    return [{ name: file.name || file.path.split(/[\\/]/).at(-1), pages: indices, ...(portraitMode ? { slots } : {}), rows }];
  }) : [];
  return {
    version: 1, kind, sheetIndex, sheet: { marks: page.marks, rot: page.rot, crop: page.crop },
    attachLayout, organization: session.data.organization, trips: session.data.trips.map(packTrip), files,
    settings: { dailyCap, generalCap, regularCap, regularThreshold, people },
    record: { ...session.toJSON(), lastExportedAt: exportedAt }
  };
}

export function unpackPdfState(state, files) {
  if (!Array.isArray(state.trips) || !state.trips.length || !Array.isArray(state.record?.tripKeys) ||
      typeof state.record.teamName !== 'string' || !state.settings || typeof state.settings !== 'object') {
    throw new Error('관내출장 상태를 읽을 수 없습니다.');
  }
  const trips = state.trips.map(unpackTrip);
  const known = new Set(trips.map(trip => trip.key));
  if (known.size !== trips.length || state.record.tripKeys.length !== known.size ||
      !state.record.tripKeys.every(key => known.has(key))) throw new Error('출장 건 키가 올바르지 않습니다.');
  const byKey = new Map();
  const sources = state.files.map(({ name, rows, pages }, fileIndex) => {
    const visibleTrips = rows.map(({ trip, page, box }) => {
      if (!known.has(trip?.key) || !Number.isInteger(page) || page < 0 || page >= pages.length ||
          (box && (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)))) throw new Error('붙임 행을 읽을 수 없습니다.');
      const [x0, y0, x1, y1] = box || [];
      const row = { ...unpackTrip(trip), fileIndex, pageIndex: page, rect: box && { x0, y0, x1, y1 } };
      if (!byKey.has(row.key)) byKey.set(row.key, []);
      byKey.get(row.key).push(row);
      return row;
    });
    return { name, path: name, bytes: files[fileIndex].bytes, fileIndex, pageCount: pages.length, trips: visibleTrips };
  });
  const isApproved = trip => trip.status.replace(/\s+/g, '') === '결재완료';
  const visible = new Map(), duplicates = [], approvalConflicts = [];
  for (const rows of byKey.values()) {
    const approved = rows.find(isApproved);
    const chosen = approved || rows[0];
    visible.set(chosen.key, chosen);
    for (const row of rows) if (row !== chosen) duplicates.push(row);
    if (approved && rows.some(row => !isApproved(row))) approvalConflicts.push(chosen);
  }
  const people = Object.fromEntries([...new Set(trips.map(personKey))].filter(key => Object.hasOwn(state.settings.people || {}, key))
    .map(key => {
      const pref = state.settings.people[key];
      const values = ['bankCode', 'bankShort', 'bankFull', 'account', 'grade', 'sosokText']
        .filter(field => typeof pref?.[field] === 'string').map(field => [field, pref[field]]);
      return [key, { ...Object.fromEntries(values), regular: pref?.regular === true }];
    }));
  const settings = { people };
  for (const key of ['dailyCap', 'generalCap', 'regularCap', 'regularThreshold']) {
    if (Number.isFinite(state.settings[key]) && state.settings[key] >= 0) settings[key] = state.settings[key];
  }
  return {
    data: { organization: typeof state.organization === 'string' ? state.organization : '', sources, duplicates, approvalConflicts,
      trips: trips.map(trip => visible.get(trip.key) || trip) },
    settings, record: state.record
  };
}
