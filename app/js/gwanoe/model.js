import { bankByCode } from '../gwannae/banks.js';
import { personKey } from '../gwannae/model.js';
import { assignEvidence } from './evidence.js';
import { calculateTravel, dayKey, regionFromPlace, TRANSPORT } from './rules.js';

export const DIRECTIONS = ['outbound', 'return'];
export const DIRECTION_LABEL = { outbound: '가는 편', return: '오는 편' };
export const MODE_LABEL = { transit: '기차·버스', driver: '자가용 운전', passenger: '자가용 동승', official: '관용차' };
export const EVIDENCE_LABEL = { rail: '철도', bus: '버스', toll: '통행료', lodging: '숙박', other: '기타' };
export const REGION_LABEL = { seoul: '서울', metropolitan: '광역시', other: '그 외' };
export const isTicket = card => card.kind === 'rail' || card.kind === 'bus';
export const isDirectional = card => isTicket(card) || card.kind === 'toll';
export const noFare = mode => mode === TRANSPORT.passenger || mode === TRANSPORT.official;
export const money = amount => (amount ?? 0).toLocaleString('ko-KR') + '원';
const clock = date => date ? dayKey(date) + 'T' + date.toTimeString().slice(0, 5) : '';

export function newTrip(parsed, settings = {}) {
  const organization = parsed.people.find(person => person.organization)?.organization || '';
  const team = settings.teamsByOrg?.[organization] || organization || settings.teamName || settings.dept || '';
  const checker = settings.checkersByTeam?.[team] || (team === settings.dept
    ? { name: settings.checkerName, title: settings.checkerTitle } : {});
  const { region, certain } = regionFromPlace(parsed.place);
  const people = (parsed.people.length ? parsed.people : [{}]).map((person, index) => {
    const name = person.name || '';
    const remembered = Object.hasOwn(settings.people || {}, personKey({ ...person, name })) ? settings.people[personKey({ ...person, name })] : {};
    const mode = person.car ? TRANSPORT.official : TRANSPORT.transit;
    return {
      key: String(index), empId: person.empId || '', name, organization: person.organization || '',
      title: remembered.grade || person.title || '', grade: person.grade || '제2호', gradeUnknown: !person.grade,
      start: clock(person.start ?? parsed.start), end: clock(person.end ?? parsed.end),
      outbound: mode, return: mode, carUnknown: person.car == null, bankCode: remembered.bankCode || '',
      bankText: remembered.bankShort || '', account: remembered.account || '', choices: {}, touched: {}, notes: {}
    };
  });
  return { place: parsed.place, purpose: parsed.purpose, start: clock(parsed.start), end: clock(parsed.end),
    region, regionCertain: certain, regionEdited: false, organization, team, checker: { ...checker }, people,
    cards: [], pageIndexes: parsed.pageIndexes };
}

export function rememberTrip(app, trip, previous = null) {
  const settings = app.settings.gwannae || {};
  const people = { ...settings.people };
  let changed = false;
  for (const person of trip.people) {
    const key = personKey(person);
    if (!key) continue;
    const before = previous?.people.find(item => item.key === person.key && personKey(item) === key);
    const bank = bankByCode(person.bankCode);
    const prior = Object.hasOwn(people, key) ? people[key] : {};
    const update = {};
    if (!before || before.title !== person.title) update.grade = person.title;
    if (!before || before.account !== person.account) update.account = person.account;
    if (!before || before.bankCode !== person.bankCode) Object.assign(update, {
      bankCode: bank?.code || '', bankShort: bank?.short || '', bankFull: bank?.full || ''
    });
    if (!Object.keys(update).length) continue;
    changed = true;
    Object.defineProperty(people, key, { enumerable: true, configurable: true, writable: true, value: {
      ...prior, ...update
    } });
  }
  const { team, organization, checker } = trip;
  const patch = changed ? { people } : {};
  if (!previous || team !== previous.team) Object.assign(patch, {
    teamName: team, teamsByOrg: { ...settings.teamsByOrg, [organization]: team }
  });
  if (!previous || team !== previous.team || JSON.stringify(checker) !== JSON.stringify(previous.checker)) {
    patch.checkersByTeam = { ...settings.checkersByTeam, [team]: checker };
  }
  if (Object.keys(patch).length) app.saveSetting('gwannae', { ...settings, ...patch });
}

const placeNames = place => [place, ...place.split(/\s+/).filter(part => /역$|터미널$/.test(part))];

