import { alertBox, baseName, button, h, isImagePath, isPdfPath } from '../ui.js';
import { DIRECTION_LABEL, EVIDENCE_LABEL, isDirectional } from './model.js';
import { loadEvidenceFile } from './read.js';

export const EVIDENCE_DRAG = 'application/x-onpdf-travel-evidence';
const imageExtensions = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'tiff', 'tif', 'avif'];
const accepted = file => isPdfPath(file.name) || isImagePath(file.name) || /^image\//.test(file.type || '');

export function choiceInput(label, values, selected, onChange) {
  const select = h('select', { class: 'inp', 'aria-label': label, onchange: e => onChange(e.target.value) },
    Object.entries(values).map(([key, text]) => h('option', { value: key }, text)));
  select.value = selected ?? '';
  return select;
}

export function canAssign(card, direction) {
  return isDirectional(card) ? !!direction || card.kind === 'toll' : !direction;
}

export function evidenceInput({ getTrip, update, pending, isClosed }) {
  const cards = h('div', { class: 'gwo-cards' });
  const status = h('p', { class: 'gwo-loading', role: 'status', hidden: true }, '증빙 읽는 중…');
  const pick = button('파일 추가', { onClick: async () => {
    const paths = await window.native.openDialog({ title: '증빙 파일 선택', multi: true,
      filters: [{ name: 'PDF·그림', extensions: ['pdf', ...imageExtensions] }] });
    if (paths) await add((Array.isArray(paths) ? paths : [paths]).map(path => ({ name: baseName(path), path })));
  } });
  const drop = h('div', { class: 'dropzone gw-dropzone gwo-evidence-drop' }, 'PDF·그림 끌어다 놓기·붙여 넣기', pick);
  const el = h('aside', { class: 'gwo-evidence', 'aria-label': '증빙' }, h('h3', null, '증빙'), drop, status, cards);
  let busy = false;
  const controls = new Map();

  async function add(files) {
    if (busy || isClosed()) return;
    const trip = getTrip();
    busy = true;
    pick.disabled = true;
    status.hidden = false;
    pending(true);
    const errors = [];
    try {
      for (const file of files) {
        if (isClosed()) break;
        try {
          if (!accepted(file)) throw new Error('PDF 또는 그림 파일을 선택해 주세요.');
          const list = await loadEvidenceFile(file);
          if (isClosed()) break;
          trip.cards.push(...list);
          update();
          render();
        } catch (error) {
          errors.push(file.name + '\n' + error.message);
        }
      }
      if (errors.length && !isClosed()) await alertBox('증빙을 읽지 못했습니다', errors.join('\n\n'));
    } finally {
      busy = false;
      status.hidden = true;
      pick.disabled = false;
      pending(false);
    }
  }

  async function addBlobs(files) {
    if (busy || !files.length) return;
    await add(files.map(blob => {
      const path = window.native.pathForFile(blob);
      return { name: blob.name || '그림', type: blob.type, ...(path ? { path } : { blob }) };
    }));
  }

  drop.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    drop.classList.add('drag-over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
  drop.addEventListener('drop', e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('drag-over');
    void addBlobs([...e.dataTransfer.files]);
  });

  function paste(e) {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    void addBlobs(files);
  }

  function changed(card, key, value) {
    card[key] = value;
    card.confidence[key] = value == null || value === '' ? 'low' : 'high';
    if (key === 'kind') {
      if (!isDirectional(card)) card.direction = null;
      if (!canAssign(card, card.direction)) card.manual = false;
    }
    update();
  }

  function cardControl(card) {
    const kind = choiceInput('증빙 종류', EVIDENCE_LABEL, card.kind, value => changed(card, 'kind', value));
    const input = (key, label, type = 'text') => h('input', { class: 'inp', type, 'aria-label': label,
      placeholder: label, inputMode: key === 'amount' ? 'numeric' : undefined, value: card[key] ?? '',
      oninput: e => {
        let value = e.target.value;
        if (key === 'amount') {
          value = value.replace(/\D/g, '');
          if (!Number.isSafeInteger(Number(value))) value = '';
          e.target.value = value;
          value = value ? Number(value) : null;
        }
        changed(card, key, value);
      } });
    const fields = { kind, date: input('date', '증빙 날짜', 'date'), from: input('from', '출발지'),
      to: input('to', '도착지'), amount: input('amount', '결제금액'), name: input('name', '증빙 이름') };
    const assign = h('select', { class: 'inp', 'aria-label': '붙일 곳 고르기', onchange: () => {
      const [personKey, direction] = assign.value.split(':');
      card.personKey = personKey || null;
      card.direction = direction || null;
      card.manual = !!personKey;
      update();
    } });
    const thumb = h('img', { src: card.image, alt: card.label, draggable: true,
      ondragstart: e => { e.dataTransfer.setData(EVIDENCE_DRAG, card.id); e.dataTransfer.effectAllowed = 'move'; } });
    controls.set(card.id, { fields, assign });
    return h('div', { class: 'gwo-card' }, thumb, h('div', { class: 'gwo-card-fields' },
      h('div', { class: 'gwo-card-type' }, fields.kind, fields.date),
      fields.from, fields.to, fields.amount, fields.name), assign);
  }

  function sync() {
    const trip = getTrip();
    for (const card of trip.cards) {
      const control = controls.get(card.id);
      if (!control) continue;
      for (const [key, input] of Object.entries(control.fields)) input.classList.toggle('gwo-unknown', card.confidence[key] === 'low');
      const { assign } = control;
      const dirs = card.kind === 'toll' ? ['', ...Object.keys(DIRECTION_LABEL)]
        : isDirectional(card) ? Object.keys(DIRECTION_LABEL) : [''];
      const options = [['', '붙일 곳 고르기'], ...trip.people.flatMap((person, i) => dirs.map(direction => [
        person.key + ':' + direction, (person.name || String(i + 1)) +
          (direction ? ' · ' + DIRECTION_LABEL[direction] : '') + (card.kind === 'toll' || card.kind === 'other' ? ' · 첨부만' : '')
      ]))];
      const signature = JSON.stringify(options);
      if (assign.dataset.options !== signature) {
        assign.replaceChildren(...options.map(([value, label]) => h('option', { value }, label)));
        assign.dataset.options = signature;
      }
      const selected = card.personKey != null ? card.personKey + ':' + (card.direction || '') : '';
      assign.value = options.some(([key]) => key === selected) ? selected : '';
      assign.classList.toggle('gwo-unknown', !assign.value);
    }
  }

  function render() {
    controls.clear();
    cards.replaceChildren(...getTrip().cards.map(cardControl));
    sync();
  }

  return { el, sync, render, paste };
}
