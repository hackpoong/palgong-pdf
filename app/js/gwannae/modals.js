import { button, checkbox, dragTrack, h, icon, openDialog, showPopover, uid } from '../ui.js';
import { bankByCode, findBank, searchBanks, splitBankAccount, validateAccount } from './banks.js';
import { defaultDateText, gradeNum } from './model.js';
import { checkerTitleFor, splitCheckerLine } from './session.js';

const POSITIONS = ['실장', '국장', '과장', '본부장', '단장'];
const SOSOK_NONE = '해당없음';
const SOSOK_CUSTOM = '직접 입력';
const SOSOK_OPTIONS = [SOSOK_NONE, ...POSITIONS, SOSOK_CUSTOM];

export const PEOPLE_DIALOG_WIDTH = 920;

export function deptPlaceholder(org) {
  return org ? `${org} ○○○○팀` : '○○과 ○○○○팀';
}

export function focusInvalid(el, wrap) {
  if (!el) return;
  const tr = el.closest('tr');
  if (tr && wrap) {
    const headH = wrap.querySelector('thead')?.getBoundingClientRect().height || 0;
    const wrapRect = wrap.getBoundingClientRect();
    const trRect = tr.getBoundingClientRect();
    if (trRect.top < wrapRect.top + headH) wrap.scrollTop -= wrapRect.top + headH - trRect.top;
    else if (trRect.bottom > wrapRect.bottom) wrap.scrollTop += trRect.bottom - wrapRect.bottom;
  } else {
    el.scrollIntoView({ block: 'nearest' });
  }
  el.focus({ preventScroll: true });
}

export function bindAccountPaste(account, bank, onApplied) {
  account.addEventListener('paste', e => {
    const value = splitBankAccount(e.clipboardData?.getData('text/plain'));
    if (!value) return;
    e.preventDefault();
    account.value = value.account;
    bank.choose(value.bank);
    onApplied(value);
  });
}

export function bankField(person, draft, changed) {
  const id = uid('gw-bank');
  const input = h('input', {
    type: 'text', class: 'inp', autocomplete: 'off', value: draft.bankText, role: 'combobox', 'aria-autocomplete': 'list',
    'aria-expanded': 'false', 'aria-label': person.name + ' 은행'
  });
  const control = h('div', { class: 'gw-bank-field' }, input, icon('chevDown', 12));
  let pop = null, choices = [], items = [], selected = -1, bank = draft.bank;

  function activate(index) {
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    if (selected < 0) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const option = items[selected];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function choose(next) {
    bank = next;
    input.value = next.short;
    pop?.close();
    changed(input.value, next);
  }

  function show(query) {
    choices = searchBanks(query);
    if (!choices.length) {
      pop?.close();
      return;
    }
    if (!pop) {
      pop = showPopover({ anchor: input, relativeTo: input }, [], {
        cls: 'gw-bank-pop', onClose: () => {
          pop = null;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-controls');
          activate(-1);
        }
      });
      pop.el.id = id;
      pop.el.setAttribute('role', 'listbox');
      pop.el.setAttribute('aria-label', person.name + ' 은행 목록');
      pop.el.style.width = input.offsetWidth + 'px';
      input.setAttribute('aria-controls', id);
      input.setAttribute('aria-expanded', 'true');
    }
    activate(-1);
    items = choices.map((choice, i) => h('div', {
      id: id + '-' + choice.code, class: 'gw-bank-option', role: 'option', 'aria-selected': 'false',
      onpointerdown: e => e.preventDefault(), onclick: () => choose(choices[i])
    }, choice.short));
    pop.el.replaceChildren(...items);
    pop.place();
  }

  input.addEventListener('input', () => {
    bank = findBank(input.value, { exact: true });
    changed(input.value, bank);
    if (!input.matches(':focus')) return;
    show(input.value);
  });
  input.addEventListener('click', () => { if (!pop) show(bank ? '' : input.value); });
  input.addEventListener('blur', () => pop?.close());
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      e.stopPropagation();
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      activate(selected < 0 && direction < 0 ? items.length - 1 : Math.max(0, Math.min(items.length - 1, selected + direction)));
    } else if (!pop && e.altKey && e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      show(bank ? '' : input.value);
    } else if (pop && e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      e.stopPropagation();
      choose(choices[selected]);
    }
  });
  return { input, control, choose, isOpen: () => !!pop, close: () => pop?.close() };
}

