// 아이콘(Fluent UI System Icons)과 글꼴(Pretendard)을 앱 폴더로 모은다: node scripts/build-assets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = path.join(root, 'node_modules', '@fluentui', 'svg-icons', 'icons');

const ICONS = {
  home: 'home_20_regular', add: 'add_20_regular', dismiss: 'dismiss_20_regular', dismiss16: 'dismiss_16_regular',
  pdf: 'document_pdf_20_regular', doc: 'document_20_regular', docText: 'document_text_20_regular', grid: 'grid_20_regular',
  cursor: 'cursor_20_regular', hand: 'hand_left_20_regular', undo: 'arrow_undo_20_regular', redo: 'arrow_redo_20_regular',
  search: 'search_20_regular', print: 'print_20_regular', save: 'save_20_regular',
  chevDown: 'chevron_down_20_regular', chevLeft: 'chevron_left_20_regular', chevRight: 'chevron_right_20_regular',
  chevUp: 'chevron_up_20_regular', chevDown16: 'chevron_down_16_regular', more: 'more_horizontal_20_regular', copy: 'copy_20_regular',
  rotateCw: 'arrow_rotate_clockwise_20_regular', rotateCcw: 'arrow_rotate_counterclockwise_20_regular',
  delete: 'delete_20_regular', image: 'image_20_regular', imageMulti: 'image_multiple_20_regular', imageAdd: 'image_add_20_regular', car: 'vehicle_car_profile_ltr_20_regular',
  train: 'vehicle_subway_20_regular', automation: 'document_briefcase_20_regular',
  download: 'arrow_download_20_regular', cut: 'cut_20_regular',
  check: 'checkmark_20_regular', check16: 'checkmark_16_filled', checkCircle: 'checkmark_circle_20_regular',
  highlight: 'highlight_20_regular', note: 'note_20_regular', noteFilled: 'note_20_filled', notes: 'notepad_20_regular',
  paste: 'clipboard_paste_20_regular', lock: 'lock_closed_20_regular', unlock: 'lock_open_20_regular',
  crop: 'crop_20_regular', pageNumber: 'document_page_number_20_regular', drop: 'drop_20_regular',
  compress: 'arrow_minimize_20_regular', merge: 'merge_20_regular', split: 'document_split_hint_20_regular',
  mask: 'eye_off_20_regular', info: 'info_20_regular', help: 'question_circle_20_regular',
  folderOpen: 'folder_open_20_regular', zoomIn: 'add_20_regular', zoomOut: 'subtract_20_regular', twoPage: 'book_open_20_regular',
  zoomInCircle: 'add_circle_20_regular', zoomOutCircle: 'subtract_circle_20_regular',
  onePage: 'document_one_page_20_regular', fitPage: 'page_fit_20_regular', fitWidth: 'arrow_autofit_width_20_regular',
  fitHeight: 'arrow_autofit_height_20_regular', scroll: 'arrow_bidirectional_up_down_20_regular', open: 'open_20_regular',
  text: 'text_t_20_regular', box: 'square_hint_20_regular', selectAll: 'select_all_on_20_regular', docAdd: 'document_add_20_regular',
  docCopy: 'document_copy_20_regular', docMulti: 'document_multiple_20_regular', history: 'history_20_regular',
  warning: 'warning_20_regular', error: 'error_circle_20_regular', key: 'key_20_regular', eraser: 'eraser_20_regular',
  keyboard: 'keyboard_20_regular', color: 'color_20_regular', arrowUp: 'arrow_up_20_regular',
  arrowDown: 'arrow_down_20_regular', reorder: 're_order_dots_vertical_20_regular', docSearch: 'document_search_20_regular',
  auto: 'cursor_hover_20_regular', docArrow: 'document_arrow_right_20_regular',
  panelRightExpand: 'panel_right_expand_20_regular', panelRightContract: 'panel_right_contract_20_regular',
  refresh: 'arrow_clockwise_20_regular', cover: 'document_one_page_multiple_20_regular',
  settings: 'settings_20_regular',
  pen: 'pen_20_regular', ink: 'ink_stroke_20_regular', textbox: 'textbox_20_regular',
  shapes: 'shapes_20_regular', square: 'square_20_regular', circle: 'circle_20_regular', line: 'line_20_regular',
  bookmark: 'bookmark_20_regular',
  pin: 'pin_20_regular', pinOff: 'pin_off_20_regular', underline: 'text_underline_20_regular', strike: 'text_strikethrough_20_regular',
  expand: 'arrow_expand_20_regular', tableSplit: 'table_cells_split_20_regular',
  thumbs: 'document_multiple_20_regular',
  docBlank: 'document_20_regular',
  eyedropper: 'eyedropper_16_regular',
  sparkle: 'sparkle_20_regular', wand: 'wand_20_regular', brush: 'paint_brush_20_regular',
  contactCard: 'contact_card_20_regular', prohibited: 'prohibited_20_regular'
};

