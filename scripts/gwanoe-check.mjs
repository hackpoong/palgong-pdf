import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createEngine } from '../app/js/engine/core.js';
import { text, zipRead } from '../app/js/gwannae/xlsx.js';
import { layoutTravel } from '../app/js/gwanoe/layout.js';
import { buildSheet, newTrip } from '../app/js/gwanoe/model.js';
import { calculateTravel, ratesFor, regionFromPlace, TRANSPORT } from '../app/js/gwanoe/rules.js';
import { documentKind, parseTravelDocument, readTravelDocument } from '../app/js/gwanoe/parse.js';
import { assignEvidence, parseEvidence, readEvidence } from '../app/js/gwanoe/evidence.js';
import { buildTravelForm } from '../app/js/gwanoe/travelform.js';
import { mupdf, makeTextPdf, makeScanPdf } from './testlib.mjs';

const same = (ok, actual, expected, name) => {
  try { assert.deepEqual(actual, expected); ok(true, name); }
  catch (error) { ok(false, name, error.message); }
};

function makeReportPdf() {
  const rows = [
    ['성명', '직급', '구분', '공무용차량', '출장목적', '출장시작일시', '출장종료일시', '총출장시간', '여비등급', '출장지', '결재상태'],
    ['가푸름', '연구원', '근무지외', '미사용', '유리 공예 조사', '2026-08-17 09:05', '2026-08-18 15:25', '2일', '제2호', '가람 전시관', '결재완료'],
    ['나모래', '조사원', '근무지외', '사용', '유리 공예 조사', '2026-08-17 09:05', '2026-08-18 15:25', '2일', '제1호', '가람 전시관', '결재완료'],
    ['다나래', '관리원', '근무지내', '사용', '표본 정리', '2026-08-17 09:05', '2026-08-17 11:25', '2시간', '제2호', '하늬 공방', '결재완료'],
    ['', '조사원', '근무지외', '', '표본 확인', '2026-08-19 10:40', '', '', '', '나루 전시관', '결재완료']
  ];
  const widths = [60, 65, 75, 80, 115, 130, 130, 88, 70, 98, 75];
  const doc = new mupdf.PDFDocument(), resources = doc.newDictionary(), fonts = doc.newDictionary();
  const font = new mupdf.Font('Malgun', fs.readFileSync('C:/Windows/Fonts/malgun.ttf'));
  fonts.put('F1', doc.addFont(font));
  resources.put('Font', fonts);
  const line = (s, x, y) => `1 0 0 1 ${x} ${y} Tm <${[...s].map(c => font.encodeCharacter(c).toString(16).padStart(4, '0')).join('')}> Tj`;
  const w = 1030, h = 320;
  const content = ['BT /F1 14 Tf', line('출장내역서', 470, 290)];
  rows.forEach((row, y) => {
    let x = 25;
    row.forEach((s, i) => {
      const extent = [...s].reduce((sum, c) => sum + font.advanceGlyph(font.encodeCharacter(c)) * 14, 0);
      if (s) content.push(line(s, x + (widths[i] - extent) / 2, 250 - y * 44));
      x += widths[i];
    });
  });
  doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, resources, [...content, 'ET'].join('\n')));
  const bytes = doc.saveToBuffer('compress=yes');
  try { return bytes.asUint8Array().slice(); }
  finally { bytes.destroy(); doc.destroy(); font.destroy(); }
}

