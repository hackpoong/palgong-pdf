import { xmlEscape } from '../gwannae/xlsx.js';
import { LANGUAGES } from './fonts.js';
import { clamp } from './layout.js';

const unitNamespace = 'http://www.hancom.co.kr/hwpml/2016/HwpUnitChar';
const enumerated = (name, items) => '<hh:' + name + ' itemCnt="' + items.length + '">' +
  items.join('') + '</hh:' + name + '>';
const attributes = values => Object.entries(values).map(([key, value]) =>
  ' ' + key + '="' + xmlEscape(value) + '"').join('');
const byLang = value => Object.fromEntries(LANGUAGES.map(lang => [lang, value]));

function register(items, key, make) {
  if (!items.has(key)) items.set(key, { id: items.size, ...make() });
  return items.get(key).id;
}

function unitsSwitch(current, legacy) {
  return '<hp:switch><hp:case hp:required-namespace="' + unitNamespace + '">' + current +
    '</hp:case><hp:default>' + legacy + '</hp:default></hp:switch>';
}

function marginXml({ inset, rightInset, indent, before, after }, lineSpacing, legacy) {
  const margins = { intent: indent, left: inset, right: rightInset, prev: before, next: after };
  const items = Object.entries(margins).map(([key, value]) =>
    '<hc:' + key + ' value="' + value * (legacy ? 2 : 1) + '" unit="HWPUNIT"/>').join('');
  const spacing = lineSpacing.value * (legacy && lineSpacing.type !== 'PERCENT' ? 2 : 1);
  return '<hh:margin>' + items + '</hh:margin><hh:lineSpacing type="' + lineSpacing.type + '" value="' +
    spacing + '" unit="HWPUNIT"/>';
}

function tabXml(id, stops) {
  const items = stops.map(stop => unitsSwitch(
    '<hh:tabItem pos="' + stop + '" type="LEFT" leader="NONE" unit="HWPUNIT"/>',
    '<hh:tabItem pos="' + 2 * stop + '" type="LEFT" leader="NONE"/>'));
  return '<hh:tabPr id="' + id + '" autoTabLeft="0" autoTabRight="0">' + items.join('') + '</hh:tabPr>';
}

const noBorders = '<hh:borderFill id="1" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">' +
  '<hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>' +
  ['leftBorder', 'rightBorder', 'topBorder', 'bottomBorder', 'diagonal'].map(name =>
    '<hh:' + name + ' type="' + (name === 'diagonal' ? 'SOLID' : 'NONE') + '" width="0.1 mm" color="#000000"/>').join('') +
  '</hh:borderFill>';

const borderWidths = [0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 1, 1.5, 2, 3, 4, 5];

function borderXml(id, borders, fill) {
  const marks = ['left', 'right', 'top', 'bottom'].map(name => {
    const line = borders[name];
    const mm = (line?.width ?? 0) * 25.4 / 7200;
    const width = borderWidths.reduce((best, value) => Math.abs(value - mm) < Math.abs(best - mm) ? value : best);
    return '<hh:' + name + 'Border' + attributes({
      type: line?.type ?? 'NONE', width: (Number.isInteger(width) ? width.toFixed(1) : width) + ' mm',
      color: line?.color ?? '#000000'
    }) + '/>';
  }).join('');
  return '<hh:borderFill id="' + id + '" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">' +
    '<hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>' +
    marks + '<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>' +
    (fill ? '<hc:fillBrush><hc:winBrush' + attributes({ faceColor: fill, hatchColor: '#999999', alpha: 0 }) +
      '/></hc:fillBrush>' : '') + '</hh:borderFill>';
}

const body = {
  face: '함초롬바탕', height: 1000, ratio: 100, spacing: 0, bold: false, italic: false, color: '#000000'
};
const defaultParagraph = { align: 'LEFT', inset: 0, rightInset: 0, indent: 0, before: 0, after: 0,
  lineSpacing: { type: 'PERCENT', value: 100 }, tabs: [] };

