// 관내출장 서류: 계산(순수 함수). 화면·PDF·엑셀이 모두 이 결과를 쓴다.
// 규칙(사용자 확정, 2026-11-27)
//  - 대상: 근무지내 + 결재완료 + 대상 월(그 밖의 건은 기본 제외, 체크하면 포함)
//  - 건마다 4시간 이상 20,000 / 미만 10,000, 관용차 −10,000(0 미만은 0)
//  - 같은 날 합계는 하루 한도(기본 20,000)까지. 일수 칸은 건수, 출장일자는 날짜를 한 번만
//  - 일반 상한(기본 없음), 상시출장자: 건수 ≥ 기준(15)이면 상한(220,000), 미만이면 건수/기준×상한(10원 단위 버림), 관용차 감액 없음

export const RATE_OVER4 = 20000, RATE_UNDER4 = 10000, CAR_DEDUCT = 10000, MIN_OVER4 = 240;

export const DEFAULTS = {
  dept: '', checkerTitle: '', checkerName: '',
  dailyCap: 20000, generalCap: 0 /* 0 = 없음 */, regularCap: 220000, regularThreshold: 15,
  orientation: 'portrait'
};

// 직급명 끝말 → 급수(긴 말부터). 괄호(「(일반임기제)」)는 떼고 본다.
const GRADE_SUFFIX = [['부이사관', 3], ['관리관', 1], ['이사관', 2], ['서기관', 4], ['사무관', 5], ['주사보', 7], ['주사', 6], ['서기보', 9], ['서기', 8]];
export function gradeOf(title) {
  const t = (title || '').replace(/\(.*?\)|\s+/g, '');
  for (const [suf, n] of GRADE_SUFFIX) if (t.endsWith(suf)) return n + '급';
  return t;
}
export const gradeNum = grade => { const m = (grade || '').match(/\d+/); return m ? +m[0] : 99; };

export const personKey = t => t.empId || t.name;
export const isValid = t => t.kind.replace(/\s+/g, '') === '근무지내' && t.status.replace(/\s+/g, '') === '결재완료';
const ym = d => d.getFullYear() * 100 + d.getMonth() + 1;
export const dateKey = d => ym(d) * 100 + d.getDate();

// 들어 있는 달(건수 많은 순)
export function monthsIn(trips) {
  const c = new Map();
  for (const t of trips) c.set(ym(t.start), (c.get(ym(t.start)) || 0) + 1);
  return [...c].map(([k, count]) => ({ year: Math.floor(k / 100), month: k % 100, count })).sort((a, b) => b.count - a.count || (b.year * 100 + b.month) - (a.year * 100 + a.month));
}

// 대상 월의 사람·날짜 정리. people 순서는 처음 나온 순.
export function buildMonth(trips, year, month) {
  const key = year * 100 + month;
  return buildPeople(trips, t => ym(t.start) === key ? t.start.getDate() : null);
}

export function buildPeople(trips, dayOf = t => dateKey(t.start)) {
  const people = new Map();
  trips.forEach((t, i) => {
    const day = dayOf(t);
    if (day == null) return;
    const k = personKey(t);
    if (!people.has(k)) people.set(k, { key: k, name: t.name, empId: t.empId, title: t.title, grade: gradeOf(t.title), first: i, days: new Map() });
    const p = people.get(k);
    if (!p.days.has(day)) p.days.set(day, []);
    p.days.get(day).push(t);
  });
  for (const p of people.values()) for (const list of p.days.values()) list.sort((a, b) => a.start - b.start);
  return [...people.values()];
}

// 처음 고른 상태: 근무지내·결재완료 건(건 단위로 고른다 — 하루 2건이면 하나만 뺄 수 있다)
export function defaultChecked(person) {
  const set = new Set();
  for (const list of person.days.values()) for (const t of list) if (isValid(t)) set.add(t);
  return set;
}

// 그 날 상태: 'on' 전부 · 'off' 없음 · 'mixed' 일부
export function dayState(list, checked) {
  const n = list.filter(t => checked.has(t)).length;
  return n === 0 ? 'off' : n === list.length ? 'on' : 'mixed';
}

// 고른 건을 날짜별로. 근무지외·미결재 건을 일부러 넣은 날은 forced
export function countedTrips(person, checked) {
  const out = [];
  for (const [day, list] of [...person.days].sort((a, b) => a[0] - b[0])) {
    const trips = list.filter(t => checked.has(t));
    if (trips.length) out.push({ day, trips, forced: trips.some(t => !isValid(t)) });
  }
  return out;
}