function sosokField(person, draft, onChange) {
  const id = uid('gw-sosok');
  const input = h('input', {
    type: 'text', class: 'inp', autocomplete: 'off', placeholder: '직위 입력',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false',
    'aria-label': person.name + ' 별도소속'
  });
  const toggle = h('button', {
    type: 'button', class: 'gw-combo-btn', tabIndex: -1,
    'aria-label': person.name + ' 별도소속 목록 열기',
    onpointerdown: e => e.preventDefault(),
    onclick: () => {
      if (locked) return;
      if (pop) pop.close();
      else { input.focus(); show(); }
    }
  }, icon('chevDown', 12));
  const control = h('div', { class: 'gw-sosok-field' }, input, toggle);
  let pop = null, items = [], selected = -1, locked = false;

  function sync() {
    if (locked) {
      draft.sosokCustom = false;
      draft.sosokText = '';
    }
    input.disabled = locked;
    toggle.disabled = locked;
    input.readOnly = locked || !draft.sosokCustom;
    control.classList.toggle('locked', locked);
    control.classList.toggle('custom', !locked && !!draft.sosokCustom);
    if (locked) {
      input.value = SOSOK_NONE;
      input.setAttribute('aria-invalid', 'false');
      pop?.close();
    } else if (draft.sosokCustom) {
      if (input.value !== draft.sosokText) input.value = draft.sosokText;
    } else {
      input.value = draft.sosokText || SOSOK_NONE;
    }
  }

  function activate(index) {
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    if (selected < 0) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const option = items[selected];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function choose(option) {
    if (option === SOSOK_NONE) {
      draft.sosokCustom = false;
      draft.sosokText = '';
    } else if (option === SOSOK_CUSTOM) {
      draft.sosokCustom = true;
      if (!draft.sosokText || POSITIONS.includes(draft.sosokText)) draft.sosokText = '';
    } else {
      draft.sosokCustom = false;
      draft.sosokText = option;
    }
    pop?.close();
    sync();
    if (option === SOSOK_CUSTOM) input.focus();
    onChange();
  }

  function show() {
    if (locked) return;
    if (!pop) {
      pop = showPopover({ anchor: control, relativeTo: control }, [], {
        cls: 'gw-bank-pop gw-sosok-pop', onClose: () => {
          pop = null;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-controls');
          activate(-1);
        }
      });
      pop.el.id = id;
      pop.el.setAttribute('role', 'listbox');
      pop.el.setAttribute('aria-label', person.name + ' 별도소속 목록');
      pop.el.style.width = control.offsetWidth + 'px';
      input.setAttribute('aria-controls', id);
      input.setAttribute('aria-expanded', 'true');
    }
    items = SOSOK_OPTIONS.map((option, i) => h('div', {
      id: id + '-' + i, class: 'gw-bank-option', role: 'option', 'aria-selected': 'false',
      onpointerdown: e => e.preventDefault(), onclick: () => choose(option)
    }, option));
    pop.el.replaceChildren(...items);
    const currentLabel = draft.sosokCustom ? SOSOK_CUSTOM : (draft.sosokText || SOSOK_NONE);
    activate(Math.max(0, SOSOK_OPTIONS.indexOf(currentLabel)));
    pop.place();
  }

  input.addEventListener('input', () => {
    if (!draft.sosokCustom || locked) return;
    draft.sosokText = input.value;
    onChange();
  });
  input.addEventListener('click', () => {
    if (locked || draft.sosokCustom) return;
    if (pop) pop.close();
    else show();
  });
  input.addEventListener('blur', () => pop?.close());
  input.addEventListener('keydown', e => {
    if (e.isComposing || locked) return;
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      e.stopPropagation();
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      activate(selected < 0 && direction < 0 ? items.length - 1 : Math.max(0, Math.min(items.length - 1, selected + direction)));
    } else if (!pop && ((e.altKey && e.key === 'ArrowDown') || (!draft.sosokCustom && e.key === ' '))) {
      e.preventDefault();
      e.stopPropagation();
      show();
    } else if (pop && e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      e.stopPropagation();
      choose(SOSOK_OPTIONS[selected]);
    }
  });

  sync();
  return {
    input, control,
    setLocked: v => {
      locked = !!v;
      sync();
    },
    isOpen: () => !!pop,
    close: () => pop?.close()
  };
}

