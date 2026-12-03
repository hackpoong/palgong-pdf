import { xmlEscape, zipWrite } from '../gwannae/xlsx.js';
import { createStyles } from './style.js';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>';
const HWP = 'http://www.hancom.co.kr/hwpml/';
const namespaces = Object.entries({
  ha: HWP + '2011/app', hp: HWP + '2011/paragraph', hp10: HWP + '2016/paragraph',
  hs: HWP + '2011/section', hc: HWP + '2011/core', hh: HWP + '2011/head',
  hhs: HWP + '2011/history', hm: HWP + '2011/master-page',
  hpf: 'http://www.hancom.co.kr/schema/2011/hpf', dc: 'http://purl.org/dc/elements/1.1/',
  opf: 'http://www.idpf.org/2007/opf/', ooxmlchart: HWP + '2016/ooxmlchart',
  hwpunitchar: HWP + '2016/HwpUnitChar', epub: 'http://www.idpf.org/2007/ops',
  config: 'urn:oasis:names:tc:opendocument:xmlns:config:1.0'
}).map(([prefix, url]) => ' xmlns:' + prefix + '="' + url + '"').join('');

const attrs = data => Object.entries(data).map(([key, value]) => ' ' + key + '="' + xmlEscape(value) + '"').join('');

function note(kind, length, place) {
  return '<hp:' + kind + 'NotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>' +
    '<hp:noteLine length="' + length + '" type="SOLID" width="0.12 mm" color="#000000"/>' +
    '<hp:noteSpacing betweenNotes="0" belowLine="567" aboveLine="850"/><hp:numbering type="CONTINUOUS" newNum="1"/>' +
    '<hp:placement place="' + place + '" beneathText="0"/></hp:' + kind + 'NotePr>';
}

function sectionControl(section) {
  const { width, height, margins, numbering, gap, count } = section;
  const pageBorder = ['BOTH', 'EVEN', 'ODD'].map(type => '<hp:pageBorderFill type="' + type +
    '" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER">' +
    '<hp:offset left="0" right="0" top="0" bottom="0"/></hp:pageBorderFill>').join('');
  const landscape = width > height;
  // 한글의 본문은 위쪽 여백 + 머리말 여백에서 시작한다(아래도 같다). margins.top/bottom은 종이 끝에서 본문까지의 거리다.
  const headerArea = section.header ? Math.max(0, margins.top - margins.header) : 0;
  const footerRoom = section.footer?.height ?? (numbering ? 1200 : 0);
  const footerArea = footerRoom ? Math.max(footerRoom, margins.bottom - margins.footer) : 0;
  return '<hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="' + gap +
    '" tabStop="8000" tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="0" memoShapeIDRef="0" ' +
    'textVerticalWidthHead="0" masterPageCnt="0"><hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/>' +
    '<hp:startNum pageStartsOn="BOTH" page="' + (numbering?.first ?? 0) + '" pic="0" tbl="0" equation="0"/>' +
    '<hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="SHOW_ALL" ' +
    'fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/>' +
    '<hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/>' +
    '<hp:pagePr' + attrs({ landscape: landscape ? 'NARROWLY' : 'WIDELY', width: landscape ? height : width,
      height: landscape ? width : height, gutterType: 'LEFT_ONLY' }) +
    '><hp:margin' + attrs({ header: headerArea, footer: footerArea, gutter: 0, left: margins.left, right: margins.right,
      top: margins.top - headerArea, bottom: footerArea ? margins.footer : margins.bottom }) + '/></hp:pagePr>' +
    note('foot', -1, 'EACH_COLUMN') + note('end', 14692344, 'END_OF_DOCUMENT') + pageBorder + '</hp:secPr>' +
    '<hp:ctrl><hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCount="' + count +
    '" sameSz="1" sameGap="' + gap + '"/></hp:ctrl>' +
    (numbering ? '<hp:ctrl><hp:pageNum pos="BOTTOM_CENTER" formatType="DIGIT" sideChar="' +
      xmlEscape(numbering.side) + '"/></hp:ctrl>' : '');
}

