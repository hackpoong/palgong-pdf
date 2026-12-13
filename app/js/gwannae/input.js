import { Engine } from '../engine/client.js';
import { fetchFile } from '../doc.js';
import { alertBox, baseName, button, dirName, h, icon, iconButton, isPdfPath, openDialog } from '../ui.js';
import { parseTrips } from './parse.js';
import { findSavedDocument, GwannaeSession, parseTripFiles } from './session.js';
import { PEOPLE_DIALOG_WIDTH, checkerField, createPeopleTable, deptPlaceholder, focusInvalid } from './modals.js';
import { telemetry } from '../telemetry.js';

const TITLE = '관내출장 서류 만들기';
export const TRIP_REPORT_HELP = '인사랑(서무) › 출장관리 › 출장내역조회 › 조회 후 내역출력 › 저장 (*.pdf)';

function renderTripReportHelp() {
  const saveIcon = icon('insarangSave', 15);
  saveIcon.removeAttribute('aria-hidden');
  saveIcon.setAttribute('role', 'img');
  saveIcon.setAttribute('aria-label', '저장');
  saveIcon.classList.add('gw-help-save-ic');
  return h('p', { class: 'gw-drop-help' },
    '인사랑(서무) › 출장관리 › 출장내역조회 › 조회 후 ',
    h('span', { class: 'gw-ui-tag' }, '내역출력'),
    ' › ',
    saveIcon,
    ' (*.pdf)');
}

export const pdfPaths = (folder) => window.native.openDialog({
  title: '인사랑 출장내역서 선택', multi: true, defaultPath: folder,
  filters: [{ name: 'PDF 문서', extensions: ['pdf'] }]
});

async function readReport(engine, path, id, initialPassword) {
  const bytes = await fetchFile(path);
  const copy = bytes.slice();
  const { pageCount } = await engine.call('open', {
    id, kind: 'pdf', bytes: copy, password: initialPassword, keepBytes: false
  }, [copy.buffer]);
  try {
    const pages = [];
    for (let idx = 0; idx < pageCount; idx++) pages.push(await engine.call('pageInfo', { src: id, idx }));
    const parsed = parseTrips(pages);
    if (!parsed.trips.length) throw new Error('인사랑 출장 기록을 찾지 못했습니다.');
    return { path, bytes, pages, parsed, password: initialPassword };
  } finally {
    if (!engine.dead) await engine.call('close', { id });
  }
}

export async function readReports(paths, { path: initialPath, password } = {}) {
  const files = [], errors = [];
  if (!paths.length) return { files, errors };
  let engine = new Engine();
  try {
    for (const [i, path] of paths.entries()) {
      try {
        if (!isPdfPath(path)) throw new Error('PDF 파일을 선택해 주세요.');
        if (engine.dead) engine = new Engine();
        files.push(await readReport(engine, path, 'input-' + i, path === initialPath ? password : undefined));
      } catch (error) {
        if (error.code !== 'ENGINE_TIMEOUT') errors.push(baseName(path) + '\n' + error.message);
      }
    }
  } finally {
    engine.terminate();
  }
  if (paths.length) {
    const kind = files.length && !errors.length ? 'all' : files.length ? 'partial' : 'fail';
    telemetry?.metric('use', 'gwannae.read.' + kind);
  }
  return { files, errors };
}

export async function openGwannaeInput(app, source) {
  try {
    let files = [];
    if (source) {
      const result = await readReports([source.path], source);
      if (result.errors.length) await alertBox('출장내역서를 읽지 못했습니다', result.errors.join('\n\n'));
      if (!result.files.length) return null;
      files = result.files;
    }
    const records = await window.native.gwannaeDocs?.list() || [];
    return await inputDialog(app, files, records);
  } catch (error) {
    await alertBox('관내출장 서류를 준비하지 못했습니다', error.message);
    return null;
  }
}

