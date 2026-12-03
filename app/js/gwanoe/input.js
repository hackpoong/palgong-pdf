import { alertBox, h, openDialog } from '../ui.js';
import { bankByCode } from '../gwannae/banks.js';
import { bankField, bindAccountPaste, checkerField, deptPlaceholder } from '../gwannae/modals.js';
import { checkerTitleFor } from '../gwannae/session.js';
import { amountInput } from './amount.js';
import { canAssign, choiceInput, EVIDENCE_DRAG, evidenceInput } from './evidence-input.js';
import { buildSheet, DIRECTIONS, DIRECTION_LABEL, legNote, missingItems, MODE_LABEL, newTrip,
  noFare, reassignCards, REGION_LABEL } from './model.js';
import { loadTravelSource } from './read.js';
import { dayKey, regionFromPlace, TRANSPORT } from './rules.js';

export const INPUT_TITLE = '관외출장 서류 만들기';
const AMOUNT_LABEL = { outbound: '가는 편 운임', return: '오는 편 운임', meals: '식비', daily: '일비', lodging: '숙박비' };
const COLUMNS = ['직급', '성명', '기간', '여비등급', '가는 편', '가는 편 운임', '오는 편', '오는 편 운임', '식비', '일비', '숙박비', '은행', '계좌'];
const GRADES = { 제2호: '제2호', 제1호: '제1호' };
const dateValue = value => dayKey(value);
const number = value => value.toLocaleString('ko-KR');
const typeText = (label, value, onChange, attrs = {}) => h('input', { class: 'inp', type: 'text',
  'aria-label': label, value: value ?? '', ...attrs, oninput: e => onChange(e.target.value) });
const field = (label, control) => h('label', { class: 'gwo-field' }, h('span', null, label), control);
const unknown = (el, missing) => el.classList.toggle('gwo-unknown', missing);

function periodInput(label, values, onChange) {
  const dates = {};
  for (const [key, name] of [['start', '시작일'], ['end', '종료일']]) {
    dates[key] = typeText(label + ' ' + name, dateValue(values[key]), value => onChange(key, value), { type: 'date' });
  }
  return { dates, control: h('div', { class: 'gwo-period' }, dates.start, dates.end) };
}

function syncDate(input, value) {
  const day = dateValue(value);
  if (input.value !== day) input.value = day;
  input.title = value?.includes('T') ? value.replace('T', ' ') : '';
  input.setAttribute('aria-description', input.title);
  unknown(input, !day);
}

function orgFields(trip, settings, update, onSubmit) {
  const checkerOptions = () => trip.people.map(person => ({ ...person, grade: person.title, sosok: null })).filter(person => person.name);
  const team = typeText('소속', trip.team, value => {
    trip.team = value;
    trip.checker = { ...(settings.checkersByTeam?.[value] || {}) };
    checker.sync(trip.checker.name);
    title.value = trip.checker.title ?? '';
    sync();
    update();
  }, { placeholder: deptPlaceholder(trip.organization) });
  const checker = checkerField({ getPeople: checkerOptions, initialName: trip.checker.name, onSubmit, onChange: () => {
    trip.checker.name = checker.submitValue();
    update();
  } });
  const title = typeText('확인자 직위', trip.checker.title, value => {
    if (value.trim()) trip.checker.title = value;
    else delete trip.checker.title;
    update();
  });
  function sync() {
    title.placeholder = checkerTitleFor(trip.team);
    unknown(team, !trip.team);
  }
  sync();
  return { team, checker, sync, el: h('div', { class: 'gwo-org' }, field('소속', team),
    field('확인자', checker.control), field('직위', title)) };
}

export async function openTravelInput(app, source) {
  try {
    if (!source) {
      const [path] = await window.native.openDialog({ title: '출장 신청서·내역서 선택',
        filters: [{ name: 'PDF 문서', extensions: ['pdf'] }] });
      if (!path) return null;
      const tab = await app.openPath(path);
      if (!tab) return null;
      source = { path, password: tab.sources.get(tab.mainSrc)?.password };
    }
    const { trips, source: file } = await loadTravelSource(source);
    return editTravelInput(app, trips.map(parsed => newTrip(parsed, app.settings.gwannae)), { source: file });
  } catch (error) {
    await alertBox('관외출장 서류를 준비하지 못했습니다', error.message);
    return null;
  }
}

export function editTravelOrganization(app, trip, focus) {
  const draft = structuredClone(trip);
  const fields = orgFields(draft, app.settings.gwannae || {}, () => {}, () => apply.el.click());
  const apply = { label: '적용', value: draft, kind: 'primary' };
  const dlg = openDialog({ title: '소속·확인자 수정', cls: 'gw-input-dialog', width: 540, content: fields.el,
    buttons: [apply, { label: '취소', value: null }] });
  requestAnimationFrame(() => (focus === 'checker' ? fields.checker.input : fields.team).focus());
  return dlg.result;
}

