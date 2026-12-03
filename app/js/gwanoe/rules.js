const RATES = [
  { from: '2023-03-02', daily: 25000, meals: 25000 },
  { from: '2026-05-11', lodging: { seoul: 100000, metropolitan: 80000, other: 70000 } }
];

const REGIONS = { seoul: '서울', metropolitan: '광역시', other: '그 외' };
const DIRECTIONS = ['outbound', 'return'];
export const TRANSPORT = Object.freeze({ transit: 'transit', driver: 'driver', passenger: 'passenger', official: 'official' });

export function regionFromPlace(place = '') {
  if (/(?:^|[^가-힣])서울(?:특별시|시|[^가-힣]|$)/.test(place)) return { region: 'seoul', certain: true };
  if (/(?:^|[^가-힣])(?:(?:부산|대구|인천|대전|울산)(?:광역시|시|[^가-힣]|$)|광주광역시)/.test(place)
    || /^광주(?:[^가-힣]|$)/.test(place)) return { region: 'metropolitan', certain: true };
  return { region: 'other', certain: /도(?:\s|$)|[가-힣]+(?:시|군)(?:\s|$)/.test(place) };
}

// Date의 현지 날짜를 쓰되 날짜 차는 UTC 자정으로 계산한다.
export function dayKey(value) {
  if (value instanceof Date && Number.isFinite(+value)) {
    return [value.getFullYear(), value.getMonth() + 1, value.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  }
  if (typeof value !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value);
  if (!m) return '';
  const key = m[0].slice(0, 10), date = new Date(`${key}T00:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === key ? key : '';
}

export function ratesFor(start) {
  const date = dayKey(start);
  const rates = Object.assign({}, ...RATES.filter(rule => rule.from <= date).map(({ from, ...values }) => values));
  if (rates.lodging) rates.lodging = { ...rates.lodging };
  return rates;
}

const option = (amount, reason = '') => ({ amount, reason, label: `${amount.toLocaleString('ko-KR')}원${reason ? ` (${reason})` : ''}` });
const validAmount = value => Number.isSafeInteger(value) && value >= 0;
const withoutDuplicates = options => options.filter((item, i) => options.findIndex(other => other.amount === item.amount) === i);

function fareOptions(mode, amounts) {
  const zero = option(0, '미지급');
  if (mode === TRANSPORT.driver) return [];
  if (mode === TRANSPORT.passenger || mode === TRANSPORT.official) return [zero];
  const tickets = amounts.filter(validAmount), singles = tickets.map(amount => option(amount, '승차권'));
  const sum = tickets.reduce((total, value) => total + value, 0);
  const combined = tickets.length > 1 ? [option(sum, `승차권 ${tickets.length}장`)] : [];
  return withoutDuplicates([...combined, ...singles, zero]);
}

function dailyOptions(days, daily, carDays) {
  if (!days || daily == null) return [option(0)];
  const forDays = count => option(daily * (days - count / 2), count ? `관용차 ${count}일 절반` : `${days}일`);
  return withoutDuplicates([forDays(carDays), forDays(0),
    ...Array.from({ length: days - 1 }, (_, i) => forDays(i + 1)), option(daily * days / 2, '모두 절반'), option(0)]);
}

function lodgingOptions({ nights, caps, region, grade, receipts, claimLodging }) {
  const zero = option(0, '청구 안 함');
  if (!nights) return { options: [zero], cap: null, receipt: null };
  const receipt = receipts.filter(validAmount).reduce((total, value) => total + value, 0);
  const limit = caps?.[region], cap = grade === '제1호' || limit == null ? null : limit * nights;
  const maximums = cap == null ? [] : [region, ...Object.keys(REGIONS).filter(key => key !== region)]
    .map(key => option(caps[key] * nights, `${REGIONS[key]} 상한 ${nights}박`));
  const actual = receipt ? [option(receipt, '영수증')] : [];
  const recommended = claimLodging && receipt && (grade === '제1호' || cap != null)
    ? (cap != null && receipt > cap ? maximums[0] : actual[0]) : zero;
  return { options: withoutDuplicates([recommended, ...actual, ...maximums, zero]), cap, receipt };
}

// 금액은 숫자(원), 날짜는 Date 또는 YYYY-MM-DD, 증빙은 방향별 승차권 및 숙박 결제액 배열이다.
// 첫 추천을 기본값으로 쓰며, overrides에는 사용자가 직접 입력한 원 단위 값만 담는다.
export function calculateTravel({ start, end, grade = '제2호', place = '', region = regionFromPlace(place).region,
  car = false, outbound = car ? TRANSPORT.official : TRANSPORT.transit,
  return: returning = car ? TRANSPORT.official : TRANSPORT.transit, fares = {}, receipts = [],
  claimLodging = true, paidMeals, overrides = {} } = {}) {
  const first = dayKey(start), last = dayKey(end);
  const days = first && last && first <= last ? (Date.parse(last) - Date.parse(first)) / 86400000 + 1 : 0;
  const nights = Math.max(0, days - 1);
  const rates = ratesFor(first);
  const modes = { outbound, return: returning };
  const carDays = Math.min(days, DIRECTIONS.filter(direction => modes[direction] === TRANSPORT.official).length);
  const maxMeals = days * 3;
  const meals = rates.meals == null || !days ? [option(0, '0끼')] : Array.from({ length: maxMeals + 1 }, (_, i) => {
    const k = maxMeals - i;
    return { ...option(Math.floor(rates.meals * k / 30) * 10, `${k}끼`), meals: k };
  });
  const lodging = lodgingOptions({ nights, caps: rates.lodging, region, grade, receipts, claimLodging });
  const recommendations = {
    outbound: fareOptions(outbound, fares.outbound ?? []), return: fareOptions(returning, fares.return ?? []),
    daily: dailyOptions(days, rates.daily, carDays), meals, lodging: lodging.options
  };
  const chosen = key => validAmount(overrides[key]) ? overrides[key] : recommendations[key][0]?.amount ?? null;
  const fareFor = direction => [TRANSPORT.passenger, TRANSPORT.official].includes(modes[direction]) ? 0 : chosen(direction);
  const outboundFare = fareFor('outbound'), returnFare = fareFor('return');
  const fare = (outboundFare ?? 0) + (returnFare ?? 0);
  const daily = chosen('daily');
  const mealCount = Number.isInteger(paidMeals) ? Math.max(0, Math.min(maxMeals, paidMeals)) : maxMeals;
  const meal = overrides.meals != null && validAmount(overrides.meals) ? overrides.meals : meals[maxMeals - mealCount]?.amount ?? 0;
  const lodgingAmount = claimLodging && nights ? chosen('lodging') : 0;
  return { days, nights, carDays, outboundFare, returnFare, fare, daily, meals: meal, lodging: lodgingAmount,
    lodgingReceipt: lodging.receipt, lodgingCap: lodging.cap, total: fare + daily + meal + lodgingAmount, recommendations };
}
