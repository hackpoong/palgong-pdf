import { parseTrips } from './parse.js';
import { DEFAULTS, buildPeople, buildSheet, dateKey, isValid, monthsIn, orderRows, personKey } from './model.js';
import { validateAccount } from './banks.js';

export function tripKey(trip) {
  const { start } = trip;
  return JSON.stringify([personKey(trip), dateKey(start), start.getHours(), start.getMinutes(), start.getSeconds(), start.getMilliseconds()]);
}

const isApproved = trip => trip.status.replace(/\s+/g, '') === '결재완료';

export function parseTripFiles(files) {
  const byKey = new Map();
  const sources = files.map(({ pages, parsed = parseTrips(pages), ...file }, fileIndex) => {
    const trips = parsed.trips.map(trip => {
      const key = tripKey(trip);
      const row = { ...trip, fileIndex, key };
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(row);
      return row;
    });
    return { ...file, fileIndex, pageCount: pages.length, ...parsed, trips };
  });
  const trips = [];
  const duplicates = [];
  const approvalConflicts = [];
  for (const rows of byKey.values()) {
    const approved = rows.find(isApproved);
    const chosen = approved || rows[0];
    trips.push(chosen);
    for (const row of rows) if (row !== chosen) duplicates.push(row);
    if (approved && rows.some(row => !isApproved(row))) approvalConflicts.push(chosen);
  }
  return { sources, trips, duplicates, approvalConflicts, organization: sources.find(file => file.organization)?.organization || '' };
}

function daysOutsideMonth(trips, year, month) {
  const target = year * 100 + month;
  const days = new Map();
  for (const { start } of trips) {
    const key = dateKey(start);
    if (Math.floor(key / 100) === target) continue;
    if (!days.has(key)) days.set(key, { year: start.getFullYear(), month: start.getMonth() + 1, day: start.getDate(), count: 0 });
    days.get(key).count++;
  }
  return [...days].sort(([a], [b]) => a - b).map(([, day]) => day);
}

function statementDates(days, target) {
  const other = [], inMonth = [];
  for (const key of days) {
    const day = key % 100;
    const month = Math.floor(key / 100);
    if (month === target) inMonth.push(day);
    else other.push(`${month % 100}/${day}`);
  }
  return [...other, ...inMonth].join(', ');
}

export function findSavedDocument(tripKeys, records) {
  const keys = new Set(tripKeys);
  let best = null, bestCount = 0;
  for (const record of records) {
    if (!Array.isArray(record?.tripKeys)) continue;
    const saved = new Set(record.tripKeys);
    const count = [...saved].filter(key => keys.has(key)).length;
    if (count && count === keys.size && count === saved.size) return record;
    if (count > bestCount) {
      best = record;
      bestCount = count;
    }
  }
  return best;
}

const PREF_FIELDS = ['bankCode', 'bankShort', 'bankFull', 'account', 'grade', 'sosokText', 'regular'];
const own = (obj, key) => Object.hasOwn(obj ?? {}, key) ? obj[key] : undefined;
const objectEntries = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
const array = value => Array.isArray(value) ? value : [];

const TITLE_SUFFIXES = [
  ['사무소', '사무소장'],
  ['사업소', '사업소장'],
  ['담당관', '담당관'],
  ['센터', '센터장'],
  ['본부', '본부장'],
  ['팀', '팀장'],
  ['과', '과장'],
  ['실', '실장'],
  ['국', '국장'],
  ['단', '단장'],
  ['소', '소장'],
  ['원', '원장'],
];

export function checkerTitleFor(dept) {
  const value = String(dept ?? '').trim();
  if (!value) return '';
  for (const [suffix, titleSuffix] of TITLE_SUFFIXES) {
    if (value.endsWith(suffix)) return value.slice(0, -suffix.length) + titleSuffix;
  }
  return value + '장';
}

export function splitCheckerLine(line) {
  const text = String(line ?? '').trim().replace(/\s*\(인\)\s*$/, '').trim();
  if (!text) return { title: '', name: '' };
  const match = text.match(/^(.*?)\s+(\S+)$/);
  if (!match) return { title: '', name: text };
  return { title: match[1].trim(), name: match[2] };
}

