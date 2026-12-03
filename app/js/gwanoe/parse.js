import { isTripReport, pageLines } from '../gwannae/parse.js';

export const DOCUMENT = Object.freeze({ draft: 'draft', report: 'report' });
const clean = value => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
const compact = value => clean(value).replace(/\s/g, '');
export const spaced = value => [...value.replace(/\s/g, '')].join('[ \\t]*');

const DATE = /(?<!\d)(\d{4})\s*(?:[.\/-]|년)\s*(\d{1,2})\s*(?:[.\/-]|월)\s*(\d{1,2})(?!\d)\s*(?:[.일])?/;
export function datesIn(text) {
  return [...text.normalize('NFKC').matchAll(new RegExp(DATE.source + String.raw`(?:[ T\t]*(?:\([가-힣]+\))?[ \t]*(?:(\d{1,2})\s*:\s*(\d{2})|([012]\d)([0-5]\d))(?!\d|[.\/-]\d))?`, 'g'))]
    .flatMap(([, y, m, d, hours, minutes, ocrHours, ocrMinutes]) => {
      const h = hours ?? ocrHours, min = minutes ?? ocrMinutes;
      const date = new Date(+y, +m - 1, +d, +(h ?? 0), +(min ?? 0));
      if (date.getFullYear() !== +y || date.getMonth() !== +m - 1 || date.getDate() !== +d
        || date.getHours() !== +(h ?? 0) || date.getMinutes() !== +(min ?? 0)) return [];
      return [{ date, hasTime: h != null }];
    });
}

export function pageText(page) {
  if (typeof page === 'string') return page;
  if (typeof page?.chars === 'string') return page.chars;
  return (page?.lines ?? []).map(line => line.text).filter(Boolean).join('\n');
}

function reportTitle(page, text) {
  return (!!page?.lineOf && isTripReport(page)) || text.split('\n').some(line => compact(line) === '출장내역서');
}

export function documentKind(pages) {
  const source = Array.isArray(pages) ? pages : [pages];
  const textPages = source.map(page => compact(pageText(page)));
  if (textPages.some(text => text.includes('기안상신내역서') && /근무지외|관외출장신청/.test(text))) return DOCUMENT.draft;
  if (source.some((page, i) => textPages[i].includes('근무지외')) && source.some(page => reportTitle(page, pageText(page)))) {
    return DOCUMENT.report;
  }
  return null;
}

const FIELD_NAMES = {
  people: ['출장자', '출장자명', '출장인원'], place: ['출장지'],
  purpose: ['출장목적', '출장용무'], period: ['출장일시', '출장일세', '출장기간'],
  start: ['출장시작일시', '시작일시'], end: ['출장종료일시', '종료일시'],
  days: ['출장일수', '일수'], car: ['공무용차량사용여부', '공무용차량', '공무용자량', '공용차량사용여부', '공용차량']
};
const FIELD_BY_LABEL = Object.fromEntries(Object.entries(FIELD_NAMES).flatMap(([key, labels]) => labels.map(label => [label, key])));
const FIELD = new RegExp(String.raw`(?:^|\n|[;,]|[^\S\n](?=공))\s*(?:\d+[.)]?\s+)?(${Object.keys(FIELD_BY_LABEL).sort((a, b) => b.length - a.length).map(spaced).join('|')})(?![가-힣])\s*[:：]?[ \t]*`, 'g');
const CAR_VALUE = /^(?:[\s:,;(]|\b[OoXx]\b)*(미\s*사용|사용|미이용|이용|아니오|예)(?=$|\s|\)|[,;])/;
const carValue = text => {
  const value = clean(text).match(CAR_VALUE)?.[1];
  return value ? /^(?:사용|이용|예)$/.test(value) : null;
};

