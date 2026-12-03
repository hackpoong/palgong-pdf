// 글자 도장은 같은 그림으로 미리 보고 긴 변 1200px PNG를 저장한다.
import { h, checkbox, select, colorRow, openDialog, toastError, makeDialogDraggable } from './ui.js';
import { loadCatalog, fontFamilyChoices, resolveOriginal } from './textedit.js';

const COLORS = [['빨강', '#e60012'], ['남색', '#1f2a7a'], ['검정', '#000000']];
const DEFAULTS = { text: '', shape: 'rect', boxes: 1, font: 'Batang', color: COLORS[0][1], justify: true, whiteBg: false };
const BUILTINS = [
  ['builtin-original-copy', { ...DEFAULTS, text: '원본대조필', shape: 'boxes', font: 'BatangChe', color: COLORS[1][1] }],
  ['builtin-confidential', { ...DEFAULTS, text: '대외비', font: 'GungsuhChe' }],
  ['builtin-approval', { kind: 'approval', titles: ['주무관', '팀장', '과장'], coop: false, coopLabel: '협조', font: 'Batang', color: '#000000', whiteBg: false }]
];
const LOGOS = [
  ['daegu-logo', '대구광역시 로고'],
  ['daegu-logo-text', '대구광역시 로고+텍스트'],
  ['daegu-slogan-symbol', '시정슬로건 심볼형'],
  ['daegu-slogan-text', '시정슬로건 텍스트형']
];
export const STAMP_BUILTIN_ORDER = [
  ...LOGOS.map(([file]) => 'builtin-' + file),
  ...BUILTINS.map(([id]) => id)
];

// 기본 도장을 정해진 순서로 앞쪽에 두고, 사용자가 만든 도장은 만든 순서대로 뒤에 둔다.
export function sortStamps(list) {
  const rank = id => {
    const idx = STAMP_BUILTIN_ORDER.indexOf(id);
    return idx >= 0 ? idx : STAMP_BUILTIN_ORDER.length;
  };
  return list
    .map((stamp, idx) => ({ stamp, idx, rank: rank(stamp.id) }))
    .sort((a, b) => a.rank - b.rank || (a.rank === STAMP_BUILTIN_ORDER.length ? (a.stamp.created || 0) - (b.stamp.created || 0) : 0) || a.idx - b.idx)
    .map(entry => entry.stamp);
}
const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });

function stampFace(catalog, font) {
  return catalog.find(f => f.postscriptName === font)
    || resolveOriginal(catalog, { name: font, serif: true }).face
    || resolveOriginal(catalog, { name: '맑은 고딕' }).face;
}