async function withWindowsOcr(run) {
  const root = process.env.ONPDF_USERDATA || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const temp = fs.mkdtempSync(path.join(root, 'gwanoe-ocr-'));
  const script = path.resolve(import.meta.dirname, '../resources/ocr.ps1');
  const proc = spawn(`${process.env.SystemRoot || 'C:/Windows'}/System32/WindowsPowerShell/v1.0/powershell.exe`,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exited = new Promise(resolve => { proc.once('error', resolve); proc.once('close', resolve); });
  let seq = 0;
  const recognize = async bytes => {
    const id = ++seq, png = bytes && path.join(temp, `${id}.png`);
    if (png) fs.writeFileSync(png, Buffer.from(bytes), { flag: 'wx' });
    try {
      if (proc.exitCode != null) return { ok: false, available: false };
      proc.stdin.write(JSON.stringify({ id, png }) + '\n');
      const line = await replies.next();
      return line.done ? { ok: false, available: false } : JSON.parse(line.value);
    } finally { if (png) fs.unlinkSync(png); }
  };
  proc.stdin.on('error', () => {});
  const timer = setTimeout(() => proc.kill(), 30000);
  try { await run({ recognize }, await recognize()); }
  finally {
    clearTimeout(timer);
    proc.stdin.end();
    await exited;
    fs.rmdirSync(temp);
  }
}

export async function checkGwanoe(ok) {
  const day = { start: '2026-08-17', end: '2026-08-17' };
  const overnight = { ...day, end: '2026-08-18' };
  const official = TRANSPORT.official;
  const values = input => { const result = calculateTravel(input); return [result.days, result.nights, result.daily, result.meals, result.total]; };
  same(ok, values(day), [1, 0, 25000, 25000, 50000], '관외 당일 날짜와 계산');
  same(ok, values(overnight), [2, 1, 50000, 50000, 100000], '관외 1박 2일 날짜와 계산');
  for (const [count, amount] of [[6, 50000], [5, 41660], [4, 33330], [1, 8330], [0, 0]]) {
    same(ok, calculateTravel({ ...overnight, paidMeals: count }).meals, amount, `관외 지급 식사 ${count}끼`);
  }
  const labels = calculateTravel(overnight).recommendations.meals.map(item => item.label);
  same(ok, labels, ['50,000원 (6끼)', '41,660원 (5끼)', '33,330원 (4끼)', '25,000원 (3끼)', '16,660원 (2끼)', '8,330원 (1끼)', '0원 (0끼)'], '관외 식비 추천 전체');
  same(ok, [calculateTravel({ ...overnight, outbound: official }).daily, calculateTravel({ ...overnight, return: official }).daily,
    calculateTravel({ ...day, outbound: official, return: official }).daily, calculateTravel({ ...day, return: official }).daily],
  [37500, 37500, 12500, 12500], '관외 관용차 가는 편·오는 편·당일 일비');
  for (const [region, cap] of [['seoul', 100000], ['metropolitan', 80000], ['other', 70000]]) {
    const result = receipts => calculateTravel({ ...overnight, region, receipts }).lodging;
    same(ok, [result([120500]), result([48100, 17000])], [cap, 65100], `관외 제2호 숙박 상한 초과·이내 ${region}`);
  }
  same(ok, calculateTravel({ ...overnight, receipts: [120500, 15800], grade: '제1호' }).lodging, 136300, '관외 제1호 숙박 실비');
  same(ok, [calculateTravel(overnight).lodging, calculateTravel({ ...overnight, receipts: [76500], claimLodging: false }).lodging,
    calculateTravel({ ...overnight, receipts: [76500], overrides: { lodging: 31000, meals: 4200, daily: 33000 } }).total],
  [0, 0, 68200], '관외 숙박 미청구·일부 청구 및 수기 금액');
  const fare = calculateTravel({ ...day, outbound: TRANSPORT.driver, return: TRANSPORT.passenger,
    fares: { outbound: [13800], return: [9500] }, overrides: { return: 7200 } });
  same(ok, [fare.outboundFare, fare.returnFare, fare.recommendations.outbound.length], [null, 0, 0], '관외 자가용 운전 빈칸과 동승 미지급');
  const tickets = calculateTravel({ ...day, fares: { outbound: [6200, 8300] }, return: TRANSPORT.driver, overrides: { return: 13700 } });
  same(ok, [tickets.fare, tickets.recommendations.outbound.map(item => item.label)],
    [28200, ['14,500원 (승차권 2장)', '6,200원 (승차권)', '8,300원 (승차권)', '0원 (미지급)']], '관외 합계·갈음 운임 추천');
  same(ok, [ratesFor('2023-03-01').daily, ratesFor('2023-03-02').daily, ratesFor('2026-05-10').lodging,
    ratesFor('2026-05-11').lodging.other], [undefined, 25000, undefined, 70000], '관외 시행일별 규칙');
  same(ok, [regionFromPlace('서울특별시 시험관').region, regionFromPlace('울산광역시 시험관').region,
    regionFromPlace('분류불가').certain], ['seoul', 'metropolitan', false], '관외 숙박 지역');

  const engine = createEngine(mupdf);
  function opened(src, bytes, kind = 'pdf') {
    const { sizes, pageCount } = engine.addSource(src, { bytes, kind });
    return Array.from({ length: pageCount }, (_, idx) => {
      const [w, h] = sizes.subarray(idx * 2, idx * 2 + 2);
      const render = (rot = 0) => engine.render({ src, idx, rot, box: [0, 0, ...(rot % 180 ? [h, w] : [w, h])],
        scale: 2400 / Math.max(w, h), png: true }).bytes;
      return { info: engine.pageInfo({ src, idx }), png: render, imagePng: n => engine.extractImage({ src, idx, n }).bytes };
    });
  }
  const draft = makeTextPdf([{ lines: ['기안상신 내역서', '근무지외 출장신청서', '[변경 전]', '1. 출장자: 마바람', '2. 출장지: 옛 공방',
    '[변경 후]', '1. 출 장 자: 소속: 징검다리센터 직급: 연구원 성명: 가푸름', '소속: 둥근달과 직급: 실무원 성명: 나모래',
    '2. 출 장 지: 가람 전시관, 공무용차량 (미사용)', '3. 출장목적: 공예품 조사',
    '4. 출장일시: 2026. 8. 17. 09:05 ~ 2026. 8. 18. 15:25 (2일)', '붙임 출장신청서 끝.'] }]);
  const [draftPage] = opened('draft', draft);
  const parsed = parseTravelDocument(draftPage.info).trips[0];
  same(ok, documentKind(draftPage.info), 'draft', '관외 기안상신 PDF 종류');
  same(ok, [parsed.place, parsed.car, parsed.purpose, parsed.days, parsed.start?.getHours(), parsed.end?.getMinutes(),
    parsed.people.map(({ organization, title, name }) => [organization, title, name])],
  ['가람 전시관', false, '공예품 조사', 2, 9, 25, [['징검다리센터', '연구원', '가푸름'], ['둥근달과', '실무원', '나모래']]], '관외 변경 기안과 출장자 둘');
  same(ok, documentKind('기안상신 내역서\n근무지내 출장신청서'), null, '관내 신청은 관외 안내 제외');
  const report = makeReportPdf(), [reportPage] = opened('report', report);
  const groups = parseTravelDocument(reportPage.info).trips;
  const groupFields = all => all.map(trip => [trip.place, trip.people.map(p => [p.name, p.title, p.grade, p.car]), trip.end?.getDate() ?? null]);
  const expectedGroups = [['가람 전시관', [['가푸름', '연구원', '제2호', false], ['나모래', '조사원', '제1호', true]], 18],
    ['나루 전시관', [['', '조사원', '', null]], null]];
  same(ok, documentKind(reportPage.info), 'report', '인사랑 관외 PDF 종류');
  same(ok, groupFields(groups), expectedGroups, '인사랑 출장 묶기, 관내 제외, 빈 칸 보존');

  const receipts = makeTextPdf([
    { lines: ['승차권 영수증', '이용일자 2026. 8. 17.', '여정정보 노을역 09:30 ▶ 파랑역 11:05', '승객명 가푸름',
      '결제금액 28,340원', '총 영수 금액 28,340원', '거래일 2026. 8. 16.', '승인일자 2026. 8. 15.'] },
    { lines: ['고속버스 승차권', '이용일자 2026-08-18', '출발 파랑터미널', '도착 노을터미널', '요금 16,240원'] },
    { lines: ['한국도로공사 하이패스', '통행일시 2026년 8월 17일', '입구 영업소: 노을', '출구 영업소: 파랑', '통행료 2,740원', '잔액 9,750원'] },
    { lines: ['숙박 영수증', '객실', '승인일자 2026-08-16', '거래일 2026-08-17', '공급가액 62,000원', '부가세 6,200원', '승인금액 68,200원'] },
    { lines: ['카드매출전표', '승인일자 2026-08-18', '공급가액 3,000원', '부가세 300원', '승인금액 3,300원'] }
  ]);
  const receiptPages = opened('receipts', receipts);
  let calls = 0;
  const cards = await readEvidence(receiptPages, { recognize: () => { calls++; return { ok: false }; } });
  same(ok, calls, 0, '관외 텍스트 증빙 OCR 건너뜀');
  const fields = ({ kind, date, from, to, amount, name }) => [kind, date, from, to, amount, name];
  const expectedCards = [
    ['rail', '2026-08-17', '노을역', '파랑역', 28340, '가푸름'],
    ['bus', '2026-08-18', '파랑터미널', '노을터미널', 16240, null],
    ['toll', '2026-08-17', '노을', '파랑', 2740, null],
    ['lodging', '2026-08-17', null, null, 68200, null], ['other', '2026-08-18', null, null, 3300, null]
  ];
  cards.forEach((card, i) => same(ok, fields(card), expectedCards[i], `관외 글자 PDF 증빙 ${card.kind}`));
  const trip = newTrip({ ...parsed, people: parsed.people.slice(0, 1) });
  const [rail, bus] = cards.slice(0, 2).map((card, i) => ({
    ...card, id: String(i), width: 300, height: 200, personKey: '0', direction: i === 0 ? 'outbound' : 'return'
  }));
  const sheets = [[rail, bus], [rail, { ...bus, amount: 30000 }], [], [{ ...rail, kind: 'other' }]]
    .map(evidence => buildSheet({ ...trip, cards: evidence }));
  const template = fs.readFileSync(new URL('../app/assets/travelform-template.xlsx', import.meta.url));
  const workbook = await buildTravelForm({ trip, rows: sheets.map(sheet => sheet.rows[0]) }, template);
  const xml = text((await zipRead(workbook)).get('xl/worksheets/sheet1.xml'));
  const codes = [...xml.matchAll(/<c r="J[2-5]" t="inlineStr"><is><t[^>]*>([^<]+)/g)].map(match => match[1]);
  same(ok, codes, ['004:철도', '003:버스', '004:철도', '004:철도'], '관외 TravelForm J열 철도·버스·증빙 없음·종류 모름');
  const modeLabels = sheets.map(sheet => layoutTravel(sheet, (value, size) => value.length * size).receipts[0].ops
    .map(op => op.text).filter(value => ['기차', '버스', '기차·버스'].includes(value)));
  same(ok, modeLabels, [['기차', '버스'], ['기차', '버스'], ['기차·버스', '기차·버스'], ['기차·버스', '기차·버스']],
    '관외 운임 영수증에 편별 증빙 종류 표시');

  same(ok, parseEvidence('승차권 영수증\n결제금액 12,340원\n결제금액 27,450원').amount, null, '관외 한 쪽의 서로 다른 결제액 보류');
  const hints = { workplaces: ['노을'], destinations: ['파랑'] };
  const people = [{ name: '나모래' }, { name: '가푸름', outbound: TRANSPORT.driver }];
  const assigned = (card, members = people) => {
    const result = assignEvidence(card, { ...overnight, people: members }, hints);
    return [result.personIndex, result.direction, result.attachmentOnly, result.needsAssignment];
  };
  same(ok, [assigned(cards[0]), assigned(cards[1]), assigned(cards[1], people.slice(1)), assigned(cards[2], people.slice(1)),
    assigned(cards[2], people.slice(0, 1)), assigned(cards[0], people.slice(0, 1))],
  [[1, 'outbound', false, false], [null, null, false, true], [0, 'return', false, false], [0, 'outbound', true, false],
    [null, null, true, true], [null, null, false, true]], '관외 이름·날짜·구간 자동 배정과 통행료 첨부');

  await withWindowsOcr(async (ocr, availability) => {
    if (!availability.korean) { console.log('  skip 관외 이미지 OCR (Windows 한국어 OCR 없음)'); return; }
    const simple = makeTextPdf([{ lines: ['기안상신 내역서', '근무지외 출장신청서', '출장자: 가푸름', '출장지: 가람 전시관',
      '공무용차량: 사용', '출장목적: 표본 확인', '출장일시: 2026. 8. 17. 09:05 ~ 2026. 8. 18. 15:25 (2일)'] }]);
    const boxed = opened('draftScan', makeScanPdf(simple));
    const scan = await readTravelDocument(boxed, ocr);
    same(ok, [scan.kind, scan.trips[0]?.days, scan.trips[0]?.car, scan.trips[0]?.start?.getDate()],
      ['draft', 2, true, 17], '관외 스캔 기안 Windows OCR');
    const scannedReport = await readTravelDocument(opened('reportScan', makeScanPdf(report)), ocr);
    same(ok, scannedReport.trips.map(trip => [trip.people.length, trip.end?.getDate() ?? null]), [[2, 18], [1, null]], '인사랑 스캔 표 Windows OCR');
    const pdfScan = opened('receiptScan', makeScanPdf(makeTextPdf([{ lines: ['숙박비 영수증', '객실 번호', '거래일 2026-08-17', '승인금액 68,200원'] }])));
    const image = receiptPages[1].png();
    const results = await readEvidence([...pdfScan, { png: image }], ocr);
    same(ok, results.map(card => [card.kind, card.date, card.amount, card.source, card.confidence.amount]),
    [['lodging', '2026-08-17', 68200, 'ocr', 'low'], ['bus', '2026-08-18', 16240, 'ocr', 'low']], '관외 이미지 PDF와 PNG 증빙 Windows OCR');
    const [mixed] = opened('mixed', makeTextPdf([{ lines: ['운임 영수증', '운임 소계 10,000원'], image }]));
    const [embedded] = await readEvidence([mixed], ocr);
    same(ok, [embedded.kind, embedded.amount, embedded.source], ['bus', 16240, 'ocr'], '관외 표지의 청구액과 이미지 원본 결제액 구분');
    const render = receiptPages[1].png;
    const [rotated] = await readEvidence([{ png: () => render(270), rotatePng: degrees => render((270 + degrees) % 360) }], ocr);
    same(ok, [rotated.kind, rotated.date, rotated.amount], ['bus', '2026-08-18', 16240], '관외 돌아간 PNG에 Windows OCR 재시도');
  });
}
