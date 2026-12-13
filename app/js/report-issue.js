import { h, openDialog, toast, toastError } from './ui.js';

const REPORT_ISSUE_ENABLED = true;
const MAX_LENGTH = 200;

export function isIssueReportEnabled(testOverride, reportReach = 'unknown') {
  return testOverride === true || (REPORT_ISSUE_ENABLED && reportReach === 'ok');
}

export async function openIssueReport(client) {
  const details = await client.issueDetails();
  const info = [
    `앱 버전 ${details.version}`,
    `Windows 버전 ${details.windows || '알 수 없음'}`,
    '최근 오류 기록',
    ...(details.errors.length ? details.errors.map(({ type, message }) => `${type} · ${message}`) : ['없음'])
  ].join('\n');
  const input = h('textarea', { class: 'inp issue-report-input', rows: 3, maxLength: MAX_LENGTH,
    'aria-label': '문제 설명', 'aria-describedby': 'issue-report-guide issue-report-count' });
  const count = h('p', { class: 'issue-report-count', id: 'issue-report-count' });
  const send = { label: '보내기', kind: 'primary', value: true };
  const dialog = openDialog({
    title: '문제 알리기', width: 440,
    content: h('div', { class: 'form' },
      h('p', { class: 'dlg-text', id: 'issue-report-guide' }, '어떤 문제가 있었는지 한두 줄로 적어 주세요. 문서 내용과 파일 이름은 보내지 않아요.'),
      h('div', null, input, count),
      h('details', { class: 'issue-report-details' }, h('summary', null, '함께 보내는 정보'),
        h('pre', { class: 'error-preview' }, info))),
    buttons: [send, { label: '취소', value: false }]
  });
  const update = () => {
    count.textContent = `${MAX_LENGTH - input.value.length}자 남음`;
    send.el.disabled = !input.value.trim();
  };
  input.addEventListener('input', update);
  update();

  if (await dialog.result !== true) return;
  if (await client.postIssue(details, input.value.trim())) toast('보냈어요. 고맙습니다.');
  else toastError('보내지 못했어요. 인터넷 연결을 확인해 주세요.');
}