function draw(canvas, settings, face) {
  const g = canvas.getContext('2d');
  const { text, shape, boxes, color, justify } = settings;
  const font = `100px ${face ? JSON.stringify(face.family) + ', ' : ''}"Malgun Gothic", Pretendard, sans-serif`;
  const height = 148, border = 9, pad = 32;
  const cells = shape === 'boxes' ? boxes : 0;
  const letters = Array.from(graphemes.segment(text), part => part.segment);
  g.font = font;
  const metrics = g.measureText(text), widths = letters.map(letter => g.measureText(letter).width);
  const separateW = widths.reduce((a, b) => a + b, 0);
  const gaps = Math.max(0, letters.length - 1);
  // 「글자 간격 고르게」를 끄면 spacing(그림 단위, Alt+Shift+N/W)만큼 글자 사이를 띄운다.
  const spacing = justify ? 0 : (settings.spacing ?? 0);
  const textW = justify ? Math.max(height, Math.max(metrics.width, separateW) + pad * 2 + gaps * (cells ? 6 : 40))
    : Math.max(height, separateW + gaps * spacing + pad * 2);
  const width = textW + cells * height, scale = 1200 / Math.max(width, height);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.max(1, Math.round(height * scale));
  g.scale(canvas.width / width, canvas.height / height);
  g.strokeStyle = g.fillStyle = color;
  g.lineWidth = border;
  const half = border / 2;
  if (settings.whiteBg) {
    g.fillStyle = '#ffffff';
    g.fillRect(half, half, width - border, height - border);
    g.fillStyle = color;
  }
  g.strokeRect(half, half, width - border, height - border);
  g.beginPath();
  for (let i = 0; i < cells; i++) {
    const x = textW + i * height;
    g.moveTo(x, half);
    g.lineTo(x, height - half);
  }
  g.stroke();
  g.font = font;
  const y = (height + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
  let x = justify && gaps ? pad : (textW - separateW - gaps * spacing) / 2;
  const gap = justify && gaps ? (textW - 2 * pad - separateW) / gaps : spacing;
  letters.forEach((letter, i) => {
    g.fillText(letter, x, y);
    x += widths[i] + gap;
  });
}

// 자간 단축키(Alt+Shift+N 좁게 / Alt+Shift+W 넓게): 글자 도장 설정을 바꿨으면 true
export function stampSpacingKey(e, settings) {
  if (!(e.altKey && e.shiftKey && !e.ctrlKey && (e.code === 'KeyN' || e.code === 'KeyW')) || settings.kind === 'approval') return false;
  settings.spacing = Math.max(-30, Math.min(160, (settings.justify ? 0 : settings.spacing ?? 0) + (e.code === 'KeyW' ? 8 : -8)));
  settings.justify = false;
  return true;
}

// ───────────── 결재란 ─────────────
const APPROVAL_COLORS = [['검정', '#000000'], ['빨강', '#e60012'], ['남색', '#1f2a7a']];
// 칸을 늘릴 때 차례로 채우는 기본 이름
const APPROVAL_SEQ = ['주무관', '팀장', '과장', '국장', '부시장', '시장'];
export const APPROVAL_DEFAULTS = { kind: 'approval', titles: APPROVAL_SEQ.slice(0, 3), coop: false, coopLabel: '협조', font: 'Batang', color: '#000000', whiteBg: false };
const AP = { label: 46, cell: 112, title: 40, sign: 84, line: 3, last: 1.1 };

// 그림 단위(긴 변 1200px로 늘리기 전) 배치. 결재 칸은 같은 폭, 맨 오른쪽 칸만 10% 넓다.
// 협조 줄은 왼쪽 「협조」 아래로 한 칸이 가로로 꽉 찬다. cells: 즉석 수정할 수 있는 이름 칸
export function approvalLayout(s) {
  const rowH = AP.title + AP.sign, n = s.titles.length;
  const xs = [AP.label];
  for (let i = 0; i < n; i++) xs.push(xs[i] + AP.cell * (i === n - 1 ? AP.last : 1));
  const width = xs[n], height = rowH * (s.coop ? 2 : 1);
  const cells = s.titles.map((name, i) => ({ list: 'titles', i, x: xs[i], y: 0, w: xs[i + 1] - xs[i], h: AP.title, hitH: rowH }));
  if (s.coop) cells.push({ list: 'coopLabel', x: 0, y: rowH, w: AP.label, h: rowH, hitH: rowH, vertical: true });
  return { width, height, rowH, xs, cells };
}

function fontOf(face, size) {
  return `${size}px ${face ? JSON.stringify(face.family) + ', ' : ''}"Malgun Gothic", Pretendard, sans-serif`;
}

function drawApproval(canvas, s, face) {
  const g = canvas.getContext('2d');
  const L = approvalLayout(s), scale = 1200 / Math.max(L.width, L.height), { rowH, xs } = L;
  canvas.width = Math.round(L.width * scale);
  canvas.height = Math.max(1, Math.round(L.height * scale));
  g.scale(canvas.width / L.width, canvas.height / L.height);
  g.strokeStyle = g.fillStyle = s.color;
  g.lineWidth = AP.line;
  const half = AP.line / 2, W = L.width;
  if (s.whiteBg) {
    g.fillStyle = '#ffffff';
    g.fillRect(half, half, W - AP.line, L.height - AP.line);
    g.fillStyle = s.color;
  }
  const cx = v => Math.min(Math.max(v, half), W - half), cy = v => Math.min(Math.max(v, half), L.height - half);
  const line = (x0, y0, x1, y1) => { g.moveTo(cx(x0), cy(y0)); g.lineTo(cx(x1), cy(y1)); };
  g.beginPath();
  line(0, 0, W, 0);
  line(AP.label, AP.title, W, AP.title);
  line(0, rowH, W, rowH);
  for (const x of xs) line(x, 0, x, rowH);
  line(0, 0, 0, L.height);
  line(W, 0, W, L.height);
  if (s.coop) {
    line(AP.label, rowH, AP.label, L.height);
    line(0, L.height, W, L.height);
  }
  g.stroke();
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  // 세로 글자(결재·협조): 칸 높이에 고르게
  const vertical = (text, y0, h) => {
    const chars = Array.from(graphemes.segment(text || ''), part => part.segment);
    g.font = fontOf(face, Math.min(27, h / Math.max(2, chars.length) * 0.8));
    chars.forEach((ch, i) => g.fillText(ch, AP.label / 2, y0 + h * (chars.length < 2 ? 0.5 : 0.27 + 0.46 * i / (chars.length - 1))));
  };
  vertical('결재', 0, rowH);
  if (s.coop) vertical(s.coopLabel ?? '협조', rowH, rowH);
  s.titles.forEach((name, i) => {
    if (!name) return;
    let size = 25;
    g.font = fontOf(face, size);
    const cw = xs[i + 1] - xs[i], room = cw - 14, w = g.measureText(name).width;
    if (w > room) { size = Math.max(12, size * room / w); g.font = fontOf(face, size); }
    g.fillText(name, xs[i] + cw / 2, AP.title / 2 + 1);
  });
}
// 글자 도장·결재란 그림을 설정값으로 다시 그린다.
export async function renderStamp(settings) {
  const catalog = await loadCatalog().catch(() => []);
  const canvas = h('canvas');
  const face = stampFace(catalog, settings.font);
  if (settings.kind === 'approval') drawApproval(canvas, settings, face);
  else draw(canvas, settings, face);
  return { png: canvas.toDataURL('image/png'), w: canvas.width, h: canvas.height };
}

// 문서에 찍은 글자 도장·결재란을 모달로 고친다(목록의 원본 도장은 바꾸지 않는다).
export async function editPlacedStamp(app, settings0, focusCell) {
  const catalog = await loadCatalog().catch(() => []);
  const approval = settings0.kind === 'approval';
  const s = approval
    ? { ...structuredClone(APPROVAL_DEFAULTS), ...structuredClone(settings0) }
    : { ...DEFAULTS, ...structuredClone(settings0) };
  const preview = h('canvas', { role: 'img', 'aria-label': '도장 미리 보기' });
  const paint = () => {
    const face = stampFace(catalog, s.font);
    if (approval) drawApproval(preview, s, face);
    else draw(preview, { ...s, text: (s.text || '').trim() }, face);
  };
  let tried = false, textInput = null, coopInput = null;
  const field = (label, control) => h('div', { class: 'stamptext-field' }, h('span', null, label), control);
  const fields = h('div', { class: 'stamptext-fields' });
  const syncInvalid = () => {
    if (textInput) textInput.setAttribute('aria-invalid', String(tried && !textInput.value.trim()));
  };
  if (approval) {
    const titleInputs = s.titles.map((name, i) => h('input', {
      class: 'inp', type: 'text', value: name, maxlength: 20,
      autofocus: focusCell?.list === 'titles' ? focusCell.i === i : i === 0,
      'aria-label': `결재 ${i + 1}번 칸 이름`,
      oninput: e => { s.titles[i] = e.target.value; paint(); }
    }));
    fields.append(field('칸 이름', h('div', { class: 'stamp-edit-titles' }, ...titleInputs)));
    if (s.coop) {
      coopInput = h('input', {
        class: 'inp', type: 'text', value: s.coopLabel ?? '협조', maxlength: 20,
        autofocus: focusCell?.list === 'coopLabel',
        'aria-label': '협조 글자',
        oninput: e => { s.coopLabel = e.target.value; paint(); }
      });
      fields.append(field('협조 글자', coopInput));
    }
  } else {
    textInput = h('input', {
      class: 'inp', type: 'text', value: s.text || '', maxlength: 40, autofocus: true,
      'aria-label': '내용',
      oninput: e => { s.text = e.target.value; syncInvalid(); paint(); }
    });
    fields.append(field('내용', textInput));
  }
  const setColor = color => { s.color = color; colors.paint(); paint(); };
  const colors = colorRow(app, {
    colors: approval ? APPROVAL_COLORS : COLORS,
    value: () => s.color,
    pick: setColor,
    preview: () => { const initial = s.color; return { input: setColor, commit: setColor, cancel: () => setColor(initial) }; }
  });
  const whiteBg = checkbox('뒤에 흰 배경 넣기', !!s.whiteBg, value => { s.whiteBg = value; paint(); });
  fields.append(field('색상', colors.el), whiteBg.el);
  const confirm = {
    label: '확인', kind: 'primary',
    before: async () => {
      tried = true;
      if (!approval) {
        const text = textInput.value.trim();
        syncInvalid();
        if (!text) {
          textInput.focus();
          return false;
        }
        s.text = text;
      } else {
        s.titles = s.titles.map(t => t.trim());
        if (s.coop) s.coopLabel = (s.coopLabel ?? '협조').trim();
      }
      paint();
      return { textSettings: s, png: preview.toDataURL('image/png'), w: preview.width, h: preview.height };
    }
  };
  const dialog = openDialog({
    title: '도장 수정', width: 460, cls: 'stamp-edit-dlg',
    content: h('div', { class: 'stamp-edit-modal' },
      h('div', { class: 'stamptext-preview' }, preview),
      fields),
    buttons: [confirm, { label: '취소', value: null }]
  });
  makeDialogDraggable(dialog);
  if (!approval) {
    dialog.el.addEventListener('keydown', e => {
      if (!stampSpacingKey(e, s)) return;
      e.preventDefault(); e.stopPropagation();
      paint();
    });
  }
  paint();
  const result = await dialog.result;
  colors.close();
  return result;
}

function fontPicker(catalog, settings, onChange) {
  const { frequent, list } = fontFamilyChoices(catalog);
  const initialFace = stampFace(catalog, settings.font);
  const font = h('select', { class: 'dropdown', 'aria-label': '글꼴' });
  const options = entries => entries.map(([value, label]) => h('option', { value }, label));
  if (!list.some(([value]) => value === settings.font)) {
    const label = initialFace ? list.find(([value]) => value === initialFace.postscriptName)?.[1] : null;
    font.append(h('option', { value: settings.font }, label || '기본 한글 글꼴'));
  }
  if (frequent.length) font.append(h('optgroup', { label: '자주 쓰는 글꼴' }, options(frequent)));
  if (list.length) font.append(h('optgroup', { label: '설치된 글꼴' }, options(list)));
  font.value = settings.font;
  font.addEventListener('change', () => { settings.font = font.value; onChange(); });
  return font;
}

export async function editApprovalStamp(app, stamp, copy = false) {
  const catalog = await loadCatalog().catch(() => []);
  const base = stamp?.textSettings?.kind === 'approval' ? stamp.textSettings : APPROVAL_DEFAULTS;
  const s = { ...structuredClone(APPROVAL_DEFAULTS), ...structuredClone(base) };
  delete s.coopTitles; // 4차 결재란의 협조 칸 목록(지금은 한 칸 고정)
  const preview = h('canvas', { role: 'img', 'aria-label': '결재란 미리 보기' });
  const paint = () => drawApproval(preview, s, stampFace(catalog, s.font));
  const titleList = h('div', { class: 'appr-list' });
  const renderTitles = () => {
    titleList.replaceChildren(...s.titles.map((name, i) => h('div', { class: 'appr-row' },
      h('input', { class: 'inp', type: 'text', value: name, maxlength: 20, 'aria-label': `결재 ${i + 1}번 칸 이름`,
        oninput: e => { s.titles[i] = e.target.value; paint(); } }),
      h('button', { type: 'button', class: 'ibtn appr-b', title: '칸 지우기', 'aria-label': '칸 지우기', disabled: s.titles.length <= 1,
        onclick: () => { s.titles.splice(i, 1); renderTitles(); paint(); } }, '✕'))),
    h('button', { type: 'button', class: 'btn appr-add', disabled: s.titles.length >= 8,
      onclick: () => {
        // 주무관 → 팀장 → 과장 → 국장 → 부시장 → 시장 순으로 채운다(이미 있는 이름은 건너뜀).
        s.titles.push(APPROVAL_SEQ.find(name => !s.titles.includes(name)) || '');
        renderTitles(); paint();
        titleList.querySelectorAll('input')[s.titles.length - 1]?.focus();
      } }, '+ 칸 추가'));
  };
  const coop = checkbox('협조 칸 넣기', s.coop, value => { s.coop = value; paint(); });
  const font = fontPicker(catalog, s, paint);
  const setColor = color => { s.color = color; colors.paint(); paint(); };
  const colors = colorRow(app, { colors: APPROVAL_COLORS, value: () => s.color, pick: setColor,
    preview: () => { const initial = s.color; return { input: setColor, commit: setColor, cancel: () => setColor(initial) }; } });
  const whiteBg = checkbox('뒤에 흰 배경 넣기', !!s.whiteBg, value => { s.whiteBg = value; paint(); });
  const field = (label, control) => h('div', { class: 'stamptext-field' }, h('span', null, label), control);
  const fields = h('div', { class: 'stamptext-fields' },
    field('결재 칸', titleList),
    field('협조', h('div', { class: 'appr-coop' }, coop.el, h('small', { class: 'appr-hint' }, '찍은 뒤 두 번 누르면 바꿀 수 있습니다'))),
    field('글꼴', font), field('색', colors.el), whiteBg.el);
  renderTitles();  let saving = false;
  const save = { label: '저장', kind: 'primary', before: async () => {
    if (saving) return false;
    saving = save.el.disabled = true;
    try {
      const textSettings = structuredClone(s);
      const auto = names => '결재 ' + names.filter(Boolean).join('·');
      const name = !copy && stamp && stamp.name !== auto(stamp.textSettings?.titles || []) ? stamp.name : auto(s.titles);
      return { id: copy ? undefined : stamp?.id, name, textSettings, png: await pngOf(preview) };
    } catch (err) {
      toastError(err.message);
      saving = save.el.disabled = false;
      return false;
    }
  } };
  const dialog = openDialog({
    title: '결재란', width: 720,
    content: h('div', { class: 'stamptext-form' }, fields, h('div', { class: 'stamptext-preview' }, preview)),
    buttons: [save, { label: '취소' }]
  });
  dialog.el.setAttribute('aria-label', '결재란');
  makeDialogDraggable(dialog);
  paint();
  const result = await dialog.result;
  colors.close();
  return result;
}

async function pngOf(canvas) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('PNG 그림을 만들 수 없습니다.');
  return blob.arrayBuffer();
}

