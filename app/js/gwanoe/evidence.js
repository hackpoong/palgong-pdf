import { datesIn, pageText, positionedText, readPageText, spaced } from './parse.js';
import { dayKey, TRANSPORT } from './rules.js';

const norm = value => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
const compact = value => norm(value).replace(/\s/g, '');
const labels = {
  use: ['이용일자', '이용일시', '통행일시', '통행일', '출발일자', '출발일시'],
  trade: ['거래일시', '거래일자', '거래일', '판매일'], approval: ['승인일시', '승인일자'],
  paid: ['총영수금액', '영수금액', '결제금액', '승인금액'], total: ['합계', '합계금액'], fee: ['통행료', '요금'],
  from: ['입구영업소', '출발역', '출발지', '출발', '입구'],
  to: ['출구영업소', '도착역', '도착지', '도착', '도작', '출구'],
  route: ['여정정보', '여정'], name: ['승객명', '이용자명', '출장자', '성명', '이름'],
  ignored: ['공급가액', '부가세', '잔액', '카드번호', '승인번호', '승차권번호', '열차정보', '좌석정보', '운임소계', '숙박비소계']
};
const fieldFor = Object.fromEntries(Object.entries(labels).flatMap(([key, names]) => names.map(name => [name, key])));
const label = new RegExp(String.raw`(?<![\p{L}])(${Object.keys(fieldFor).sort((a, b) => b.length - a.length).map(spaced).join('|')})(?![\p{L}])\s*\]?\s*[:：•]?\s*`, 'gu');

function evidenceKind(text) {
  const s = compact(text);
  if (/한국도로공사|하이패스|입구영업소|출구영업소|통행료/.test(s)) return 'toll';
  if (/숙박|객실/.test(s)) return 'lodging';
  if (/(?:고속|시외)(?:버스|승차권)/.test(s) || /승차권/.test(s) && /고속|시외/.test(s) && /출발/.test(s)) return 'bus';
  if (/SRT|KTX|철도|승차권/.test(s) && /영수증|승차권|여정|결제금액/.test(s)
    || /열차정보/.test(s) && /여정|좌석정보/.test(s)) return 'rail';
  return 'other';
}

const cardSlip = text => /매\s*출\s*전\s*표|승\s*인\s*금\s*액|승\s*인\s*번\s*호/.test(text);

function evidenceFields(lines) {
  const fields = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matches = [...line.matchAll(label)];
    for (let j = 0; j < matches.length; j++) {
      const match = matches[j], key = fieldFor[compact(match[1])];
      if (key === 'ignored') continue;
      let value = line.slice(match.index + match[0].length, matches[j + 1]?.index).trim();
      const next = lines[i + 1] ?? '';
      if (!value && matches.length === 1 && ![...next.matchAll(label)].length) value = next.trim();
      if (value) (fields[key] ??= []).push(value);
      if (key === 'paid' && matches.length === 1 && amount(value) == null) {
        const nearby = [];
        for (const following of lines.slice(i + 1, i + 3)) {
          if ([...following.matchAll(label)].length) break;
          if (/^\d[\d,. ]*\s*원$/.test(following)) nearby.push(following);
        }
        if (nearby.length === 1) (fields[key] ??= []).push(nearby[0]);
      }
    }
  }
  return fields;
}

const amount = value => {
  const m = /^(?:[₩￦]\s*)?(?:(\d{1,3}(?:\s*[,\.]\s*\d{3})+)(?!\d|[.-]\d)|(\d{1,10})(?:\s*원|\s*$))/.exec(value);
  if (!m) return null;
  const number = Number((m[1] ?? m[2]).replace(/[\s,.]/g, ''));
  return Number.isSafeInteger(number) ? number : null;
};
const only = values => {
  const unique = [...new Set(values.filter(value => value != null && value !== ''))];
  return unique.length === 1 ? unique[0] : null;
};