export function checkerField({ getPeople, initialName = null, onChange, onSubmit } = {}) {
  const id = uid('gw-checker');
  const input = h('input', {
    type: 'text', class: 'inp', autocomplete: 'off',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false',
    'aria-label': '확인자'
  });
  const toggle = h('button', {
    type: 'button', class: 'gw-combo-btn', tabIndex: -1,
    'aria-label': '확인자 목록 열기',
    onpointerdown: e => e.preventDefault(),
    onclick: () => {
      if (pop) pop.close();
      else { input.focus(); show(); }
    }
  }, icon('chevDown', 12));
  const control = h('div', { class: 'gw-sosok-field gw-checker-field' }, input, toggle);
  let pop = null, items = [], options = [], selected = -1;
  let mode = 'auto', selectedKey = null, selectedName = '', customText = '';

  const inferredPerson = (people = getPeople()) => people.find(p => !p.sosok) || null;

  function setInitial(name) {
    if (name == null || name === '') {
      mode = 'auto';
      selectedKey = null;
      selectedName = '';
      customText = '';
      return;
    }
    const people = getPeople();
    const found = people.find(p => p.name === name);
    if (found) {
      const inf = inferredPerson(people);
      if (inf && found.key === inf.key) {
        mode = 'auto';
        selectedKey = null;
        selectedName = '';
      } else {
        mode = 'person';
        selectedKey = found.key;
        selectedName = found.name;
      }
      customText = '';
    } else {
      mode = 'custom';
      selectedKey = null;
      selectedName = '';
      customText = name;
    }
  }

  function effectiveName() {
    if (mode === 'custom') return customText.trim();
    if (mode === 'person') {
      const person = getPeople().find(p => p.key === selectedKey);
      return person?.name || selectedName;
    }
    return inferredPerson()?.name || '';
  }

  function sync(resetName) {
    if (resetName !== undefined) setInitial(resetName);
    input.readOnly = mode !== 'custom';
    control.classList.toggle('custom', mode === 'custom');
    const infName = inferredPerson()?.name || '';
    input.placeholder = mode === 'custom' ? (infName || '이름 입력') : '';
    if (mode === 'custom') {
      if (input.value !== customText) input.value = customText;
    } else {
      input.value = effectiveName();
      input.setAttribute('aria-invalid', 'false');
    }
  }

  function activate(index) {
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    if (selected < 0) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const option = items[selected];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function choose(opt) {
    if (opt.type === 'custom') {
      mode = 'custom';
      selectedKey = null;
      selectedName = '';
      customText = '';
      pop?.close();
      sync();
      input.focus();
      onChange?.(true);
      return;
    }
    const inf = inferredPerson();
    if (inf && opt.key === inf.key) {
      mode = 'auto';
      selectedKey = null;
      selectedName = '';
    } else {
      mode = 'person';
      selectedKey = opt.key;
      selectedName = opt.name;
    }
    customText = '';
    pop?.close();
    sync();
    onChange?.(true);
  }

  function show() {
    const people = getPeople();
    options = people.map(p => ({
      type: 'person', key: p.key, name: p.name,
      label: p.grade ? `${p.name} (${p.grade.replace(/\s*\n\s*/g, ' ')})` : p.name
    }));
    options.push({ type: 'custom', label: SOSOK_CUSTOM });
    if (!pop) {
      pop = showPopover({ anchor: control, relativeTo: control }, [], {
        cls: 'gw-bank-pop gw-sosok-pop gw-checker-pop', onClose: () => {
          pop = null;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-controls');
          activate(-1);
        }
      });
      pop.el.id = id;
      pop.el.setAttribute('role', 'listbox');
      pop.el.setAttribute('aria-label', '확인자 목록');
      pop.el.style.width = control.offsetWidth + 'px';
      input.setAttribute('aria-controls', id);
      input.setAttribute('aria-expanded', 'true');
    }
    items = options.map((opt, i) => h('div', {
      id: id + '-' + i, class: 'gw-bank-option', role: 'option', 'aria-selected': 'false',
      onpointerdown: e => e.preventDefault(), onclick: () => choose(opt)
    }, opt.label));
    pop.el.replaceChildren(...items);
    const activeIdx = mode === 'custom' ? options.length - 1
      : options.findIndex(o => o.type === 'person' && (mode === 'person' ? o.key === selectedKey : o.key === inferredPerson(people)?.key));
    activate(Math.max(0, activeIdx));
    pop.place();
  }

  input.addEventListener('input', () => {
    if (mode !== 'custom') return;
    customText = input.value;
    onChange?.(true);
  });
  input.addEventListener('click', () => {
    if (mode === 'custom') return;
    if (pop) pop.close();
    else show();
  });
  input.addEventListener('blur', () => pop?.close());
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      e.stopPropagation();
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      activate(selected < 0 && direction < 0 ? items.length - 1 : Math.max(0, Math.min(items.length - 1, selected + direction)));
    } else if (!pop && ((e.altKey && e.key === 'ArrowDown') || (mode !== 'custom' && e.key === ' '))) {
      e.preventDefault();
      e.stopPropagation();
      show();
    } else if (pop && e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      e.stopPropagation();
      choose(options[selected]);
    } else if (!pop && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      onSubmit?.();
    }
  });

  sync(initialName);
  return {
    input, control,
    sync,
    effectiveName,
    inferredName: () => inferredPerson()?.name || '',
    submitValue: () => {
      if (mode === 'auto') return null;
      if (mode === 'custom') return customText.trim() || null;
      const name = effectiveName();
      return !name || name === (inferredPerson()?.name || '') ? null : name;
    },
    validate: tried => {
      if (mode !== 'custom') {
        input.setAttribute('aria-invalid', 'false');
        return true;
      }
      const ok = !!customText.trim();
      input.setAttribute('aria-invalid', String(tried && !ok));
      return ok;
    },
    isOpen: () => !!pop,
    close: () => pop?.close()
  };
}

function todayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function multilineInput(value, label, { onInput, onSubmit, onFocusTip }) {
  const el = h('textarea', {
    class: 'inp gw-multiline', rows: 1, value, autocomplete: 'off', spellcheck: false, 'aria-label': label
  });
  const fit = () => {
    if (!el.isConnected) return;
    el.style.height = '28px';
    el.style.height = Math.min(72, Math.max(28, el.scrollHeight + 2)) + 'px';
  };
  el.addEventListener('input', () => { fit(); onInput(); });
  el.addEventListener('focus', () => onFocusTip(el));
  el.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      if (e.altKey || e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? start;
        el.setRangeText('\n', start, end, 'end');
        fit();
        onInput();
      } else if (!e.shiftKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        onSubmit?.();
      }
    }
  });
  return { el, fit };
}