function namedPeople(value) {
  const fields = [...value.matchAll(/(?:소\s*속|부\s*서|직\s*급|직\s*위|성\s*명)\s*[:：]\s*/g)];
  if (fields.some(m => compact(m[0].replace(/[:：]/, '')) === '성명')) {
    let person = {};
    const people = [];
    for (let i = 0; i < fields.length; i++) {
      const label = compact(fields[i][0]).replace(/[:：]/, '');
      const text = clean(value.slice(fields[i].index + fields[i][0].length, fields[i + 1]?.index)).replace(/[,;]+$/, '').trim();
      if (/소속|부서/.test(label)) person.organization = text;
      else if (/직급|직위/.test(label)) person.title = text;
      else {
        people.push({ organization: '', title: '', ...person, name: text });
        person = {};
      }
    }
    return people;
  }
  return value.split('\n')[0].replace(/\s+외\s*\d+\s*명.*/, '').split(/\s*[,·ㆍ;、]\s*/).flatMap(part => {
    const text = clean(part).replace(/^및\s+/, '');
    const person = text.match(/^(.*?)\s*\(\s*([가-힣]{2,5})\s*\)$/);
    if (person) return [{ organization: '', title: person[1].trim(), name: person[2] }];
    const words = text.split(/\s+(?:및\s+)?/);
    return words.length && words.every(word => /^[가-힣]{2,5}$/.test(word)) ? words.map(name => ({ organization: '', title: '', name })) : [];
  });
}

function draftFields(page) {
  const text = pageText(page).normalize('NFKC');
  // 변경 신청은 변경 후 블록에서만 읽는다. 결재란의 직급·성명은 출장자 정보가 아니다.
  const current = new RegExp(String.raw`(?:^|\n)\s*\[?[^\n\]]*변\s*경\s*후[^\n\]]*\]?\s*(?=\n|$)`, 'm').exec(text);
  let body = current ? text.slice(current.index + current[0].length) : text;
  if (current) body = body.split(/\n\s*\[?[^\n\]]*변\s*경\s*전[^\n\]]*\]?\s*(?=\n|$)/)[0];
  body = body.split(/\n\s*(?:붙\s*임|첨\s*부(?:파일|서류)?)\s*[:： ]/)[0];
  const labels = [...body.matchAll(FIELD)], fields = {};
  for (let i = 0; i < labels.length; i++) {
    const { index, 0: full, 1: label } = labels[i];
    const value = body.slice(index + full.length, labels[i + 1]?.index).split(/\n\s*(?:\d+[.)]\s|\[)/)[0].trim();
    fields[FIELD_BY_LABEL[compact(label)]] ??= value;
  }
  // 스캔에서 항목 이름만 깨져도 시각 두 개와 일수가 있는 행은 기간으로 읽을 수 있다.
  const periodText = fields.period ?? body.split('\n').find(line => /\(\s*\d+\s*일\s*\)/.test(line)
    && datesIn(line).filter(entry => entry.hasTime).length === 2) ?? '';
  const period = datesIn(periodText);
  const start = (datesIn(fields.start ?? '')[0] ?? period[0])?.date ?? null;
  const end = (datesIn(fields.end ?? '')[0] ?? period[1])?.date ?? null;
  const days = Number((fields.days ?? periodText).match(/(?:^|\()\s*(\d+)\s*일(?:\s*\)|\s*$)/)?.[1]) || null;
  const car = carValue(fields.car ?? '');
  return { start, end, days, car, place: clean(fields.place ?? '').replace(/[;,]\s*$/, '').trim(),
    purpose: clean(fields.purpose ?? ''), people: namedPeople(fields.people ?? '') };
}

const HEADERS = {
  name: ['성명'], organization: ['부서', '소속'], title: ['직급'], kind: ['구분'], car: ['공무용차량', '공무용자량', '공용차량'],
  purpose: ['출장목적'], start: ['출장시작일시'], end: ['출장종료일시'], duration: ['총출장시간'],
  grade: ['여비등급'], place: ['출장지'], status: ['결재상태']
};
const headerByLabel = Object.fromEntries(Object.entries(HEADERS).flatMap(([key, labels]) => labels.map(label => [label, key])));
const tripKinds = /^(?:근무지[외내])$/;

