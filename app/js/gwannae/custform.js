// e호조 거래처입력(CustForm) 엑셀(.xlsx) 생성기
import { zipRead, zipWrite, utf8, text, xmlEscape, cellRef } from './xlsx.js';

// 「거래처입력」 2행 이후 열(A~V)별 기본 스타일 인덱스(CustForm xl/styles.xml 기준)
const COL_STYLES = [
  6,  // A: 거래처명
  6,  // B: 거래처구분
  7,  // C: 사업자등록번호
  8,  // D: 생년월일
  6,  // E: 입금유형
  6,  // F: 은행
  6,  // G: 예금주명
  9,  // H: 계좌번호(@)
  10, // I: 공급가액
  10, // J: 부가세액
  10, // K: 공제액(비움)
  10, // L: 지출액
  11, // M: 지로번호
  11, // N: CMS번호
  9,  // O: 대표채주
  9,  // P: 대표자명
  9,  // Q: 우편번호
  6,  // R: 기본주소
  6,  // S: 상세주소
  9,  // T: 전화번호
  9,  // U: 휴대전화번호
  6,  // V: 비고
];

function xmlUnescape(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseSharedStrings(xml) {
  const list = [];
  const map = new Map();
  const sis = xml.match(/<si>[\s\S]*?<\/si>/g) || [];
  for (const si of sis) {
    const parts = [...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1]));
    const str = parts.join('');
    if (!map.has(str)) map.set(str, list.length);
    list.push({ rawSi: si, str });
  }
  return {
    intern(value) {
      const str = String(value);
      if (map.has(str)) return map.get(str);
      const id = list.length;
      const preserve = /^\s|\s$|\n/.test(str) ? ' xml:space="preserve"' : '';
      list.push({ rawSi: `<si><t${preserve}>${xmlEscape(str)}</t></si>`, str });
      map.set(str, id);
      return id;
    },
    toXml(originalXml) {
      const openTag = originalXml.match(/^[\s\S]*?<sst[^>]*>/)?.[0] ||
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
      const updatedOpen = openTag
        .replace(/count="\d+"/, `count="${list.length}"`)
        .replace(/uniqueCount="\d+"/, `uniqueCount="${list.length}"`);
      return `${updatedOpen}${list.map((item) => item.rawSi).join('')}</sst>`;
    },
  };
}

/**
 * 서식 자산(custform-template.xlsx)의 「거래처입력」 시트에 지급 대상자를 채운다.
 * @param {object} sheet
 * @param {Uint8Array | ArrayBuffer} templateBytes
 * @returns {Promise<Uint8Array>}
 */
export async function buildCustForm(sheet, templateBytes, { noteText = `관내여비(${sheet.month}월)` } = {}) {
  if (!templateBytes) throw new Error('CustForm 서식 파일(templateBytes)이 필요합니다.');

  const entries = await zipRead(templateBytes);
  const sheetKey = 'xl/worksheets/sheet1.xml';
  const ssKey = 'xl/sharedStrings.xml';
  const sheetBytes = entries.get(sheetKey);
  const ssBytes = entries.get(ssKey);
  if (!sheetBytes || !ssBytes) {
    throw new Error('올바른 CustForm 서식 파일이 아닙니다.');
  }

  const ss = parseSharedStrings(text(ssBytes));
  const origSheetXml = text(sheetBytes);

  const headerRowMatch = origSheetXml.match(/<row r="1"[\s\S]*?<\/row>/);
  if (!headerRowMatch) throw new Error('CustForm 헤더 행(1행)을 찾을 수 없습니다.');

  const singleLine = s => String(s || '').replace(/\r?\n+/g, ' ');
  const rows = (Array.isArray(sheet.rows) ? sheet.rows : []).filter((r) => Number(r?.amount) > 0);

  const dataRowXmls = rows.map((row, idx) => {
    const r = idx + 2;
    const amount = Number(row.amount);
    const strValues = new Map([
      [1, singleLine(row.name)],
      [2, '30:개인'],
      [5, '10:계좌이체'],
      [6, singleLine(row.bankFull)],
      [7, singleLine(row.name)],
      [8, singleLine(row.account)],
      [22, singleLine(noteText)],
    ]);

    const cells = COL_STYLES.map((styleId, cIdx) => {
      const col = cIdx + 1;
      const ref = cellRef(col, r);
      if (col === 9 || col === 12) {
        return `<c r="${ref}" s="${styleId}"><v>${amount}</v></c>`;
      }
      if (strValues.has(col)) {
        const val = strValues.get(col);
        if (val !== '') {
          return `<c r="${ref}" s="${styleId}" t="s"><v>${ss.intern(val)}</v></c>`;
        }
      }
      return `<c r="${ref}" s="${styleId}"/>`;
    });

    return `<row r="${r}" spans="1:22">${cells.join('')}</row>`;
  });

  const lastRow = Math.max(1, rows.length + 1);
  let nextSheetXml = origSheetXml
    .replace(/<dimension ref="[^"]*"\s*\/>/, `<dimension ref="A1:V${lastRow}"/>`)
    .replace(/<sheetData>[\s\S]*?<\/sheetData>/, `<sheetData>${headerRowMatch[0]}${dataRowXmls.join('')}</sheetData>`);

  entries.set(sheetKey, utf8(nextSheetXml));
  entries.set(ssKey, utf8(ss.toXml(text(ssBytes))));

  return zipWrite(Array.from(entries, ([name, data]) => ({ name, data })));
}