async function ensureBuiltins(store) {
  const list = await store.list();
  const seeded = store.seeded ? await store.seeded() : [];
  const missing = BUILTINS.filter(([id]) => !seeded.includes(id) && !list.some(stamp => stamp.id === id));
  const catalog = missing.length ? await loadCatalog().catch(() => []) : [];
  for (const [id, textSettings] of missing) {
    const canvas = h('canvas');
    const face = stampFace(catalog, textSettings.font);
    let name;
    if (textSettings.kind === 'approval') {
      drawApproval(canvas, textSettings, face);
      name = '결재 ' + textSettings.titles.filter(Boolean).join('·');
    } else {
      draw(canvas, textSettings, face);
      name = textSettings.text;
    }
    await store.initBuiltin({ id, name, textSettings, png: await pngOf(canvas) });
  }
  for (const [file, name] of LOGOS) {
    const id = 'builtin-' + file;
    if (seeded.includes(id) || list.some(stamp => stamp.id === id)) continue;
    const response = await fetch('assets/stamps/' + file + '.png');
    if (!response.ok) throw new Error('기본 도장 그림을 읽지 못했습니다.');
    await store.initBuiltin({ id, name, png: await response.arrayBuffer() });
  }
}

let builtinInit;
export function initTextStamps(store) {
  return builtinInit ||= ensureBuiltins(store).catch(err => {
    builtinInit = null;
    throw err;
  });
}