function pieces(page) {
  if (page?.lineOf) return pageLines(page);
  if (!Array.isArray(page?.lines)) return [];
  return page.lines.flatMap(line => (line.words ?? []).filter(w => w.text && w.w > 0 && w.h > 0).map(w => ({
    text: w.text, x0: w.x, x1: w.x + w.w, y0: w.y, y1: w.y + w.h, cx: w.x + w.w / 2, cy: w.y + w.h / 2
  })));
}

function horizontalRows(parts) {
  const rows = [];
  for (const part of [...parts].sort((a, b) => a.cy - b.cy)) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0].cy - part.cy) <= Math.min(row[0].y1 - row[0].y0, part.y1 - part.y0) / 2) row.push(part);
    else rows.push([part]);
  }
  return rows.map(row => row.sort((a, b) => a.x0 - b.x0));
}

export function positionedText(page) {
  return horizontalRows(pieces(page)).map(row => row.map(part => part.text.trim()).join(' ')).join('\n');
}

// OCR은 열 제목이나 구분 한 칸을 여러 단어로 나눌 수 있다.
function findParts(row, lookup) {
  return row.flatMap((piece, i) => {
    let combined = '';
    for (const next of row.slice(i, i + 5)) {
      combined += compact(next.text);
      const key = lookup(combined);
      if (key) return [{ key, cx: (piece.x0 + next.x1) / 2, cy: (piece.cy + next.cy) / 2, bottom: Math.max(piece.y1, next.y1) }];
    }
    return [];
  });
}

function columnsIn(rows) {
  for (const row of rows) {
    const columns = findParts(row, text => Object.hasOwn(headerByLabel, text) && headerByLabel[text]);
    const keys = new Set(columns.map(col => col.key));
    if (!['name', 'kind', 'start', 'end', 'place'].every(key => keys.has(key))) continue;
    if (!keys.has('purpose')) {
      const car = columns.find(col => col.key === 'car'), start = columns.find(col => col.key === 'start');
      if (!car) continue;
      columns.push({ key: 'purpose', cx: (car.cx + start.cx) / 2, bottom: start.bottom });
    }
    return columns;
  }
  return null;
}

function tableTrip(cells, pageIndex) {
  const get = key => clean(cells[key] ?? '');
  const nameCell = get('name');
  const id = nameCell.match(/\s*\(([A-Za-z0-9 ]+)\)\s*$/);
  const name = id ? nameCell.slice(0, id.index) : nameCell;
  const grade = compact(get('grade')).match(/제[12]호/)?.[0] ?? '';
  return { name: compact(name), empId: id ? compact(id[1]) : '', organization: get('organization'), title: get('title'), grade, kind: '근무지외',
    purpose: get('purpose'), place: get('place'), car: carValue(get('car')),
    start: datesIn(get('start'))[0]?.date ?? null, end: datesIn(get('end'))[0]?.date ?? null, pageIndex };
}

function tableRows(rows, columns, pageIndex, top) {
  const colAt = x => columns.reduce((best, col) => Math.abs(col.cx - x) < Math.abs(best.cx - x) ? col : best).key;
  const kinds = rows.flatMap(row => findParts(row, text => tripKinds.test(text) && text))
    .filter(part => part.cy > top && colAt(part.cx) === 'kind').sort((a, b) => a.cy - b.cy);
  const lineHeight = rows.flat().find(part => colAt(part.cx) === 'kind' && part.cy > top);
  const reach = lineHeight ? (lineHeight.y1 - lineHeight.y0) * 2.4 : 24;
  return kinds.flatMap((kind, i) => {
    if (kind.key !== '근무지외') return [];
    const above = kinds[i - 1], below = kinds[i + 1];
    const min = Math.max(top, kind.cy - reach, above ? (above.cy + kind.cy) / 2 : -Infinity);
    const max = Math.min(kind.cy + reach, below ? (below.cy + kind.cy) / 2 : Infinity);
    const cells = {};
    for (const row of rows) {
      for (const part of row) {
        if (part.cy <= min || part.cy > max) continue;
        const key = colAt(part.cx);
        cells[key] = `${cells[key] ?? ''} ${part.text}`;
      }
    }
    return [tableTrip(cells, pageIndex)];
  });
}