export function createPeopleTable({ app, drafts = new Map(), onSubmit, onChange } = {}) {
  const tbody = h('tbody');
  const table = h('table', { class: 'gw-people-table' },
    h('thead', null, h('tr', null, [
      h('th', { scope: 'col', 'aria-label': '순서' }),
      ...['직급', '성명', '은행', '계좌번호', '비고', '상시', '별도소속'].map(t => h('th', { scope: 'col' }, t))
    ])),
    tbody);
  let rows = [], activeTip = null, tipTimer = 0, reordered = false;

  const hasSosok = r => !!(r.draft.sosokCustom || r.draft.sosokText.trim());
  const sameGroup = (a, b) => a && b && hasSosok(a) === hasSosok(b);

  function hideTip() {
    clearTimeout(tipTimer);
    activeTip?.remove();
    activeTip = null;
  }

  function showMultilineTip(anchor) {
    if (!app) return;
    const today = todayKey();
    if (app.settings.gwannae?.multilineTipDate === today) return;
    app.saveSetting('gwannae', { ...(app.settings.gwannae || {}), multilineTipDate: today });
    hideTip();
    const tip = h('div', { class: 'gw-multiline-tip', role: 'tooltip' }, 'Alt+Enter로 줄바꿈');
    document.body.appendChild(tip);
    const rect = anchor.getBoundingClientRect();
    const tw = tip.offsetWidth || 120, th = tip.offsetHeight || 24;
    const left = Math.max(6, Math.min(window.innerWidth - tw - 6, rect.left + rect.width / 2 - tw / 2));
    const top = rect.top - th - 6 >= 6 ? rect.top - th - 6 : rect.bottom + 6;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
    activeTip = tip;
    const onBlur = () => hideTip();
    anchor.addEventListener('blur', onBlur, { once: true });
    tipTimer = setTimeout(hideTip, 3500);
  }

  function syncSosok() {
    for (let i = 0; i < rows.length; i++) {
      const prev = rows[i - 1];
      const locked = i > 0 && !prev.draft.sosokCustom && !prev.draft.sosokText.trim();
      rows[i].sosok.setLocked(locked);
    }
  }

  function fitTextareas() {
    rows.forEach(r => r.fit());
  }

  function closePopups() {
    hideTip();
    rows.forEach(r => { r.bank.close(); r.sosok.close(); });
  }

  function moveRow(fromIdx, toIdx, focusEl) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || toIdx >= rows.length) return false;
    if (!sameGroup(rows[fromIdx], rows[toIdx])) return false;
    closePopups();
    const [moved] = rows.splice(fromIdx, 1);
    rows.splice(toIdx, 0, moved);
    rows.forEach((r, i) => { r.index = i; });
    reordered = true;
    tbody.replaceChildren(...rows.map(r => r.tr));
    syncSosok();
    fitTextareas();
    if (focusEl && moved.tr.contains(focusEl)) focusEl.focus({ preventScroll: true });
    onChange?.();
    return true;
  }

  function setPeople(people, prefs, edits = new Map(), notes = new Map(), focusKey = null) {
    closePopups();
    reordered = false;
    rows = people.map((person, index) => {
      if (!drafts.has(person.key)) {
        const pref = prefs.get(person.key) || {};
        const bankObj = bankByCode(pref.bankCode) || findBank(pref.bankFull || pref.bankShort, { exact: true });
        const initialSosok = (pref.sosokText || '').trim();
        const custom = Boolean(initialSosok && !POSITIONS.includes(initialSosok));
        drafts.set(person.key, {
          grade: (pref.grade || '').trim() || person.grade,
          name: edits.get('name:' + person.key) ?? person.name,
          bank: bankObj,
          bankText: bankObj?.short || '',
          account: (pref.account || '').trim(),
          note: (notes.get(person.key) || '').trim(),
          regular: !!pref.regular,
          sosokText: initialSosok,
          sosokCustom: custom
        });
      }
      const draft = drafts.get(person.key);
      const notify = () => onChange?.();
      const handleBtn = h('button', {
        type: 'button', class: 'gw-modal-handle',
        title: '끌어서 순서 바꾸기 (Alt+↑/↓)', 'aria-label': person.name + ' 순서 바꾸기'
      }, icon('grip', 14));
      const grade = multilineInput(draft.grade, person.name + ' 직급', {
        onInput: () => { draft.grade = grade.el.value; notify(); },
        onSubmit: () => onSubmit?.(),
        onFocusTip: showMultilineTip
      });
      const nameInput = h('input', {
        type: 'text', class: 'inp', value: draft.name, autocomplete: 'off', 'aria-label': person.name + ' 성명'
      });
      nameInput.addEventListener('input', () => { draft.name = nameInput.value; notify(); });
      const bank = bankField(person, draft, (text, value) => {
        draft.bankText = text;
        draft.bank = value;
        notify();
      });
      const accountInput = h('input', {
        type: 'text', class: 'inp', autocomplete: 'off', spellcheck: false, value: draft.account,
        'aria-label': person.name + ' 계좌번호'
      });
      accountInput.addEventListener('input', () => { draft.account = accountInput.value; notify(); });
      bindAccountPaste(accountInput, bank, value => { draft.account = value.account; notify(); });
      const note = multilineInput(draft.note, person.name + ' 비고', {
        onInput: () => { draft.note = note.el.value; notify(); },
        onSubmit: () => onSubmit?.(),
        onFocusTip: showMultilineTip
      });
      const regularCheck = h('input', {
        type: 'checkbox', class: 'gw-check', checked: !!draft.regular, 'aria-label': person.name + ' 상시'
      });
      regularCheck.addEventListener('change', () => { draft.regular = regularCheck.checked; notify(); });
      const sosok = sosokField(person, draft, () => { syncSosok(); notify(); });

      const cols = [handleBtn, grade.el, nameInput, bank.input, accountInput, note.el, regularCheck, sosok.input];
      const tr = h('tr', { class: 'gw-people-row' + (person.key === focusKey ? ' active' : '') },
        h('td', { class: 'gw-cell-handle' }, handleBtn),
        h('td', null, grade.el),
        h('td', null, nameInput),
        h('td', null, bank.control),
        h('td', null, accountInput),
        h('td', null, note.el),
        h('td', { class: 'gw-cell-check' }, regularCheck),
        h('td', { class: 'gw-cell-sosok' }, sosok.control));
      const row = {
        index, person, draft, bank, sosok, cols, tr, handleBtn,
        gradeInput: grade.el, nameInput, accountInput, noteInput: note.el, regularCheck,
        fit: () => { grade.fit(); note.fit(); },
        sosokValue: () => draft.sosokText.trim(),
        initial: {
          grade: draft.grade.trim(), name: draft.name.trim(), bankCode: draft.bank?.code || '',
          account: draft.account.trim(), note: draft.note.trim(), regular: !!draft.regular,
          sosok: draft.sosokText.trim()
        }
      };
      handleBtn.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        const fromIdx = rows.indexOf(row);
        if (fromIdx < 0) return;
        let targetIdx = fromIdx, cueRow = null;
        const clearCue = () => {
          cueRow?.classList.remove('gw-drop-before', 'gw-drop-after');
          cueRow = null;
        };
        row.tr.classList.add('gw-row-dragging');
        dragTrack(e, {
          threshold: 4, cursor: 'grabbing',
          move: event => {
            clearCue();
            const candIdx = rows.findIndex(r => {
              const rect = r.tr.getBoundingClientRect();
              return event.clientY >= rect.top && event.clientY <= rect.bottom;
            });
            if (candIdx < 0 || candIdx === fromIdx || !sameGroup(row, rows[candIdx])) {
              targetIdx = fromIdx;
              return;
            }
            targetIdx = candIdx;
            cueRow = rows[candIdx].tr;
            cueRow.classList.add(candIdx < fromIdx ? 'gw-drop-before' : 'gw-drop-after');
          },
          end: (event, moved) => {
            row.tr.classList.remove('gw-row-dragging');
            clearCue();
            if (moved && event.type !== 'pointercancel' && targetIdx !== fromIdx) moveRow(fromIdx, targetIdx);
          }
        });
      });
      return row;
    });
    tbody.replaceChildren(...rows.map(r => r.tr));
    syncSosok();
  }

  tbody.addEventListener('keydown', e => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const rowIdx = rows.findIndex(r => r.cols.includes(e.target));
    if (rowIdx < 0) return;
    const row = rows[rowIdx];
    const colIdx = row.cols.indexOf(e.target);
    if (e.altKey) {
      const isCombo = e.target === row.bank.input || e.target === row.sosok.input;
      if (isCombo && e.key === 'ArrowDown') return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === 'ArrowUp' ? -1 : 1;
      moveRow(rowIdx, rowIdx + step, e.target);
      return;
    }
    if (row.bank.isOpen() || row.sosok.isOpen()) return;
    if (e.target.tagName === 'TEXTAREA') {
      const val = e.target.value, start = e.target.selectionStart ?? 0, end = e.target.selectionEnd ?? start;
      if (e.key === 'ArrowUp' && val.slice(0, start).includes('\n')) return;
      if (e.key === 'ArrowDown' && val.slice(end).includes('\n')) return;
    }
    const step = e.key === 'ArrowUp' ? -1 : 1;
    for (let j = rowIdx + step; j >= 0 && j < rows.length; j += step) {
      const target = rows[j].cols[colIdx];
      if (!target.disabled) {
        e.preventDefault();
        e.stopPropagation();
        target.focus();
        return;
      }
    }
  });

  function validate(tried) {
    const valid = (input, ok) => {
      input.setAttribute('aria-invalid', String(tried && !ok));
      return ok;
    };
    const checks = [];
    for (const r of rows) {
      checks.push([r.nameInput, valid(r.nameInput, !!r.nameInput.value.trim())]);
      checks.push([r.bank.input, valid(r.bank.input, !!r.draft.bank)]);
      checks.push([r.accountInput, valid(r.accountInput, validateAccount(r.accountInput.value.trim()))]);
      if (r.draft.sosokCustom) {
        checks.push([r.sosok.input, valid(r.sosok.input, !!r.draft.sosokText.trim())]);
      } else {
        r.sosok.input.setAttribute('aria-invalid', 'false');
      }
    }
    return checks.find(([, ok]) => !ok)?.[0] || null;
  }

  return {
    table,
    get rows() { return rows; },
    get reordered() { return reordered; },
    getPeopleSummary: () => rows.map(r => ({
      key: r.person.key,
      name: r.nameInput.value.trim() || r.person.name,
      grade: r.gradeInput.value.trim() || r.person.grade,
      sosok: hasSosok(r),
      first: r.person.first
    })).sort((a, b) => gradeNum(a.grade) - gradeNum(b.grade) || a.first - b.first),
    setPeople,
    validate,
    fitTextareas,
    closePopups
  };
}

