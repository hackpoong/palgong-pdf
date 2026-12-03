// 문서 위에 떠 있는 도구 옵션과 선택한 주석의 스타일.
import { h, icon, iconButton, append, clear, clamp, dragTrack, button, segmented, showPopover, colorRow, colorGrid, openColorPicker, MAIN_COLORS, MASK_COLORS, MASK_SHAPES } from './ui.js';
import { hexToRgb, rgbToHex } from './engine/shared.js';
import { NOTE_COLORS, noteColor, isHighlighter, wrapLines } from './annot.js';
import { NOTE_COLOR } from './viewer.js';

export const HIGHLIGHT_COLORS = ['#ffeb00', '#8cf58c', '#ff8ad8', '#7fd6ff'].map(color => [null, color]);
export const STROKE_WIDTH = { min: 0.5, max: 12, step: 0.5 };
const MIXED_COLORS = ['#000000', '#545454', '#7f7f7f', '#a6a6a6', '#d0d0d0'].map(color => [null, color]);
const DEFAULT_POS = { x: 5, y: 5 };
const TOOLS = {
  pen: '펜', hl: '형광펜', mask: '마스킹펜', eraser: '지우개', shape: '도형', text: '텍스트',
  note: '메모', mixed: '선택한 주석'
};
export const SHAPES = [
  { value: 'rect', icon: 'square', title: '사각형' }, { value: 'oval', icon: 'circle', title: '원' },
  { value: 'line', icon: 'lineDiag', title: '선' }, { value: 'arrow', icon: 'arrowLine', title: '화살표' }
];
const MASK_MODES = [
  { value: 'auto', label: '자동', icon: 'auto', desc: '글자 위에서는 글줄을 따라 선택하고, 그 밖에서는 박스를 그립니다.' },
  { value: 'text', label: '텍스트', icon: 'text', desc: '글자를 끌어서 선택한 부분만 가립니다.' },
  { value: 'box', label: '박스', icon: 'box', desc: '끌어서 그린 사각형 영역을 가립니다. 사진·도장에 알맞습니다.' }
];
const ERASER_MODES = [{ value: 'stroke', label: '획 전체' }, { value: 'part', label: '닿은 부분만' }];
const LINE_STYLES = [{ value: false, label: '실선' }, { value: true, label: '점선' }];
const label = text => h('div', { class: 'pp-l' }, text);
const divider = () => h('span', { class: 'fb-vsep', 'aria-hidden': 'true' });
const sameColor = (a, b) => a?.toLowerCase() === b?.toLowerCase();

function styleOf(mark, kind) {
  const opacity = mark.opacity ?? 1;
  return {
    ...mark,
    color: kind === 'note' ? rgbToHex(noteColor(mark)) : (mark.color === null ? null : rgbToHex(mark.color || [0, 0, 0])),
    fill: mark.fill ? rgbToHex(mark.fill) : null,
    opacity,
    fillOpacity: mark.fillOpacity ?? opacity,
    strokeOpacity: mark.strokeOpacity ?? opacity,
    dash: !!mark.dash,
    width: mark.width ?? 1,
    sp: mark.sp ?? 0
  };
}