// 글자 순서만 남은 OCR 결과도 이름·출장구분·일시처럼 경계가 확실한 행은 읽는다.
const TEXT_ROW = /(?<name>[\p{L}]+)(?:\s*\([A-Za-z0-9]+\))?\s+(?<title>[^\n]+?)\s+근무지\s*외\s+(?:(?<car>미\s*사용|사용)\s+)?(?<purpose>[^\n]*?)\s+(?<start>DATE)\s+(?<end>DATE)\s+(?:[\d\s일시간분]+?\s+)?(?<grade>제\s*[12]\s*호)?\s*(?<place>.*?)(?:\s+(?:결재\S+|반려|진행중|임시저장))?$/gmu;
const dateTime = DATE.source.replace(/\((?!\?)/g, '(?:') + String.raw`[ \t]+\d{1,2}\s*:\s*\d{2}`;
const textRow = new RegExp(TEXT_ROW.source.replaceAll('DATE', dateTime), TEXT_ROW.flags);

function readReport(pages) {
  let previousColumns = null;
  const groups = new Map();
  pages.forEach((page, pageIndex) => {
    const rows = horizontalRows(pieces(page));
    const header = columnsIn(rows);
    const columns = header ?? previousColumns;
    previousColumns = columns;
    const positioned = columns ? tableRows(rows, columns, pageIndex, header ? Math.max(...header.map(col => col.bottom)) : -Infinity) : [];
    const trips = positioned.length ? positioned : [...pageText(page).matchAll(textRow)].map(m => tableTrip(m.groups, pageIndex));
    for (const person of trips) {
      const { start, end, purpose, place } = person;
      const complete = !!(start && end && purpose && place);
      const key = complete ? JSON.stringify([+start, +end, compact(purpose), compact(place)]) : Symbol();
      if (!groups.has(key)) groups.set(key, { start, end, purpose, place, days: null, people: [], pageIndexes: [] });
      const trip = groups.get(key);
      trip.people.push(person);
      if (!trip.pageIndexes.includes(pageIndex)) trip.pageIndexes.push(pageIndex);
    }
  });
  return [...groups.values()];
}

export function parseTravelDocument(pages) {
  const source = Array.isArray(pages) ? pages : [pages];
  const kind = documentKind(source);
  if (kind === DOCUMENT.report) return { kind, trips: readReport(source) };
  const trips = [];
  if (kind === DOCUMENT.draft) {
    source.forEach((page, pageIndex) => {
      if (documentKind(page) !== DOCUMENT.draft) return;
      const trip = draftFields(page);
      const people = trip.people.map(person => ({ ...person, start: trip.start, end: trip.end, car: trip.car, grade: '' }));
      trips.push({ ...trip, people, pageIndexes: [pageIndex] });
    });
  }
  return { kind, trips };
}

// PDF 엔진 결과 또는 앱의 Windows OCR 결과를 읽기 단계에 넘긴다. OCR은 문서에 기록하지 않는다.
export async function readPageText({ info, png, ocr = globalThis.window?.native?.ocr, needsOcr = false }) {
  const text = pageText(info);
  if (text.trim() && !needsOcr) return { text, page: info, source: 'pdf' };
  if (png && ocr) {
    const rendered = typeof png === 'function' ? await png() : png;
    const bytes = ArrayBuffer.isView(rendered) && (rendered.byteOffset || rendered.byteLength !== rendered.buffer.byteLength)
      ? rendered.slice().buffer : rendered.buffer ?? rendered;
    const result = await Promise.resolve().then(() => ocr.recognize(bytes)).catch(() => null);
    const recognized = result?.ok ? pageText(result) : '';
    if (recognized.trim()) return { text: recognized, page: result, source: 'ocr' };
  }
  return { text, page: info, source: text.trim() ? 'pdf' : 'none' };
}

export async function readTravelDocument(pages, ocr) {
  const source = [];
  for (const page of pages) source.push((await readPageText({ ...page, ocr })).page);
  return parseTravelDocument(source);
}
