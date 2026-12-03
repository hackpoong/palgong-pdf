import { h, openDialog } from './ui.js';

export const PATCH_NOTES = [
  '자동 업데이트: 이제 새 버전을 따로 받지 않아도, 다음에 켤 때 저절로 최신 버전이 돼요.',
  '오른쪽 클릭 메뉴를 정리했어요. 페이지 작업은 「이 페이지를…」에 모였고, 누른 곳에 맞는 메뉴가 나와요.',
  '개인정보 삭제: 「일부 남기기」(예: 홍○○, 010-****-5678)를 고를 수 있고, 가릴 이름을 여러 개 넣을 수 있어요.',
  '어두운 화면: 설정 > 화면 색에서 밝게·어둡게·Windows 설정 따르기를 고를 수 있어요.',
  'PDF → 한글 변환에서 표·달력·글자 간격이 원본에 더 가깝게 나와요.',
  '그 외에 사소한 안정성 및 디자인 개선'
];

export function showPatchnotes(app) {
  const { version, settings, residentHidden } = app;
  if (!PATCH_NOTES.length || residentHidden || settings.patchnotesVersion === version || app.patchnotesOpen) return;
  app.patchnotesOpen = true;
  const dialog = openDialog({
    title: `팔공PDF ${version}에서 달라진 점`, width: 400, dismissable: false,
    content: h('ul', { class: 'patchnotes-list' }, PATCH_NOTES.map(note => h('li', null, note)))
  });
  app.saveSetting('patchnotesVersion', version);
  dialog.result.finally(() => { app.patchnotesOpen = false; });
}
