import { A4, won, wrap } from '../gwannae/layout.js';
import { checkerTitleFor } from '../gwannae/session.js';
import { DIRECTION_LABEL, legNote, MODE_LABEL, money, noFare, REGION_LABEL } from './model.js';
import { dayKey } from './rules.js';

export const TITLE = '관외출장여비 지급명세서';
const ink = [0.12, 0.15, 0.17], muted = [0.37, 0.36, 0.35];
const rule = [0.54, 0.49, 0.43], head = [0.95, 0.93, 0.9], sumFill = [0.94, 0.91, 0.86];
const weekdays = '일월화수목금토';
const route = leg => [leg.from, leg.to].filter(Boolean).join(' ▶ ');
const receiptModes = { ...MODE_LABEL, driver: '자가용' };
const ticketModes = { rail: '기차', bus: '버스' };

function dateLabel(date, year = true) {
  const key = dayKey(date);
  if (!key) return '';
  const [y, m, d] = key.split('-');
  const weekday = weekdays[new Date(key + 'T00:00:00Z').getUTCDay()];
  return (year ? y.slice(2) + '. ' : '') + Number(m) + '. ' + Number(d) + '.(' + weekday + ')';
}

function periodLabel({ start, end }) {
  const first = dateLabel(start);
  if (!end || dayKey(start) === dayKey(end)) return first;
  const last = dateLabel(end, start?.slice(0, 4) !== end.slice(0, 4));
  return first ? first + ' ~' + last : last;
}

function page(key, w, h, measure) {
  const ops = [], rows = [], fields = [];
  const rect = (x, y, w, h, fill = null) => ops.push({ t: 'rect', x, y, w, h, fill, lw: 0.55, stroke: rule });
  const line = (x, y, x2, y2, lw = 0.7) => ops.push({ t: 'line', x, y, x2, y2, lw, stroke: rule });
  const text = (value, x, y, { size = 10, align = 'left', bold = false, color = ink } = {}) => {
    if (value !== '' && value != null) ops.push({ t: 'text', text: String(value), x, y, size, align, bold, color, spacing: 0 });
  };
  function lines(value, width, size, bold) {
    return wrap(value, width, size, (word, fontSize) => measure(word, fontSize, bold));
  }
  function cell(value, x, y, width, height, { size = 10, align = 'center', bold = false, fill, singleLine = false } = {}) {
    rect(x, y, width, height, fill);
    if (singleLine && value !== '') size = Math.min(size, size * (width - 8) / Math.max(1, measure(String(value), size, bold)));
    const list = singleLine ? [value] : lines(value, width - 8, size, bold);
    const lineHeight = size * 1.27;
    const baseline = y + (height - lineHeight * list.length) / 2 + size;
    const anchor = align === 'left' ? x + 4 : align === 'right' ? x + width - 4 : x + width / 2;
    list.forEach((item, index) => text(item, anchor, baseline + index * lineHeight, { size, align, bold }));
  }
  function images(cards, x, y, width, height) {
    const gap = 8, slot = (width - (cards.length - 1) * gap) / cards.length;
    cards.forEach((card, i) => {
      const scale = Math.min(slot / card.width, height / card.height);
      const w = scale * card.width, h = scale * card.height;
      ops.push({ t: 'image', id: card.id, x: x + i * (slot + gap) + (slot - w) / 2, y: y + (height - h) / 2, w, h });
    });
  }
  return { key, w, h, ops, rows, fields, rect, line, text, lines, cell, images };
}

const colWidths = [43, 43, 38, 114, 56, 63, 23, 42, 42, 42, 42, 42, 49, 46, 65, 58];
const left = (A4.h - colWidths.reduce((a, b) => a + b)) / 2;
const edges = colWidths.reduce((all, width) => [...all, all.at(-1) + width], [left]);
const right = edges.at(-1);