function shapeStart(tag, id, width, height, shape, extra = {}) {
  const transform = ' e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"';
  return '<hp:' + tag + attrs({ id: 100000000 + id, zOrder: id, numberingType: 'PICTURE',
    textWrap: shape.inline ? 'TOP_AND_BOTTOM' : shape.behind ? 'BEHIND_TEXT' : 'IN_FRONT_OF_TEXT',
    textFlow: 'BOTH_SIDES', lock: 0, dropcapstyle: 'None', href: '', groupLevel: 0, instid: 200000000 + id, ...extra
  }) + '><hp:offset x="0" y="0"/>' +
    '<hp:orgSz' + attrs({ width, height }) + '/><hp:curSz' + attrs({ width, height }) + '/>' +
    '<hp:flip horizontal="0" vertical="0"/><hp:rotationInfo' +
    attrs({ angle: 0, centerX: Math.round(width / 2), centerY: Math.round(height / 2), rotateimage: 1 }) +
    '/><hp:renderingInfo><hc:transMatrix' + transform + '/><hc:scaMatrix' + transform + '/><hc:rotMatrix' +
    transform + '/></hp:renderingInfo>';
}

const corners = (width, height) => [[0, 0], [width, 0], [width, height], [0, height]]
  .map(([x, y], i) => '<hc:pt' + i + attrs({ x, y }) + '/>').join('');

function objectPosition({ x, y, width, height, inline }) {
  const relative = inline ? 'PARA' : 'PAPER';
  return '<hp:sz' + attrs({ width, widthRelTo: 'ABSOLUTE', height, heightRelTo: 'ABSOLUTE', protect: 0 }) +
    '/><hp:pos' + attrs({ treatAsChar: Number(!!inline), affectLSpacing: 0, flowWithText: Number(!!inline),
      allowOverlap: Number(!inline), holdAnchorAndSO: 0, vertRelTo: relative, horzRelTo: relative,
      vertAlign: 'TOP', horzAlign: 'LEFT', vertOffset: inline ? 0 : y, horzOffset: inline ? 0 : x
    }) + '/><hp:outMargin left="0" right="0" top="0" bottom="0"/>' +
    '<hp:shapeComment/>';
}

function pictureXml(picture, id, objects) {
  objects.trace?.picture(picture, 100000000 + id);
  const [x, y, right, bottom] = picture.bounds;
  const width = right - x;
  const height = bottom - y;
  const imageId = objects.images.push(picture);
  return shapeStart('pic', id, width, height, picture, { reverse: 0 }) + '<hc:img binaryItemIDRef="image' + imageId +
    '" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/><hp:imgRect>' + corners(width, height) +
    '</hp:imgRect><hp:imgClip' + attrs({ left: 0, right: width, top: 0, bottom: height }) +
    '/><hp:inMargin left="0" right="0" top="0" bottom="0"/><hp:imgDim' + attrs({ dimwidth: width, dimheight: height }) +
    '/><hp:effects/>' + objectPosition({ x, y, width, height, inline: picture.inline }) + '</hp:pic>';
}

function shapeXml(shape, styles, objects) {
  const id = ++objects.count;
  if (shape.kind === 'picture') return pictureXml(shape, id, objects);
  const [x, y, right, bottom] = shape.bounds;
  const width = Math.max(1, right - x);
  const height = Math.max(1, bottom - y);
  const line = shape.kind === 'line';
  const vertical = line && bottom - y > right - x;
  const tag = line ? 'line' : 'rect';
  const stroke = shape.stroke;
  const thickness = Math.round(stroke?.width || (line ? stroke.bounds[3] - stroke.bounds[1] : 0));
  const lineStyle = !stroke ? 'NONE' : !stroke.dashes?.some(Boolean) ? 'SOLID' :
    stroke.dashes[0] * 100 <= Math.max(thickness * 1.8, 115) ? 'DOT' : 'DASH';
  const brush = shape.fill ? '<hc:fillBrush><hc:winBrush' + attrs({ faceColor: shape.fill.color,
    hatchColor: '#000000', alpha: Math.round(255 * (1 - shape.fill.alpha)) }) + '/></hc:fillBrush>' : '';
  const text = shape.paragraphs?.length ? '<hp:drawText lastWidth="' + width + '" name="" editable="1">' +
    '<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="TOP" linkListIDRef="0" ' +
    'linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">' +
    shape.paragraphs.map((p, i) => writeParagraph(p, 2147483648 + i, false, '', styles, objects, 0, [],
      objects.trace && { kind: 'text-box', id: 100000000 + id })).join('') +
    '</hp:subList><hp:textMargin left="0" right="0" top="0" bottom="0"/></hp:drawText>' : '';
  return shapeStart(tag, id, width, height, shape, line ? { isReverseHV: 0 } : { ratio: shape.ratio || 0 }) +
    '<hp:lineShape' + attrs({ color: stroke?.color || '#000000', width: Math.max(1, thickness), style: lineStyle,
      endCap: 'FLAT', headStyle: 'NORMAL', tailStyle: 'NORMAL', headfill: 1, tailfill: 1,
      headSz: 'SMALL_SMALL', tailSz: 'SMALL_SMALL', outlineStyle: 'NORMAL',
      alpha: stroke ? Math.round(255 * (1 - stroke.alpha)) : 0 }) + '/>' + brush +
    '<hp:shadow type="NONE" color="#000000" offsetX="0" offsetY="0" alpha="0"/>' + text +
    (line ? '<hc:startPt x="0" y="0"/><hc:endPt' +
      attrs({ x: vertical ? 0 : width, y: vertical ? height : 0 }) + '/>' : corners(width, height)) +
    objectPosition({ x, y, width, height }) + '</hp:' + tag + '>';
}