function inputDialog(app, initialFiles, records) {
  const files = [...initialFiles];
  const drafts = new Map();
  let session = null, tried = false, changing = false, closed = false, teamEdited = false, checkerEdited = false;

  const dropzone = h('div', { class: 'dropzone gw-dropzone' });
  const team = h('input', {
    type: 'text', class: 'inp', placeholder: deptPlaceholder(''), autocomplete: 'off', 'aria-label': '소속'
  });
  const submit = { label: '서류 생성', kind: 'primary', before: submitInput };
  let checkerCombo;
  const peopleTable = createPeopleTable({
    app, drafts,
    onSubmit: () => submit.el?.click(),
    onChange: () => {
      checkerCombo?.sync();
      validate();
    }
  });
  checkerCombo = checkerField({
    getPeople: () => peopleTable.getPeopleSummary(),
    onChange: user => {
      if (user) checkerEdited = true;
      validate();
    },
    onSubmit: () => submit.el?.click()
  });
  const notices = h('div', { class: 'gw-input-notices', role: 'status' });
  const topRow = h('div', { class: 'gw-modal-top' },
    h('label', { class: 'gw-top-field gw-top-team' }, h('span', { class: 'form-l' }, '소속'), team),
    h('div', { class: 'gw-top-field gw-top-checker' }, h('span', { class: 'form-l' }, '확인자'), checkerCombo.control));
  const wrap = h('div', { class: 'gw-people-wrap' }, peopleTable.table);
  const details = h('div', { class: 'gw-input-details', hidden: true }, topRow, wrap, notices);
  const body = h('div', { class: 'gw-input-body' }, dropzone, details);
  const dialog = openDialog({
    title: TITLE, ariaLabel: TITLE, cls: 'gw-input-dialog gw-people-dialog', width: PEOPLE_DIALOG_WIDTH,
    content: body, buttons: [submit, { label: '취소', value: null }]
  });

  function valid(input, ok) {
    input.setAttribute('aria-invalid', String(tried && !ok));
    return ok;
  }

  function validate() {
    if (!files.length) return null;
    const teamOk = valid(team, !!team.value.trim());
    const checkerOk = checkerCombo.validate(tried);
    const badCell = peopleTable.validate(tried);
    return !teamOk ? team : !checkerOk ? checkerCombo.input : badCell;
  }

  function submitInput() {
    if (changing || !files.length || !session) return false;
    tried = true;
    const invalid = validate();
    if (invalid) {
      focusInvalid(invalid, wrap);
      return false;
    }
    session.setTeamName(team.value);
    for (const r of peopleTable.rows) {
      const key = r.person.key;
      session.updatePerson(key, {
        grade: r.gradeInput.value.trim(),
        bankCode: r.draft.bank.code,
        bankShort: r.draft.bank.short,
        bankFull: r.draft.bank.full,
        account: r.accountInput.value.trim(),
        regular: r.draft.regular,
        sosokText: r.sosokValue()
      });
      const nextName = r.nameInput.value.trim();
      if (nextName === r.person.name) session.edits.delete('name:' + key);
      else session.edits.set('name:' + key, nextName);
      const nextNote = r.noteInput.value.trim();
      if (nextNote) session.notes.set(key, nextNote);
      else session.notes.delete(key);
    }
    if (peopleTable.reordered) session.manualOrder = peopleTable.rows.map(r => r.person.key);
    const nextChecker = checkerCombo.submitValue();
    if (nextChecker !== (session.checkerEdits.name ?? null)) session.setChecker({ name: nextChecker });
    const org = session.data.organization || '';
    session.updateSettings({
      teamName: session.teamName,
      teamsByOrg: { ...session.settings.teamsByOrg, [org]: session.teamName }
    });
    return session;
  }

  const pickFiles = () => updateFiles(async () => pdfPaths(files.length ? dirName(files.at(-1).path) : undefined));

  function renderDropzone() {
    if (!files.length) {
      dropzone.className = 'dropzone gw-dropzone';
      dropzone.replaceChildren(
        icon('pdf', 36),
        h('p', { class: 'gw-drop-lead' }, '출장내역서 PDF를 여기에 끌어다 놓으세요'),
        button('파일 선택', { kind: 'primary', autofocus: true, disabled: changing, onClick: pickFiles }),
        renderTripReportHelp());
      return;
    }
    dropzone.className = 'dropzone gw-dropzone compact';
    const chips = files.map((file, i) => {
      const name = baseName(file.path);
      const remove = iconButton('dismiss16', name + ' 빼기', () => {
        if (changing) return;
        files.splice(i, 1);
        rebuild();
      });
      remove.disabled = changing;
      return h('span', { class: 'gw-file-chip' },
        h('span', { class: 'gw-source-name', title: name }, name),
        h('span', { class: 'gw-source-count' }, file.parsed.trips.length + '건'),
        remove);
    });
    const addBtn = button('파일 추가', { icon: 'add', kind: 'gw-chip-add', disabled: changing, onClick: pickFiles });
    dropzone.replaceChildren(...chips, addBtn);
  }

  function rebuild(focusOnOpen = false) {
    if (!files.length) {
      session = null;
      peopleTable.closePopups();
      checkerCombo.close();
      details.hidden = true;
      notices.replaceChildren();
      submit.el.disabled = true;
      renderDropzone();
      return;
    }
    const data = parseTripFiles(files);
    const record = findSavedDocument(data.trips.map(t => t.key), records);
    session = new GwannaeSession(data, { app, record });
    team.placeholder = deptPlaceholder(data.organization);
    if (!teamEdited) team.value = session.teamName;
    peopleTable.setPeople(session.people, session.prefs, session.edits, session.notes);
    checkerCombo.sync(checkerEdited ? undefined : (session.checkerEdits.name ?? null));
    details.hidden = false;
    submit.el.disabled = changing;
    renderDropzone();
    const dates = session.otherDates.map((date, i) => {
      const previous = session.otherDates[i - 1];
      const sameMonth = previous?.year === date.year && previous.month === date.month;
      return (sameMonth ? '' : date.month + '월 ') + date.day + '일 ' + date.count + '건';
    });
    notices.replaceChildren();
    if (dates.length) notices.append(h('p', null, dates.join(', ') + '은 처음에 제외됩니다. 필요한 건은 서류에서 살릴 수 있어요.'));
    if (data.duplicates.length) notices.append(h('p', null, '중복 ' + data.duplicates.length + '건'));
    validate();
    requestAnimationFrame(() => {
      if (closed || !files.length) return;
      peopleTable.fitTextareas();
      if (focusOnOpen) {
        const invalid = validate();
        if (invalid) focusInvalid(invalid, wrap);
      }
    });
  }

  async function updateFiles(selectPaths) {
    if (closed || changing) return;
    changing = true;
    submit.el.disabled = true;
    renderDropzone();
    let errors = [];
    try {
      const used = new Set(files.map(file => file.path.toLowerCase()));
      const paths = (await selectPaths()).filter(path => {
        const key = path.toLowerCase();
        if (used.has(key)) return false;
        used.add(key);
        return true;
      });
      if (closed || !paths.length) return;
      const loaded = await readReports(paths);
      if (closed) return;
      if (loaded.files.length) {
        files.push(...loaded.files);
        rebuild();
      }
      errors = loaded.errors;
    } catch (error) {
      errors = [error.message];
    } finally {
      changing = false;
      if (!closed) {
        submit.el.disabled = !files.length;
        renderDropzone();
      }
    }
    if (!closed && errors.length) await alertBox('출장내역서를 읽지 못했습니다', errors.join('\n\n'));
  }

  const hasPdfDrop = e => [...(e.dataTransfer?.types || [])].includes('Files');
  for (const type of ['dragenter', 'dragover']) dialog.el.addEventListener(type, e => {
    if (!hasPdfDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const pdf = [...e.dataTransfer.files].some(file => isPdfPath(file.name)) || !e.dataTransfer.files.length;
    e.dataTransfer.dropEffect = pdf && !changing ? 'copy' : 'none';
    dialog.el.classList.toggle('gw-input-drop', pdf && !changing);
  });
  dialog.el.addEventListener('dragleave', e => {
    if (!hasPdfDrop(e)) return;
    e.stopPropagation();
    if (!dialog.el.contains(e.relatedTarget)) dialog.el.classList.remove('gw-input-drop');
  });
  dialog.el.addEventListener('drop', e => {
    if (!hasPdfDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dialog.el.classList.remove('gw-input-drop');
    app.hideDropNow?.();
    void updateFiles(() => app.dropPaths(e));
  });
  const closeAll = () => { peopleTable.closePopups(); checkerCombo.close(); };
  dialog.body.addEventListener('scroll', closeAll, { passive: true });
  wrap.addEventListener('scroll', closeAll, { passive: true });
  team.addEventListener('input', () => { teamEdited = true; validate(); });
  rebuild(true);
  return dialog.result.finally(() => {
    closed = true;
    closeAll();
  });
}