function coverName(lines) {
  const index = lines.findIndex(line => /^(?:운\s*임|숙\s*박(?:\s*비)?)\s*영\s*수\s*증$/.test(line));
  if (index < 0) return null;
  return lines[index + 1]?.match(/^[가-힣][가-힣\s]+\s+[가-힣]+\s*\d+\s*급\s+([가-힣]{2,5})$/)?.[1] ?? null;
}
const station = String.raw`[\p{L}\d][\p{L}\d·() -]{0,34}?`;
const time = String.raw`(?:[0-2]?\d\s*[:.+•·'’]\s*[0-5]\d|[0-2]\d[0-5]\d)`;
const timedRoute = new RegExp(String.raw`^[\s▶>]*(${station})\s*${time}\s*[→▶▷➜>〉›|\-~]+\s*(${station})\s*${time}(?=\s|$)`, 'u');
const labeledTimedRoute = new RegExp(String.raw`^(${station})\s+${time}\s+\S\s+(${station})\s+${time}$`, 'u');
const parenthesizedRoute = new RegExp(String.raw`(?:SRT|KTX)\s*\d+\s*(?:[가-힣]{2,5}\s+)?(${station})\s*\([\d:.+•·'’가-힣]{3,5}\)\s*[→▶>〉-]+\s*(${station})\s*\([\d:.+•·'’가-힣]{3,5}\)`, 'iu');
const arrowRoute = new RegExp(String.raw`^(${station})\s*[→▶▷➜>〉›]+\s*(${station})$`, 'u');
const placeValue = value => {
  const text = norm(value).replace(new RegExp(String.raw`\s*${time}.*$`), '').replace(/["”'’]+$/g, '').trim();
  return new RegExp(`^${station}$`, 'u').test(text) ? text : null;
};

function readRoute(lines, fields, kind) {
  if (!['rail', 'bus', 'toll'].includes(kind)) return [null, null];
  const pairs = (fields.route ?? []).map(line => line.match(labeledTimedRoute)).filter(Boolean).map(([, from, to]) => [from, to]);
  const routeLines = [...(fields.route ?? []), ...lines.filter(line => ![...line.matchAll(label)].length)];
  for (const line of routeLines) {
    const legacy = line.match(parenthesizedRoute);
    if (legacy) pairs.push([norm(legacy[1]), norm(legacy[2])]);
    let rest = line, match;
    while ((match = rest.match(timedRoute) || rest.match(arrowRoute))) {
      pairs.push([norm(match[1]), norm(match[2])]);
      rest = rest.slice(match[0].length).trim();
    }
  }
  const explicit = [only((fields.from ?? []).map(placeValue)), only((fields.to ?? []).map(placeValue))];
  const paired = only(pairs.map(pair => JSON.stringify(pair)));
  const inferred = paired ? JSON.parse(paired) : [null, null];
  return [explicit[0] ?? inferred[0], explicit[1] ?? inferred[1]];
}

const dateValues = values => values.flatMap(value => datesIn(value
  .replace(/\b(\d{4})\s*[.]\s*(\d{2})(\d{2})(?!\d)/g, '$1.$2.$3')).map(entry => dayKey(entry.date)));

export function parseEvidence(page, source = 'pdf') {
  // PDF와 OCR의 위치로 다시 줄을 맞추면, 서로 다른 줄로 나온 좌우 칸도 함께 읽을 수 있다.
  const original = pageText(page);
  const positioned = positionedText(page);
  const text = (positioned || original).normalize('NFKC');
  const lines = text.split(/\r?\n/).map(norm).filter(Boolean);
  const kind = evidenceKind(text);
  if (/기안\s*상신\s*내역서/.test(text)) {
    return { kind: 'other', date: null, from: null, to: null, amount: null, name: null, source,
      confidence: { kind: 'low', date: 'low', from: 'low', to: 'low', amount: 'low', name: 'low' } };
  }
  const fields = evidenceFields(lines);
  const paid = (fields.paid ?? []).map(amount).filter(value => value != null);
  const totals = kind === 'lodging' || cardSlip(text) ? (fields.total ?? []).map(amount).filter(value => value != null) : [];
  const fees = ['bus', 'toll'].includes(kind) ? (fields.fee ?? []).map(amount).filter(value => value != null) : [];
  const value = only(paid.length ? paid : totals.length ? totals : fees);
  const tollDate = kind === 'toll' ? lines.filter(line => /^\[?\s*일\s*시(?=[\s\]:])/.test(line)) : [];
  const railDate = kind === 'rail' ? lines.filter(line => /^(?:19|20)\d{2}/.test(line)
    && (/(?:SRT|KTX)\s*\d/.test(line) || /\([월화수목금토일]\)$/.test(line))) : [];
  const tradeDates = (fields.trade ?? []).map(field => field.replace(/^(\d{2})(?=[.\/-]\d{1,2}[.\/-]\d{1,2}(?!\d))/, '20$1'));
  const dateGroups = [fields.use, [...tollDate, ...railDate], tradeDates, fields.approval].map(values => dateValues(values ?? []));
  const dated = dateGroups.find(values => values.length);
  const route = readRoute(lines, fields, kind);
  const fallbackDates = kind === 'lodging' ? lines.map(line => line.replace(/(?<![\d.\/-])(\d{2})(?=[.\/-]\d{1,2}[.\/-]\d{1,2}\s+\d{1,2}:\d{2})/, '20$1')) : lines;
  const date = dated ? only(dated) : kind !== 'other' || cardSlip(text) ? only(dateValues(fallbackDates)) : null;
  const name = only([...(fields.name ?? []).map(compact).filter(text => /^[가-힣]{2,5}$/.test(text)), coverName(lines)]);
  const certainty = (v, explicit = true) => v != null && explicit && source === 'pdf' ? 'high' : 'low';
  const [from, to] = route;
  return { kind, date, from, to, amount: value, name, source,
    confidence: { kind: certainty(kind, kind !== 'other' || cardSlip(text)),
      date: certainty(date, !!dated), from: certainty(from), to: certainty(to), amount: certainty(value), name: certainty(name) } };
}

async function readEmbedded(page, ocr) {
  const images = page.info.images;
  if (!page.imagePng || images.length > 4) return null;
  const cards = [];
  for (const [index, [x0, y0, x1, y1]] of images.entries()) {
    if (x1 - x0 < 35 || y1 - y0 < 35) continue;
    const read = await readPageText({ png: () => page.imagePng(index), ocr });
    if (read.source !== 'ocr') continue;
    const card = parseEvidence(read.page, 'ocr');
    if (card.kind !== 'other' || card.amount != null) cards.push(card);
  }
  if (!cards.length) return null;
  const kinds = new Set(cards.map(card => card.kind));
  const kind = kinds.size === 1 ? cards[0].kind : 'other';
  const keys = ['date', 'from', 'to', 'amount', 'name'];
  const same = key => only(cards.map(card => card[key]));
  const uniqueTrips = new Set(cards.map(({ kind, date, from, to, amount }) => JSON.stringify([kind, date, from, to, amount])));
  const fields = Object.fromEntries(keys.map(key => [key,
    ['amount', 'from', 'to'].includes(key) && uniqueTrips.size > 1 ? null : same(key)]));
  return { kind, ...fields, source: 'ocr', confidence: Object.fromEntries(['kind', ...keys].map(key => [key, 'low'])) };
}

// imagePng(index)가 있으면 글자 표지 안에 들어간 영수증은 원본 크기로 OCR한다.
export async function readEvidence(pages, ocr) {
  const cards = [];
  for (const [pageIndex, page] of pages.entries()) {
    const native = parseEvidence(page.info);
    const text = pageText(page.info);
    const hasImages = page.info?.images?.length > 0;
    const needsOcr = hasImages && native.amount == null && !/기안\s*상신\s*내역서/.test(text);
    const embedded = needsOcr && text.trim() ? await readEmbedded(page, ocr) : null;
    const read = embedded ? null : await readPageText({ ...page, ocr, needsOcr });
    let card = embedded ?? (read.source === 'ocr' ? parseEvidence(read.page, 'ocr') : { ...native, source: read.source });
    if (page.rotatePng && !text.trim() && card.kind === 'other' && !card.date && card.amount == null) {
      for (const rotation of [90, 270, 180]) {
        const turned = await readPageText({ png: () => page.rotatePng(rotation), ocr });
        const candidate = parseEvidence(turned.page, turned.source);
        if (candidate.kind !== 'other' || candidate.date || candidate.amount != null) { card = candidate; break; }
      }
    }
    // 표지에 표시한 유형과 이름 등은 원래 글자가 있는 경우 우선한다.
    if (card.source === 'ocr' && text.trim()) {
      for (const key of ['kind', 'name', 'date', 'from', 'to', 'amount']) {
        if (native.confidence[key] === 'high') {
          card[key] = native[key];
          card.confidence[key] = 'high';
        }
      }
    }
    cards.push({ ...card, pageIndex });
  }
  return cards;
}

const endpoint = value => compact(value).replace(/(?:영업소|터미널|역)$/u, '');
const at = (value, places) => !!value && places.some(place => place && endpoint(place) === endpoint(value));

// workplaces/destinations는 호출자가 알고 있는 지역·역명 후보이며 비어 있어도 된다.
export function assignEvidence(card, trip, { workplaces = [], destinations = [trip.place] } = {}) {
  const people = trip.people ?? [];
  const matching = card.name ? people.filter(person => compact(person.name ?? '') === compact(card.name)) : people;
  const person = matching.length === 1 ? matching[0] : null;
  const attachmentOnly = ['toll', 'other'].includes(card.kind);
  const directional = ['rail', 'bus', 'toll'].includes(card.kind);
  let direction = null;
  if (person && directional && card.date && card.from && card.to) {
    const first = dayKey(person.start ?? trip.start), last = dayKey(person.end ?? trip.end);
    const fromHome = at(card.from, workplaces), toHome = at(card.to, workplaces);
    const fromTrip = at(card.from, destinations), toTrip = at(card.to, destinations);
    const outbound = card.date === first && (fromHome || toTrip) && !toHome && !fromTrip;
    const returning = card.date === last && (toHome || fromTrip) && !fromHome && !toTrip;
    if (outbound !== returning) direction = outbound ? 'outbound' : 'return';
  }
  const eligible = person && (card.kind !== 'toll' || (direction ? person[direction] === TRANSPORT.driver
    : person.outbound === TRANSPORT.driver || person.return === TRANSPORT.driver));
  return { personIndex: eligible ? people.indexOf(person) : null, direction: eligible ? direction : null, attachmentOnly,
    needsAssignment: !eligible || (directional && !direction) };
}