const tripAmount = t => Math.max(0, (t.minutes >= MIN_OVER4 ? RATE_OVER4 : RATE_UNDER4) - (t.car ? CAR_DEDUCT : 0));

// 한 사람 계산
export function computePerson(person, checked, pref, cfg, formatDates = days => days.join(', ')) {
  const days = countedTrips(person, checked);
  let total = 0, over = 0, under = 0, car = 0, gross = 0, dailyCut = 0;
  const cutDays = [];
  for (const { day, trips } of days) {
    let dayGross = 0;
    for (const t of trips) {
      total++;
      if (t.minutes >= MIN_OVER4) over++; else under++;
      if (t.car) car++;
      dayGross += tripAmount(t);
    }
    gross += dayGross;
    if (cfg.dailyCap > 0 && dayGross > cfg.dailyCap) { dailyCut += dayGross - cfg.dailyCap; cutDays.push(day); }
  }
  const dates = formatDates(days.map(d => d.day));
  let amount, capped = false;
  if (pref.regular) {
    const thr = cfg.regularThreshold || 15;
    amount = total >= thr ? cfg.regularCap : Math.floor(total / thr * cfg.regularCap / 10) * 10;
  } else {
    amount = gross - dailyCut;
    if (cfg.generalCap > 0 && amount > cfg.generalCap) { amount = cfg.generalCap; capped = true; }
  }
  return { dates, total, over, under, car, gross, dailyCut, cutDays, amount, capped, raw: gross - dailyCut, forcedDays: days.filter(d => d.forced).map(d => d.day) };
}

const spaced = name => Array.from((name || '').replace(/\s+/g, '')).join(' ');

export function orderRows(rows, manualOrder = []) {
  const positions = new Map(manualOrder.map((key, index) => [key, index]));
  const sorted = [...rows].sort((a, b) => Number(Boolean(b.sosok)) - Number(Boolean(a.sosok)) || gradeNum(a.grade) - gradeNum(b.grade) || a.first - b.first);
  for (const group of [true, false]) {
    const indexes = sorted.flatMap((row, i) => Boolean(row.sosok) === group && positions.has(row.key) ? [i] : []);
    const ordered = indexes.map(i => sorted[i]).sort((a, b) => positions.get(a.key) - positions.get(b.key));
    indexes.forEach((index, i) => { sorted[index] = ordered[i]; });
  }
  return sorted;
}

// 날짜 줄: 출장월의 다음 달(12월분은 12월 그대로 — 엑셀 규칙)
export function defaultDateText(year, month) {
  return month === 12 ? `${year}.  12.` : `${year}.  ${month + 1}.`;
}

// 화면 상태 → 명세서 데이터(PDF·엑셀 공용)
// st: { year, month, people(buildMonth 결과), checked: Map(key→Set), prefs: Map(key→pref), notes: Map(key→text), cfg, dateText }
export function buildSheet(st) {
  const { cfg } = st;
  const rows = orderRows(st.people.map(p => {
    const pref = st.prefs.get(p.key) || {};
    const r = computePerson(p, st.checked.get(p.key) || new Set(), pref, cfg, st.formatDates);
    return {
      key: p.key, first: p.first,
      // 직위를 적으면 별도소속(국·과장 등 — 소속 칸에 따로 표시)
      sosok: (pref.sosokText || '').trim() || null,
      grade: (pref.grade || '').trim() || p.grade, name: p.name,
      dates: r.dates, total: r.total, over: r.over, under: r.under, car: r.car,
      amount: r.amount, regular: !!pref.regular, dailyCut: pref.regular ? 0 : r.dailyCut,
      bankShort: pref.bankShort || '', bankFull: pref.bankFull || '', account: (pref.account || '').trim(),
      note: (st.notes.get(p.key) || '').trim(), calc: r
    };
  }).filter(r => r.total > 0), st.manualOrder);
  const portrait = cfg.orientation !== 'landscape';
  return {
    year: st.year, month: st.month,
    title: st.title ?? `${st.month}월 여비 지급 명세서`,
    dept: (cfg.dept || '').trim(),
    checkerTitle: (cfg.checkerTitle || '').trim(),
    checkerNameSpaced: spaced(cfg.checkerName),
    dateText: st.editedDateText ?? (st.dateText || defaultDateText(st.year, st.month)),
    orientation: portrait ? 'portrait' : 'landscape',
    minRows: portrait ? 8 : 6,
    dailyCap: cfg.dailyCap, generalCap: cfg.generalCap > 0 ? cfg.generalCap : null,
    regularCap: cfg.regularCap, regularThreshold: cfg.regularThreshold || 15,
    rows,
    totalAmount: rows.reduce((s, r) => s + r.amount, 0)
  };
}