function statementPages(sheet, measure) {
  const { trip, rows } = sheet;
  const pages = [];
  const yHead = 123, h1 = 24, h2 = 23;
  let p, y;
  function start() {
    p = page('sheet:' + pages.length, A4.h, A4.w, measure);
    pages.push(p);
    p.text(TITLE, p.w / 2, 81, { size: 22, align: 'center', bold: true });
    p.text('1. 청구 및 영수내역', left, 113, { size: 11.5, bold: true });
    p.text('(단위 : 일, 원)', right, 113, { size: 9, align: 'right' });
    const header = (value, from, to, top = yHead, height = h1 + h2, size = 9.3) =>
      p.cell(value, edges[from], top, edges[to] - edges[from], height, { size, bold: true, fill: head });
    header('출장자', 0, 3, yHead, h1);
    header('출장일자', 3, 4);
    header('출장지', 4, 5);
    header('용무', 5, 6);
    header('출장일수', 6, 12, yHead, h1);
    header('청구및\n영수금액', 12, 13);
    header('거래처', 13, 15, yHead, h1);
    header('청구및영수인\n(청구금액외는\n포기함)', 15, 16, yHead, h1 + h2, 7.8);
    const labels = { 0: '소속', 1: '직급', 2: '성명', 6: '', 7: '계', 8: '교통비', 9: '숙박비', 10: '식비',
      11: '일비', 13: '금융기관', 14: '계좌번호' };
    for (const [i, label] of Object.entries(labels)) header(label, Number(i), Number(i) + 1, yHead + h1, h2);
    p.fields.push({ key: 'organization', label: '소속', editable: true, rect: [edges[0], yHead + h1, edges[1], yHead + h1 + h2] });
    y = yHead + h1 + h2;
  }
  start();
  const totals = key => rows.reduce((sum, row) => sum + (row.calc[key] ?? 0), 0);
  p.cell('계', edges[0], y, edges[6] - edges[0], 29, { fill: sumFill, bold: true });
  const totalValues = [totals('days'), ...['total', 'fare', 'lodging', 'meals', 'daily', 'total'].map(key => won(totals(key))), '', '', ''];
  totalValues.forEach((value, i) => p.cell(value, edges[i + 6], y, colWidths[i + 6], 29, {
    fill: sumFill, bold: true, size: 9.1, singleLine: true
  }));
  y += 29;
  for (const row of rows) {
    const { calc } = row;
    const values = [row.organization, row.title, row.name, periodLabel(row), trip.place, trip.purpose, calc.days || '',
      ...[calc.total, calc.fare, calc.lodging, calc.meals, calc.daily, calc.total].map(won), row.bankShort, row.account, ''];
    const sizes = values.map((_, i) => i === 3 ? 8.8 : i >= 7 ? 9 : 10);
    const heights = values.map((value, i) => p.lines(value, colWidths[i] - 8, sizes[i]).length * sizes[i] * 1.27 + 10);
    const rowHeight = Math.min(325, Math.max(46, ...heights));
    if (y + rowHeight > 520) start();
    values.forEach((value, i) => {
      const size = heights[i] > rowHeight ? sizes[i] * Math.sqrt(rowHeight / heights[i]) : sizes[i];
      p.cell(value, edges[i], y, colWidths[i], rowHeight, { size, bold: i === 12,
        singleLine: (i >= 6 && i <= 12) || (i === 14 && value.length <= 16) });
    });
    p.rows.push({ key: row.key, rect: [left, y, right, y + rowHeight] });
    y += rowHeight;
  }
  const checkerTitle = trip.checker.title ?? checkerTitleFor(trip.team);
  const checkerName = trip.checker.name ?? rows.find(row => row.name)?.name ?? '';
  const checker = ['확인자 :', trip.team, checkerTitle, checkerName, '(인)'].filter(Boolean).join(' ');
  p.text(checker, p.w / 2, y + 37, { align: 'center', size: 12 });
  const width = measure(checker, 12) + 24;
  p.fields.push({ key: 'checker', label: '확인자', editable: true, rect: [(p.w - width) / 2, y + 20, (p.w + width) / 2, y + 45] });
  return pages;
}

const margin = 35, narrow = 142, bodyWidth = A4.w - margin * 2;

function receiptHeader(p, title, continuation, trip, person) {
  p.text(title + (continuation ? ' (계속)' : ''), p.w / 2, 63, { size: 21, align: 'center', bold: true });
  const cells = person ? [
    ['소속', person.organization, 101], ['직급', person.title, 69], ['성명', person.name, 67],
    ['출장기간', periodLabel(person), 140], ['출장지', trip.place, bodyWidth - 377]
  ] : [['출장기간', periodLabel(trip), 210], ['출장지', trip.place, bodyWidth - 210]];
  const labelY = 84, dataY = 102;
  const dataH = Math.max(24, ...cells.map(([, value, w]) => p.lines(value, w - 8, 10).length * 12.7 + 7));
  let x = margin;
  for (const [label, value, width] of cells) {
    p.cell(label, x, labelY, width, dataY - labelY, { size: 9, bold: true, fill: head });
    p.cell(value, x, dataY, width, dataH);
    x += width;
  }
  return dataY + dataH + 14;
}

const groupsOfTwo = cards => Array.from({ length: Math.max(1, Math.ceil(cards.length / 2)) }, (_, i) => cards.slice(i * 2, i * 2 + 2));