export function openPeopleModal(doc, focusKey) {
  if (!doc.state || doc.busy) return;
  const session = doc.session;
  const initialKeys = session.people.map(p => p.key);
  let tried = false, closed = false;
  let confirmEl;

  const peopleTable = createPeopleTable({
    app: doc.tab.app,
    onSubmit: () => confirmEl?.click(),
    onChange: () => validate()
  });
  peopleTable.setPeople(session.people, session.prefs, session.edits, session.notes, focusKey);

  function validate() {
    return peopleTable.validate(tried);
  }

  const confirm = {
    label: '확인', value: true, kind: 'primary',
    before: async () => {
      tried = true;
      const invalid = validate();
      if (invalid) { focusInvalid(invalid, wrap); return false; }
      const rows = peopleTable.rows;
      const orderChanged = peopleTable.reordered && rows.map(r => r.person.key).join('\0') !== initialKeys.join('\0');
      const changed = orderChanged || rows.some(r => {
        const s = r.sosokValue();
        return r.gradeInput.value.trim() !== r.initial.grade
          || r.nameInput.value.trim() !== r.initial.name
          || r.draft.bank.code !== r.initial.bankCode
          || r.accountInput.value.trim() !== r.initial.account
          || r.noteInput.value.trim() !== r.initial.note
          || r.draft.regular !== r.initial.regular
          || s !== r.initial.sosok;
      });
      if (!changed) return true;
      confirm.el.disabled = true;
      try {
        return await doc.change('출장자 정보 편집', s => {
          for (const r of rows) {
            const key = r.person.key;
            const nextName = r.nameInput.value.trim();
            const nextNote = r.noteInput.value.trim();
            s.updatePerson(key, {
              grade: r.gradeInput.value.trim(),
              bankCode: r.draft.bank.code,
              bankShort: r.draft.bank.short,
              bankFull: r.draft.bank.full,
              account: r.accountInput.value.trim(),
              regular: r.draft.regular,
              sosokText: r.sosokValue()
            });
            if (nextName === r.person.name) s.edits.delete('name:' + key);
            else s.edits.set('name:' + key, nextName);
            if (nextNote) s.notes.set(key, nextNote);
            else s.notes.delete(key);
          }
          if (orderChanged) s.manualOrder = rows.map(r => r.person.key);
        });
      } finally {
        if (!closed) confirm.el.disabled = false;
      }
    }
  };

  const wrap = h('div', { class: 'gw-people-wrap' }, peopleTable.table);
  const content = h('div', { class: 'gw-people-body' }, wrap);
  const dialog = openDialog({
    title: '출장자 정보', ariaLabel: '출장자 정보', cls: 'gw-people-dialog', width: PEOPLE_DIALOG_WIDTH, content,
    buttons: [confirm, { label: '취소', value: null }]
  });
  confirmEl = confirm.el;
  const closeAll = () => peopleTable.closePopups();
  dialog.body.addEventListener('scroll', closeAll, { passive: true });
  wrap.addEventListener('scroll', closeAll, { passive: true });
  requestAnimationFrame(() => {
    if (closed) return;
    peopleTable.fitTextareas();
    const invalid = validate();
    if (invalid) {
      focusInvalid(invalid, wrap);
    } else {
      const active = peopleTable.rows.find(r => r.person.key === focusKey);
      if (active) active.tr.scrollIntoView({ block: 'nearest' });
    }
  });
  return dialog.result.finally(() => {
    closed = true;
    closeAll();
  });
}

