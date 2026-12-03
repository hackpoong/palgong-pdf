import { h, icon, iconButton, showPopover, uid } from '../ui.js';

export function amountInput(label, onChange) {
  const id = uid('gw-amount');
  const input = h('input', { class: 'inp', inputMode: 'numeric', autocomplete: 'off', role: 'combobox',
    'aria-label': label, 'aria-autocomplete': 'list', 'aria-expanded': 'false' });
  const toggle = h('button', { class: 'gw-combo-btn', type: 'button', 'aria-label': label + ' 추천 금액',
    onpointerdown: e => e.preventDefault(), onclick: () => { input.focus(); if (pop) pop.close(); else show(); } }, icon('chevDown', 12));
  const reset = iconButton('undo', label + ' 추천값으로 되돌리기', () => onChange(null), 'gwo-amount-reset', 12);
  const dot = h('span', { class: 'gwo-manual', title: '직접 고침', 'aria-label': '직접 고침' });
  const help = h('small', { class: 'gwo-cap', hidden: true });
  const control = h('div', { class: 'gwo-amount' }, h('div', { class: 'gw-sosok-field' }, input, toggle), dot, reset, help);
  let options = [], pop, active = -1, items = [];

  function select(index) {
    items[active]?.setAttribute('aria-selected', 'false');
    active = index;
    if (active < 0) input.removeAttribute('aria-activedescendant');
    else {
      items[active].setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', items[active].id);
      items[active].scrollIntoView({ block: 'nearest' });
    }
  }

  function choose(option) {
    pop?.close();
    onChange(option);
  }

  function show() {
    if (!options.length) return;
    pop = showPopover({ anchor: input, relativeTo: input }, [], {
      cls: 'gw-bank-pop gwo-amount-pop', onClose: () => {
        pop = null;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-controls');
        select(-1);
      }
    });
    pop.el.id = id;
    pop.el.setAttribute('role', 'listbox');
    pop.el.setAttribute('aria-label', label + ' 추천 목록');
    input.setAttribute('aria-controls', id);
    input.setAttribute('aria-expanded', 'true');
    items = options.map((option, i) => h('div', { id: id + '-' + i, class: 'gw-bank-option', role: 'option',
      'aria-selected': 'false', onpointerdown: e => e.preventDefault(), onclick: () => choose(option) }, option.label));
    pop.el.replaceChildren(...items);
    pop.place();
  }

  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!pop) show();
      if (!pop) return;
      e.preventDefault();
      e.stopPropagation();
      select(Math.max(0, Math.min(items.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if (e.key === 'Enter' && pop && active >= 0) {
      e.preventDefault();
      e.stopPropagation();
      choose(options[active]);
    }
  });
  input.addEventListener('blur', () => pop?.close());
  input.addEventListener('input', () => {
    const text = input.value.replace(/[^0-9]/g, '');
    const valid = !!text && Number.isSafeInteger(Number(text));
    input.value = valid ? text : '';
    onChange(valid ? { amount: Number(text), manual: true } : null, true);
  });

  return { control, input, sync({ choices, value, chosen, disabled, missing, hint }, typing = false) {
    options = choices;
    if (!typing || document.activeElement !== input) input.value = value == null ? '' : value.toLocaleString('ko-KR');
    toggle.hidden = !choices.length;
    input.disabled = disabled;
    input.classList.toggle('gwo-unknown', !!missing);
    input.title = hint || '';
    input.setAttribute('aria-description', hint || '');
    help.textContent = hint || '';
    help.hidden = !hint || !missing;
    dot.hidden = !chosen?.manual || disabled;
    reset.hidden = !chosen || disabled;
  } };
}