// 설정은 app.settings.gwannae 및 app.saveSetting('gwannae', value)와 같은 형태를 쓴다.
export class GwannaeSession {
  constructor(data, { app, settings = {}, saveSettings, record } = {}) {
    this.data = data;
    this.app = app;
    this.localSettings = settings;
    this.saveSettings = saveSettings;
    this.months = monthsIn(data.trips);
    const target = this.months[0];
    if (!target) throw new Error('출장 기록을 찾지 못했습니다.');
    this.year = target.year;
    this.month = target.month;
    this.otherDates = daysOutsideMonth(data.trips, this.year, this.month);
    this.tripKeys = data.trips.map(t => t.key).sort();
    this.keys = new Set(this.tripKeys);
    this.basePeople = buildPeople(data.trips);

    const targetYm = this.year * 100 + this.month;
    const inTargetMonth = t => t.start.getFullYear() * 100 + t.start.getMonth() + 1 === targetYm;
    const savedKeys = new Set(array(record?.tripKeys));
    const savedExcluded = new Set(array(record?.excluded));
    const isExcluded = t => savedKeys.has(t.key) ? savedExcluded.has(t.key) : (!isValid(t) || !inTargetMonth(t));
    this.excluded = new Set(data.trips.filter(isExcluded).map(t => t.key));
    this.newTripKeys = new Set(record ? this.tripKeys.filter(key => !savedKeys.has(key)) : []);
    this.edits = new Map(objectEntries(record?.edits));
    this.notes = new Map(objectEntries(record?.notes));
    this.manualOrder = [...array(record?.manualOrder)];
    const org = data.organization || '';
    const rememberedDept = this.settings.teamsByOrg ? (own(this.settings.teamsByOrg, org) ?? '') : (this.settings.teamName ?? this.settings.dept ?? '');
    this.teamName = record?.teamName ?? rememberedDept;
    this.checkerEdits = { ...(record?.checker ?? this.rememberedChecker()) };
    const validOrient = v => v === 'portrait' || v === 'landscape';
    const validAttach = v => v === 'landscape' || v === 'portrait1' || v === 'portrait2';
    this.orientation = validOrient(record?.orientation) ? record.orientation
      : (validOrient(this.settings.orientation) ? this.settings.orientation : 'portrait');
    this.attachLayout = validAttach(record?.attachLayout) ? record.attachLayout
      : (validAttach(this.settings.attachLayout) ? this.settings.attachLayout : 'landscape');
    this.lastExportedAt = record?.lastExportedAt ?? null;
  }

  static async open(data, { store = globalThis.native?.gwannaeDocs, ...options } = {}) {
    const records = store ? await store.list() : [];
    const record = findSavedDocument(data.trips.map(t => t.key), records);
    return new GwannaeSession(data, { ...options, record });
  }

  get settings() {
    return this.app?.settings.gwannae ?? this.localSettings;
  }

  updateSettings(patch) {
    const saved = { ...this.settings, ...patch };
    this.localSettings = saved;
    if (this.app) this.app.saveSetting('gwannae', saved);
    else this.saveSettings?.(saved);
  }

  get prefs() {
    return new Map(this.basePeople.map(p => [p.key, own(this.settings.people, p.key) || {}]));
  }

  updatePerson(key, patch) {
    if (!this.basePeople.some(person => person.key === key)) return false;
    const people = this.settings.people;
    const prior = own(people, key);
    const values = Object.fromEntries(PREF_FIELDS.filter(field => Object.hasOwn(patch, field)).map(field => [field, patch[field]]));
    const next = { ...prior, ...values };
    if (Boolean(prior?.sosokText?.trim()) !== Boolean(next.sosokText?.trim())) this.manualOrder = this.manualOrder.filter(k => k !== key);
    this.updateSettings({ people: { ...people, [key]: next } });
    return true;
  }

  get people() {
    return this.orderedPeople(this.manualOrder);
  }

  orderedPeople(manualOrder = []) {
    const prefs = this.prefs;
    return orderRows(this.basePeople.map(p => {
      const pref = prefs.get(p.key);
      return { ...p, grade: pref.grade?.trim() || p.grade, sosok: pref.sosokText?.trim() || null };
    }), manualOrder);
  }

  movePerson(key, targetKey) {
    const people = this.people;
    const person = people.find(p => p.key === key);
    if (!person) return false;
    const group = people.filter(p => Boolean(p.sosok) === Boolean(person.sosok)).map(p => p.key);
    const from = group.indexOf(key), to = group.indexOf(targetKey);
    if (to < 0 || from === to) return false;
    const rest = this.manualOrder.filter(k => !group.includes(k));
    group.splice(to, 0, group.splice(from, 1)[0]);
    this.manualOrder = [...rest, ...group];
    return true;
  }

  setExcluded(key, excluded) {
    if (!this.keys.has(key)) return false;
    if (excluded) this.excluded.add(key);
    else this.excluded.delete(key);
    return true;
  }

  rememberedChecker() {
    const { checkersByTeam, dept, checkerName, checkerTitle } = this.settings;
    return own(checkersByTeam, this.teamName) || (dept && this.teamName === dept ? {
      ...(checkerName ? { name: checkerName } : {}),
      ...(checkerTitle ? { title: checkerTitle } : {})
    } : {});
  }