export function createStyles() {
  const fonts = Object.fromEntries(LANGUAGES.map(lang => [lang, new Map([[body.face, 0]])]));
  const chars = new Map();
  const paragraphs = new Map();
  const tabs = new Map();
  const borders = new Map();

  function borderFill(cell) {
    if (!cell.fill && !Object.values(cell.borders).some(Boolean)) return 1;
    const key = JSON.stringify([cell.borders, cell.fill]);
    if (!borders.has(key)) {
      const id = borders.size + 2;
      borders.set(key, { id, xml: borderXml(id, cell.borders, cell.fill) });
    }
    return borders.get(key).id;
  }

  function charPr(glyph) {
    const { face, bold, italic, color, underline, strike, offset = 0 } = glyph;
    // HWPX는 0.01pt 단위지만 PDF 내보내기는 보통 0.12pt 단위로 반올림한다.
    const nearby = Math.round(glyph.height / 100) * 100;
    const height = Math.max(100, Math.abs(glyph.height - nearby) <= 8 ? nearby : Math.round(glyph.height));
    const ratio = clamp(Math.round(glyph.styleRatio ?? glyph.ratio), 50, 200);
    const spacing = clamp(Math.round(glyph.spacing), -50, 50);
    const fontRef = Object.fromEntries(LANGUAGES.map(lang => {
      const family = lang === 'latin' ? glyph.latinFace ?? face :
        lang === 'hangul' ? glyph.hangulFace ?? face : face;
      if (!fonts[lang].has(family)) fonts[lang].set(family, fonts[lang].size);
      return [lang, fonts[lang].get(family)];
    }));
    return register(chars, JSON.stringify([fontRef, height, ratio, spacing, bold, italic, color, underline, strike, offset]),
      () => ({ fontRef, height, ratio, spacing, bold, italic, color, underline, strike, offset }));
  }

  function paraPr(input) {
    const { align, inset, rightInset = 0, indent, before, after = 0, lineSpacing, lineWrap = 'BREAK',
      tabs: stops, condense = 0 } = input;
    const tab = register(tabs, stops.join(','), () => ({ stops }));
    return register(paragraphs, JSON.stringify([align, inset, rightInset, indent, before, after, lineSpacing, lineWrap, tab, condense]),
      () => ({ align, inset, rightInset, indent, before, after, lineSpacing, lineWrap, tab, condense }));
  }

  charPr(body);
  paraPr(defaultParagraph);

  function header() {
    const levels = LANGUAGES.map(lang => {
      const entries = [...fonts[lang]].map(([face, id]) => '<hh:font' +
        attributes({ id, face, type: 'TTF', isEmbedded: 0 }) + '/>');
      return '<hh:fontface lang="' + lang.toUpperCase() + '" fontCnt="' + entries.length + '">' +
        entries.join('') + '</hh:fontface>';
    });
    const text = [...chars.values()].map(style => {
      const { id, height, color, fontRef, ratio, spacing, underline, strike, bold, italic, offset } = style;
      return '<hh:charPr' + attributes({ id, height, textColor: color, shadeColor: 'none', useFontSpace: 0,
        useKerning: 0, symMark: 'NONE', borderFillIDRef: 1 }) + '>' +
        '<hh:fontRef' + attributes(fontRef) + '/><hh:ratio' + attributes(byLang(ratio)) +
        '/><hh:spacing' + attributes(byLang(spacing)) + '/><hh:relSz' + attributes(byLang(100)) +
        '/><hh:offset' + attributes(byLang(offset)) + '/>' + (bold ? '<hh:bold/>' : '') + (italic ? '<hh:italic/>' : '') +
        '<hh:underline type="' + (underline ? 'BOTTOM' : 'NONE') + '" shape="SOLID" color="' + (underline || '#000000') +
        '"/><hh:strikeout shape="' + (strike ? 'SOLID' : 'NONE') + '" color="' + (strike || '#000000') +
        '"/><hh:outline type="NONE"/><hh:shadow type="NONE" color="#C0C0C0" offsetX="10" offsetY="10"/></hh:charPr>';
    });
    const para = [...paragraphs.values()].map(style =>
      '<hh:paraPr id="' + style.id + '" tabPrIDRef="' + style.tab +
      '" condense="' + style.condense + '" fontLineHeight="0" snapToGrid="0" suppressLineNumbers="0" checked="0">' +
      '<hh:align horizontal="' + style.align + '" vertical="BASELINE"/><hh:heading type="NONE" idRef="0" level="0"/>' +
      '<hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="BREAK_WORD" widowOrphan="0" keepWithNext="0" ' +
      'keepLines="0" pageBreakBefore="0" lineWrap="' + style.lineWrap + '"/><hh:autoSpacing eAsianEng="0" eAsianNum="0"/>' +
      unitsSwitch(marginXml(style, style.lineSpacing, false), marginXml(style, style.lineSpacing, true)) +
      '<hh:border borderFillIDRef="1" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" ' +
      'connect="0" ignoreMargin="0"/></hh:paraPr>');
    return '<hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/><hh:refList>' +
      enumerated('fontfaces', levels) + enumerated('borderFills', [noBorders, ...[...borders.values()].map(border => border.xml)]) + enumerated('charProperties', text) +
      enumerated('tabProperties', [...tabs.values()].map(({ id, stops }) => tabXml(id, stops))) +
      enumerated('paraProperties', para) + enumerated('styles', [
        '<hh:style id="0" type="PARA" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" ' +
        'nextStyleIDRef="0" langID="1042" lockForm="0"/>'
      ]) + '</hh:refList><hh:compatibleDocument targetProgram="HWP201X"><hh:layoutCompatibility/>' +
      '</hh:compatibleDocument><hh:docOption><hh:linkinfo path="" pageInherit="0" footnoteInherit="0"/>' +
      '</hh:docOption><hh:trackchageConfig flags="56"/>';
  }

  return { charPr, paraPr, borderFill, header, emptyCell: () => charPr({ ...body, height: 100 }) };
}
