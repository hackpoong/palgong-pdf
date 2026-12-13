import { h, openDialog } from './ui.js';

// 이번 판에서 새로 생긴 큰 기능(맨 위에 따로 보여 줌). 팔공Finder를 켠 PC에서만 보인다.
export const PATCH_HEADLINE = {
  title: '새로 생겼어요 · 팔공Finder',
  lines: [
    'PC에 있는 한글·워드·엑셀·PDF 문서를 파일 이름뿐 아니라 안에 쓴 내용으로도 바로 찾아 줘요.',
    'Alt+Space를 누르거나, 작업 표시줄 오른쪽 아래 팔공 아이콘에서 열 수 있어요.',
    '업데이트할 때 관리자 확인 창이 떴다면 「빠른 색인」을 설치한 거예요. 파일 목록을 디스크에서 바로 읽어 훨씬 빨리 찾아요.'
  ],
  action: '팔공Finder 열기'
};

export const PATCH_NOTES = [
  '스캔 문서를 열면 돌아간 쪽을 찾아 알려 주고, 30쪽 이하면 열어 보는 동안 자동으로 글자를 인식해 찾기·복사가 돼요.',
  '「스캔 문서 정리」: 쪽 둘레 눈금 반원을 끌어 기울기를 맞추고(멀리 끌수록 천천히), 「확대」로 돌린 뒤 생긴 빈 모서리를 밀어내요. 배경 하얗게·밝기·대비·흑백도 바꿀 수 있어요.',
  '페이지 자르기: 끌어서 범위를 그리고 모서리·변을 끌어 맞춘 뒤 두 번 누르거나 Enter. Shift나 비율(원래 쪽·A4)로 모양을 지키고, 「내용에 맞추기」로 여백만 잘라요.',
  '썸네일에서 여러 페이지를 고르면 적용 범위에 「선택된 페이지」가 나와요.',
  '글자를 고르면 뜨는 도구 줄에 이름을 달고 「복사·수정 | 밑줄·취소선 | 형광펜·메모·가리기」 순서로 바꿨어요.',
  '도장 만들기: 그림을 둘러싼 눈금 고리를 끌어 돌리고, 각도를 숫자로 넣을 수 있어요.',
  '썸네일에서 방향키·Home·End·PageUp·PageDown으로 페이지를 고르고, Ctrl+방향키로 순서를 바꿀 수 있어요.',
  '창이 좁으면 왼쪽 도구 줄이 저절로 접혀요.',
  '홈의 최근 문서 옆 「팔공Finder로 찾기」로 PC 전체 문서를 찾을 수 있어요.',
  '설정 → 일반 「구성 요소」에서 팔공PDF·팔공Finder·업무자동화를 다시 설치하지 않고 켜고 끌 수 있어요.',
  '설정에서 화면 색을 고르면 바로 미리 보이고, 「저장」을 눌러야 바뀌어요.',
  '「소책자 인쇄」 이름을 「모아 찍기 (한 장에 여러 쪽)」로 바꿨어요. 직원명패는 사진 한 장만 넣어도 빈 줄에 채워져요.',
  '인터넷이 안 되거나 프록시를 쓰는 PC에서도 오류 없이 업데이트를 확인해요.',
  '그 외에 사소한 안정성 및 디자인 개선'
];

export async function showPatchnotes(app) {
  const { version, settings, residentHidden } = app;
  if (!PATCH_NOTES.length || residentHidden || settings.patchnotesVersion === version || app.patchnotesOpen) return;
  app.patchnotesOpen = true;
  // 팔공Finder 소개와 달라진 점을 창 하나로(따로 두 번 띄우지 않음)
  const finderOn = PATCH_HEADLINE ? await window.native.finderEnabled?.().catch(() => false) : false;
  const head = finderOn ? h('div', { class: 'patchnotes-head' },
    h('img', { src: 'finder/assets/logo.png', alt: '', width: 36, height: 36 }),
    h('div', null,
      h('b', null, PATCH_HEADLINE.title),
      ...PATCH_HEADLINE.lines.map(line => h('p', null, line)))) : null;
  const dialog = openDialog({
    title: `팔공PDF ${version}에서 달라진 점`, width: finderOn ? 460 : 400, dismissable: false,
    content: h('div', null, head, h('ul', { class: 'patchnotes-list' }, PATCH_NOTES.map(note => h('li', null, note)))),
    buttons: finderOn
      ? [{ label: PATCH_HEADLINE.action, value: 'finder' }, { label: '확인', value: true, kind: 'primary' }]
      : undefined
  });
  app.saveSetting('patchnotesVersion', version);
  dialog.result.then(v => { if (v === 'finder') window.native.openFinder?.('').catch(() => {}); })
    .finally(() => { app.patchnotesOpen = false; });
}
