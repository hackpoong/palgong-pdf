// 관내출장 여비 지급 명세서 엑셀(.xlsx) 생성기
import { zipWrite, xmlEscape, colName, cellRef } from './xlsx.js';

const COL_WIDTHS = [
  [1, 1, 4.5],
  [2, 2, 4.75],
  [3, 3, 7.875],
  [4, 4, 21.375],
  [5, 8, 4.5],
  [9, 9, 9.875],
  [10, 10, 17.125],
  [11, 11, 9.375],
  [12, 12, 8.625],
];

const NUM_FMT_MONEY = '_-* #,##0_-;\\-* #,##0_-;_-* "-"_-;_-@_-';

function sanitizeSheetName(name) {
  const cleaned = String(name || '지급명세서').replace(/[\\/?*[\]:]/g, ' ').trim();
  return (cleaned || '지급명세서').slice(0, 31);
}

function createStyleRegistry() {
  const fonts = [
    { sz: 9 },  // 0: 기본 데이터/머리
    { sz: 18 }, // 1: 제목
    { sz: 12 }, // 2: 부제목
    { sz: 10 }, // 3: 단위, 대조필
    { sz: 7 },  // 4: 4시간이상·미만·관용차이용
    { sz: 14 }, // 5: 하단 확인 문구 3줄
  ];
  const fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFFDE9D9"/></patternFill></fill>',
  ];
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  const borderMap = new Map([['|||', 0]]);
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>'];
  const xfMap = new Map();

  function getBorderId(left = '', right = '', top = '', bottom = '') {
    const key = `${left}|${right}|${top}|${bottom}`;
    if (borderMap.has(key)) return borderMap.get(key);
    const side = (tag, style) => (style ? `<${tag} style="${style}"><color auto="1"/></${tag}>` : `<${tag}/>`);
    const xml = `<border>${side('left', left)}${side('right', right)}${side('top', top)}${side('bottom', bottom)}<diagonal/></border>`;
    const id = borders.length;
    borders.push(xml);
    borderMap.set(key, id);
    return id;
  }

  function xf(opts = {}) {
    const {
      numFmtId = 0,
      fontId = 0,
      fillId = 0,
      left = '',
      right = '',
      top = '',
      bottom = '',
      hAlign = '',
      vAlign = 'center',
      wrapText = false,
      shrinkToFit = false,
    } = opts;
    const borderId = getBorderId(left, right, top, bottom);
    const key = JSON.stringify([numFmtId, fontId, fillId, borderId, hAlign, vAlign, wrapText, shrinkToFit]);
    if (xfMap.has(key)) return xfMap.get(key);

    const alignAttrs = [];
    if (hAlign) alignAttrs.push(`horizontal="${hAlign}"`);
    if (vAlign) alignAttrs.push(`vertical="${vAlign}"`);
    if (wrapText) alignAttrs.push('wrapText="1"');
    if (shrinkToFit) alignAttrs.push('shrinkToFit="1"');

    const xfAttrs = [
      `numFmtId="${numFmtId}"`,
      `fontId="${fontId}"`,
      `fillId="${fillId}"`,
      `borderId="${borderId}"`,
      'xfId="0"',
    ];
    if (numFmtId) xfAttrs.push('applyNumberFormat="1"');
    xfAttrs.push('applyFont="1"');
    if (fillId) xfAttrs.push('applyFill="1"');
    if (borderId) xfAttrs.push('applyBorder="1"');
    if (alignAttrs.length) xfAttrs.push('applyAlignment="1"');

    const inner = alignAttrs.length ? `<alignment ${alignAttrs.join(' ')}/>` : '';
    const xml = inner ? `<xf ${xfAttrs.join(' ')}>${inner}</xf>` : `<xf ${xfAttrs.join(' ')}/>`;
    const id = xfs.length;
    xfs.push(xml);
    xfMap.set(key, id);
    return id;
  }

  function toXml() {
    const fontXml = fonts
      .map((f) => `<font><sz val="${f.sz}"/><color theme="1"/><name val="맑은 고딕"/><family val="3"/><charset val="129"/></font>`)
      .join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<numFmts count="1"><numFmt numFmtId="41" formatCode="${xmlEscape(NUM_FMT_MONEY)}"/></numFmts>` +
      `<fonts count="${fonts.length}">${fontXml}</fonts>` +
      `<fills count="${fills.length}">${fills.join('')}</fills>` +
      `<borders count="${borders.length}">${borders.join('')}</borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
      `<cellStyles count="1"><cellStyle name="표준" xfId="0" builtinId="0"/></cellStyles>` +
      `</styleSheet>`;
  }

  return { xf, toXml };
}

