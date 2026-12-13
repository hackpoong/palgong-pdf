import { runJob } from '../engine/client.js';
import { defaultSavePath, explainError, rememberSaveDir, resolveOverwriteConflict } from '../save.js';
import { baseName, dirName, h, openDialog, toast } from '../ui.js';
import { telemetry } from '../telemetry.js';
import { formatNameRule, nameRuleFor, rememberNameRule } from './names.js';
import { packPdfState } from './pdf-state.js';
import { buildStatementXlsx } from './statement-xlsx.js';
import { buildCustForm } from './custform.js';

export const EXPORT_LABELS = {
  full: '지급명세서+출장내역서',
  sheet: '지급명세서만 저장 (.pdf)',
  xlsx: '엑셀파일로 저장 (.xlsx)',
  cust: 'CustForm'
};

export async function askPdfExportMode(hasMask) {
  const buttons = hasMask
    ? [
        { label: '배포용으로 저장', value: 'dist', kind: 'primary' },
        { label: '다시 고칠 수 있게 저장', value: 'edit' },
        { label: '취소', value: null }
      ]
    : [
        { label: '다시 고칠 수 있게 저장', value: 'edit', kind: 'primary' },
        { label: '배포용으로 저장', value: 'dist' },
        { label: '취소', value: null }
      ];
  const bodyText = '다시 고칠 수 있게 저장하면 PDF 안에 사번·계좌 등이 숨은 데이터로 들어갑니다. 다른 사람에게 보낼 때는 배포용으로 저장하세요.' +
    (hasMask ? '\n마스킹한 내용도 숨은 데이터에는 남습니다.' : '');
  return openDialog({
    title: 'PDF 내보내기',
    width: 460,
    content: h('p', { class: 'dlg-text' }, bodyText),
    buttons
  }).result;
}

export async function exportGwannae(doc, kind) {
  if (doc.closed || doc.busy || doc.exporting || (kind === 'full' && doc.missingEvidence)) return false;
  const tab = doc.tab, app = tab.app, native = window.native;
  const pdf = kind === 'full' || kind === 'sheet';
  const ext = pdf ? 'pdf' : 'xlsx';
  const sheet = doc.sheet;
  const values = { year: sheet.year, month: sheet.month, teamName: doc.session.teamName };
  doc.exporting = true;
  const measure = telemetry?.begin('gwannae');
  let path;
  try {
    tab.viewer.an.commitEdit();
    let includeState = false;
    if (pdf) {
      const hasMask = tab.model.pages.some(page => (page.marks || []).some(mark => mark.type === 'mask'));
      const mode = await askPdfExportMode(hasMask);
      if (!mode || doc.closed) return false;
      includeState = mode === 'edit';
    }
    const settings = app.settings.gwannae || {};
    const ruleName = formatNameRule(nameRuleFor(settings, kind), values);
    const suggested = new RegExp('\\.' + ext + '$', 'i').test(ruleName) ? ruleName : ruleName + '.' + ext;
    const fallbackDir = await native.special('desktop');
    const pickPath = async () => native.saveDialog({
      title: EXPORT_LABELS[kind],
      defaultPath: await defaultSavePath(app, fallbackDir, suggested),
      filters: [{ name: pdf ? 'PDF 문서' : 'Excel 통합 문서', extensions: [ext] }]
    });
    path = await pickPath();
    if (!path || doc.closed) return false;
    const model = tab.model;
    const at = new Date().toISOString();
    let bytes;
    if (pdf) {
      const statement = tab.pageById(doc.sheetId);
      if (!statement) throw new Error('지급명세서 쪽을 찾을 수 없습니다.');
      const pages = kind === 'sheet' ? [statement] : [statement, ...model.pages.filter(page => page !== statement)];
      const state = includeState ? packPdfState(doc, kind, pages, at) : null;
      const spec = await tab.buildSpec(pages, { graftOnly: true, ...(state ? { gwannaeAttachment: state } : {}) });
      const job = doc.exportJob = runJob('save', spec);
      ({ bytes } = await job.promise);
    } else if (kind === 'xlsx') bytes = await buildStatementXlsx(doc.sheet);
    else {
      const response = await fetch('assets/custform-template.xlsx');
      if (!response.ok) throw new Error('CustForm 서식 파일을 열 수 없습니다.');
      bytes = await buildCustForm(doc.sheet, new Uint8Array(await response.arrayBuffer()));
    }
    if (doc.closed) return false;
    if (pdf) {
      const conflict = await resolveOverwriteConflict(tab, path, pickPath);
      if (conflict.action === 'cancel' || doc.closed) return false;
      path = conflict.file;
    }
    const written = await native.write(path, bytes);
    if (!written.ok) throw Object.assign(new Error(written.message || '파일을 쓸 수 없습니다.'), { code: written.code });
    if (pdf && !tab.hwpSource && path.toLowerCase() === tab.path.toLowerCase()) {
      const stat = await native.stat(path);
      tab.fileStamp = stat?.isFile && stat.size === bytes.length ? { size: stat.size, mtime: stat.mtime } : null;
    }
    rememberSaveDir(app, dirName(path));
    const current = app.settings.gwannae || {};
    if (baseName(path) !== suggested) {
      app.saveSetting('gwannae', rememberNameRule(current, kind, baseName(path), values));
    }
    doc.recordExport(model, at);
    toast('저장했습니다', { title: path, actions: [{ label: '폴더 열기', onClick: () => native.reveal(path) }] });
    measure?.('done', undefined, pdf ? kind === 'sheet' ? 1 : model.pages.length : undefined);
    tab.panel?.markApplied('gwannae');
    telemetry?.metric('use', 'gwannae.out.' + (kind === 'full' ? 'evidence' : kind === 'sheet' ? 'pdf' : 'upload'));
    return true;
  } catch (error) {
    measure?.(error.code === 'CANCELED' ? 'cancel' : 'fail');
    if (!doc.closed && error.code !== 'CANCELED') {
      await explainError('내보내지 못했습니다', error, { literals: path ? [path, baseName(path)] : [] });
    }
    return false;
  } finally {
    measure?.('cancel');
    doc.exportJob = null;
    doc.exporting = false;
  }
}