  setTeamName(value) {
    const teamName = value.trim();
    const org = this.data.organization || '';
    if (teamName === this.teamName && own(this.settings.teamsByOrg, org) === teamName) return;
    const { title, line } = this.checkerEdits;
    this.teamName = teamName;
    this.checkerEdits = {
      ...this.rememberedChecker(),
      ...(title === undefined ? {} : { title }),
      ...(line === undefined ? {} : { line })
    };
    this.updateSettings({
      teamName,
      teamsByOrg: { ...this.settings.teamsByOrg, [org]: teamName }
    });
  }

  setChecker(patch) {
    const nextEdits = { ...this.checkerEdits };
    const nextTeam = { ...this.rememberedChecker() };
    for (const field of ['name', 'title', 'comparisonName', 'line']) {
      if (!Object.hasOwn(patch, field)) continue;
      if (patch[field] == null) {
        delete nextEdits[field];
        delete nextTeam[field];
      } else {
        const value = String(patch[field]).trim();
        nextEdits[field] = value;
        nextTeam[field] = value;
      }
    }
    this.checkerEdits = nextEdits;
    this.updateSettings({ checkersByTeam: { ...this.settings.checkersByTeam, [this.teamName]: nextTeam } });
  }

  setOrientation(orientation) {
    if (orientation !== 'portrait' && orientation !== 'landscape') return;
    this.orientation = orientation;
    this.updateSettings({ orientation });
  }

  setAttachLayout(attachLayout) {
    if (!['landscape', 'portrait1', 'portrait2'].includes(attachLayout)) return;
    this.attachLayout = attachLayout;
    this.updateSettings({ attachLayout });
  }

  get checker() {
    const person = this.orderedPeople().find(candidate => !candidate.sosok);
    const inferred = person ? this.edits.get('name:' + person.key) ?? person.name : '';
    const name = this.checkerEdits.name ?? inferred;
    const autoTitle = checkerTitleFor(this.teamName);
    const title = this.checkerEdits.title ?? autoTitle;
    const manualLine = this.checkerEdits.line !== undefined || this.checkerEdits.title !== undefined;
    const line = this.checkerEdits.line ?? [title, name].filter(Boolean).join(' ');
    const lineParts = this.checkerEdits.line !== undefined ? splitCheckerLine(this.checkerEdits.line) : { title, name };
    const comparisonName = this.checkerEdits.comparisonName ?? (this.checkerEdits.line !== undefined ? lineParts.name : name);
    return {
      name, title, comparisonName, inferred, line, manualLine,
      footerTitle: lineParts.title, footerName: lineParts.name
    };
  }

  buildSheet() {
    const prefs = this.prefs, checker = this.checker;
    const checked = new Map(this.basePeople.map(p => [p.key, new Set([...p.days.values()].flat().filter(t => !this.excluded.has(t.key)))]));
    const sheet = buildSheet({
      year: this.year, month: this.month, people: this.basePeople, checked, prefs, notes: this.notes,
      cfg: { ...DEFAULTS, ...this.settings, orientation: this.orientation, dept: this.teamName, checkerName: checker.footerName, checkerTitle: checker.footerTitle },
      manualOrder: this.manualOrder, title: this.edits.get('title'), editedDateText: this.edits.get('dateText'),
      formatDates: days => statementDates(days, this.year * 100 + this.month)
    });
    sheet.checkerName = checker.name;
    sheet.comparisonName = checker.comparisonName;
    sheet.comparisonNameSpaced = Array.from((checker.comparisonName || '').replace(/\s+/g, '')).join(' ');
    for (const row of sheet.rows) row.name = this.edits.get('name:' + row.key) ?? row.name;
    return sheet;
  }

  orderedSources(sheet = this.buildSheet()) {
    const active = sheet.rows.map(r => r.key);
    const included = new Set(active);
    const missing = this.orderedPeople().filter(p => !included.has(p.key)).map(p => p.key);
    const order = new Map([...active, ...missing].map((key, i) => [key, i]));
    const rank = file => {
      const people = new Set(file.trips.map(personKey));
      return people.size === 1 ? (order.get(people.values().next().value) ?? Infinity) : Infinity;
    };
    return this.data.sources.map(file => ({ file, rank: rank(file) }))
      .sort((a, b) => a.rank - b.rank || a.file.fileIndex - b.file.fileIndex).map(x => x.file);
  }

  get warnings() {
    return this.warningsForSheet();
  }