function receipts({ trip, rows, unassigned }, measure) {
  const pages = [];
  function section(key, title, row, groups, subtotal, large = false) {
    let current, y, pageNo = 0;
    function start() {
      current = page(key + ':' + pageNo, A4.w, A4.h, measure);
      pages.push(current);
      y = receiptHeader(current, title, pageNo > 0, trip, row);
      pageNo++;
    }
    start();
    for (const group of groups) {
      const { label, details, note, cards, message, continued } = group;
      const usedHeight = label ? [...details, note].filter(Boolean)
        .reduce((height, text) => height + current.lines(text, narrow - 20, 10).length * 14 + 4, 34) : 0;
      const imageWidth = bodyWidth - (label ? narrow : 0);
      const explicitHeight = cards.length ? Math.max(...cards.map(card => (imageWidth - 24) / cards.length * card.height / card.width)) + 16 : 0;
      const height = Math.min(large ? 620 : 306, Math.max(usedHeight, cards.length ? 160 : 146, explicitHeight));
      if (continued || y + height > 770 && y > 175) start();
      current.rect(margin, y, bodyWidth, height);
      if (label) {
        current.line(margin + narrow, y, margin + narrow, y + height);
        current.rect(margin + 9, y + 10, narrow - 18, 21, head);
        current.text(label, margin + 16, y + 25, { size: 11, bold: true });
        let top = y + 48;
        for (const value of [...details, note].filter(Boolean)) {
          const bold = value.startsWith('청구금액');
          for (const text of current.lines(value, narrow - 24, 10, bold)) {
            current.text(text, margin + 12, top, { size: 10, bold, color: value === note ? muted : ink });
            top += 13;
          }
          top += 4;
        }
      }
      const x = margin + (label ? narrow : 0);
      if (cards.length) current.images(cards, x + 8, y + 8, imageWidth - 16, height - 16);
      else if (message) current.text(message, x + imageWidth / 2, y + height / 2 + 4, { align: 'center', color: muted, size: 12 });
      y += height + 8;
    }
    if (subtotal) {
      current.line(margin, 785, A4.w - margin, 785);
      current.text(subtotal, A4.w - margin, 805, { align: 'right', bold: true, size: 13 });
    }
  }
  for (const row of rows) {
    const { calc } = row;
    const legs = row.legs.flatMap(leg => {
      const cards = leg.mode === 'driver' ? leg.tolls : leg.mode === 'transit' ? leg.tickets : [];
      const message = leg.mode === 'passenger' ? '차량 동승 (미지급)' : leg.mode === 'official' ? '관용차 이용 (미지급)' : '';
      const mode = leg.mode === 'transit' ? ticketModes[leg.kind] ?? receiptModes.transit : receiptModes[leg.mode];
      const details = [dateLabel(leg.date), route(leg), mode,
        leg.mode === 'transit' ? '결제금액 ' + money(leg.paid) : leg.mode === 'driver' && cards.length
          ? '결제금액 ' + money(cards.reduce((sum, card) => sum + (card.amount ?? 0), 0)) : '',
        '청구금액 ' + money(leg.claim)];
      return groupsOfTwo(cards).map((part, i) => ({ label: DIRECTION_LABEL[leg.direction], details, note: legNote(row, leg),
        cards: part, message: noFare(leg.mode) ? message : '', continued: i > 0 }));
    });
    section('fare:' + row.key, '운임 영수증', row, legs, '운임 소계 ' + money(calc.fare));
    if (calc.lodging) {
      const details = [calc.nights + '박', REGION_LABEL[trip.region], calc.lodgingCap != null ? '상한 ' + money(calc.lodgingCap) : '실비',
        '영수증 금액 ' + money(calc.lodgingReceipt), '청구금액 ' + money(calc.lodging)];
      const note = calc.lodgingCap != null && calc.lodgingReceipt > calc.lodgingCap && calc.lodging === calc.lodgingCap
        ? '영수증 ' + money(calc.lodgingReceipt) + ' 중 상한 ' + money(calc.lodgingCap) + ' 청구' : '';
      section('lodging:' + row.key, '숙박비 영수증', row, groupsOfTwo(row.lodging).map((cards, i) => ({
        label: '숙박', details, note, cards, continued: i > 0
      })), '숙박비 소계 ' + money(calc.lodging), true);
    }
    if (row.other.length) section('other:' + row.key, '기타 증빙', row,
      groupsOfTwo(row.other).map((cards, i) => ({ cards, continued: i > 0 })), '', true);
  }
  if (unassigned.length) section('unassigned', '기타 증빙 (배정 안 됨)', null,
    groupsOfTwo(unassigned).map((cards, i) => ({ cards, continued: i > 0 })), '', true);
  return pages;
}

export function layoutTravel(sheet, measure) {
  return { statements: statementPages(sheet, measure), receipts: receipts(sheet, measure) };
}
