import { button, h } from '../ui.js';
import { money } from './model.js';

export function buildTravelPanel(panel, body, foot) {
  const { tab } = panel;
  const doc = tab.gwanoe;
  const summary = h('div', { class: 'gw-panel-summary', role: 'status' });
  const pdf = button('PDF 내보내기', { icon: 'pdf', kind: 'primary wide', onClick: () => doc.export('full') });
  const cust = button('e호조용 CustForm 내보내기', { kind: 'wide', onClick: () => doc.export('cust') });
  const travel = button('e호조용 TravelForm 내보내기', { kind: 'wide', onClick: () => doc.export('travel') });
  body.classList.add('gw-panel-body');
  body.append(summary);
  foot.append(h('div', { class: 'gw-panel-actions' }, pdf, cust, travel));
  function refresh() {
    const rows = doc.sheet.rows;
    summary.textContent = rows.length + '명 · ' + money(rows.reduce((total, row) => total + row.amount, 0));
    for (const el of [pdf, cust, travel]) el.disabled = !!(doc.busy || doc.exporting);
  }
  const offModel = tab.on('model', refresh);
  const offBusy = tab.on('gwanoe', refresh);
  refresh();
  return { dispose() { offModel(); offBusy(); } };
}
