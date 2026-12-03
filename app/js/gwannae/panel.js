import { button, h, icon, splitButton } from '../ui.js';
import { EXPORT_LABELS } from './export.js';

const won = value => new Intl.NumberFormat('ko-KR').format(value) + '원';

const ORIENT_OPTIONS = [
  { id: 'portrait', label: '세로(A4)', desc: 'A4 세로', icon: 'stmtPortrait' },
  { id: 'landscape', label: '가로(A4)', desc: 'A4 가로', icon: 'stmtLandscape' }
];

const ATTACH_OPTIONS = [
  { id: 'landscape', label: '가로 그대로', icon: 'evLandscape', desc: n => n ? `원본 가로 크기 · ${n}쪽 → ${n}장` : '원본 가로 크기' },
  { id: 'portrait1', label: '세로에 1쪽씩', icon: 'evPortrait1', desc: n => n ? `A4 세로 1쪽씩 · ${n}쪽 → ${n}장` : 'A4 세로 1쪽씩' },
  { id: 'portrait2', label: '세로에 2쪽씩', icon: 'evPortrait2', desc: n => n ? `A4 세로 2쪽씩 · ${n}쪽 → ${Math.ceil(n / 2)}장` : 'A4 세로 2쪽씩' }
];

export function buildGwannaePanel(panel, body, foot) {
  const tab = panel.tab, doc = tab.gwannae;
  let openDrawer = null;

  const summary = h('div', { class: 'gw-panel-summary', role: 'status' });
  const cardsWrap = h('div', { class: 'gw-layout-section' });
  const cardsRow = h('div', { class: 'gw-layout-cards' });
  const drawer = h('div', { class: 'gw-layout-drawer', hidden: true });
  cardsWrap.append(cardsRow, drawer);
  const spacer = h('div', { class: 'gw-panel-spacer' });
  const warnings = h('ul', { class: 'gw-panel-warnings', 'aria-label': '주의 목록' });
  const exportPdf = splitButton('PDF 내보내기', {
    icon: 'pdf', up: true, menuTitle: 'PDF 내보내기 옵션',
    onClick: () => doc.export(doc.missingEvidence ? 'sheet' : 'full'),
    menu: () => ['full', 'sheet', 'xlsx'].map(kind => ({
      label: EXPORT_LABELS[kind], disabled: kind === 'full' && doc.missingEvidence,
      onClick: () => doc.export(kind)
    }))
  });
  body.classList.add('gw-panel-body');
  body.append(summary, cardsWrap, spacer, warnings);
  foot.append(h('div', { class: 'gw-panel-actions' },
    exportPdf.el,
    button('e호조용 CustForm 내보내기', { kind: 'wide', onClick: () => doc.export('cust') }),
    h('p', { class: 'gw-cust-help' },
      'e호조 › 지출관리 › 지출품의등록 › 거래처 항목에서 ',
      h('span', { class: 'gw-ui-tag round' }, '엑셀업로드'),
      '를 눌러 CustForm을 등록하면 대상자를 일괄 입력할 수 있습니다.')));

  function renderLayoutControls() {
    if (!doc.state) return;
    const session = doc.session;
    const orientId = session.orientation || 'portrait';
    const attachId = session.attachLayout || 'landscape';
    const orientOpt = ORIENT_OPTIONS.find(o => o.id === orientId) || ORIENT_OPTIONS[0];
    const attachOpt = ATTACH_OPTIONS.find(o => o.id === attachId) || ATTACH_OPTIONS[0];
    const rawCount = doc.missingEvidence ? 0 : session.data.sources.reduce((sum, f) => sum + f.pageCount, 0);

    if (doc.missingEvidence && openDrawer === 'attach') openDrawer = null;

    const makeCard = (key, title, opt, disabled, reason = '') => h('button', {
      type: 'button',
      class: 'gw-layout-card' + (openDrawer === key ? ' open' : ''),
      'aria-expanded': String(openDrawer === key),
      disabled,
      title: disabled && reason ? reason : undefined,
      onclick: () => {
        if (disabled) return;
        openDrawer = openDrawer === key ? null : key;
        renderLayoutControls();
      }
    },
      h('span', { class: 'gw-card-label' }, title),
      h('span', { class: 'gw-card-icon' }, icon(opt.icon, 40)),
      h('span', { class: 'gw-card-val' },
        h('span', null, opt.label),
        icon(openDrawer === key ? 'chevUp' : 'chevDown', 12)));

    cardsRow.replaceChildren(
      makeCard('orientation', '명세서 방향', orientOpt, false),
      makeCard('attach', '출장내역서 배치', attachOpt, doc.missingEvidence, '출장내역서가 첨부되지 않았습니다'));

    if (!openDrawer) {
      drawer.hidden = true;
      drawer.replaceChildren();
      return;
    }
    drawer.hidden = false;
    const list = openDrawer === 'orientation' ? ORIENT_OPTIONS : ATTACH_OPTIONS;
    const activeId = openDrawer === 'orientation' ? orientId : attachId;
    drawer.replaceChildren(...list.map(opt => {
      const active = opt.id === activeId;
      const desc = typeof opt.desc === 'function' ? opt.desc(rawCount) : opt.desc;
      return h('button', {
        type: 'button',
        class: 'gw-drawer-opt' + (active ? ' active' : ''),
        'aria-pressed': String(active),
        onclick: async () => {
          if (openDrawer === 'orientation') {
            if (opt.id !== session.orientation) {
              await doc.change('명세서 방향 변경', s => s.setOrientation(opt.id));
            }
          } else {
            if (opt.id !== session.attachLayout) {
              await doc.change('출장내역서 배치 변경', s => s.setAttachLayout(opt.id));
            }
          }
          renderLayoutControls();
        }
      },
        h('span', { class: 'gw-opt-icon' }, icon(opt.icon, 36)),
        h('span', { class: 'gw-opt-text' },
          h('strong', null, opt.label),
          h('small', null, desc)),
        active ? h('span', { class: 'gw-opt-check' }, icon('check', 14)) : null);
    }));
  }

  function refresh() {
    if (!doc.state) return;
    const sheet = doc.sheet, session = doc.session;
    const count = sheet.rows.reduce((sum, row) => sum + row.total, 0);
    const pages = tab.model.pages.filter(page => doc.evidenceIds.has(page.id)).length;
    summary.replaceChildren(
      h('strong', null, session.month + '월 · ' + sheet.rows.length + '명 · ' + count + '건'),
      h('b', null, won(sheet.totalAmount)),
      h('small', null, '붙임 ' + pages + '쪽 · 총 ' + session.data.trips.length + '건 · 제외 ' + session.excluded.size + '건'));
    renderLayoutControls();
    const items = session.warningsForSheet(sheet).flatMap(warning => {
      let jump = null;
      if (warning.personKey) {
        const rowRect = doc.state.layout?.rows?.find(r => r.key === warning.personKey)?.rect;
        const page = tab.pageById(doc.sheetId);
        if (page && rowRect) {
          jump = () => {
            tab.setCur(tab.indexOf(doc.sheetId));
            tab.viewer.reveal(page, rowRect);
          };
        }
      } else if (!doc.missingEvidence) {
        const target = warning.trips.find(trip => trip.rect && tab.pageById(doc.ids.get(trip.fileIndex + ':' + trip.pageIndex)));
        if (target) {
          jump = () => {
            const id = doc.ids.get(target.fileIndex + ':' + target.pageIndex);
            const page = tab.pageById(id);
            if (!page) return;
            tab.setCur(tab.indexOf(id));
            const mapped = doc.tripsByPage.get(id)?.find(t => t.key === target.key);
            const { x0, y0, x1, y1 } = mapped?.rect || target.rect;
            tab.viewer.reveal(page, [x0, y0, x1, y1]);
          };
        }
      }
      if (!jump) return [];
      const level = warning.level === 'warn' ? 'warn' : 'info';
      return [h('li', { class: 'gw-warn-item ' + level },
        button(warning.text, { icon: level === 'warn' ? 'warning' : 'info', onClick: jump }))];
    });
    warnings.replaceChildren(...items);
    warnings.hidden = !items.length;
  }
  refresh();
  return { dispose: tab.on('model', refresh) };
}