export function editTravelInput(app, trips, { source, focusKey } = {}) {
  let index = 0, busy = false, closed = false;
  const trip = () => trips[index];
  const org = h('div'), summary = h('div', { class: 'gwo-summary' });
  const table = h('table', { class: 'gwo-table' }, h('thead', null, h('tr', null,
    COLUMNS.map(label => h('th', { scope: 'col' }, label)))));
  const rows = h('tbody');
  table.append(rows);
  const wrap = h('div', { class: 'gw-people-wrap gwo-table-wrap' }, table);
  const main = h('div', { class: 'gw-input-body gwo-main' }, summary, org, wrap,
    h('p', { class: 'dlg-sub gwo-amount-help' }, '금액은 규정에 따른 추천값이에요. 눌러서 고를 수도, 직접 고칠 수도 있어요.'));
  const evidence = evidenceInput({ getTrip: trip, update, pending: flag => {
    busy = flag;
    primary.el.disabled = flag;
    if (picker) picker.disabled = flag;
  }, isClosed: () => closed });
  const picker = trips.length > 1 ? choiceInput('출장 선택', Object.fromEntries(trips.map((item, i) => [i,
    [item.purpose, dateValue(item.start) + ' ~ ' + dateValue(item.end), item.place].filter(Boolean).join(' · ')])), '0', value => {
    index = Number(value);
    render();
  }) : null;
  const content = h('div', { class: 'gwo-body', onpaste: evidence.paste }, picker,
    h('div', { class: 'gwo-grid' }, main, evidence.el));
  const primary = { label: source ? '서류 생성' : '적용', value: true, kind: 'primary', before: async () => {
    if (busy) return false;
    const warnings = missingItems(buildSheet(trip()));
    if (!source || !warnings.length) return true;
    return !!await openDialog({ title: '빠진 것 점검', width: 430,
      content: h('ul', { class: 'gwo-warning-list' }, warnings.map(message => h('li', null, message))),
      buttons: [{ label: '그래도 만들기', value: true, kind: 'primary' }, { label: '돌아가기', value: false }] }).result;
  } };
  const dlg = openDialog({ title: source ? INPUT_TITLE : '출장자 정보', cls: 'gw-input-dialog gwo-dialog',
    width: 1480, content, buttons: [primary, { label: '취소', value: null }] });
  let peopleControls, summaryControls, organization;

  function setValue(person, key, value, propagate = false, amount = false) {
    const all = trip().people;
    person.touched[key] = true;
    for (const other of all) {
      if (other !== person && (!propagate || other.touched[key])) continue;
      if (amount) {
        if (value) other.choices[key] = value;
        else delete other.choices[key];
      } else {
        other[key] = value;
        if (DIRECTIONS.includes(key)) delete other.choices[key];
      }
    }
  }

  function dropTarget(el, person, direction = null) {
    el.addEventListener('dragover', e => {
      if (!e.dataTransfer.types.includes(EVIDENCE_DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('gwo-drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('gwo-drop-target'));
    el.addEventListener('drop', e => {
      const id = e.dataTransfer.getData(EVIDENCE_DRAG);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('gwo-drop-target');
      const card = trip().cards.find(item => item.id === id);
      if (!card || !canAssign(card, direction)) return;
      Object.assign(card, { personKey: person.key, direction, manual: true });
      update();
    });
  }

  function personControls(person) {
    const name = person.name || '출장자 ' + (Number(person.key) + 1);
    const label = text => name + ' ' + text;
    const fieldFor = (key, text) => typeText(label(text), person[key], value => { setValue(person, key, value); update(); });
    const title = fieldFor('title', '직급'), nameField = fieldFor('name', '성명');
    const period = periodInput(name, person, (key, value) => { setValue(person, key, value); update(); });
    const grade = choiceInput(label('여비등급'), GRADES, person.grade, value => {
      person.grade = value;
      person.gradeUnknown = false;
      update();
    });
    const modes = Object.fromEntries(DIRECTIONS.map(direction => [direction,
      choiceInput(label(DIRECTION_LABEL[direction]), MODE_LABEL, person[direction], value => {
        setValue(person, direction, value, true);
        update();
      })]));
    const amounts = Object.fromEntries(Object.entries(AMOUNT_LABEL).map(([key, text]) => [key, amountInput(label(text), (value, typing) => {
      // 운임 키와 교통수단 키가 같아도 별도로 기억한다.
      if (DIRECTIONS.includes(key)) {
        if (value) person.choices[key] = value;
        else delete person.choices[key];
      } else setValue(person, key, value, key === 'meals' || key === 'lodging', true);
      update(typing);
    })]));
    const cap = h('small', { class: 'gwo-cap', hidden: true });
    const bank = bankField({ name }, { bank: bankByCode(person.bankCode), bankText: person.bankText }, (text, chosen) => {
      person.bankText = text;
      person.bankCode = chosen?.code || '';
    });
    const account = typeText(label('계좌번호'), person.account, value => {
      person.account = value;
      unknown(account, !value.trim());
    }, { inputMode: 'numeric' });
    bindAccountPaste(account, bank, value => { person.account = value.account; unknown(account, false); });
    const cells = [title, nameField, period.control, grade, modes.outbound, amounts.outbound.control, modes.return,
      amounts.return.control, amounts.meals.control, amounts.daily.control, h('div', null, amounts.lodging.control, cap), bank.control, account]
      .map(control => h('td', null, control));
    const row = h('tr', { class: 'gwo-person', dataset: { person: person.key } }, cells);
    dropTarget(row, person);
    dropTarget(cells[4], person, 'outbound');
    dropTarget(cells[5], person, 'outbound');
    dropTarget(cells[6], person, 'return');
    dropTarget(cells[7], person, 'return');
    const notes = Object.fromEntries(DIRECTIONS.map(direction => [direction, typeText(label(DIRECTION_LABEL[direction] + ' 비고'),
      person.notes[direction], value => { person.notes[direction] = value; })]));
    const noteRow = h('tr', { class: 'gwo-notes', hidden: true }, h('td', { colspan: COLUMNS.length },
      h('div', null, ...DIRECTIONS.map(direction => field(DIRECTION_LABEL[direction] + ' 비고', notes[direction])))));
    return { row, nameField, title, period, grade, modes, amounts, cap, account, notes, noteRow };
  }

  function update(typing = false) {
    const current = trip();
    reassignCards(current);
    const { rows: data } = buildSheet(current);
    evidence.sync();
    if (!summaryControls) return;
    const { place, purpose, region, period } = summaryControls;
    unknown(place, !current.place);
    unknown(purpose, !current.purpose);
    region.value = current.region;
    unknown(region, !current.regionCertain);
    for (const key of ['start', 'end']) syncDate(period.dates[key], current[key]);
    organization.sync();
    data.forEach((row, i) => {
      const ui = peopleControls[i];
      const calc = row.calc;
      unknown(ui.title, !row.title);
      unknown(ui.nameField, !row.name);
      unknown(ui.grade, row.gradeUnknown);
      unknown(ui.account, !row.account.trim());
      for (const key of ['start', 'end']) {
        syncDate(ui.period.dates[key], row[key]);
      }
      for (const leg of row.legs) {
        ui.modes[leg.direction].value = leg.mode;
        unknown(ui.modes[leg.direction], row.carUnknown && !row.touched[leg.direction]);
        ui.amounts[leg.direction].sync({ choices: calc.recommendations[leg.direction], value: leg.claim,
          chosen: row.choices[leg.direction], disabled: noFare(leg.mode), missing: leg.claim == null,
          hint: leg.mode === TRANSPORT.driver ? '같은 구간 기차·버스 운임을 넣어 주세요' : '' }, typing);
      }
      for (const key of ['meals', 'daily', 'lodging']) {
        ui.amounts[key].sync({ choices: calc.recommendations[key], value: calc[key], chosen: row.choices[key] }, typing);
      }
      ui.cap.hidden = !(calc.lodgingCap != null && calc.lodgingReceipt > calc.lodgingCap && calc.lodging === calc.lodgingCap);
      ui.cap.textContent = ui.cap.hidden ? '' : '영수증 ' + number(calc.lodgingReceipt) + ' → 상한 ' + number(calc.lodgingCap);
      const shown = row.legs.map(leg => {
        const input = ui.notes[leg.direction];
        const note = legNote(row, leg);
        input.value = note;
        const visible = !!note || row.notes[leg.direction] !== undefined;
        input.parentElement.hidden = !visible;
        return visible;
      });
      ui.noteRow.hidden = !shown.some(Boolean);
    });
  }

  function render() {
    const current = trip();
    const place = typeText('출장지', current.place, value => {
      current.place = value;
      if (!current.regionEdited) {
        const found = regionFromPlace(value);
        Object.assign(current, { region: found.region, regionCertain: found.certain });
      }
      update();
    });
    const purpose = typeText('용무', current.purpose, value => { current.purpose = value; update(); });
    const period = periodInput('출장 기간', current, (key, value) => {
      for (const person of current.people) if (!person.touched[key]) person[key] = value;
      current[key] = value;
      update();
    });
    const region = choiceInput('숙박 지역', REGION_LABEL, current.region, value => {
      Object.assign(current, { region: value, regionCertain: true, regionEdited: true });
      update();
    });
    summaryControls = { place, purpose, period, region };
    summary.replaceChildren(field('출장지', place), field('용무', purpose), field('기간', period.control), field('숙박 지역', region));
    organization = orgFields(current, app.settings.gwannae || {}, update, () => primary.el.click());
    org.replaceChildren(organization.el);
    peopleControls = current.people.map(personControls);
    rows.replaceChildren(...peopleControls.flatMap(({ row, noteRow }) => [row, noteRow]));
    for (const ui of peopleControls) ui.nameField.addEventListener('change', () => organization.checker.sync(current.checker.name));
    evidence.render();
    update();
  }

  render();
  if (focusKey !== undefined) requestAnimationFrame(() => peopleControls.find(ui => ui.row.dataset.person === focusKey)?.title.focus());
  return dlg.result.then(ok => {
    closed = true;
    if (!ok) return null;
    return source ? { trip: trip(), source } : trip();
  });
}