function tableXml(table, styles, objects) {
  const id = ++objects.count;
  objects.trace?.outputTable(table, 100000000 + id);
  const [x, y, right, bottom] = table.box;
  const floating = table.floating;
  const relative = floating ? 'PAPER' : 'PARA';
  const rows = Array.from({ length: table.rows }, () => []);
  for (const cell of table.cells) {
    const [left, top, end, lower] = cell.box;
    const content = cell.paragraphs.length ? cell.paragraphs.map((p, i) =>
      writeParagraph(p, 2147483648 + i, false, '', styles, objects, 0, [],
        objects.trace && { kind: 'table-cell', id: 100000000 + id, row: cell.row, col: cell.col })).join('') :
      '<hp:p id="2147483648" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">' +
      '<hp:run charPrIDRef="' + styles.emptyCell() + '"><hp:t/></hp:run></hp:p>';
    rows[cell.row].push('<hp:tc' + attrs({ name: '', header: 0, hasMargin: 1, protect: 0, editable: 0, dirty: 0,
      borderFillIDRef: styles.borderFill(cell) }) + '><hp:subList' + attrs({ id: '', textDirection: 'HORIZONTAL',
      lineWrap: 'BREAK', vertAlign: cell.align, linkListIDRef: 0, linkListNextIDRef: 0, textWidth: 0,
      textHeight: 0, hasTextRef: 0, hasNumRef: 0 }) + '>' + content + '</hp:subList><hp:cellAddr' +
      attrs({ colAddr: cell.col, rowAddr: cell.row }) + '/><hp:cellSpan' +
      attrs({ colSpan: cell.colSpan, rowSpan: cell.rowSpan }) + '/><hp:cellSz' +
      attrs({ width: end - left, height: lower - top }) + '/><hp:cellMargin' + attrs(cell.margin) + '/></hp:tc>');
  }
  return '<hp:run charPrIDRef="0"><hp:tbl' + attrs({ id: 100000000 + id, zOrder: id, numberingType: 'TABLE',
    textWrap: floating ? 'IN_FRONT_OF_TEXT' : 'TOP_AND_BOTTOM', textFlow: 'BOTH_SIDES', lock: 0, dropcapstyle: 'None',
    pageBreak: 'NONE', repeatHeader: 0, rowCnt: table.rows, colCnt: table.columns, cellSpacing: 0,
    borderFillIDRef: 1, noAdjust: 1 }) + '><hp:sz' + attrs({ width: right - x, widthRelTo: 'ABSOLUTE',
    height: bottom - y, heightRelTo: 'ABSOLUTE', protect: 0 }) + '/><hp:pos' +
    attrs({ treatAsChar: Number(!floating), affectLSpacing: 0, flowWithText: Number(!floating),
      allowOverlap: Number(!!floating), holdAnchorAndSO: 0, vertRelTo: relative, horzRelTo: relative,
      vertAlign: 'TOP', horzAlign: 'LEFT', vertOffset: floating ? y : 0, horzOffset: floating ? x : 0 }) +
    '/><hp:outMargin left="0" right="0" top="0" bottom="0"/><hp:inMargin left="0" right="0" top="0" bottom="0"/>' +
    rows.map(row => '<hp:tr>' + row.join('') + '</hp:tr>').join('') + '</hp:tbl></hp:run>';
}