  warningsForSheet(sheet = this.buildSheet()) {
    const warn = [], info = [];
    const byPerson = new Map();
    for (const trip of this.data.trips) {
      const key = personKey(trip);
      if (!byPerson.has(key)) byPerson.set(key, []);
      byPerson.get(key).push(trip);
    }
    const isOutside = t => t.kind.replace(/\s+/g, '') !== '근무지내';
    const isUnapproved = t => t.status.replace(/\s+/g, '') !== '결재완료';

    // 경고(노랑): 일부러 포함시킨 근무지외·미결재, 입금계좌 누락/오류
    const outsideIn = this.data.trips.filter(t => isOutside(t) && !this.excluded.has(t.key));
    if (outsideIn.length) warn.push({ level: 'warn', kind: 'outsideIncluded', trips: outsideIn, text: `근무지외 출장 ${outsideIn.length}건 포함` });
    const statusIn = this.data.trips.filter(t => isUnapproved(t) && !this.excluded.has(t.key));
    if (statusIn.length) warn.push({ level: 'warn', kind: 'statusIncluded', trips: statusIn, text: `미결재 출장 ${statusIn.length}건 포함` });
    for (const row of sheet.rows) {
      if (!(row.amount > 0)) continue;
      const trips = byPerson.get(row.key) || [];
      if (!row.bankShort || !row.account) {
        warn.push({ level: 'warn', kind: 'account', personKey: row.key, trips, text: `${row.name} 입금계좌 비어 있음` });
      } else if (!validateAccount(row.account)) {
        warn.push({ level: 'warn', kind: 'account', personKey: row.key, trips, text: `${row.name} 입금계좌 형식 오류` });
      }
    }

    // 안내(파랑): 기본 제외된 근무지외·미결재, 중복, 새로 추가됨, 하루 한도, 다른 달 포함
    const outsideOut = this.data.trips.filter(t => isOutside(t) && this.excluded.has(t.key));
    if (outsideOut.length) info.push({ level: 'info', kind: 'outsideExcluded', trips: outsideOut, text: `근무지외 출장 ${outsideOut.length}건 제외됨` });
    const statusOut = this.data.trips.filter(t => isUnapproved(t) && this.excluded.has(t.key));
    if (statusOut.length) info.push({ level: 'info', kind: 'statusExcluded', trips: statusOut, text: `미결재 출장 ${statusOut.length}건 제외됨` });
    if (this.data.duplicates.length) {
      info.push({ level: 'info', kind: 'duplicate', trips: this.data.duplicates, text: `중복 ${this.data.duplicates.length}건 — 한 번만 계산` });
    }
    if (this.data.approvalConflicts?.length) {
      info.push({
        level: 'info', kind: 'approvalConflict', trips: this.data.approvalConflicts,
        text: `결재 상태가 다른 중복 ${this.data.approvalConflicts.length}건, 결재완료로 계산`
      });
    }
    const added = this.data.trips.filter(t => this.newTripKeys.has(t.key));
    if (added.length) info.push({ level: 'info', kind: 'new', trips: added, text: `새로 추가된 출장 ${added.length}건` });

    const dailyRows = sheet.rows.filter(r => r.dailyCut > 0 && r.calc?.cutDays?.length);
    if (dailyRows.length) {
      const days = dailyRows.reduce((sum, r) => sum + r.calc.cutDays.length, 0);
      const trips = dailyRows.flatMap(r => {
        const cutSet = new Set(r.calc.cutDays);
        return (byPerson.get(r.key) || []).filter(t => !this.excluded.has(t.key) && cutSet.has(dateKey(t.start)));
      });
      info.push({ level: 'info', kind: 'daily', trips, text: `하루 한도 적용 ${days}일` });
    }

    const targetYm = this.year * 100 + this.month;
    const otherExcluded = new Map();
    const otherIncluded = new Map();
    for (const t of this.data.trips) {
      const ym = t.start.getFullYear() * 100 + t.start.getMonth() + 1;
      if (ym === targetYm) continue;
      const bucket = this.excluded.has(t.key) ? otherExcluded : otherIncluded;
      if (!bucket.has(ym)) bucket.set(ym, []);
      bucket.get(ym).push(t);
    }
    for (const [ym, trips] of [...otherExcluded].sort(([a], [b]) => a - b)) {
      info.push({ level: 'info', kind: 'otherMonthExcluded', trips, text: `${ym % 100}월 출장 ${trips.length}건 제외됨` });
    }
    for (const [ym, trips] of [...otherIncluded].sort(([a], [b]) => a - b)) {
      info.push({ level: 'info', kind: 'otherMonth', trips, text: `${ym % 100}월 출장 ${trips.length}건 포함` });
    }

    return [...warn, ...info];
  }

  toJSON() {
    return {
      tripKeys: [...this.tripKeys], excluded: [...this.excluded], edits: Object.fromEntries(this.edits), notes: Object.fromEntries(this.notes),
      manualOrder: [...this.manualOrder], teamName: this.teamName, checker: { ...this.checkerEdits },
      orientation: this.orientation, attachLayout: this.attachLayout, lastExportedAt: this.lastExportedAt
    };
  }

  async save(store = globalThis.native?.gwannaeDocs) {
    return store.write(this.toJSON());
  }
}
