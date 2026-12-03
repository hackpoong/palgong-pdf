import { cellRef, text, utf8, xmlEscape, zipRead, zipWrite } from '../gwannae/xlsx.js';
import { dayKey, TRANSPORT } from './rules.js';

const dateNumber = value => Number(dayKey(value).replaceAll('-', '')) || null;
const modes = { rail: '004:철도', bus: '003:버스', driver: '002:자가', none: '001:없음' };

function travelRow(row, purpose) {
  const [outbound, returning] = row.legs;
  const leg = (returning.claim ?? 0) > (outbound.claim ?? 0) ? returning : outbound;
  let mode = modes.none;
  if (leg.mode === TRANSPORT.driver) mode = modes.driver;
  else if (leg.mode === TRANSPORT.transit) mode = leg.kind === 'bus' ? modes.bus : modes.rail;
  const start = dateNumber(row.start);
  const { fare, meals, lodging, daily, total } = row.calc;
  return [row.name, row.account, row.title, purpose, '002:실비', start, outbound.from, null, outbound.to, mode,
    null, null, null, fare, start, dateNumber(row.end), meals, lodging || null, daily, null, null, total, total, null, null];
}

export async function buildTravelForm(sheet, templateBytes) {
  const entries = await zipRead(templateBytes);
  const key = 'xl/worksheets/sheet1.xml';
  const xml = entries.has(key) ? text(entries.get(key)) : '';
  const header = xml.match(/<row\b[^>]*\br="1"[^>]*>[\s\S]*?<\/row>/)?.[0];
  if (!header) throw new Error('TravelForm 머리글을 찾을 수 없습니다.');
  const rows = sheet.rows.map((row, i) => {
    const n = i + 2;
    const cells = travelRow(row, sheet.trip.purpose).map((value, j) => {
      const ref = cellRef(j + 1, n);
      if (value == null || value === '') return `<c r="${ref}"/>`;
      if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
    });
    return `<row r="${n}" spans="1:25">${cells.join('')}</row>`;
  });
  const last = rows.length + 1;
  const output = xml.replace(/<dimension ref="[^"]*"\s*\/>/, `<dimension ref="A1:Y${last}"/>`)
    .replace(/<sheetData>[\s\S]*?<\/sheetData>/, `<sheetData>${header}${rows.join('')}</sheetData>`)
    .replace(/(sqref="[A-Z]+2:[A-Z]+)3"/g, (_, start) => start + Math.max(2, last) + '"');
  entries.set(key, utf8(output));
  return zipWrite(Array.from(entries, ([name, data]) => ({ name, data })));
}