function createSharedStrings() {
  const list = [];
  const map = new Map();

  function intern(value) {
    const str = String(value);
    if (map.has(str)) return map.get(str);
    const id = list.length;
    list.push(str);
    map.set(str, id);
    return id;
  }

  function toXml() {
    const items = list.map((s) => {
      const preserve = /^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : '';
      return `<si><t${preserve}>${xmlEscape(s)}</t></si>`;
    }).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${list.length}" uniqueCount="${list.length}">${items}</sst>`;
  }

  return { intern, toXml };
}

function computeRowFormula(row, rowNum, sheet) {
  const over = Number(row.over || 0);
  const under = Number(row.under || 0);
  const car = Number(row.car || 0);
  const total = Number(row.total ?? (over + under));

  if (row.regular) {
    const threshold = Number(sheet.regularThreshold ?? 15);
    const regularCap = Number(sheet.regularCap ?? 220000);
    const formula = `IF(E${rowNum}<${threshold},ROUNDDOWN(E${rowNum}/${threshold}*${regularCap},-1),${regularCap})`;
    const raw = (total / threshold) * regularCap;
    const expected = total < threshold ? Math.floor((Math.round(raw * 1e6) / 1e6) / 10) * 10 : regularCap;
    return { formula, expected };
  }

  const dailyCut = Number(row.dailyCut || 0);
  const cutPart = dailyCut > 0 ? `-${dailyCut}` : '';
  const base = `F${rowNum}*20000+G${rowNum}*10000-H${rowNum}*10000${cutPart}`;
  const hasCap = sheet.generalCap != null;
  const formula = hasCap ? `MIN(${base},${Number(sheet.generalCap)})` : base;
  let expected = over * 20000 + under * 10000 - car * 10000 - dailyCut;
  if (hasCap) expected = Math.min(expected, Number(sheet.generalCap));
  return { formula, expected };
}

/**
 * 지급명세서 엑셀(.xlsx) 바이트를 생성한다.
 * @param {object} sheet
 * @returns {Promise<Uint8Array>}
 */