// 직접 그린 아이콘(20px). 글자는 앱 글꼴로 그린다.
const GA = (extra) => `<text x="1.5" y="15.2" font-size="13.5" font-weight="600" font-family="Pretendard, 'Malgun Gothic', sans-serif">가</text>${extra}`;
const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';
const LINE20 = 'fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"';
const CUSTOM = {
  gaPlus: GA(`<path d="M15.5 3.5v6M12.5 6.5h6" ${STROKE}/>`),
  gaMinus: GA(`<path d="M12.5 6.5h6" ${STROKE}/>`),
  spWide: `<text x="5" y="11" font-size="11" font-weight="600" font-family="Pretendard, 'Malgun Gothic', sans-serif">가</text><path d="M1.5 15.5h17M4 13l-2.5 2.5L4 18M16 13l2.5 2.5L16 18" ${STROKE}/>`,
  spNarrow: `<text x="5" y="11" font-size="11" font-weight="600" font-family="Pretendard, 'Malgun Gothic', sans-serif">가</text><path d="M1.5 15.5h5.5M13 15.5h5.5M4.5 13 7 15.5 4.5 18M15.5 13 13 15.5 15.5 18" ${STROKE}/>`,
  arrowLine: `<path d="M4 16 16 4M9 4h7v7" ${STROKE}/>`,
  lineDiag: `<path d="M4 16 16 4" ${STROKE}/>`,
  grip: `<circle cx="7.5" cy="5" r="1.2"/><circle cx="12.5" cy="5" r="1.2"/><circle cx="7.5" cy="10" r="1.2"/><circle cx="12.5" cy="10" r="1.2"/><circle cx="7.5" cy="15" r="1.2"/><circle cx="12.5" cy="15" r="1.2"/>`,
  stamp: `<path d="M8.2 4.3a1.8 1.8 0 0 1 3.6 0c0 .9-.7 1.6-.9 2.7-.1.6.3 1 .9 1h2.7a2 2 0 0 1 2 2v1.8a.7.7 0 0 1-.7.7H4.2a.7.7 0 0 1-.7-.7V10a2 2 0 0 1 2-2h2.7c.6 0 1-.4.9-1-.2-1.1-.9-1.8-.9-2.7ZM4 15.5h12" ${LINE20}/>`,
  textedit: `<path d="M3.5 5.5V4h7.5v1.5M7.25 4v10.5M5.5 14.5h3.5M15.4 7.4a1.55 1.55 0 0 1 2.2 2.2l-5.3 5.3-2.8.6.6-2.8Z" ${LINE20}/>`,
  stmtPortrait: [40, `<rect x="10" y="5" width="20" height="30" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M14 11h12M14 16h12M14 21h12M14 26h12M14 30h8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/>`],
  stmtLandscape: [40, `<rect x="5" y="10" width="30" height="20" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 15h20M10 20h20M10 25h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/>`],
  evLandscape: [40, `<rect x="4" y="9" width="32" height="22" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="7" y="12" width="26" height="16" rx="1" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.5"/><path d="M7 17.3h26M7 22.6h26M15.6 12v16M24.3 12v16" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.65"/>`],
  evPortrait1: [40, `<rect x="9" y="4" width="22" height="32" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="12" y="14" width="16" height="12" rx="1" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.4"/><path d="M12 18h16M12 22h16M17.3 14v12M22.6 14v12" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.65"/>`],
  evPortrait2: [40, `<rect x="9" y="4" width="22" height="32" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="12" y="7.5" width="16" height="11" rx="1" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.4"/><path d="M12 11.2h16M12 14.8h16M17.3 7.5v11M22.6 7.5v11" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.65"/><rect x="12" y="21.5" width="16" height="11" rx="1" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.4"/><path d="M12 25.2h16M12 28.8h16M17.3 21.5v11M22.6 21.5v11" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.65"/>`],
  insarangSave: `<path d="M9.1 17.5H2.5V2.5h10.4L16.5 6.1v3M5.5 2.5v5h6.8v-5M10.1 4v2.1M5.5 17.5V11h5.1" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="butt" stroke-linejoin="miter"/><path fill="currentColor" fill-rule="evenodd" d="M14.2 9.4a4.8 4.8 0 1 0 0 9.6a4.8 4.8 0 1 0 0-9.6Zm-.7 2h1.4v2.6h1.4l-2.1 2.4l-2.1-2.4h1.4Z"/>`
};