const md = d => `${d.getMonth() + 1}/${d.getDate()}`;

// 주의 표시(알리기만 하고 막지 않는다)
export function warningsFor(trips, st, sheet) {
  const out = [];
  const key = st.year * 100 + st.month;
  const inMonth = trips.filter(t => ym(t.start) === key);
  const outside = inMonth.filter(t => t.kind.replace(/\s+/g, '') !== '근무지내');
  const unapproved = inMonth.filter(t => t.status.replace(/\s+/g, '') !== '결재완료');
  const who = list => [...new Set(list.map(t => `${t.name} ${md(t.start)}`))].slice(0, 6).join(', ') + (list.length > 6 ? ' 등' : '');
  if (outside.length) out.push({ kind: 'outside', text: `근무지외 출장 ${outside.length}건이 섞여 있어 기본으로 뺐습니다 (${who(outside)})` });
  if (unapproved.length) out.push({ kind: 'status', text: `결재완료가 아닌 출장 ${unapproved.length}건이 있어 기본으로 뺐습니다 (${who(unapproved)})` });
  const others = trips.length - inMonth.length;
  if (others) {
    const months = monthsIn(trips).filter(m => m.year * 100 + m.month !== key).map(m => `${m.month}월 ${m.count}건`).join(', ');
    out.push({ kind: 'month', text: `다른 달 출장(${months})은 뺐습니다. 대상 월은 위에서 바꿀 수 있습니다` });
  }
  // 자료가 월초~월말을 다 덮는지(파일 전체의 첫날·마지막 날 기준)
  // 빠진 앞뒤 날짜 중 평일(월~금)이 있을 때만 알린다(주말은 출장이 없을 수 있음).
  if (trips.length) {
    const times = trips.map(t => t.start.getTime());
    const first = new Date(Math.min(...times)), last = new Date(Math.max(...times));
    const lastDay = new Date(st.year, st.month, 0).getDate();
    const weekdayIn = (from, to) => {
      for (let d = from; d <= to; d++) { const w = new Date(st.year, st.month - 1, d).getDay(); if (w > 0 && w < 6) return true; }
      return false;
    };
    if (ym(first) === key && first.getDate() > 1 && weekdayIn(1, first.getDate() - 1)) {
      out.push({ kind: 'range', text: `${st.month}월 ${first.getDate()}일 이전 자료가 없습니다. 인사랑에서 월초(1일)부터 조회했는지 확인하세요` });
    }
    if (ym(last) === key && last.getDate() < lastDay && weekdayIn(last.getDate() + 1, lastDay)) {
      out.push({ kind: 'range', text: `${st.month}월 ${last.getDate()}일 이후 자료가 없습니다. 인사랑에서 월말까지 조회했는지 확인하세요` });
    }
  }
  const forced = sheet.rows.filter(r => r.calc.forcedDays.length);
  if (forced.length) out.push({ kind: 'forced', text: `근무지외·미결재 출장을 직접 넣었습니다: ${forced.map(r => `${r.name} ${r.calc.forcedDays.join('·')}일`).join(', ')}` });
  const cut = sheet.rows.filter(r => r.dailyCut > 0);
  if (cut.length) out.push({ kind: 'daily', text: `하루 한도(${sheet.dailyCap.toLocaleString()}원)를 넘어 줄인 날: ${cut.map(r => `${r.name} ${r.calc.cutDays.join('·')}일(−${r.dailyCut.toLocaleString()})`).join(', ')}` });
  const noAccount = sheet.rows.filter(r => r.amount > 0 && (!r.account || !r.bankFull));
  if (noAccount.length) out.push({ kind: 'account', text: `입금계좌가 비어 있습니다: ${noAccount.map(r => r.name).join(', ')}` });
  return out;
}