export async function buildStatementXlsx(sheet) {
  const styles = createStyleRegistry();
  const ss = createSharedStrings();

  const sheetName = sanitizeSheetName(sheet.dept);
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const orientation = sheet.orientation === 'landscape' ? 'landscape' : 'portrait';
  const minRows = Number(sheet.minRows ?? (orientation === 'landscape' ? 6 : 8));
  const dataCount = Math.max(rows.length, minRows);
  const rowHeight = Number(sheet.rowHeight ?? 39);

  const firstDataRow = 6;
  const lastDataRow = firstDataRow + dataCount - 1;
  const sumRow = lastDataRow + 1;
  const checkRow = sumRow + 1;
  const blankAfterRow = checkRow + 1;
  const footRow1 = blankAfterRow + 1;
  const footRow2 = footRow1 + 1;
  const footRow3 = footRow2 + 1;

  // 별도소속(row.sosok)은 맨 위, 나머지는 A열 세로 병합
  const firstDeptIdx = Array.from({ length: dataCount }, (_, i) => i)
    .find((i) => !(i < rows.length && rows[i]?.sosok));
  const firstDeptRow = firstDeptIdx != null ? firstDataRow + firstDeptIdx : null;

  const merges = [
    'A1:L1',
    'A2:K2',
    'K3:L3',
    'A4:C4',
    'D4:D5',
    'E4:H4',
    'I4:I5',
    'J4:J5',
    'K4:K5',
    'L4:L5',
  ];
  if (firstDeptRow != null && lastDataRow > firstDeptRow) {
    merges.push(`A${firstDeptRow}:A${lastDataRow}`);
  }
  merges.push(
    `A${sumRow}:D${sumRow}`,
    `E${checkRow}:L${checkRow}`,
    `A${footRow1}:L${footRow1}`,
    `A${footRow2}:L${footRow2}`,
    `A${footRow3}:L${footRow3}`,
  );

  const rowXmls = [];

  const strCell = (col, row, styleId, value) => {
    const ref = cellRef(col, row);
    if (value == null || value === '') return `<c r="${ref}" s="${styleId}"/>`;
    const idx = ss.intern(value);
    return `<c r="${ref}" s="${styleId}" t="s"><v>${idx}</v></c>`;
  };
  const numCell = (col, row, styleId, value, formula = null) => {
    const ref = cellRef(col, row);
    const fXml = formula ? `<f>${xmlEscape(formula)}</f>` : '';
    const vXml = value != null ? `<v>${Number(value)}</v>` : '';
    return fXml || vXml ? `<c r="${ref}" s="${styleId}">${fXml}${vXml}</c>` : `<c r="${ref}" s="${styleId}"/>`;
  };
  const tableBorder = (col, row) => ({
    left: col === 1 ? 'medium' : 'thin',
    right: col === 12 ? 'medium' : 'thin',
    top: row === 4 ? 'medium' : 'thin',
    bottom: row === checkRow ? 'medium' : 'thin',
  });

  // 1행: 제목
  const sTitle = styles.xf({ fontId: 1, hAlign: 'center', shrinkToFit: true });
  rowXmls.push(`<row r="1" ht="36" customHeight="1">${
    Array.from({ length: 12 }, (_, idx) => strCell(idx + 1, 1, sTitle, idx === 0 ? (sheet.title || `${sheet.month}월 여비 지급 명세서`) : '')).join('')
  }</row>`);

  // 2행: ○ 청구 및 영수내역
  const sSub = styles.xf({ fontId: 2, hAlign: 'left', shrinkToFit: true });
  rowXmls.push(`<row r="2" ht="24.95" customHeight="1">${
    Array.from({ length: 11 }, (_, idx) => strCell(idx + 1, 2, sSub, idx === 0 ? '○ 청구 및 영수내역' : '')).join('')
  }</row>`);

  // 3행: (단위: 일, 원)
  const sUnit = styles.xf({ fontId: 3, hAlign: 'right', shrinkToFit: true });
  rowXmls.push(`<row r="3" ht="14.1" customHeight="1">${strCell(11, 3, sUnit, '(단위: 일, 원)')}${strCell(12, 3, sUnit, '')}</row>`);

  // 4~5행: 표 머리
  const headerTopTexts = {
    1: '출장자',
    4: '출장일자',
    5: '출장일수',
    9: '청구 및\n지급금액',
    10: '입금계좌',
    11: '청구 및\n영수인',
    12: '비고',
  };
  rowXmls.push(`<row r="4" ht="18" customHeight="1">${
    Array.from({ length: 12 }, (_, idx) => {
      const col = idx + 1;
      const sId = styles.xf({ ...tableBorder(col, 4), fontId: 0, fillId: 2, hAlign: 'center', wrapText: true });
      return strCell(col, 4, sId, headerTopTexts[col] ?? '');
    }).join('')
  }</row>`);

  const headerSubTexts = {
    1: '소속',
    2: '직급',
    3: '성명',
    5: '계',
    6: '4시간이상',
    7: '4시간미만',
    8: '관용차이용',
  };
  rowXmls.push(`<row r="5" ht="27" customHeight="1">${
    Array.from({ length: 12 }, (_, idx) => {
      const col = idx + 1;
      const smallFont = col >= 6 && col <= 8;
      const sId = styles.xf({
        ...tableBorder(col, 5),
        fontId: smallFont ? 4 : 0,
        fillId: 2,
        hAlign: 'center',
        wrapText: true,
      });
      return strCell(col, 5, sId, headerSubTexts[col] ?? '');
    }).join('')
  }</row>`);

  // 데이터 줄 (6 ~ lastDataRow)
  let computedTotal = 0;
  const verticalDept = [...String(sheet.dept || '')].join('\n');

  for (let i = 0; i < dataCount; i++) {
    const r = firstDataRow + i;
    const isPopulated = i < rows.length;
    const row = isPopulated ? rows[i] : null;
    const cells = [];

    // A: 소속
    const sColA = styles.xf({ ...tableBorder(1, r), fontId: 0, hAlign: 'center', wrapText: true });
    let colAText = '';
    if (isPopulated && row?.sosok) colAText = row.sosok;
    else if (r === firstDeptRow) colAText = verticalDept;
    cells.push(strCell(1, r, sColA, colAText));

    // B: 직급, C: 성명
    const sCenterShrink = (col) => styles.xf({ ...tableBorder(col, r), fontId: 0, hAlign: 'center', shrinkToFit: true });
    const gradeText = isPopulated ? (row.grade || '') : '';
    const sGrade = gradeText.includes('\n')
      ? styles.xf({ ...tableBorder(2, r), fontId: 0, hAlign: 'center', wrapText: true })
      : sCenterShrink(2);
    cells.push(strCell(2, r, sGrade, gradeText));
    cells.push(strCell(3, r, sCenterShrink(3), isPopulated ? (row.name || '') : ''));

    // D: 출장일자 (빈 줄 첫 행에 "이 하 빈 칸")
    const sDates = styles.xf({ ...tableBorder(4, r), fontId: 0, hAlign: 'center', wrapText: true });
    const datesText = isPopulated ? (row.dates || '') : (i === rows.length ? '이 하 빈 칸' : '');
    cells.push(strCell(4, r, sDates, datesText));

    if (isPopulated) {
      const over = Number(row.over || 0);
      const under = Number(row.under || 0);
      const car = Number(row.car || 0);
      const total = Number(row.total ?? (over + under));
      const { formula, expected } = computeRowFormula(row, r, sheet);
      const amount = row.amount != null ? Number(row.amount) : expected;
      computedTotal += expected;

      const sNum = (col) => styles.xf({ ...tableBorder(col, r), numFmtId: 41, fontId: 0, hAlign: 'center' });
      const sMoney = styles.xf({ ...tableBorder(9, r), numFmtId: 41, fontId: 0, hAlign: 'right', shrinkToFit: true });
      cells.push(numCell(5, r, sNum(5), total, `F${r}+G${r}`));
      cells.push(numCell(6, r, sNum(6), over));
      cells.push(numCell(7, r, sNum(7), under));
      cells.push(numCell(8, r, sNum(8), car));
      cells.push(numCell(9, r, sMoney, amount, formula));

      // J: 입금계좌 (텍스트 @, 가운데·줄바꿈)
      const sAcct = styles.xf({ ...tableBorder(10, r), numFmtId: 49, fontId: 0, hAlign: 'center', wrapText: true });
      const acctText = [row.bankShort, row.account].filter(Boolean).join('\n');
      cells.push(strCell(10, r, sAcct, acctText));

      // K: 청구 및 영수인, L: 비고
      const sEmptyK = styles.xf({ ...tableBorder(11, r), fontId: 0, hAlign: 'center' });
      const sNote = styles.xf({ ...tableBorder(12, r), fontId: 0, hAlign: 'center', wrapText: true });
      cells.push(strCell(11, r, sEmptyK, ''));
      cells.push(strCell(12, r, sNote, row.note || ''));
    } else {
      for (let col = 5; col <= 12; col++) {
        const sEmpty = styles.xf({ ...tableBorder(col, r), fontId: 0, hAlign: 'center' });
        cells.push(strCell(col, r, sEmpty, ''));
      }
    }

    rowXmls.push(`<row r="${r}" ht="${rowHeight}" customHeight="1">${cells.join('')}</row>`);
  }

  // 합계 줄
  const sumCells = [];
  for (let col = 1; col <= 4; col++) {
    const sSumLabel = styles.xf({ ...tableBorder(col, sumRow), fontId: 0, hAlign: 'center' });
    sumCells.push(strCell(col, sumRow, sSumLabel, col === 1 ? '합계' : ''));
  }
  for (let col = 5; col <= 8; col++) {
    const sSumBlank = styles.xf({ ...tableBorder(col, sumRow), fontId: 0, hAlign: 'center' });
    sumCells.push(strCell(col, sumRow, sSumBlank, ''));
  }
  const sSumMoney = styles.xf({ ...tableBorder(9, sumRow), numFmtId: 41, fontId: 0, hAlign: 'right', shrinkToFit: true });
  const sumValue = sheet.totalAmount != null ? Number(sheet.totalAmount) : computedTotal;
  sumCells.push(numCell(9, sumRow, sSumMoney, sumValue, `SUM(I${firstDataRow}:I${lastDataRow})`));
  for (let col = 10; col <= 12; col++) {
    const sSumRight = styles.xf({ ...tableBorder(col, sumRow), fontId: 0, hAlign: 'center' });
    sumCells.push(strCell(col, sumRow, sSumRight, ''));
  }
  rowXmls.push(`<row r="${sumRow}" ht="30" customHeight="1">${sumCells.join('')}</row>`);

  // 대조필 줄
  const checkCells = [];
  for (let col = 1; col <= 4; col++) {
    const sCheckLeft = styles.xf({ ...tableBorder(col, checkRow), fontId: 3, hAlign: 'center' });
    checkCells.push(strCell(col, checkRow, sCheckLeft, ''));
  }
  const checkText = `출장명령부 대조필 : ${sheet.checkerNameSpaced || ''} (인)`;
  for (let col = 5; col <= 12; col++) {
    const sCheckRight = styles.xf({ ...tableBorder(col, checkRow), fontId: 3, hAlign: 'center' });
    checkCells.push(strCell(col, checkRow, sCheckRight, col === 5 ? checkText : ''));
  }
  rowXmls.push(`<row r="${checkRow}" ht="30" customHeight="1">${checkCells.join('')}</row>`);

  // 빈 줄
  rowXmls.push(`<row r="${blankAfterRow}" ht="16.5" customHeight="1"/>`);

  // 하단 3줄
  const sFoot = styles.xf({ fontId: 5, hAlign: 'center', shrinkToFit: true });
  const footTexts = [
    '위 사실을 확인합니다.',
    sheet.dateText || '',
    `${sheet.checkerTitle || ''}  ${sheet.checkerNameSpaced || ''}  (인)`,
  ];
  [footRow1, footRow2, footRow3].forEach((r, idx) => {
    rowXmls.push(`<row r="${r}" ht="20.45" customHeight="1">${
      Array.from({ length: 12 }, (_, cIdx) => strCell(cIdx + 1, r, sFoot, cIdx === 0 ? footTexts[idx] : '')).join('')
    }</row>`);
  });

  const colsXml = COL_WIDTHS.map(
    ([min, max, width]) => `<col min="${min}" max="${max}" width="${width}" customWidth="1"/>`,
  ).join('');
  const mergesXml = `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`;

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
    `<dimension ref="A1:L${footRow3}"/>` +
    `<sheetViews><sheetView tabSelected="1" showGridLines="0" workbookViewId="0"/></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="12"/>` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowXmls.join('')}</sheetData>` +
    mergesXml +
    `<printOptions horizontalCentered="1"/>` +
    `<pageMargins left="0.51181102362204722" right="0.35433070866141736" top="1.1811023622047245" bottom="0.59055118110236227" header="0.19685039370078741" footer="0.31496062992125984"/>` +
    `<pageSetup paperSize="9" orientation="${orientation}" fitToWidth="1" fitToHeight="1"/>` +
    `</worksheet>`;

  const quotedSheet = `'${sheetName.replace(/'/g, "''")}'`;
  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${xmlEscape(quotedSheet)}!$A$1:$L$${footRow3}</definedName></definedNames>` +
    `<calcPr fullCalcOnLoad="1"/>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `</Types>`;

  return zipWrite([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: styles.toXml() },
    { name: 'xl/sharedStrings.xml', data: ss.toXml() },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}