function checkerLineField({ getTitle, getPeople, initialValue, onChange, onSubmit } = {}) {
  const id = uid('gw-checker-line');
  const input = h('input', {
    type: 'text', class: 'inp', autocomplete: 'off', value: initialValue || '',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false',
    'aria-label': '확인자'
  });
  const toggle = h('button', {
    type: 'button', class: 'gw-combo-btn', tabIndex: -1,
    'aria-label': '확인자 목록 열기',
    onpointerdown: e => e.preventDefault(),
    onclick: () => {
      if (pop) pop.close();
      else { input.focus(); show(); }
    }
  }, icon('chevDown', 12));
  const control = h('div', { class: 'gw-sosok-field gw-checker-field' }, input, toggle);
  let pop = null, items = [], options = [], selected = -1;

  const lineFor = person => [getTitle(), person.name].filter(Boolean).join(' ');
  const candidates = () => {
    const all = getPeople();
    const regular = all.filter(p => !p.sosok);
    return regular.length ? regular : all;
  };
  let boundKey = (() => {
    const val = (initialValue || '').trim();
    const match = candidates().find(p => lineFor(p) === val);
    return match ? match.key : null;
  })();
  let customMode = boundKey === null;

  function syncReadOnly() {
    input.readOnly = !customMode;
    control.classList.toggle('custom', customMode);
  }

  function activate(index) {
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    if (selected < 0) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const option = items[selected];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function choose(opt) {
    if (opt.type === 'custom') {
      customMode = true;
      boundKey = null;
      syncReadOnly();
      pop?.close();
      input.focus();
      input.select();
      onChange?.();
      return;
    }
    customMode = false;
    boundKey = opt.key;
    input.value = lineFor(opt);
    syncReadOnly();
    pop?.close();
    onChange?.();
  }

  function show() {
    options = candidates().map(p => ({ type: 'person', key: p.key, name: p.name, label: p.name }));
    options.push({ type: 'custom', label: SOSOK_CUSTOM });
    if (!pop) {
      pop = showPopover({ anchor: control, relativeTo: control }, [], {
        cls: 'gw-bank-pop gw-sosok-pop gw-checker-pop', onClose: () => {
          pop = null;
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-controls');
          activate(-1);
        }
      });
      pop.el.id = id;
      pop.el.setAttribute('role', 'listbox');
      pop.el.setAttribute('aria-label', '확인자 목록');
      pop.el.style.width = control.offsetWidth + 'px';
      input.setAttribute('aria-controls', id);
      input.setAttribute('aria-expanded', 'true');
    }
    items = options.map((opt, i) => h('div', {
      id: id + '-' + i, class: 'gw-bank-option', role: 'option', 'aria-selected': 'false',
      onpointerdown: e => e.preventDefault(), onclick: () => choose(opt)
    }, opt.label));
    pop.el.replaceChildren(...items);
    const cur = input.value.trim();
    const idx = customMode
      ? options.length - 1
      : options.findIndex(o => o.type === 'person' && (boundKey != null ? o.key === boundKey : lineFor(o) === cur));
    activate(idx >= 0 ? idx : (items.length ? 0 : -1));
    pop.place();
  }

  input.addEventListener('input', () => {
    if (!customMode) return;
    boundKey = null;
    onChange?.();
  });
  input.addEventListener('click', () => {
    if (customMode) return;
    if (pop) pop.close();
    else show();
  });
  input.addEventListener('blur', () => pop?.close());
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      activate(selected < 0 && dir < 0 ? items.length - 1 : Math.max(0, Math.min(items.length - 1, selected + dir)));
    } else if (!pop && ((e.altKey && e.key === 'ArrowDown') || (!customMode && e.key === ' '))) {
      e.preventDefault();
      e.stopPropagation();
      show();
    } else if (pop && e.key === 'Enter' && selected >= 0) {
      e.preventDefault();
      e.stopPropagation();
      choose(options[selected]);
    } else if (e.key === 'Enter' && !pop) {
      e.preventDefault();
      onSubmit?.();
    }
  });

  syncReadOnly();

  return {
    input, control,
    syncTitle: () => {
      if (boundKey != null) {
        const p = candidates().find(c => c.key === boundKey);
        if (p) input.value = lineFor(p);
      }
      const def = candidates()[0];
      input.placeholder = def ? lineFor(def) : '소속장명 이름';
    },
    effectiveName: () => splitCheckerLine(input.value).name,
    close: () => pop?.close()
  };
}

