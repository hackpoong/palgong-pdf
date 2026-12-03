// 전체 메뉴와 도장 목록에서 검색 가능한 명령을 모은다.
import { h, icon, openDialog, closePopover, alertBox, uid } from './ui.js';
import { pngURL } from './stamp.js';
import { initTextStamps, sortStamps } from './stamptext.js';

const ALIASES = new Map([
  ['페이지 번호', ['쪽 번호']],
  ['페이지 이동…', ['쪽 찾아가기']],
  ['PDF 병합', ['합치기']],
  ['개인정보 삭제', ['마스킹', '일괄 마스킹', '가리기']],
  ['이미지 목록', ['이미지 저장', '이미지 추출', '그림']],
  ['HWP → PDF', ['한글', 'hwp 변환']]
]);
const INITIALS = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const normalize = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, '');
let current;

function initials(text) {
  return [...text].map(ch => {
    const n = ch.charCodeAt(0) - 0xac00;
    return n >= 0 && n < 11172 ? INITIALS[Math.floor(n / 588)] : ch;
  }).join('');
}

function menuCommands(items, parents = []) {
  return items.flatMap(it => {
    if (it.submenu) return menuCommands(it.submenu, [...parents, it.label]);
    if (!it.onClick) return [];
    return [{ ...it, icon: it.icon || it.paletteIcon, group: parents.join(' · '),
      id: it.paletteId || JSON.stringify([...parents, it.label]) }];
  });
}

async function stampCommands(app) {
  const doc = app.active?.kind === 'doc' && !app.active.loading ? app.active : null;
  const store = window.native.stamps;
  await initTextStamps(store).catch(() => {});
  const stamps = sortStamps(await store.list());
  return stamps.filter(stamp => !stamp.hidden).map(stamp => ({
    id: `stamp:${stamp.id}`, label: stamp.name, icon: 'stamp',
    group: '내 도장', disabled: !doc,
    async onClick() {
      try {
        const png = pngURL(await store.read(stamp.id));
        if (app.active !== doc) return;
        if (doc.mode !== 'doc') doc.setMode('doc');
        doc.viewer.an.setStamp({ ...stamp, png });
      } catch (e) { alertBox('도장을 불러오지 못했습니다', e.message); }
    }
  }));
}

// ───────── 통합 검색 창(find.js)에서 쓰는 명령 검색 ─────────
export function commandSource(app) {
  return { commands: menuCommands(app.mainMenuItems()), stamps: stampCommands(app).catch(() => []) };
}

export function recentCommandIds(app) {
  const saved = app.settings.paletteRecent;
  return Array.isArray(saved) ? saved : [];
}

// 검색어가 있으면 이름·소속·별칭의 부분 일치와 초성, 없으면 최근 실행한 명령
export function matchCommands(commands, text, recent) {
  const query = normalize(text);
  if (!query) {
    const byId = new Map(commands.map(it => [it.id, it]));
    return recent.map(id => byId.get(id)).filter(Boolean);
  }
  return commands.filter(it => [it.label, it.group, ...(ALIASES.get(it.label) || [])].some(t => {
    const word = normalize(t);
    return word.includes(query) || initials(word).includes(query);
  }));
}

export function runCommand(app, command) {
  if (!command || command.disabled) return false;
  app.saveSetting('paletteRecent', [command.id, ...recentCommandIds(app).filter(id => id !== command.id)].slice(0, 5));
  command.onClick();
  return true;
}

export function openPalette(app) {
  if (current) { current.focus(); return; }
  closePopover();
  const commands = menuCommands(app.mainMenuItems());
  const saved = app.settings.paletteRecent;
  const recent = Array.isArray(saved) ? saved : [];
  const list = h('div', { class: 'palette-list', id: `palette-${uid()}`, role: 'listbox', 'aria-label': '검색 결과' });
  const empty = h('p', { class: 'palette-empty', role: 'status' }, '찾은 기능이 없습니다');
  const input = h('input', { class: 'palette-input', type: 'text', role: 'combobox', placeholder: '기능 검색',
    'aria-label': '기능 검색', 'aria-controls': list.id, 'aria-expanded': 'true', 'aria-autocomplete': 'list' });
  const dialog = openDialog({ cls: 'palette', buttons: [], content: [
    h('div', { class: 'palette-search' }, icon('search', 16), input), list, empty
  ] });
  dialog.el.setAttribute('aria-label', '기능 검색');
  const back = dialog.el.parentElement;
  back.classList.add('palette-back');
  back.addEventListener('pointerdown', e => { if (e.target === back) dialog.close(); });
  current = input;

  let results = [], rows = [], selected = -1;
  let moved = false;
  function select(index, scroll = true) {
    rows[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    const row = rows[index];
    if (!row) { input.removeAttribute('aria-activedescendant'); return; }
    row.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }

  function render(keepSelection = false) {
    const query = normalize(input.value);
    const previous = keepSelection ? results[selected]?.id : null;
    if (query) {
      results = commands.filter(it => [it.label, it.group, ...(ALIASES.get(it.label) || [])].some(text => {
        const word = normalize(text);
        return word.includes(query) || initials(word).includes(query);
      }));
    } else {
      const byId = new Map(commands.map(it => [it.id, it]));
      results = [...recent.map(id => byId.get(id)).filter(Boolean), ...commands.filter(it => !recent.includes(it.id))];
    }
    rows = results.map((it, i) => h('div', { id: `${list.id}-${i}`, class: 'palette-row', role: 'option',
      title: it.title, 'aria-disabled': String(!!it.disabled), 'aria-selected': 'false',
      onpointerdown: e => e.preventDefault(), onclick: () => execute(i) },
      icon(it.icon, 16), h('span', { class: 'palette-label' }, it.label),
      it.hint && h('span', { class: 'palette-hint' }, it.hint), h('span', { class: 'palette-group' }, it.group)));
    list.replaceChildren(...rows);
    empty.hidden = !!rows.length;
    if (!keepSelection) list.scrollTop = 0;
    selected = -1;
    const index = results.findIndex(it => it.id === previous && !it.disabled);
    select(index >= 0 ? index : results.findIndex(it => !it.disabled), keepSelection);
  }

  function execute(index) {
    const command = results[index];
    if (!command || command.disabled) return;
    dialog.close(command);
  }

  input.addEventListener('input', () => { moved = false; render(); });
  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); execute(selected); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    for (let i = selected + step; i >= 0 && i < results.length; i += step) {
      if (!results[i].disabled) { moved = true; select(i); break; }
    }
  });
  dialog.result.then(command => {
    current = null;
    if (!command) return;
    app.saveSetting('paletteRecent', [command.id, ...recent.filter(id => id !== command.id)].slice(0, 5));
    command.onClick();
  });
  render();
  stampCommands(app).then(stamps => {
    if (current !== input) return;
    commands.push(...stamps);
    render(moved);
  }).catch(() => {}); // 도장 저장소를 읽지 못해도 메뉴 명령은 검색할 수 있다.
}