function writeRuns(runs, prefix, styles, objects, target) {
  const content = [];
  let id;
  let text = '';
  const flush = () => {
    if (id !== undefined) content.push('<hp:run charPrIDRef="' + id + '"><hp:t>' + text + '</hp:t></hp:run>');
    text = '';
    id = undefined;
  };
  if (prefix) content.push('<hp:run charPrIDRef="' + (runs[0] ? styles.charPr(runs[0]) : 0) + '">' + prefix + '</hp:run>');
  for (const glyph of runs) {
    const current = styles.charPr(glyph);
    if (!glyph.picture) objects.trace?.place(glyph, target);
    if (glyph.compose) {
      flush();
      const format = '<hp:charPr prIDRef="4294967295"/>'.repeat(10);
      content.push('<hp:run charPrIDRef="' + current + '"><hp:compose circleType="SHAPE_RECTANGLE" ' +
        'charSz="-3" composeType="SPREAD" charPrCnt="10" composeText="' + xmlEscape(glyph.compose) +
        '">' + format + '</hp:compose></hp:run>');
      continue;
    }
    if (glyph.picture) {
      flush();
      objects.trace?.place(glyph, { kind: 'picture', id: 100000001 + objects.count });
      content.push('<hp:run charPrIDRef="' + current + '">' +
        pictureXml({ ...glyph.picture, inline: true }, ++objects.count, objects) + '</hp:run>');
      continue;
    }
    if (current !== id) flush();
    id = current;
    text += glyph.char === '\t' ? '<hp:tab width="' + Math.max(0, Math.round(glyph.advance * glyph.ratio / 100)) +
      '" leader="0" type="1"/>' : xmlEscape(glyph.char);
  }
  flush();
  return content.join('') || '<hp:run charPrIDRef="0"><hp:t/></hp:run>';
}

function writeParagraph(p, id, pageBreak, prefix, styles, objects, prefixUnits = 0, floating = [], target) {
  const para = p ? styles.paraPr(p) : 0;
  const runs = p?.table && !prefix ? '' : writeRuns(p?.runs || [], prefix, styles, objects,
    target ?? (objects.trace && { kind: 'body-paragraph', id }));
  const tables = (p?.table ? [p.table, ...(p?.anchoredTables || [])] : p?.anchoredTables || [])
    .map(table => tableXml(table, styles, objects)).join('');
  const shapes = [...floating, ...(p?.shapes || [])].map(shape =>
    '<hp:run charPrIDRef="0">' + shapeXml(shape, styles, objects) + '</hp:run>').join('');
  const segments = (p?.segments || []).map((line, i, lines) => '<hp:lineseg' + attrs({
    textpos: line.textpos + (i > 0 ? prefixUnits : 0), vertpos: line.vertical, vertsize: line.height,
    textheight: line.height, baseline: Math.round(line.height * 0.85), spacing: i === lines.length - 1 ? 0 : line.spacing,
    horzpos: line.x, horzsize: Math.max(1, line.width), flags: i === 0 ? 393216 : 262144
  }) + '/>').join('');
  return '<hp:p' + attrs({ id, paraPrIDRef: para, styleIDRef: 0, pageBreak: Number(pageBreak),
    columnBreak: Number(p?.columnBreak ?? false), merged: 0 }) + '>' + runs + tables + shapes +
    (segments ? '<hp:linesegarray>' + segments + '</hp:linesegarray>' : '') + '</hp:p>';
}

function writeSection(section, styles, objects, preview, activity, traces) {
  let id = 0;
  let prefix = sectionControl(section);
  let prefixUnits = section.numbering ? 24 : 16;
  if (traces) objects.trace = traces[0];
  for (const name of ['header', 'footer']) {
    const matter = section[name];
    if (!matter) continue;
    const { paragraphs, height } = matter;
    prefixUnits += 8;
    const content = paragraphs.map(p => {
      const paragraphId = id++;
      return writeParagraph(p, paragraphId, false, '', styles, objects, 0, [],
        objects.trace && { kind: name, id: paragraphId });
    }).join('');
    prefix += '<hp:ctrl><hp:' + name + ' id="' + id +
      '" applyPageType="BOTH"><hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="TOP" ' +
      'linkListIDRef="0" linkListNextIDRef="0" textWidth="' + section.columnWidth + '" textHeight="' +
      height + '" hasTextRef="0" hasNumRef="0">' + content + '</hp:subList></hp:' + name + '></hp:ctrl>';
  }
  const previewText = p => {
    if (p.table) {
      for (const cell of p.table.cells) cell.paragraphs.forEach(previewText);
    } else if (p.runs?.length) preview.push(p.runs.map(g => g.compose ?? g.char).join(''));
    for (const table of p.anchoredTables || []) {
      for (const cell of table.cells) cell.paragraphs.forEach(previewText);
    }
    for (const shape of p.shapes || []) shape.paragraphs?.forEach(previewText);
  };
  const pages = section.pages.map(({ paragraphs, numberText, floating }, page) => {
    if (traces) objects.trace = traces[page];
    activity?.();
    section.header?.paragraphs.forEach(previewText);
    for (const p of paragraphs) {
      if (p) previewText(p);
    }
    section.footer?.paragraphs.forEach(previewText);
    if (numberText) preview.push(numberText);
    const nodes = paragraphs.length ? paragraphs : [null];
    return nodes.map((p, i) => {
      const first = page === 0 && i === 0;
      return writeParagraph(p, id++, !!page && i === 0, first ? prefix : '', styles, objects,
        first ? prefixUnits : 0, i === 0 ? floating : []);
    }).join('');
  });
  return XML + '<hs:sec' + namespaces + '>' + pages.join('') + '</hs:sec>';
}