export function openOrgModal(doc, focusField) {
  if (!doc.state || doc.busy) return;
  const session = doc.session, checker = session.checker;
  const initialSame = session.checkerEdits.comparisonName === undefined;
  let tried = false, closed = false;
  let confirmEl;

  const peopleList = session.orderedPeople().map(p => ({
    key: p.key,
    name: session.edits.get('name:' + p.key) ?? p.name,
    grade: p.grade,
    sosok: !!p.sosok,
    first: p.first
  })).sort((a, b) => Number(a.sosok) - Number(b.sosok) || gradeNum(a.grade) - gradeNum(b.grade) || a.first - b.first);
  const nonSosok = peopleList.filter(p => !p.sosok);
  const defaultPerson = nonSosok[0] || peopleList[0] || null;

  const teamInput = h('input', {
    type: 'text', class: 'inp', value: session.teamName, placeholder: deptPlaceholder(session.data.organization),
    autocomplete: 'off', 'aria-label': '소속'
  });
  const lineCombo = checkerLineField({
    getTitle: () => checkerTitleFor(teamInput.value.trim()),
    getPeople: () => peopleList,
    initialValue: checker.line,
    onChange: () => {
      if (sameCheck.input.checked) compInput.placeholder = lineCombo.effectiveName() || checker.inferred;
      validate();
    },
    onSubmit: () => confirmEl?.click()
  });
  lineCombo.syncTitle();

  const compInput = h('input', {
    type: 'text', class: 'inp', value: checker.comparisonName, placeholder: lineCombo.effectiveName() || checker.inferred,
    hidden: initialSame, autocomplete: 'off', 'aria-label': '출장명령부 대조자'
  });
  const sameCheck = checkbox('확인자와 동일', initialSame, checked => {
    compInput.hidden = checked;
    if (!checked) {
      if (!compInput.value.trim()) compInput.value = lineCombo.effectiveName() || checker.inferred;
      compInput.focus();
    }
    validate();
  });

  function valid(input, ok) {
    input.setAttribute('aria-invalid', String(tried && !ok));
    return ok;
  }

  function validate() {
    const checks = [
      [teamInput, valid(teamInput, !!teamInput.value.trim())],
      [lineCombo.input, valid(lineCombo.input, !!lineCombo.input.value.trim())]
    ];
    if (!sameCheck.input.checked) checks.push([compInput, valid(compInput, !!compInput.value.trim())]);
    else compInput.setAttribute('aria-invalid', 'false');
    return checks.find(([, ok]) => !ok)?.[0];
  }

  teamInput.addEventListener('input', () => {
    lineCombo.syncTitle();
    if (sameCheck.input.checked) compInput.placeholder = lineCombo.effectiveName() || checker.inferred;
    validate();
  });
  compInput.addEventListener('input', validate);

  const confirm = {
    label: '확인', value: true, kind: 'primary',
    before: async () => {
      tried = true;
      const invalid = validate();
      if (invalid) { focusInvalid(invalid, content); return false; }
      const nextTeam = teamInput.value.trim();
      const nextLine = lineCombo.input.value.trim().replace(/\s*\(인\)\s*$/, '').trim();
      const nextSame = sameCheck.input.checked;
      const nextComp = compInput.value.trim();
      const autoTitle = checkerTitleFor(nextTeam);
      const candList = nonSosok.length ? nonSosok : peopleList;
      const matched = candList.find(p => [autoTitle, p.name].filter(Boolean).join(' ') === nextLine);

      const sameComparison = nextSame === initialSame && (nextSame || nextComp === checker.comparisonName);
      const changed = nextTeam !== session.teamName || nextLine !== checker.line || !sameComparison;
      if (!changed) return true;

      confirm.el.disabled = true;
      try {
        return await doc.change('소속·확인자 정보 편집', s => {
          s.setTeamName(nextTeam);
          if (matched) {
            s.setChecker({
              name: defaultPerson && matched.key === defaultPerson.key ? null : matched.name,
              comparisonName: nextSame ? null : nextComp,
              line: null,
              title: null
            });
          } else {
            s.setChecker({
              name: null,
              comparisonName: nextSame ? null : nextComp,
              line: nextLine,
              title: null
            });
          }
        });
      } finally {
        if (!closed) confirm.el.disabled = false;
      }
    }
  };

  const row = (label, ...kids) => h('div', { class: 'gw-org-row' }, h('label', { class: 'gw-org-l' }, label), h('div', { class: 'gw-org-v' }, ...kids));
  const content = h('div', { class: 'gw-org-form' },
    row('소속', teamInput),
    row('확인자', lineCombo.control),
    row('출장명령부 대조자', sameCheck.el, compInput));
  const dialog = openDialog({
    title: '소속·확인자 정보', ariaLabel: '소속·확인자 정보', cls: 'gw-org-dialog', width: 500, content,
    buttons: [confirm, { label: '취소', value: null }]
  });
  confirmEl = confirm.el;
  const target = {
    teamName: teamInput, checker: lineCombo.input,
    comparisonName: initialSame ? sameCheck.input : compInput
  }[focusField];
  target?.focus();
  return dialog.result.finally(() => {
    closed = true;
    lineCombo.close();
  });
}