export async function editTextStamp(app, stamp, copy = false) {
  const catalog = await loadCatalog().catch(() => []);
  const { frequent, list } = fontFamilyChoices(catalog);
  const settings = { ...DEFAULTS, ...stamp?.textSettings };
  const input = h('input', { class: 'inp', type: 'text', value: settings.text, autofocus: true });
  const preview = h('canvas', { role: 'img', 'aria-label': '도장 미리 보기' });
  const paint = () => draw(preview, { ...settings, text: input.value.trim() }, stampFace(catalog, settings.font));
  const shape = select([
    { value: 'rect', label: '네모 (대외비형)' },
    { value: 'boxes', label: '네모 + 빈 칸 (원본대조필형)' }
  ], settings.shape, value => {
    settings.shape = value;
    boxCount.disabled = value !== 'boxes';
    paint();
  });
  const boxCount = select([1, 2, 3].map(n => ({ value: n, label: String(n) })), settings.boxes, value => {
    settings.boxes = +value;
    paint();
  });
  shape.setAttribute('aria-label', '모양');
  boxCount.setAttribute('aria-label', '빈 칸 수');
  boxCount.disabled = settings.shape !== 'boxes';
  const initialFace = stampFace(catalog, settings.font);
  const font = h('select', { class: 'dropdown', 'aria-label': '글꼴' });
  const options = entries => entries.map(([value, label]) => h('option', { value }, label));
  const knownFont = list.some(([value]) => value === settings.font);
  if (!knownFont) {
    const label = initialFace ? list.find(([value]) => value === initialFace.postscriptName)?.[1] : null;
    font.append(h('option', { value: settings.font }, label || '기본 한글 글꼴'));
  }
  if (frequent.length) font.append(h('optgroup', { label: '자주 쓰는 글꼴' }, options(frequent)));
  if (list.length) font.append(h('optgroup', { label: '설치된 글꼴' }, options(list)));
  font.value = settings.font;
  font.addEventListener('change', () => { settings.font = font.value; paint(); });
  const setColor = color => {
    settings.color = color;
    colors.paint();
    paint();
  };
  const colors = colorRow(app, { colors: COLORS, value: () => settings.color, pick: setColor,
    preview: () => {
      const initial = settings.color;
      return { input: setColor, commit: setColor, cancel: () => setColor(initial) };
    }
  });
  const justify = checkbox('글자 간격 고르게', settings.justify, value => {
    settings.justify = value;
    paint();
  });
  const whiteBg = checkbox('뒤에 흰 배경 넣기', !!settings.whiteBg, value => {
    settings.whiteBg = value;
    paint();
  });
  const field = (label, control) => h('label', { class: 'stamptext-field' }, h('span', null, label), control);
  const fields = h('div', { class: 'stamptext-fields' }, field('글자', input), field('모양', shape), field('빈 칸 수', boxCount),
    field('글꼴', font), h('div', { class: 'stamptext-field' }, h('span', null, '색'), colors.el), justify.el, whiteBg.el);
  let saving = false;
  input.addEventListener('input', () => { save.el.disabled = saving || !input.value.trim(); paint(); });
  const save = { label: '저장', kind: 'primary', before: async () => {
    const text = input.value.trim();
    if (!text || saving) return false;
    saving = save.el.disabled = true;
    try {
      const name = !copy && stamp && stamp.name !== stamp.textSettings.text ? stamp.name : text;
      return { id: copy ? undefined : stamp?.id, name, textSettings: { ...settings, text }, png: await pngOf(preview) };
    } catch (err) {
      toastError(err.message);
      saving = false;
      save.el.disabled = !input.value.trim();
      return false;
    }
  } };
  const dialog = openDialog({
    title: '글자 도장', width: 660,
    content: h('div', { class: 'stamptext-form' }, fields, h('div', { class: 'stamptext-preview' }, preview)),
    buttons: [save, { label: '취소' }]
  });
  dialog.el.setAttribute('aria-label', '글자 도장');
  makeDialogDraggable(dialog);
  // Alt+Shift+N/W: 자간 좁게/넓게(「글자 간격 고르게」는 꺼진다)
  dialog.el.addEventListener('keydown', e => {
    if (!stampSpacingKey(e, settings)) return;
    e.preventDefault(); e.stopPropagation();
    justify.input.checked = false;
    paint();
  });
  save.el.disabled = !input.value.trim();
  paint();
  const result = await dialog.result;
  colors.close();
  return result;
}