let out = '// 자동 생성 파일: scripts/build-assets.mjs (Fluent UI System Icons, MIT)\nexport const ICONS = {\n';
const missing = [];
for (const [key, file] of Object.entries(ICONS)) {
  const p = path.join(iconDir, file + '.svg');
  if (!fs.existsSync(p)) { missing.push(key + ' → ' + file); continue; }
  const svg = fs.readFileSync(p, 'utf8');
  const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/fill="#[0-9a-fA-F]{3,6}"/g, 'fill="currentColor"').trim();
  const size = Number(/_(\d+)_\w+$/.exec(file)[1]);
  out += `  ${JSON.stringify(key)}: [${size}, ${JSON.stringify(inner)}],\n`;
}
for (const [key, val] of Object.entries(CUSTOM)) {
  const [size, inner] = Array.isArray(val) ? val : [20, val];
  out += `  ${JSON.stringify(key)}: [${size}, ${JSON.stringify(inner)}],\n`;
}
out += '};\n';
if (missing.length) {
  console.error('없는 아이콘:\n  ' + missing.join('\n  '));
  process.exit(1);
}
fs.mkdirSync(path.join(root, 'app', 'js'), { recursive: true });
fs.writeFileSync(path.join(root, 'app', 'js', 'icons.js'), out);
console.log('icons.js:', Object.keys(ICONS).length, '개');

const fontSrc = path.join(root, 'node_modules', 'pretendard', 'dist', 'web', 'variable', 'woff2', 'PretendardVariable.woff2');
const fontDst = path.join(root, 'app', 'fonts');
fs.mkdirSync(fontDst, { recursive: true });
fs.copyFileSync(fontSrc, path.join(fontDst, 'PretendardVariable.woff2'));
console.log('font:', fs.statSync(path.join(fontDst, 'PretendardVariable.woff2')).size, 'bytes');
// 저장 파일에 넣는 글꼴(주석·워터마크·쪽 번호). 저장할 때 쓰인 글자만 남긴다.
const ttfSrc = path.join(root, 'node_modules', 'pretendard', 'dist', 'public', 'static', 'alternative', 'Pretendard-Regular.ttf');
fs.copyFileSync(ttfSrc, path.join(fontDst, 'Pretendard-Regular.ttf'));
console.log('embed font:', fs.statSync(path.join(fontDst, 'Pretendard-Regular.ttf')).size, 'bytes');
