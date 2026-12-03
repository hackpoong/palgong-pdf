import { button, clamp, h, showPopover } from '../ui.js';
import { dispSize, rectToDisp } from '../engine/shared.js';
import { personKey } from './model.js';
import { won } from './layout.js';
import { openDateModal, openOrgModal, openPeopleModal, openTitleModal } from './modals.js';

const boxStyle = ([x, y, x1, y1]) => ({ left: x + 'px', top: y + 'px', width: x1 - x + 'px', height: y1 - y + 'px' });
const midStyle = ([, y, , y1]) => ({ top: (y + y1) / 2 + 'px' });
const inBox = ([x0, y0, x1, y1], x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const tripBox = ({ x0, y0, x1, y1 }) => [x0, y0, x1, y1];

export class GwannaeOverlay {
  constructor(doc) {
    this.doc = doc;
    this.tab = doc.tab;
    this.hover = null;
    this.hoverPill = null;
    this.pillLabels = new WeakMap();
    this.pending = new Map();
    const syncTool = () => {
      for (const pv of this.tab.viewer.views.values()) {
        if (pv.gwannae) this.draw(pv);
      }
      if (!this.available) {
        this.hidePill();
        this.highlight(null);
      }
    };
    this.offTool = this.tab.on('tool', syncTool);
    this.offMode = this.tab.on('mode', syncTool);
  }

  get available() {
    const tab = this.tab;
    return !!this.doc.state && tab.mode === 'doc' && tab.tool === 'select' && !tab.activeTool && !tab.viewer.spaceHeld;
  }

  layer(pv) {
    if (pv.gwannae) return pv.gwannae;
    const el = h('div', { class: 'ov-l gw-page-layer' });
    const contents = h('div', { class: 'gw-page-controls' });
    el.append(contents);
    pv.ov.insertBefore(el, pv.layers.marks);
    pv.el.classList.add('gw-managed-page');
    const data = pv.gwannae = { el, contents, hits: [] };
    const syncHover = e => {
      if (!this.available) return;
      const overObject = this.tab.viewer.annotationAtPointer(e, pv);
      el.classList.toggle('gw-object-hover', overObject);
      const label = this.pillLabels.get(e.target.closest?.('button'));
      if (overObject || !label) this.hidePill();
      else this.showPill(e, typeof label === 'function' ? label() : label);
      if (overObject) return this.highlight(null);
      const target = e.target.closest?.('[data-gw-person]');
      if (target) return this.highlight(target.dataset.gwPerson, pv.id);
      const bounds = pv.ov.getBoundingClientRect();
      const scale = bounds.width / dispSize(pv.page)[0];
      const x = (e.clientX - bounds.left) / scale, y = (e.clientY - bounds.top) / scale;
      const hit = data.hits.find(item => inBox(item.rect, x, y));
      this.highlight(hit?.person || null, pv.id);
    };
    pv.el.addEventListener('pointermove', syncHover);
    pv.el.addEventListener('pointerup', syncHover);
    pv.el.addEventListener('pointerleave', () => {
      el.classList.remove('gw-object-hover');
      this.hidePill();
      if (this.hover?.page === pv.id) this.highlight(null);
    });
    return data;
  }

  onPaint(pv) {
    if (!pv?.gwannae || !this.pending.size) return;
    let changed = false;
    for (const [key, pend] of this.pending) {
      if (pend.pageId !== pv.id) continue;
      if (pend.src !== pv.page.src || pend.idx !== pv.page.idx) {
        this.pending.delete(key);
        changed = true;
      }
    }
    if (!changed) return;
    for (const btn of pv.gwannae.contents.querySelectorAll('.gw-trip-hit')) {
      const p = this.pending.get(btn.dataset.gwTrip);
      btn.classList.toggle('gw-pending-exclude', !!p?.excluded);
      btn.classList.toggle('gw-pending-include', p ? !p.excluded : false);
    }
  }

  bindControl(pv, el, label) {
    this.pillLabels.set(el, label);
    const overObject = e => this.available && this.tab.viewer.annotationAtPointer(e, pv);
    let pressedOnObject = false;
    el.addEventListener('pointerdown', e => { pressedOnObject = overObject(e); });
    el.addEventListener('click', e => {
      if (e.detail && (pressedOnObject || overObject(e))) e.stopImmediatePropagation();
    }, true);
  }

  draw(pv) {
    const state = this.doc.state;
    const statement = this.doc.isStatementPage?.(pv.id) ?? pv.id === this.doc.sheetId;
    const trips = this.doc.tripsByPage.get(pv.id);
    if (!state || (!statement && !trips)) return;
    const layer = this.layer(pv);
    const enabled = this.available;
    const excludedSet = this.doc.session.excluded;
    const exSig = statement ? '' : trips.map(t => excludedSet.has(t.key) ? '1' : '0').join('');
    if (!statement && layer.trips === trips && layer.exSig === exSig && layer.page === pv.page && layer.enabled === enabled) return;
    if (statement && layer.state === state && layer.page === pv.page && layer.enabled === enabled) return;

    // Update evidence trip buttons in place when layout geometry is unchanged.
    if (!statement && layer.trips === trips && layer.page === pv.page && layer.exSig !== exSig && layer.contents.childElementCount) {
      layer.state = state;
      layer.exSig = exSig;
      layer.enabled = enabled;
      layer.el.classList.toggle('inactive', !enabled);
      if (!enabled) this.hidePill();
      for (const btn of layer.contents.querySelectorAll('.gw-trip-hit')) {
        const key = btn.dataset.gwTrip;
        const trip = trips.find(t => t.key === key);
        if (!trip) continue;
        const excluded = excludedSet.has(key);
        const label = trip.name + ' ' + (trip.start.getMonth() + 1) + '월 ' + trip.start.getDate() + '일 출장 ' + (excluded ? '살리기' : '빼기');
        btn.disabled = !enabled;
        btn.classList.toggle('excluded', excluded);
        btn.setAttribute('aria-label', label);
        btn.setAttribute('aria-pressed', String(excluded));
        const pend = this.pending.get(key);
        btn.classList.toggle('gw-pending-exclude', !!pend?.excluded);
        btn.classList.toggle('gw-pending-include', pend ? !pend.excluded : false);
      }
      this.paintHighlight(pv);
      return;
    }

    layer.state = state;
    layer.trips = trips;
    layer.exSig = exSig;
    layer.page = pv.page;
    layer.enabled = enabled;
    layer.el.classList.toggle('inactive', !enabled);
    if (!enabled) this.hidePill();
    const page = pv.page;
    const [w, height] = dispSize(page);
    const visible = rect => rect[0] < w && rect[2] > 0 && rect[1] < height && rect[3] > 0;
    const clip = rect => [Math.max(0, rect[0]), Math.max(0, rect[1]), Math.min(w, rect[2]), Math.min(height, rect[3])];
    const nodes = [], hits = [];
    const addHit = (rect, person) => {
      hits.push({ rect, person });
      nodes.push(h('div', { class: 'gw-linked-row', style: boxStyle(rect), dataset: { gwHighlight: person } }));
    };
    if (statement) {
      const rows = new Map(this.doc.sheet.rows.map(row => [row.key, row]));
      const layout = this.doc.layoutForPage?.(pv.id) ?? state.layout;
      for (const row of layout.rows) {
        const rect = rectToDisp(page, row.rect);
        if (!visible(rect)) continue;
        const clipped = clip(rect), person = rows.get(row.key);
        addHit(clipped, row.key);
        const rowBtn = h('button', {
          type: 'button', class: 'gw-person-row ov-int', disabled: !layer.enabled, style: boxStyle(clipped),
          'aria-label': person.name + ' 정보 수정', dataset: { gwPerson: row.key },
          onclick: () => {
            if (!this.available) return;
            this.hidePill();
            if (this.doc.editPerson) this.doc.editPerson(row.key);
            else openPeopleModal(this.doc, row.key);
          }
        });
        this.bindControl(pv, rowBtn, '출장자 정보 수정');
        nodes.push(rowBtn);
        const details = this.doc.missingEvidence ? [] : this.detail(person);
        if (details.length) nodes.push(h('div', { class: 'gw-row-info', style: midStyle(clipped), dataset: { gwPerson: row.key } },
          details.map(item => h('span', { class: 'gw-badge' + (item.blue ? ' blue' : '') }, item.text))));
      }
      for (const field of layout.fields) {
        if (!field.editable || field.person) continue;
        const rect = rectToDisp(page, field.rect);
        if (!visible(rect)) continue;
        const isTitle = field.key === 'title';
        const isDate = field.key === 'dateText';
        const pillText = isTitle ? '제목 수정' : isDate ? '날짜 수정' : '소속·확인자 수정';
        const fieldBtn = h('button', {
          type: 'button', class: 'gw-org-field ov-int', disabled: !layer.enabled, style: boxStyle(clip(rect)),
          'aria-label': field.label + ' 수정', dataset: { gwField: field.key },
          onclick: () => {
            if (!this.available) return;
            this.hidePill();
            if (this.doc.editOrganization) this.doc.editOrganization(field.key);
            else if (isTitle) openTitleModal(this.doc);
            else if (isDate) openDateModal(this.doc);
            else openOrgModal(this.doc, field.key);
          }
        });
        this.bindControl(pv, fieldBtn, pillText);
        nodes.push(fieldBtn);
      }
    } else {
      for (const trip of trips) {
        if (!trip.rect) continue;
        const rect = rectToDisp(page, tripBox(trip.rect));
        if (!visible(rect)) continue;
        const clipped = clip(rect), person = personKey(trip);
        addHit(clipped, person);
        const excluded = excludedSet.has(trip.key);
        const pend = this.pending.get(trip.key);
        const label = trip.name + ' ' + (trip.start.getMonth() + 1) + '월 ' + trip.start.getDate() + '일 출장 ' + (excluded ? '살리기' : '빼기');
        const hitBtn = h('button', {
          type: 'button',
          class: 'gw-trip-hit ov-int' + (excluded ? ' excluded' : '') + (pend ? (pend.excluded ? ' gw-pending-exclude' : ' gw-pending-include') : ''),
          disabled: !layer.enabled,
          style: boxStyle(clipped), 'aria-label': label, 'aria-pressed': String(excluded),
          dataset: { gwPerson: person, gwTrip: trip.key },
          onclick: async () => {
            if (!this.available || this.doc.busy) return;
            this.hidePill();
            const nextExcluded = !this.doc.session.excluded.has(trip.key);
            this.pending.set(trip.key, { excluded: nextExcluded, pageId: pv.id, src: pv.page.src, idx: pv.page.idx });
            hitBtn.classList.toggle('gw-pending-exclude', nextExcluded);
            hitBtn.classList.toggle('gw-pending-include', !nextExcluded);
            const ok = await this.doc.toggleTrip(trip.key, trip);
            if (!ok) {
              this.pending.delete(trip.key);
              hitBtn.classList.remove('gw-pending-exclude', 'gw-pending-include');
            }
          }
        },
          h('span', { class: 'gw-strike-line l1', 'aria-hidden': 'true' }),
          h('span', { class: 'gw-strike-line l2', 'aria-hidden': 'true' }));
        this.bindControl(pv, hitBtn, () => this.doc.session.excluded.has(trip.key) ? '이 내역 살리기' : '이 내역 빼기');
        nodes.push(hitBtn);
      }
    }
    layer.hits = hits;
    layer.contents.replaceChildren(...nodes);
    this.paintHighlight(pv);
  }

  showPill(e, text) {
    if (!this.available) return this.hidePill();
    if (!this.hoverPill) {
      this.hoverPill = h('div', { class: 'gw-hover-pill', hidden: true });
      document.body.appendChild(this.hoverPill);
    }
    if (this.hoverPill.textContent !== text) this.hoverPill.textContent = text;
    this.hoverPill.hidden = false;
    const w = this.hoverPill.offsetWidth || 96, hgt = this.hoverPill.offsetHeight || 24;
    this.hoverPill.style.left = clamp(e.clientX + 14, 4, window.innerWidth - w - 4) + 'px';
    this.hoverPill.style.top = clamp(e.clientY + 14, 4, window.innerHeight - hgt - 4) + 'px';
  }

  hidePill() {
    if (this.hoverPill) this.hoverPill.hidden = true;
  }

  detail(row) {
    const trips = this.doc.tripsByPerson.get(row.key);
    const session = this.doc.session;
    const excluded = trips.filter(trip => session.excluded.has(trip.key)).length;
    const out = [];
    if (row.regular) out.push({ text: '상시출장' });
    if (row.dailyCut > 0) out.push({ text: '하루 한도' });
    if (!row.regular && row.calc.gross !== row.amount) out.push({ text: '원래 ' + won(row.calc.gross) });
    if (excluded) out.push({ text: '제외 ' + excluded + '건' });
    if (trips.some(trip => session.newTripKeys.has(trip.key))) out.push({ text: '새로 추가됨', blue: true });
    return out;
  }

  highlight(person, page) {
    if ((this.hover?.person || null) === person && (!person || this.hover?.page === page)) return;
    this.hover = person ? { person, page } : null;
    for (const pv of this.tab.viewer.views.values()) this.paintHighlight(pv);
  }

  paintHighlight(pv) {
    if (!pv.gwannae) return;
    const other = this.hover && (pv.id === this.doc.sheetId) !== (this.hover.page === this.doc.sheetId);
    for (const node of pv.gwannae.contents.querySelectorAll('.gw-linked-row')) {
      node.classList.toggle('linked', !!other && node.dataset.gwHighlight === this.hover.person);
    }
  }

  dropView(pv) {
    this.hidePill();
    if (this.hover?.page === pv.id) this.highlight(null);
  }

  startTour() {
    const app = this.tab.app;
    if (!this.tab.active || app.settings.gwannae?.documentTourSeen) return;
    app.saveSetting('gwannae', { ...app.settings.gwannae, documentTourSeen: true });
    this.showTour(0);
  }

  showTour(step) {
    if (!this.tab.active || !this.available) return;
    const messages = ['줄을 눌러 고칠 수 있어요', '출장 줄을 누르면 뺄 수 있어요'];
    const evidence = step === 1;
    const id = evidence ? [...this.doc.tripsByPage].find(([, trips]) => trips.some(t => t.rect))?.[0] : this.doc.sheetId;
    const index = this.tab.indexOf(id);
    if (index >= 0) this.tab.setCur(index);
    const pv = this.tab.viewer.views.get(id);
    const selector = evidence ? '.gw-trip-hit' : '.gw-person-row';
    const anchor = pv?.gwannae?.contents.querySelector(selector) || this.tab.viewer.pageInput;
    const rect = evidence ? this.doc.tripsByPage.get(id)?.find(t => t.rect)?.rect : null;
    if (pv && rect) this.tab.viewer.reveal(pv.page, tripBox(rect));
    this.tour = showPopover({ anchor, relativeTo: anchor }, [
      h('span', null, messages[step]),
      button(step < 1 ? '다음' : '완료', { kind: 'primary', onClick: () => {
        this.tour?.close();
        if (step < 1) this.showTour(step + 1);
      } })
    ], { cls: 'gw-tour', onClose: () => { this.tour = null; } });
  }

  dispose() {
    this.hidePill();
    this.hoverPill?.remove();
    this.hoverPill = null;
    this.tour?.close();
    this.offTool();
    this.offMode();
  }
}