export function openTitleModal(doc) {
  if (!doc.state || doc.busy) return;
  const session = doc.session, sheet = doc.sheet;
  let tried = false, closed = false;
  let confirmEl;
  const titleInput = h('input', {
    type: 'text', class: 'inp', value: sheet.title, autocomplete: 'off', 'aria-label': '제목'
  });
  const validate = () => {
    const ok = !!titleInput.value.trim();
    titleInput.setAttribute('aria-invalid', String(tried && !ok));
    return ok ? null : titleInput;
  };
  titleInput.addEventListener('input', validate);
  titleInput.addEventListener('keydown', e => {
    if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); confirmEl?.click(); }
  });
  const confirm = {
    label: '확인', value: true, kind: 'primary',
    before: async () => {
      tried = true;
      const invalid = validate();
      if (invalid) { invalid.focus(); return false; }
      const nextTitle = titleInput.value.trim();
      if (nextTitle === sheet.title) return true;
      confirm.el.disabled = true;
      try {
        return await doc.change('제목 수정', s => {
          const def = s.month + '월 여비 지급 명세서';
          if (nextTitle === def) s.edits.delete('title');
          else s.edits.set('title', nextTitle);
        });
      } finally {
        if (!closed) confirm.el.disabled = false;
      }
    }
  };
  const content = h('div', { class: 'gw-org-form' },
    h('div', { class: 'gw-org-row' }, h('label', { class: 'gw-org-l' }, '제목'), h('div', { class: 'gw-org-v' }, titleInput)));
  const dialog = openDialog({
    title: '제목 설정', ariaLabel: '제목 설정', cls: 'gw-org-dialog', width: 440, content,
    buttons: [confirm, { label: '취소', value: null }]
  });
  confirmEl = confirm.el;
  titleInput.focus();
  titleInput.select();
  return dialog.result.finally(() => { closed = true; });
}

export function openDateModal(doc) {
  if (!doc.state || doc.busy) return;
  const session = doc.session, sheet = doc.sheet;
  const autoYear = session.year;
  const autoMonth = session.month === 12 ? 12 : session.month + 1;
  const m = String(sheet.dateText || '').match(/(\d{4})\D+(\d{1,2})/);
  const initialYear = m ? Number(m[1]) : autoYear;
  const initialMonth = m ? Number(m[2]) : autoMonth;
  let tried = false, closed = false;
  let confirmEl;

  const yearInput = h('input', {
    type: 'number', class: 'inp', value: String(initialYear), min: 1900, max: 2100, step: 1, 'aria-label': '연도'
  });
  const monthInput = h('input', {
    type: 'number', class: 'inp', value: String(initialMonth), min: 1, max: 12, step: 1, 'aria-label': '월'
  });
  const resetBtn = button('자동(다음 달)', {
    kind: 'gw-revert-btn',
    onClick: () => {
      yearInput.value = String(autoYear);
      monthInput.value = String(autoMonth);
      validate();
    }
  });
  const validate = () => {
    const y = Number(yearInput.value), mo = Number(monthInput.value);
    const yOk = Number.isInteger(y) && y >= 1900 && y <= 2100;
    const mOk = Number.isInteger(mo) && mo >= 1 && mo <= 12;
    yearInput.setAttribute('aria-invalid', String(tried && !yOk));
    monthInput.setAttribute('aria-invalid', String(tried && !mOk));
    return !yOk ? yearInput : !mOk ? monthInput : null;
  };
  yearInput.addEventListener('input', validate);
  monthInput.addEventListener('input', validate);
  for (const inp of [yearInput, monthInput]) {
    inp.addEventListener('keydown', e => {
      if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); confirmEl?.click(); }
    });
  }
  const confirm = {
    label: '확인', value: true, kind: 'primary',
    before: async () => {
      tried = true;
      const invalid = validate();
      if (invalid) { invalid.focus(); return false; }
      const y = Number(yearInput.value), mo = Number(monthInput.value);
      const formatted = `${y}.  ${mo}.`;
      if (formatted === sheet.dateText) return true;
      confirm.el.disabled = true;
      try {
        return await doc.change('날짜 수정', s => {
          if (formatted === defaultDateText(s.year, s.month)) s.edits.delete('dateText');
          else s.edits.set('dateText', formatted);
        });
      } finally {
        if (!closed) confirm.el.disabled = false;
      }
    }
  };
  const dateRow = h('div', { class: 'gw-date-inputs' },
    yearInput, h('span', { class: 'gw-date-sep' }, '년'),
    monthInput, h('span', { class: 'gw-date-sep' }, '월'),
    resetBtn);
  const content = h('div', { class: 'gw-org-form' },
    h('div', { class: 'gw-org-row' }, h('label', { class: 'gw-org-l' }, '날짜'), h('div', { class: 'gw-org-v' }, dateRow)));
  const dialog = openDialog({
    title: '날짜 설정', ariaLabel: '날짜 설정', cls: 'gw-org-dialog', width: 440, content,
    buttons: [confirm, { label: '취소', value: null }]
  });
  confirmEl = confirm.el;
  monthInput.focus();
  monthInput.select();
  return dialog.result.finally(() => { closed = true; });
}