function containerRdf(paths) {
  const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
  const pkg = HWP + '2016/meta/pkg#';
  const parts = paths.map(([path, type]) =>
    '<rdf:Description rdf:about=""><ns0:hasPart xmlns:ns0="' + pkg + '" rdf:resource="' + path +
    '"/></rdf:Description><rdf:Description rdf:about="' + path + '"><rdf:type rdf:resource="' + pkg + type +
    '"/></rdf:Description>').join('');
  return XML + '<rdf:RDF xmlns:rdf="' + rdf + '">' + parts + '<rdf:Description rdf:about=""><rdf:type rdf:resource="' +
    pkg + 'Document"/></rdf:Description></rdf:RDF>';
}

export async function writeHwpx(sections, activity, traces) {
  const styles = createStyles();
  const objects = { images: [], count: 0 };
  const { images } = objects;
  const preview = [];
  let nextTrace = 0;
  const sectionFiles = sections.map((section, i) => {
    const pageTraces = traces?.slice(nextTrace, nextTrace + section.pages.length);
    nextTrace += section.pages.length;
    return { name: 'Contents/section' + i + '.xml', data: writeSection(section, styles, objects, preview, activity, pageTraces) };
  });
  const entries = [
    { name: 'mimetype', data: 'application/hwp+zip', store: true },
    { name: 'version.xml', data: XML + '<hv:HCFVersion xmlns:hv="' + HWP + '2011/version" tagetApplication="WORDPROCESSOR" ' +
      'major="5" minor="1" micro="0" buildNumber="1" os="1" xmlVersion="1.4" application="PalgongPDF" appVersion="1.0.2"/>' },
    { name: 'Contents/header.xml', data: XML + '<hh:head' + namespaces + ' version="1.4" secCnt="' +
      sections.length + '">' + styles.header() + '</hh:head>' },
    ...images.map((image, i) => ({ name: 'BinData/image' + (i + 1) + '.' + (image.format || 'png'), data: image.bytes, store: true })),
    ...sectionFiles,
    { name: 'Preview/PrvText.txt', data: preview.join('\r\n') },
    { name: 'settings.xml', data: XML + '<ha:HWPApplicationSetting xmlns:ha="' + HWP +
      '2011/app"><ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/></ha:HWPApplicationSetting>' },
    { name: 'META-INF/container.rdf', data: containerRdf([['Contents/header.xml', 'HeaderFile'],
      ...sectionFiles.map(file => [file.name, 'SectionFile'])]) }
  ];
  const manifest = (id, href, mediaType = 'application/xml', embedded = false) => '<opf:item' +
    attrs({ id, href, 'media-type': mediaType, ...(embedded ? { isEmbeded: '1' } : {}) }) + '/>';
  const packages = manifest('header', 'Contents/header.xml') + images.map((image, i) =>
    manifest('image' + (i + 1), 'BinData/image' + (i + 1) + '.' + (image.format || 'png'),
      image.format === 'jpg' ? 'image/jpeg' : 'image/png', true)).join('') +
    sectionFiles.map((item, i) => manifest('section' + i, item.name)).join('') + manifest('settings', 'settings.xml');
  const spine = ['header', ...sectionFiles.map((_, i) => 'section' + i)].map(id =>
    '<opf:itemref idref="' + id + '" linear="yes"/>').join('');
  entries.push(
    { name: 'Contents/content.hpf', data: XML + '<opf:package' + namespaces + ' version="" unique-identifier="" id="">' +
      '<opf:metadata><opf:title/><opf:language>ko</opf:language><opf:meta name="creator" content="text"/>' +
      '<opf:meta name="lastsaveby" content="text"/></opf:metadata><opf:manifest>' + packages +
      '</opf:manifest><opf:spine>' + spine + '</opf:spine></opf:package>' },
    { name: 'META-INF/container.xml', data: XML +
      '<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" ' +
      'xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf"><ocf:rootfiles>' +
      '<ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>' +
      '<ocf:rootfile full-path="Preview/PrvText.txt" media-type="text/plain"/>' +
      '<ocf:rootfile full-path="META-INF/container.rdf" media-type="application/rdf+xml"/>' +
      '</ocf:rootfiles></ocf:container>' },
    { name: 'META-INF/manifest.xml', data: XML +
      '<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>' }
  );
  return zipWrite(entries, activity);
}
