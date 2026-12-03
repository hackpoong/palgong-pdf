// CustForm 시트 「은행코드_참고자료」 A2:A78 (77개) 기준 은행 표

const PRIORITY_CODES = [
  '031', // iM뱅크
  '011', // 농협은행
  '004', // 국민은행
  '088', // 신한은행
  '020', // 우리은행
  '081', // KEB하나은행
  '003', // 기업은행
  '071', // 우체국
  '090', // 카카오뱅크
  '092', // 토스뱅크
  '045', // 새마을금고중앙회
  '048', // 신협
];

const SHORT_OVERRIDES = {
  '031': 'iM뱅크',
  '081': '하나은행',
  '045': '새마을금고',
  '051': '기타 외국계은행',
};

const RAW_BANKS = [
  '001:한국은행',
  '002:산업은행',
  '003:기업은행',
  '004:국민은행',
  '007:수협은행',
  '008:수출입은행',
  '011:농협은행',
  '012:지역 농축협',
  '020:우리은행',
  '023:SC제일은행',
  '027:한국씨티은행',
  '031:iM뱅크(구)대구은행',
  '032:부산은행',
  '034:광주은행',
  '035:제주은행',
  '037:전북은행',
  '039:경남은행',
  '045:새마을금고중앙회',
  '048:신협',
  '050:상호저축은행',
  '051:기타 외국계은행(중국 교통은행 등)',
  '052:모간스탠리은행',
  '054:HSBC은행',
  '055:도이치은행',
  '057:제이피모간체이스은행',
  '058:미즈호은행',
  '059:미쓰비시도쿄UFJ은행',
  '060:BOA은행',
  '061:비엔피파리바은행',
  '062:중국공상은행',
  '063:중국은행',
  '064:산림조합중앙회',
  '065:대화은행',
  '067:중국건설은행',
  '071:우체국',
  '076:신용보증기금',
  '077:기술보증기금',
  '081:KEB하나은행',
  '088:신한은행',
  '089:케이뱅크',
  '090:카카오뱅크',
  '092:토스뱅크',
  '093:한국주택금융공사',
  '094:서울보증보험',
  '209:유안타증권',
  '218:KB증권',
  '221:상상인증권',
  '223:리딩투자증권',
  '224:BNK투자증권',
  '225:IBK투자증권',
  '226:KB증권',
  '227:KTB투자증권',
  '238:미래에셋증권',
  '240:삼성증권',
  '243:한국투자증권',
  '247:NH투자증권',
  '261:교보증권',
  '262:하이투자증권',
  '263:현대차투자증권',
  '264:키움증권',
  '265:이베스트투자증권',
  '266:SK증권',
  '267:대신증권',
  '268:메리츠종합금융증권',
  '269:한화투자증권',
  '270:하나금융투자',
  '271:토스증권',
  '278:신한금융투자',
  '279:DB금융투자',
  '280:유진투자증권',
  '287:메리츠종합금융증권',
  '288:카카오페이증권',
  '289:NH투자증권',
  '290:부국증권',
  '291:신영증권',
  '292:케이프투자증권',
  '294:우리투자증권',
];

const priorityMap = new Map(PRIORITY_CODES.map((c, idx) => [c, idx + 1]));
let restOrder = PRIORITY_CODES.length + 1;

export const BANKS = RAW_BANKS.map((full) => {
  const colon = full.indexOf(':');
  const code = full.slice(0, colon);
  const label = full.slice(colon + 1);
  const short = SHORT_OVERRIDES[code] ?? label;
  const order = priorityMap.get(code) ?? restOrder++;
  return { code, full, short, order };
}).sort((a, b) => a.order - b.order);

const BY_CODE = new Map(BANKS.map((b) => [b.code, b]));

const ALIASES = new Map([
  ['대구은행', '031'],
  ['구대구은행', '031'],
  ['im뱅크', '031'],
  ['아이엠뱅크', '031'],
  ['농협', '011'],
  ['nh농협', '011'],
  ['nh농협은행', '011'],
  ['국민', '004'],
  ['kb국민', '004'],
  ['kb국민은행', '004'],
  ['신한', '088'],
  ['우리', '020'],
  ['하나', '081'],
  ['keb하나', '081'],
  ['keb하나은행', '081'],
  ['기업', '003'],
  ['ibk기업', '003'],
  ['ibk기업은행', '003'],
  ['우체국', '071'],
  ['카카오', '090'],
  ['토스', '092'],
  ['새마을', '045'],
  ['새마을금고', '045'],
  ['신협', '048'],
  ['수협', '007'],
  ['산업', '002'],
  ['kdb산업은행', '002'],
  ['제일은행', '023'],
  ['sc제일', '023'],
  ['씨티', '027'],
  ['씨티은행', '027'],
  ['부산', '032'],
  ['광주', '034'],
  ['제주', '035'],
  ['전북', '037'],
  ['경남', '039'],
  ['케이뱅크', '089'],
  ['k뱅크', '089'],
  ['농축협', '012'],
]);

function norm(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[\s()]/g, '');
}

/** 3자리 은행 코드로 은행을 찾는다. */
export function bankByCode(code) {
  const digits = String(code ?? '').trim();
  if (!/^\d{1,3}$/.test(digits)) return null;
  return BY_CODE.get(digits.padStart(3, '0')) ?? null;
}

/** 짧은 이름·전체 이름·코드 어느 것으로도 은행을 찾는다. */
export function findBank(text, { exact = false } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  if (/^\d{1,3}$/.test(raw)) return bankByCode(raw);

  const codePrefix = raw.match(/^(\d{1,3})\s*:/);
  if (codePrefix) {
    const exactFull = BANKS.find((b) => b.full === raw);
    if (exactFull) return exactFull;
    return bankByCode(codePrefix[1]);
  }

  const key = norm(raw);
  const aliasCode = ALIASES.get(key);
  if (aliasCode) return bankByCode(aliasCode);

  for (const bank of BANKS) {
    if (norm(bank.short) === key || norm(bank.full) === key) return bank;
    const afterColon = bank.full.slice(bank.full.indexOf(':') + 1);
    if (norm(afterColon) === key) return bank;
  }

  if (exact) return null;
  for (const bank of BANKS) {
    if (norm(bank.short).includes(key) || norm(bank.full).includes(key)) return bank;
  }
  return null;
}

export function validateAccount(value) {
  if (typeof value !== 'string' || /[^0-9-]/.test(value)) return false;
  const digits = value.replace(/-/g, '').length;
  return digits >= 10 && digits <= 16;
}

export function splitBankAccount(value) {
  const match = String(value ?? '').trim().match(/^(.+?)\s+([\d-][\d\s-]*)$/);
  if (!match) return null;
  const bank = findBank(match[1], { exact: true });
  return bank ? { bank, account: match[2].replace(/\s/g, '') } : null;
}

export function searchBanks(query) {
  const key = norm(query);
  if (!key) return [...BANKS];
  const prefix = [], contains = [];
  for (const bank of BANKS) {
    const names = [bank.short, bank.full.slice(4), bank.code].map(norm);
    for (const [alias, code] of ALIASES) if (code === bank.code) names.push(alias);
    if (names.some(name => name.startsWith(key))) prefix.push(bank);
    else if (names.some(name => name.includes(key))) contains.push(bank);
  }
  return [...prefix, ...contains];
}