export function reassignCards(trip) {
  const destinations = placeNames(trip.place);
  const workplaces = placeNames(trip.organization).concat(placeNames(trip.team));
  for (const card of trip.cards) {
    if (card.manual) continue;
    const result = assignEvidence(card, trip, { destinations, workplaces });
    card.personKey = trip.people[result.personIndex]?.key ?? null;
    card.direction = result.direction;
  }
}

function legFor(person, direction, cards) {
  const tickets = cards.filter(card => card.direction === direction && isTicket(card));
  const tolls = cards.filter(card => card.direction === direction && card.kind === 'toll');
  const main = [...tickets].sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))[0];
  const route = tickets.length ? tickets : tolls;
  return { direction, mode: person[direction], tickets, tolls,
    kind: main?.kind, from: route.find(card => card.from)?.from || '',
    to: route.findLast(card => card.to)?.to || '', date: route.find(card => card.date)?.date || dayKey(direction === 'outbound' ? person.start : person.end),
    paid: tickets.reduce((sum, card) => sum + (card.amount ?? 0), 0) };
}

function calculate(trip, person, legs, lodging) {
  const args = {
    start: person.start, end: person.end, grade: person.grade, region: trip.region,
    outbound: person.outbound, return: person.return,
    fares: Object.fromEntries(legs.map(leg => [leg.direction, leg.tickets.map(card => card.amount)])),
    receipts: lodging.map(card => card.amount)
  };
  const defaults = calculateTravel(args);
  const overrides = {};
  let paidMeals;
  for (const [key, choice] of Object.entries(person.choices)) {
    if (choice.manual || key === 'lodging') overrides[key] = choice.amount;
    else if (key === 'meals') paidMeals = choice.meals;
    else if (defaults.recommendations[key]?.some(item => item.amount === choice.amount)) overrides[key] = choice.amount;
  }
  return calculateTravel({ ...args, overrides, paidMeals });
}

export function buildSheet(trip) {
  const rows = trip.people.map(person => {
    const cards = trip.cards.filter(card => card.personKey === person.key);
    const legs = DIRECTIONS.map(direction => legFor(person, direction, cards));
    const lodging = cards.filter(card => card.kind === 'lodging');
    const calc = calculate(trip, person, legs, lodging);
    legs[0].claim = calc.outboundFare;
    legs[1].claim = calc.returnFare;
    const bank = bankByCode(person.bankCode);
    const other = cards.filter(card => card.kind === 'other' || ((card.kind === 'toll' || isTicket(card) && card.direction) &&
      !legs.some(leg => leg.direction === card.direction &&
        (card.kind === 'toll' ? leg.mode === TRANSPORT.driver : leg.mode === TRANSPORT.transit))) ||
      (card.kind === 'lodging' && !calc.lodging));
    const organization = !person.organization || person.organization === trip.organization ? trip.team : person.organization;
    return { ...person, organization, calc, legs, lodging, other, amount: calc.total,
      bankShort: bank?.short || person.bankText, bankFull: bank?.full || '' };
  });
  return { trip, rows, month: Number(dayKey(trip.start).slice(5, 7)),
    unassigned: trip.cards.filter(card => !trip.people.some(person => person.key === card.personKey) ||
      (isDirectional(card) && !card.direction && card.kind !== 'toll')) };
}

export function missingItems({ rows, unassigned }) {
  const warnings = [];
  for (const row of rows) {
    if (row.legs.some(leg => leg.mode === TRANSPORT.transit ? !leg.tickets.length : leg.mode === TRANSPORT.driver && leg.claim == null)) {
      warnings.push(row.name + ' 운임 증빙이 없어요');
    }
    if (!row.account.trim()) warnings.push(row.name + ' 계좌가 비어 있어요');
  }
  if (unassigned.length) warnings.push('붙일 곳을 고르지 않은 증빙이 있어요');
  return warnings;
}

export function legNote(row, leg) {
  if (row.notes[leg.direction] !== undefined) return row.notes[leg.direction];
  if (leg.mode === TRANSPORT.driver && leg.claim != null) return '자가용 이용 · 같은 구간 운임 ' + money(leg.claim) + '으로 갈음';
  if (leg.mode === TRANSPORT.transit && leg.claim != null && leg.claim < leg.paid) {
    return '결제 ' + money(leg.paid) + ' 중 ' + money(leg.claim) + ' 청구';
  }
  return '';
}