export class OptBar {
  constructor(tab) {
    this.tab = tab;
    this.host = tab.viewer.el;
    this.name = h('span', { class: 'opt-name' });
    this.content = h('div', { class: 'opt-content' });
    this.colorRows = [];
    this.grip = iconButton('grip', '옵션 바 옮기기 · 두 번 누르면 기본 위치', null, 'fb-ib opt-grip');
    const hide = iconButton('dismiss16', '옵션 바 숨기기', () => {
      tab.app.saveSetting('optbarHidden', true);
      this.sync();
    }, 'fb-ib');
    this.hideControls = [divider(), hide];
    this.el = h('div', { class: 'optbar', role: 'toolbar', hidden: true },
      this.grip, divider(), this.name, divider(), this.content, this.hideControls);
    this.host.appendChild(this.el);
    for (const event of ['pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick']) {
      this.el.addEventListener(event, e => e.stopPropagation());
    }
    this.el.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
    this.el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
    this.el.addEventListener('pointerenter', e => tab.viewer.an.moveCursor(e));
    this.el.addEventListener('pointermove', e => tab.viewer.an.moveCursor(e));
    this.grip.addEventListener('pointerdown', e => this.drag(e));
    this.grip.addEventListener('dblclick', () => this.savePosition(DEFAULT_POS));
    this.grip.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.savePosition(DEFAULT_POS); }
    });
    this.ro = new ResizeObserver(() => this.place());
    this.ro.observe(this.host);
    this.off = [
      ...['mode', 'tool', 'model', 'userColors'].map(name => tab.on(name, () => this.sync())),
      tab.on('object', () => { this.closePopovers(); this.sync(); }),
      tab.on('annotEdit', () => this.sync())
    ];
  }

  dispose() {
    this.closePopovers();
    this.ro.disconnect();
    this.off.forEach(off => off());
  }

  place(pos = this.dragPos || this.tab.app.settings.optbarPos || DEFAULT_POS) {
    if (this.el.hidden) return DEFAULT_POS;
    const host = this.host.getBoundingClientRect(), bar = this.el.getBoundingClientRect();
    const x = clamp(Math.round(pos.x), 0, Math.max(0, Math.floor(host.width - bar.width)));
    const y = clamp(Math.round(pos.y), 0, Math.max(0, Math.floor(host.height - bar.height)));
    this.el.style.left = x + 'px';
    this.el.style.top = y + 'px';
    this.pop?.place();
    this.colorRows.forEach(row => row.place());
    this.fillColors?.place();
    return { x, y };
  }

  savePosition(pos) {
    this.tab.app.saveSetting('optbarPos', { ...pos });
    this.place();
  }

  drag(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = this.place();
    this.closePopovers();
    dragTrack(e, {
      threshold: 3, cursor: 'grabbing',
      move: (ev, dx, dy) => { this.dragPos = this.place({ x: start.x + dx, y: start.y + dy }); },
      end: (ev, moved) => {
        const pos = this.dragPos;
        this.dragPos = null;
        if (moved && pos && ev.type !== 'pointercancel') this.savePosition(pos);
        else this.place();
      }
    });
  }

  getTarget() {
    const t = this.tab, an = t.viewer.an;
    if (!t.active || t.loading || t.mode !== 'doc') return null;
    if (an.edit && t.tool === 'select') {
      return { kind: 'text', mode: 'edit', styles: [styleOf(an.edit.mk, 'text')] };
    }
    if (t.tool === 'select') {
      const entries = an.selectedObjects().filter(ent => !['stamp', 'textedit'].includes(ent.object.kind)).map(ent => {
        const kind = ent.object.kind;
        return { ...ent, kind: kind === 'ink' ? (isHighlighter(ent.mark) ? 'hl' : 'pen') : kind };
      });
      if (!entries.length) return null;
      const type = entries[0].kind;
      const kind = entries.every(e => e.kind === type) ? type : 'mixed';
      return { kind, mode: 'selection', entries, styles: entries.map(e => styleOf(e.mark, e.kind)), rects: entries.some(e => e.mark.rects) };
    }
    const styles = {
      pen: t.pen, hl: t.hlPen, mask: { mode: t.maskMode, color: t.maskColor }, eraser: t.eraser,
      shape: t.shapeStyle, note: { color: t.app.settings.noteColor || rgbToHex(NOTE_COLOR) }
    };
    return styles[t.tool] ? { kind: t.tool, mode: 'tool', styles: [styles[t.tool]] } : null;
  }

  sync() {
    const target = this.getTarget();
    if (!target) {
      this.closePopovers();
      this.el.hidden = true;
      return;
    }
    const { kind, mode, rects } = target;
    const key = [kind, mode, !!rects].join(':');
    if (key !== this.key) this.closePopovers();
    this.target = target;
    this.el.hidden = mode === 'tool' && !!this.tab.app.settings.optbarHidden;
    if (this.el.hidden) { this.closePopovers(); return; }
    if (key !== this.key) {
      this.key = key;
      this.paint = [];
      this.colorRows = [];
      const name = mode === 'selection' ? TOOLS.mixed : TOOLS[kind];
      this.el.dataset.tool = kind;
      this.el.dataset.selection = String(mode === 'selection');
      this.el.setAttribute('aria-label', name + ' 옵션');
      this.name.textContent = name;
      this.hideControls.forEach(el => { el.hidden = mode !== 'tool'; });
      append(clear(this.content), this.build(kind, mode, rects));
    }
    this.paint.forEach(paint => paint());
    this.paintPop?.forEach(paint => paint());
    this.place();
  }

  closePopovers() {
    this.colorRows.forEach(row => row.close());
    this.fillColors?.close();
    this.pop?.close();
  }

  value(key) {
    const styles = this.target.styles, value = styles[0][key];
    return styles.every(st => st[key] === value) ? value : undefined;
  }

  set(key, value, gesture) {
    const { mode, kind, entries } = this.target;
    const t = this.tab, an = t.viewer.an;
    if (this.value(key) === value) return;
    if (mode === 'selection') {
      const merge = gesture?.model === t.model;
      t.groupUndo(() => {
        for (const [i, ent] of entries.entries()) {
          const st = this.target.styles[i];
          if (st[key] === value) continue;
          if (ent.object.kind === 'shape') {
            if (key === 'fill' && value === null && st.color === null) continue;
            if (key === 'color' && value === null && (st.fill === null || st.shape === 'line' || st.shape === 'arrow')) continue;
          }
          const patch = { [key]: value };
          if (key === 'fill' || key === 'color') patch[key] = value && hexToRgb(value);
          if (key === 'color' && value) this.lastShapeColor = value;
          if (ent.object.kind === 'shape' && key === 'shape' && (value === 'line' || value === 'arrow') && st.color === null) {
            patch.color = hexToRgb(this.lastShapeColor || t.shapeStyle.color || '#e81224');
          }
          if (ent.object.kind === 'shape' && key === 'strokeOpacity') patch.opacity = value;
          if (kind === 'text' && (key === 'size' || key === 'sp')) {
            patch.lines = wrapLines(st.text, patch.size ?? st.size, patch.sp ?? st.sp, st.w, st);
          }
          an.patchObject(ent, patch);
        }
      }, merge);
      if (gesture) gesture.model = t.model;
    } else if (mode === 'edit') {
      an.textEdit.set(key, value, gesture);
    } else if (kind === 'mask') {
      if (key === 'mode') t.maskMode = value;
      else {
        t.maskColor = value;
        if (t.app.settings.maskPanel) t.app.saveSetting('maskPanel', { ...t.app.settings.maskPanel, color: value.toLowerCase() });
      }
      t.saveToolSetting(kind, { mode: t.maskMode, color: t.maskColor });
    } else if (kind === 'note') {
      t.app.saveSetting('noteColor', value);
      this.sync();
    } else {
      const st = { pen: t.pen, hl: t.hlPen, eraser: t.eraser, shape: t.shapeStyle }[kind];
      if (kind === 'shape') {
        if (key === 'fill' && value === null && st.color === null) return;
        if (key === 'color' && value === null && (st.fill === null || st.shape === 'line' || st.shape === 'arrow')) return;
        if (key === 'shape' && (value === 'line' || value === 'arrow') && st.color === null) {
          st.color = this.lastShapeColor || '#e81224';
        }
        if (key === 'color' && value) this.lastShapeColor = value;
        if (key === 'strokeOpacity') st.opacity = value;
      }
      st[key] = value;
      t.saveToolSetting(kind, st);
      if (kind === 'eraser' && key === 'mode') t.showToolHint();
    }
  }

  swatches(colors, kind, key = 'color', paint = this.paint) {
    const row = colorRow(this.tab.app, {
      colors, group: kind === 'note' ? null : kind === 'hl' || kind === 'mask' ? kind : 'main',
      cls: 'opt-colors', label: key === 'fill' ? '채우기 색' : '색', value: () => this.value(key),
      pick: color => { this.set(key, color); this.focusEditor(); },
      initial: () => this.value(key) ?? this.target.styles[0][key],
      preview: () => this.colorGesture(key)
    });
    if (key === 'fill') this.fillColors = row;
    else this.colorRows.push(row);
    paint.push(row.paint);
    return row.el;
  }

  colorGesture(key) {
    const t = this.tab, { mode } = this.target;
    const initial = this.value(key), gesture = (mode === 'edit' && t.viewer.an.textEdit.styleGesture()) || {};
    const model = t.model, undo = mode === 'selection' && t.undoStack.slice(), redo = t.redoStack;
    const restore = () => {
      if (mode === 'selection') {
        if (gesture.model !== t.model) return;
        t.undoStack = undo;
        t.redoStack = redo;
        t.setModel(model);
      } else if (mode === 'edit') gesture.restore?.();
      else this.set(key, initial);
    };
    return {
      input: color => this.set(key, color, gesture),
      commit: color => {
        this.set(key, color, gesture);
        if (sameColor(initial, color) && mode !== 'tool') restore();
      },
      cancel: restore
    };
  }

  segment(options, key, paint = this.paint) {
    const seg = segmented(options, this.value(key), v => this.set(key, v), { cls: 'opt-seg', manual: true });
    paint.push(() => seg.set(this.value(key)));
    return seg.el;
  }

  focusEditor() {
    this.tab.viewer.an.edit?.ta.focus({ preventScroll: true });
  }

  range(text, key, min, max, step, scale = 1, inPop = false) {
    const input = h('input', { type: 'range', class: 'nf-range', min, max, step, 'aria-label': text });
    const readout = h('span', { class: 'pp-value' });
    let gesture = null;
    const endDrag = () => { gesture = null; };
    input.addEventListener('pointerdown', () => { gesture = {}; });
    input.addEventListener('pointerup', endDrag);
    input.addEventListener('pointercancel', endDrag);
    input.addEventListener('change', endDrag);
    input.addEventListener('input', () => this.set(key, Number(input.value) / scale, gesture));
    const paint = inPop ? this.paintPop : this.paint;
    paint.push(() => {
      const value = this.value(key), shown = (value ?? this.target.styles[0][key]) * scale;
      const display = value == null ? '—' : scale === 100 ? Math.round(shown) + '%' : key === 'width' ? shown + 'pt' : String(shown);
      input.value = shown;
      readout.textContent = display;
      input.style.setProperty('--p', ((shown - min) / (max - min) * 100) + '%');
      input.setAttribute('aria-valuetext', display);
    });
    return inPop ? [h('div', { class: 'pp-l pp-readout' }, text, readout), input]
      : h('div', { class: 'opt-range' }, input, readout);
  }

  shapeAttrButton(key, text) {
    const swatch = h('span', { class: 'opt-dd-swatch', 'aria-hidden': 'true' });
    const btn = h('button', {
      type: 'button', class: 'ibtn fb-ib opt-dd', title: text, 'aria-label': text,
      'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      onclick: e => {
        if (this.pop?.anchor === btn) { this.pop.close(); return; }
        this.closePopovers();
        this.paintPop = [];
        let picker = null;
        const pop = showPopover({ anchor: btn, relativeTo: this.el, align: 'left' },
          h('div', { class: 'penpop' }, this.shapePopContent(key, p => { picker = p; })), {
            cls: 'opt-pop', onClose: reason => {
              picker?.close();
              btn.setAttribute('aria-expanded', 'false');
              this.pop = null;
              this.paintPop = null;
              if (reason === 'escape') btn.focus({ preventScroll: true });
            }
          });
        this.pop = pop;
        btn.setAttribute('aria-expanded', 'true');
        this.paintPop.forEach(paint => paint());
        pop.place();
        if (e.detail === 0) (pop.el.querySelector('.cdot.on:not(:disabled), .cdot:not(:disabled)') || pop.el).focus();
      }
    }, swatch, h('span', { class: 'opt-dd-l' }, text), icon('chevDown16', 12));
    this.paint.push(() => {
      const isFill = key === 'fill';
      const noFill = isFill && this.target.styles.some(st => st.shape === 'line' || st.shape === 'arrow');
      btn.disabled = noFill;
      if (noFill && this.pop?.anchor === btn) this.pop.close();
      const val = this.value(key);
      if (val === null || (val === undefined && this.target.styles.every(st => st[key] === null))) {
        swatch.replaceChildren(icon('prohibited', 15));
      } else {
        const dot = h('span', { class: 'opt-dd-dot' + (val === undefined ? ' mixed' : ''),
          style: typeof val === 'string' ? { background: val } : null });
        swatch.replaceChildren(dot);
      }
    });
    return btn;
  }

  build(kind, mode, rects) {
    if (kind === 'pen' || kind === 'hl') {
      const pen = kind === 'pen';
      return [
        this.swatches(pen ? MAIN_COLORS : HIGHLIGHT_COLORS, kind),
        rects ? null : [divider(), this.range('굵기', 'width', pen ? STROKE_WIDTH.min : 4, pen ? STROKE_WIDTH.max : 30, STROKE_WIDTH.step)]
      ];
    }
    if (kind === 'mask') return this.mask();
    if (kind === 'eraser') return [this.range('크기', 'size', 6, 40, 1), divider(), this.segment(ERASER_MODES, 'mode')];
    if (kind === 'shape') {
      return [this.segment(SHAPES, 'shape'), divider(), this.shapeAttrButton('fill', '채우기'), this.shapeAttrButton('color', '윤곽선')];
    }
    if (kind === 'text') {
      return [this.swatches(MAIN_COLORS, kind), divider(), this.textStepper('size'), this.textStepper('sp'), this.deleteTextButton(mode)];
    }
    if (kind === 'note') return [this.swatches(NOTE_COLORS.map(([name, c]) => [name, rgbToHex(c)]), kind)];
    return [this.swatches(MIXED_COLORS, kind)];
  }

  mask() {
    const modes = this.segment(MASK_MODES, 'mode');
    modes.querySelectorAll('button').forEach((b, i) => { b.title = MASK_MODES[i].desc; });
    const shape = segmented(MASK_SHAPES, 'fill', () => {}, { cls: 'opt-seg' });
    shape.el.setAttribute('aria-label', '모양');
    shape.btns[1].disabled = true;
    return [
      this.swatches(MASK_COLORS, 'mask'), divider(), modes, divider(), shape.el, divider(),
      button('개인정보 삭제', { icon: 'docSearch', onClick: () => this.tab.panel.focusBatch() })
    ];
  }

  shapePopContent(key, setPicker) {
    const isFill = key === 'fill';
    const opKey = isFill ? 'fillOpacity' : 'strokeOpacity';
    const grid = colorGrid({
      allowNone: true,
      value: () => this.value(key),
      noneDisabled: () => isFill
        ? this.target.styles.some(st => st.color === null)
        : this.target.styles.some(st => st.fill === null || st.shape === 'line' || st.shape === 'arrow'),
      onPick: color => this.set(key, color)
    });
    this.paintPop.push(grid.paint);
    let picker = null;
    const more = button('다른 색…', { onClick: () => {
      if (picker?.anchor === more) { picker.close(); return; }
      picker?.close();
      const change = this.colorGesture(key);
      const initial = this.value(key) ?? this.target.styles.find(st => st[key])?.[key] ?? '#000000';
      picker = openColorPicker(more, initial, {
        onInput: change.input,
        onCommit: color => { picker = null; setPicker(null); change.commit(color); },
        onCancel: () => { picker = null; setPicker(null); change.cancel(); }
      });
      setPicker(picker);
    } });
    more.classList.add('pp-more-btn');
    more.setAttribute('aria-haspopup', 'dialog');
    more.setAttribute('aria-expanded', 'false');

    const [opLabel, opInput] = this.range('불투명도', opKey, 10, 100, 1, 100, true);
    opInput.classList.add('pp-alpha');
    const opGroup = h('div', { class: 'pp-group' }, opLabel, opInput);
    this.paintPop.push(() => {
      const none = this.target.styles.every(st => st[key] === null);
      opInput.disabled = none;
      opGroup.classList.toggle('is-disabled', none);
      const col = this.value(key) ?? this.target.styles.find(st => st[key])?.[key] ?? '#000000';
      opInput.style.setProperty('--alpha-color', col);
    });

    const parts = [label('색'), grid.el, more, opGroup];
    if (!isFill) {
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const wavePath = document.createElementNS(SVG_NS, 'path');
      wavePath.setAttribute('d', 'M 10 12 Q 34 3, 58 12 T 106 12 T 154 12 T 198 12');
      wavePath.setAttribute('fill', 'none');
      wavePath.setAttribute('stroke-linecap', 'round');
      const waveSvg = document.createElementNS(SVG_NS, 'svg');
      waveSvg.setAttribute('class', 'pp-wave');
      waveSvg.setAttribute('viewBox', '0 0 208 24');
      waveSvg.setAttribute('aria-hidden', 'true');
      waveSvg.appendChild(wavePath);
      const waveBox = h('div', { class: 'pp-wave-box' }, waveSvg);
      const [wLabel, wInput] = this.range('크기', 'width', STROKE_WIDTH.min, STROKE_WIDTH.max, STROKE_WIDTH.step, 1, true);
      const dashSeg = this.segment(LINE_STYLES, 'dash', this.paintPop);
      const strokeGroup = h('div', { class: 'pp-group' }, wLabel, waveBox, wInput, dashSeg);
      this.paintPop.push(() => {
        const none = this.target.styles.every(st => st.color === null);
        wInput.disabled = none;
        strokeGroup.classList.toggle('is-disabled', none);
        dashSeg.querySelectorAll('button').forEach(b => { b.disabled = none; });
        const col = this.value('color') ?? this.target.styles.find(st => st.color)?.color ?? '#000000';
        const w = this.value('width') ?? this.target.styles[0].width ?? 2;
        const op = this.value('strokeOpacity') ?? this.target.styles[0].strokeOpacity ?? 1;
        const dash = this.value('dash') ?? this.target.styles[0].dash;
        wavePath.setAttribute('stroke', none ? 'var(--text3)' : col);
        wavePath.setAttribute('stroke-width', String(w));
        wavePath.setAttribute('stroke-opacity', String(none ? 0.35 : op));
        if (dash) wavePath.setAttribute('stroke-dasharray', `${3 * w},${2 * w}`);
        else wavePath.removeAttribute('stroke-dasharray');
      });
      parts.push(strokeGroup);
    }
    return parts;
  }

  changeTextBy(key, dir) {
    const value = this.value(key) ?? this.target.styles[0][key];
    this.set(key, key === 'size' ? clamp(value + dir * (value >= 24 ? 2 : 1), 6, 144)
      : clamp(+(value + dir * 0.5).toFixed(1), -2, 30));
  }

  textStepper(key) {
    const size = key === 'size';
    const readout = h('span', { class: 'pp-value' });
    const step = dir => {
      this.changeTextBy(key, dir);
      this.focusEditor();
    };
    this.paint.push(() => { readout.textContent = this.value(key) ?? '—'; });
    return h('div', { class: 'opt-step', role: 'group', 'aria-label': size ? '글자 크기' : '자간' },
      iconButton(size ? 'gaMinus' : 'spNarrow', size ? '글자 작게 (Ctrl+[)' : '자간 좁게 (Alt+Shift+N)', () => step(-1), 'fb-ib'), readout,
      iconButton(size ? 'gaPlus' : 'spWide', size ? '글자 크게 (Ctrl+])' : '자간 넓게 (Alt+Shift+W)', () => step(1), 'fb-ib'));
  }

  deleteTextButton(mode) {
    const an = this.tab.viewer.an;
    return iconButton('delete', '텍스트 상자 지우기', () => {
      if (mode === 'edit') {
        const ed = an.edit;
        an.cancelEdit();
        if (ed.ref) this.tab.removeMark(ed.pageId, ed.ref);
      } else this.deleteObjects();
    }, 'fb-ib');
  }

  deleteObjects() {
    this.closePopovers();
    this.tab.viewer.an.deleteObject();
  }
}
