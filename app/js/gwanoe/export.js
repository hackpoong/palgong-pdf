import { runJob } from '../engine/client.js';
import { defaultSavePath, explainError, rememberSaveDir, resolveOverwriteConflict } from '../save.js';
import { baseName, dirName, toast } from '../ui.js';
import { buildCustForm } from '../gwannae/custform.js';
import { askPdfExportMode } from '../gwannae/export.js';
import { TITLE } from './layout.js';
import { dayKey } from './rules.js';
import { buildTravelForm } from './travelform.js';
import { telemetry } from '../telemetry.js';

const labels = { full: 'PDF 내보내기', cust: 'e호조용 CustForm 내보내기', travel: 'e호조용 TravelForm 내보내기' };

function filename(sheet, kind) {
  const day = dayKey(sheet.trip.start) || dayKey(sheet.rows.find(row => dayKey(row.start))?.start) || dayKey(new Date());
  const place = sheet.trip.place.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim();
  if (kind === 'full') return TITLE + ' (' + [place, day.slice(5)].filter(Boolean).join(' ') + ').pdf';
  return (kind === 'cust' ? 'CustForm' : 'TravelForm') + '_관외_' + day.replaceAll('-', '') + '.xlsx';
}

export async function exportTravel(doc, kind) {
  if (doc.closed || doc.busy || doc.exporting) return false;
  const { tab } = doc, { app } = tab, native = window.native;
  const pdf = kind === 'full', extension = pdf ? 'pdf' : 'xlsx';
  let path;
  doc.exporting = true;
  tab.emit('gwanoe');
  const measure = telemetry?.begin('gwanoe');
  try {
    tab.viewer.an.commitEdit();
    const model = tab.model, sheet = doc.sheet;
    let mode;
    if (pdf) {
      mode = await askPdfExportMode(model.pages.some(page => page.marks.some(mark => mark.type === 'mask')));
      if (!mode || doc.closed) return false;
    }
    const fallback = dirName(tab.hwpSource || tab.path);
    const pick = async () => native.saveDialog({ title: labels[kind],
      defaultPath: await defaultSavePath(app, fallback || await native.special('desktop'), filename(sheet, kind)),
      filters: [{ name: pdf ? 'PDF 문서' : 'Excel 통합 문서', extensions: [extension] }] });
    path = await pick();
    if (!path || doc.closed) return false;
    let bytes;
    if (pdf) {
      const attachment = mode === 'edit' ? { gwanoeAttachment: doc.pack(model) } : {};
      const spec = await tab.buildSpec(model.pages, { graftOnly: true, ...attachment });
      const job = doc.exportJob = runJob('save', spec);
      ({ bytes } = await job.promise);
    } else {
      const url = kind === 'cust' ? 'assets/custform-template.xlsx' : 'assets/travelform-template.xlsx';
      const response = await fetch(url);
      if (!response.ok) throw new Error('엑셀 서식 파일을 열 수 없습니다.');
      const template = new Uint8Array(await response.arrayBuffer());
      bytes = kind === 'cust' ? await buildCustForm(sheet, template, { noteText: `관외여비(${sheet.month || ''}월)` })
        : await buildTravelForm(sheet, template);
    }
    if (doc.closed) return false;
    if (pdf) {
      const conflict = await resolveOverwriteConflict(tab, path, pick);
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
    if (pdf) doc.lastExportedModel = model;
    toast('저장했습니다', { title: path, actions: [{ label: '폴더 열기', onClick: () => native.reveal(path) }] });
    measure?.('done', undefined, pdf ? model.pages.length : undefined);
    tab.panel?.markApplied('gwanoe');
    telemetry?.metric('use', 'gwanoe.out.' + (kind === 'full' ? 'pdf' : kind === 'cust' ? 'upload' : 'travel'));
    return true;
  } catch (error) {
    measure?.(error.code === 'CANCELED' ? 'cancel' : 'fail');
    if (!doc.closed && error.code !== 'CANCELED') await explainError('내보내지 못했습니다', error, { literals: path ? [path, baseName(path)] : [] });
    return false;
  } finally {
    measure?.('cancel');
    doc.exporting = false;
    doc.exportJob = null;
    tab.emit('gwanoe');
  }
}
