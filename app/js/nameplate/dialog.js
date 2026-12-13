// 직원명패 만들기 모달 및 크기 설정·PDF 저장·바로 인쇄 흐름.
import { fetchFile } from '../doc.js';
import { runJob } from '../engine/client.js';
import { defaultSavePath, explainError, rememberSaveDir } from '../save.js';
import { telemetry, bucketCount } from '../telemetry.js';
import {
  alertBox, errorBox, baseName, button, checkbox, clamp, dirName, h, icon, iconButton,
  isImagePath, IMAGE_EXTS, openDialog, showMenu, stripExt, toast
} from '../ui.js';
import {
  BASE_H, BASE_W, SIZE_MAX_H, SIZE_MAX_W, SIZE_MIN_H, SIZE_MIN_W,
  clampJobText, computePhotoCrop, jobScore, layoutPlate, layoutSheets,
  normalizeSize, photoSlotRect, platesPerPage
} from './layout.js';
import { measureTextMm, renderOpsSvg } from './svg.js';

const TITLE = '직원명패 만들기';
const RATIO = BASE_W / BASE_H;
const MAX_NORMALIZED_SIDE = 2400;
const PHOTO_FILTERS = [{ name: '이미지', extensions: IMAGE_EXTS }];

// 앱을 켜 둔 동안만 메모리에 보관(디스크에는 크기 설정만 저장).
let rememberedPeople = null;
let rememberedSelected = 0;
let nameplateFontsPromise = null;

function emptyPerson() {
  return { name: '', job: '', photo: null };
}

function isRowEmpty(p) {
  return !p?.photo && !String(p?.name || '').trim() && !String(p?.job || '').trim();
}

function fmtScore(score) {
  return Number.isInteger(score) ? String(score) : score.toFixed(1);
}

function fmtSizeDim(v) {
  const n = Math.round(v * 10) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function isDefaultSize(size) {
  return Math.abs(size.w - BASE_W) < 0.05 && Math.abs(size.h - BASE_H) < 0.05;
}

function sizeButtonLabel(size) {
  return isDefaultSize(size)
    ? '크기 설정'
    : `크기 설정 · ${fmtSizeDim(size.w)}×${fmtSizeDim(size.h)}mm`;
}

function getFontBytes() {
  if (!nameplateFontsPromise) {
    const ocr = window.native.ocr;
    nameplateFontsPromise = (async () => {
      const boldFont = await ocr.font(true).catch(() => null);
      const font = boldFont ? null : await ocr.font(false).catch(() => null);
      if (!boldFont && !font) throw new Error('맑은 고딕 글꼴을 찾을 수 없습니다.');
      return { boldFont, font };
    })().catch(err => {
      nameplateFontsPromise = null;
      throw err;
    });
  }
  return nameplateFontsPromise;
}

async function loadPhoto(path) {
  if (!isImagePath(path)) throw new Error('지원하는 이미지 파일이 아닙니다.');
  const bytes = await fetchFile(path);
  let bmp;
  try {
    bmp = await createImageBitmap(new Blob([bytes]), { imageOrientation: 'from-image' });
  } catch (e) {
    throw new Error('사진 파일을 읽을 수 없습니다.');
  }
  try {
    const scale = Math.min(1, MAX_NORMALIZED_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const hgt = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, hgt);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, hgt);
    ctx.drawImage(bmp, 0, 0, w, hgt);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.94 });
    const url = URL.createObjectURL(blob);
    return {
      path,
      fileName: baseName(path),
      url,
      blob,
      srcW: w,
      srcH: hgt,
      zoom: 1,
      panX: 0.5,
      panY: 0.25
    };
  } finally {
    bmp.close();
  }
}

async function cropPhotoToJpeg(photo, crop) {
  const bmp = await createImageBitmap(photo.blob);
  try {
    const [cx, cy, cw, ch] = crop;
    const sx = Math.max(0, Math.round(cx * bmp.width));
    const sy = Math.max(0, Math.round(cy * bmp.height));
    const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(cw * bmp.width)));
    const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(ch * bmp.height)));
    const scale = Math.min(1, 973 / sw, 1266 / sh);
    const tw = Math.max(1, Math.round(sw * scale));
    const th = Math.max(1, Math.round(sh * scale));
    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, tw, th);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    return new Uint8Array(await out.arrayBuffer());
  } finally {
    bmp.close();
  }
}

function autoNameFromPath(path) {
  const stem = stripExt(baseName(path)).trim();
  return /^[가-힣]{2,4}$/.test(stem) ? stem : '';
}

function buildLayoutPerson(p) {
  return {
    name: p.name,
    job: p.job,
    hasPhoto: !!p.photo,
    srcW: p.photo?.srcW || 1,
    srcH: p.photo?.srcH || 1,
    zoom: p.photo?.zoom ?? 1,
    panX: p.photo?.panX ?? 0.5,
    panY: p.photo?.panY ?? 0.25
  };
}

function openSizeDialog(currentSize, previewPeople) {
  let draftW = currentSize.w;
  let draftH = currentSize.h;
  let lockRatio = Math.abs(draftH - draftW / RATIO) < 0.1;
  let tried = false;

  const wInp = h('input', {
    type: 'number', class: 'inp np-size-inp', step: '0.5',
    min: SIZE_MIN_W, max: SIZE_MAX_W, value: fmtSizeDim(draftW), 'aria-label': '너비 (mm)'
  });
  const hInp = h('input', {
    type: 'number', class: 'inp np-size-inp', step: '0.5',
    min: SIZE_MIN_H, max: SIZE_MAX_H, value: fmtSizeDim(draftH), 'aria-label': '높이 (mm)'
  });
  const lockChk = checkbox('비율 고정', lockRatio, on => {
    lockRatio = on;
    if (lockRatio && Number.isFinite(Number(wInp.value))) {
      draftW = Number(wInp.value);
      draftH = Math.round((draftW / RATIO) * 10) / 10;
      hInp.value = fmtSizeDim(draftH);
    }
    syncPreview();
  });
  const defaultBtn = button('기본값', {
    onClick: () => {
      draftW = BASE_W;
      draftH = BASE_H;
      wInp.value = fmtSizeDim(draftW);
      hInp.value = fmtSizeDim(draftH);
      syncPreview();
    }
  });
  const errEl = h('p', { class: 'np-size-err', hidden: true, role: 'status' });
  const summaryEl = h('div', { class: 'np-a4-summary' });
  const sheetsEl = h('div', { class: 'np-a4-sheets' });
  const previewBox = h('div', { class: 'np-a4-preview' }, summaryEl, sheetsEl);

  const controls = h('div', { class: 'np-size-controls' },
    h('label', { class: 'np-size-field' }, h('span', null, '너비'), wInp, h('span', { class: 'np-unit' }, 'mm')),
    h('label', { class: 'np-size-field' }, h('span', null, '높이'), hInp, h('span', { class: 'np-unit' }, 'mm')),
    lockChk.el,
    defaultBtn
  );
  const body = h('div', { class: 'np-size-body' }, controls, errEl, previewBox);

  function validateValues(showErr) {
    const w = Number(wInp.value);
    const hVal = Number(hInp.value);
    const minH = lockRatio ? 30.2 : SIZE_MIN_H;
    const maxH = lockRatio ? 60.3 : SIZE_MAX_H;
    const wOk = Number.isFinite(w) && w >= SIZE_MIN_W && w <= SIZE_MAX_W;
    const hOk = Number.isFinite(hVal) && hVal >= minH - 0.05 && hVal <= maxH + 0.05;
    wInp.setAttribute('aria-invalid', String((showErr || !wOk) && !wOk));
    hInp.setAttribute('aria-invalid', String((showErr || !hOk) && !hOk));
    if (!wOk || !hOk) {
      errEl.textContent = lockRatio
        ? '허용 범위: 너비 100–200mm (비율 고정 시 높이 30.2–60.3mm)'
        : '허용 범위: 너비 100–200mm, 높이 30–100mm';
      errEl.hidden = false;
      return null;
    }
    errEl.hidden = true;
    return { w, h: hVal };
  }

  function syncPreview() {
    const valid = validateValues(tried);
    const sz = valid || normalizeSize({ w: draftW, h: draftH });
    const per = platesPerPage(sz);
    const list = previewPeople.map(buildLayoutPerson);
    const sheets = layoutSheets(list, sz, measureTextMm);
    const photos = previewPeople.map(p => p.photo?.url || null);
    summaryEl.textContent = `A4 세로 배치 미리보기 · 한 장에 ${per}명 · 총 ${sheets.length}장`;
    sheetsEl.replaceChildren(...sheets.map(sh =>
      h('div', { class: 'np-a4-sheet' },
        renderOpsSvg(sh.ops, { viewBoxW: sh.w, viewBoxH: sh.h, photos, className: 'np-a4-svg' }))
    ));
  }

  wInp.addEventListener('input', () => {
    const w = Number(wInp.value);
    if (Number.isFinite(w)) {
      draftW = w;
      if (lockRatio) {
        draftH = Math.round((w / RATIO) * 10) / 10;
        hInp.value = fmtSizeDim(draftH);
      }
    }
    syncPreview();
  });
  hInp.addEventListener('input', () => {
    const hVal = Number(hInp.value);
    if (Number.isFinite(hVal)) {
      draftH = hVal;
      if (lockRatio) {
        draftW = Math.round((hVal * RATIO) * 10) / 10;
        wInp.value = fmtSizeDim(draftW);
      }
    }
    syncPreview();
  });

  syncPreview();

  const dlg = openDialog({
    title: '크기 설정',
    cls: 'np-size-dialog',
    width: 580,
    content: body,
    buttons: [
      {
        label: '확인',
        value: 'ok',
        kind: 'primary',
        before: () => {
          tried = true;
          const valid = validateValues(true);
          if (!valid) {
            (wInp.getAttribute('aria-invalid') === 'true' ? wInp : hInp).focus();
            return false;
          }
          return valid;
        }
      },
      { label: '취소', value: null }
    ]
  });

  return dlg.result;
}

export async function openNameplateDialog(app) {
  const people = rememberedPeople?.length ? rememberedPeople : [emptyPerson()];
  rememberedPeople = people;
  let selectedIndex = clamp(rememberedSelected, 0, people.length - 1);
  let size = normalizeSize(app.settings?.nameplate?.size);
  let busy = false;
  let tried = false;
  let closed = false;
  let printers = [];
  let selectedPrinter = '';
  let rowRefs = [];

  const dropLead = h('span', { class: 'np-drop-text' });
  const addPhotoBtn = button('사진 추가', { icon: 'add', kind: 'np-add-btn', onClick: () => pickMultiplePhotos() });
  const dropzone = h('div', { class: 'dropzone np-dropzone' },
    h('div', { class: 'np-drop-left' }, icon('image', 18), dropLead),
    addPhotoBtn);

  const previewStage = h('div', { class: 'np-preview-stage' });
  const jobHeaderEl = h('th', { class: 'np-col-job' });
  const tbody = h('tbody');
  const listTable = h('table', { class: 'np-table' },
    h('thead', null, h('tr', null,
      h('th', { class: 'np-col-photo' }, '사진'),
      h('th', { class: 'np-col-name' }, '이름'),
      jobHeaderEl,
      h('th', { class: 'np-col-del' }, h('span', { class: 'sr-only' }, '빼기')))),
    tbody);
  const listWrap = h('div', { class: 'np-list-wrap' }, listTable);
  const body = h('div', { class: 'np-body' }, dropzone, previewStage, listWrap);

  const printBtnDef = {
    label: '바로 인쇄',
    kind: 'primary',
    before: () => {
      void handleDirectPrint();
      return false;
    }
  };
  const closeBtnDef = { label: '닫기', value: null };

  const dialog = openDialog({
    title: TITLE,
    ariaLabel: TITLE,
    cls: 'np-dialog',
    width: 700,
    enterSubmit: false,
    content: body,
    buttons: [printBtnDef, closeBtnDef]
  });

  // 제목 줄 오른쪽 × 단추(확인 없이 닫기)
  const titleEl = dialog.el.querySelector('.dlg-title');
  if (titleEl) {
    titleEl.appendChild(iconButton('dismiss16', '닫기', () => dialog.cancel(), 'np-title-close', 16));
  }

  // 아래 줄 구성: 왼쪽 프린터 이름, 오른쪽 [크기 설정] [PDF로 저장] [바로 인쇄] [닫기]
  const foot = dialog.el.querySelector('.dlg-foot');
  const printerLabelEl = h('span', { class: 'np-printer-name' }, '프린터 확인 중…');
  const printerBtn = h('button', {
    type: 'button', class: 'np-printer-btn', title: '프린터 선택',
    onclick: () => openPrinterMenu()
  }, icon('print', 15), printerLabelEl, icon('chevDown16', 12));
  const sizeBtn = h('button', {
    type: 'button', class: 'np-text-btn',
    onclick: () => handleSizeSettings()
  }, sizeButtonLabel(size));
  const pdfBtn = h('button', {
    type: 'button', class: 'np-text-btn',
    onclick: () => handleSavePdf()
  }, 'PDF로 저장');
  foot.prepend(printerBtn, sizeBtn, pdfBtn);

  const filledPeople = () => people.filter(p => !isRowEmpty(p));

  function updateCountsAndButtons() {
    const filled = filledPeople();
    const n = filled.length;
    dropLead.textContent = `직원 사진을 여기에 끌어다 놓으세요 · ${n}명`;
    sizeBtn.textContent = sizeButtonLabel(size);
    const per = platesPerPage(size);
    const pages = n ? Math.ceil(n / per) : 0;
    const printLabel = n >= 2 ? `바로 인쇄 (${n}명 · ${pages}장)` : '바로 인쇄';
    printBtnDef.el.textContent = printLabel;
    const lock = busy;
    addPhotoBtn.disabled = lock;
    printerBtn.disabled = lock;
    sizeBtn.disabled = lock;
    pdfBtn.disabled = lock;
    printBtnDef.el.disabled = lock;
  }

  function updateJobHeader() {
    const p = people[selectedIndex];
    const score = jobScore(p?.job || '');
    jobHeaderEl.textContent = `주 업무 (${fmtScore(score)} / 18자)`;
  }

  function updatePrinterLabel() {
    printerLabelEl.textContent = selectedPrinter || '프린터 선택';
  }

  function openPrinterMenu() {
    if (busy) return;
    const items = printers.length
      ? printers.map(name => ({
          label: name,
          checked: name === selectedPrinter,
          onClick: () => {
            selectedPrinter = name;
            updatePrinterLabel();
          }
        }))
      : [{ label: '설치된 프린터가 없습니다', disabled: true }];
    showMenu(items, { anchor: printerBtn, align: 'left', up: true }, { toggle: printerBtn });
  }

  function renderPreview() {
    const p = people[selectedIndex] || emptyPerson();
    const lp = buildLayoutPerson(p);
    const ops = layoutPlate(lp, size, measureTextMm, 0);
    const svg = renderOpsSvg(ops, {
      viewBoxW: size.w,
      viewBoxH: size.h,
      photos: [p.photo?.url || null],
      className: 'np-preview-svg',
      interactive: true
    });
    if (p.photo) {
      svg.dataset.hasPhoto = '1';
      svg.title = '사진을 끌어 위치를 옮기고 휠로 확대하세요';
    }
    previewStage.replaceChildren(svg);
    bindPreviewPhotoInteraction(svg, p);
  }

  function applyImageCropToSvg(svg, photo) {
    const imgEl = svg.querySelector('[data-role="photo-img"]');
    if (!imgEl || !photo) return;
    const slot = photoSlotRect(size);
    const [cx, cy, cw, ch] = computePhotoCrop(photo.srcW, photo.srcH, slot.w, slot.h, photo);
    const imgW = slot.w / Math.max(1e-6, cw);
    const imgH = slot.h / Math.max(1e-6, ch);
    const imgX = slot.x - cx * imgW;
    const imgY = slot.y - cy * imgH;
    const fmt = v => (Math.abs(v) < 1e-9 ? '0' : String(Math.round(v * 10000) / 10000));
    imgEl.setAttribute('x', fmt(imgX));
    imgEl.setAttribute('y', fmt(imgY));
    imgEl.setAttribute('width', fmt(imgW));
    imgEl.setAttribute('height', fmt(imgH));
  }

  function bindPreviewPhotoInteraction(svg, person) {
    if (!person?.photo) return;
    const slot = photoSlotRect(size);
    const toMm = ev => {
      const r = svg.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return {
        x: ((ev.clientX - r.left) / r.width) * size.w,
        y: ((ev.clientY - r.top) / r.height) * size.h,
        rect: r
      };
    };
    const inSlot = pt => pt && pt.x >= slot.x && pt.x <= slot.x + slot.w && pt.y >= slot.y && pt.y <= slot.y + slot.h;

    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0 || busy) return;
      const pt = toMm(e);
      if (!inSlot(pt)) return;
      e.preventDefault();
      const photo = person.photo;
      const startX = e.clientX;
      const startY = e.clientY;
      const startCrop = computePhotoCrop(photo.srcW, photo.srcH, slot.w, slot.h, photo);
      const maxX = Math.max(0, 1 - startCrop[2]);
      const maxY = Math.max(0, 1 - startCrop[3]);
      svg.setPointerCapture(e.pointerId);
      svg.classList.add('grabbing');

      const onMove = ev => {
        const dxMm = ((ev.clientX - startX) / pt.rect.width) * size.w;
        const dyMm = ((ev.clientY - startY) / pt.rect.height) * size.h;
        const nx = clamp(startCrop[0] - (dxMm / slot.w) * startCrop[2], 0, maxX);
        const ny = clamp(startCrop[1] - (dyMm / slot.h) * startCrop[3], 0, maxY);
        photo.panX = maxX > 0 ? nx / maxX : 0.5;
        photo.panY = maxY > 0 ? ny / maxY : 0.25;
        applyImageCropToSvg(svg, photo);
      };
      const onUp = () => {
        svg.classList.remove('grabbing');
        svg.removeEventListener('pointermove', onMove);
        svg.removeEventListener('pointerup', onUp);
        svg.removeEventListener('pointercancel', onUp);
      };
      svg.addEventListener('pointermove', onMove);
      svg.addEventListener('pointerup', onUp);
      svg.addEventListener('pointercancel', onUp);
    });

    svg.addEventListener('wheel', e => {
      if (busy) return;
      const pt = toMm(e);
      if (!inSlot(pt)) return;
      e.preventDefault();
      const photo = person.photo;
      const u = clamp((pt.x - slot.x) / slot.w, 0, 1);
      const v = clamp((pt.y - slot.y) / slot.h, 0, 1);
      const oldCrop = computePhotoCrop(photo.srcW, photo.srcH, slot.w, slot.h, photo);
      const anchorX = oldCrop[0] + u * oldCrop[2];
      const anchorY = oldCrop[1] + v * oldCrop[3];
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      photo.zoom = clamp((photo.zoom || 1) * factor, 1, 4);
      const newCrop = computePhotoCrop(photo.srcW, photo.srcH, slot.w, slot.h, photo);
      const maxX = Math.max(0, 1 - newCrop[2]);
      const maxY = Math.max(0, 1 - newCrop[3]);
      const nx = clamp(anchorX - u * newCrop[2], 0, maxX);
      const ny = clamp(anchorY - v * newCrop[3], 0, maxY);
      photo.panX = maxX > 0 ? nx / maxX : 0.5;
      photo.panY = maxY > 0 ? ny / maxY : 0.25;
      applyImageCropToSvg(svg, photo);
    }, { passive: false });
  }

  function syncValidationAttrs() {
    const filled = filledPeople();
    const allEmpty = filled.length === 0;
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      const ref = rowRefs[i];
      if (!ref) continue;
      const checkRow = tried && (!isRowEmpty(p) || (allEmpty && i === 0));
      ref.photoBtn.setAttribute('aria-invalid', String(checkRow && !p.photo));
      ref.nameInp.setAttribute('aria-invalid', String(checkRow && !p.name.replace(/\s+/g, '')));
      ref.jobInp.setAttribute('aria-invalid', String(checkRow && !p.job.trim()));
    }
  }

  function selectRow(idx, renderFocus = false) {
    idx = clamp(idx, 0, people.length - 1);
    if (selectedIndex === idx && !renderFocus) return;
    selectedIndex = idx;
    rememberedSelected = idx;
    rowRefs.forEach((r, i) => r.tr.classList.toggle('active', i === selectedIndex));
    updateJobHeader();
    renderPreview();
  }

  function renderList() {
    rowRefs = [];
    tbody.replaceChildren();
    people.forEach((person, i) => {
      const photoBtn = h('button', {
        type: 'button',
        class: 'np-photo-btn' + (person.photo ? ' has-photo' : ''),
        title: person.photo ? '사진 바꾸기' : '사진 선택',
        'aria-label': person.photo ? '사진 바꾸기' : '사진 선택',
        onclick: e => {
          e.stopPropagation();
          selectRow(i);
          void replacePhoto(i);
        }
      }, person.photo
        ? h('img', { src: person.photo.url, alt: '', draggable: false })
        : icon('image', 18));

      const nameInp = h('input', {
        type: 'text',
        class: 'inp',
        value: person.name,
        placeholder: '홍길동',
        autocomplete: 'off',
        'aria-label': '이름'
      });
      const applyName = () => {
        const cleaned = nameInp.value.replace(/\s+/g, '');
        if (nameInp.value !== cleaned) nameInp.value = cleaned;
        person.name = cleaned;
        updateCountsAndButtons();
        syncValidationAttrs();
        if (selectedIndex === i) renderPreview();
      };
      nameInp.addEventListener('input', e => {
        if (!e.isComposing) return applyName();
        person.name = nameInp.value.replace(/\s+/g, '');
        if (selectedIndex === i) renderPreview();
      });
      nameInp.addEventListener('compositionend', () => applyName());
      nameInp.addEventListener('focus', () => selectRow(i));
      nameInp.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        rowRefs[i]?.jobInp.focus();
      });

      const jobInp = h('input', {
        type: 'text',
        class: 'inp',
        value: person.job,
        placeholder: '예산·계약 및 물품관리',
        autocomplete: 'off',
        'aria-label': '주 업무'
      });
      const applyJob = () => {
        if (jobScore(jobInp.value) > 18) {
          jobInp.value = clampJobText(jobInp.value, 18);
        }
        person.job = jobInp.value;
        updateCountsAndButtons();
        syncValidationAttrs();
        if (selectedIndex === i) {
          updateJobHeader();
          renderPreview();
        }
      };
      jobInp.addEventListener('input', e => {
        if (!e.isComposing) return applyJob();
        person.job = clampJobText(jobInp.value, 18);
        if (selectedIndex === i) {
          updateJobHeader();
          renderPreview();
        }
      });
      jobInp.addEventListener('compositionend', () => applyJob());
      jobInp.addEventListener('focus', () => selectRow(i));
      jobInp.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        const nextInp = rowRefs[i + 1]?.nameInp;
        if (nextInp) {
          nextInp.focus();
          rowRefs[i + 1].tr.scrollIntoView({ block: 'nearest' });
        }
      });

      const delBtn = iconButton('dismiss16', '빼기', e => {
        e.stopPropagation();
        if (busy) return;
        if (person.photo?.url) URL.revokeObjectURL(person.photo.url);
        if (people.length === 1) {
          people[0] = emptyPerson();
          selectedIndex = 0;
        } else {
          people.splice(i, 1);
          selectedIndex = clamp(selectedIndex >= i ? Math.max(0, selectedIndex - 1) : selectedIndex, 0, people.length - 1);
        }
        rememberedSelected = selectedIndex;
        renderAll();
      }, 'np-del-btn', 16);

      const tr = h('tr', {
        class: 'np-row' + (i === selectedIndex ? ' active' : ''),
        onclick: () => selectRow(i)
      },
      h('td', { class: 'np-col-photo' }, photoBtn),
      h('td', { class: 'np-col-name' }, nameInp),
      h('td', { class: 'np-col-job' }, jobInp),
      h('td', { class: 'np-col-del' }, delBtn));

      rowRefs.push({ tr, photoBtn, nameInp, jobInp, delBtn });
      tbody.appendChild(tr);
    });
    syncValidationAttrs();
  }

  function renderAll() {
    renderList();
    updateJobHeader();
    updateCountsAndButtons();
    renderPreview();
  }

  async function pickMultiplePhotos() {
    if (busy) return;
    const paths = await window.native.openDialog({
      title: '직원 사진 선택',
      multi: true,
      filters: PHOTO_FILTERS
    });
    if (paths?.length && !closed) await addPhotoPaths(paths);
  }

  async function replacePhoto(index) {
    if (busy) return;
    const paths = await window.native.openDialog({
      title: '직원 사진 바꾸기',
      multi: false,
      filters: PHOTO_FILTERS
    });
    const path = paths?.[0];
    if (!path || closed) return;
    try {
      const photo = await loadPhoto(path);
      if (closed) { URL.revokeObjectURL(photo.url); return; }
      const person = people[index];
      if (person.photo?.url) URL.revokeObjectURL(person.photo.url);
      person.photo = photo;
      if (!person.name.trim()) {
        const auto = autoNameFromPath(path);
        if (auto) person.name = auto;
      }
      renderAll();
    } catch (err) {
      if (!closed) await alertBox('사진을 읽지 못했습니다', `${baseName(path)}\n${err.message}`);
    }
  }

  async function addPhotoPaths(paths) {
    if (!paths?.length || busy) return;
    const errors = [];
    let firstAddedIdx = -1;
    const targetIdx = (selectedIndex >= 0 && selectedIndex < people.length) ? selectedIndex : 0;
    const fillSelected = paths.length === 1 && people[targetIdx] && !people[targetIdx].photo;
    for (const path of paths) {
      if (closed) return;
      try {
        const photo = await loadPhoto(path);
        if (closed) { URL.revokeObjectURL(photo.url); return; }
        const autoName = autoNameFromPath(path);
        if (fillSelected) {
          people[targetIdx].photo = photo;
          if (!people[targetIdx].name.trim() && autoName) people[targetIdx].name = autoName;
          firstAddedIdx = targetIdx;
        } else {
          const emptyIdx = people.findIndex(isRowEmpty);
          if (emptyIdx >= 0) {
            people[emptyIdx].photo = photo;
            if (!people[emptyIdx].name.trim() && autoName) people[emptyIdx].name = autoName;
            if (firstAddedIdx < 0) firstAddedIdx = emptyIdx;
          } else {
            people.push({ name: autoName, job: '', photo });
            if (firstAddedIdx < 0) firstAddedIdx = people.length - 1;
          }
        }
      } catch (err) {
        errors.push(`${baseName(path)}\n${err.message}`);
      }
    }
    if (firstAddedIdx >= 0) {
      selectedIndex = firstAddedIdx;
      rememberedSelected = selectedIndex;
      renderAll();
    }
    if (errors.length && !closed) {
      await alertBox('사진을 읽지 못했습니다', errors.join('\n\n'));
    }
  }

  function validateAndCollect() {
    tried = true;
    syncValidationAttrs();
    const activeIndices = [];
    for (let i = 0; i < people.length; i++) {
      if (!isRowEmpty(people[i])) activeIndices.push(i);
    }
    if (!activeIndices.length) {
      telemetry?.metric('use', 'nameplate.val.invalid');
      selectRow(0);
      rowRefs[0]?.tr.scrollIntoView({ block: 'nearest' });
      rowRefs[0]?.photoBtn.focus();
      return null;
    }
    for (const idx of activeIndices) {
      const p = people[idx];
      const ref = rowRefs[idx];
      const badEl = !p.photo ? ref?.photoBtn
        : !p.name.replace(/\s+/g, '') ? ref?.nameInp
        : !p.job.trim() ? ref?.jobInp
        : null;
      if (badEl) {
        telemetry?.metric('use', 'nameplate.val.invalid');
        selectRow(idx);
        ref?.tr.scrollIntoView({ block: 'nearest' });
        badEl.focus();
        return null;
      }
    }
    telemetry?.metric('use', 'nameplate.val.ok');
    return activeIndices.map(i => people[i]);
  }

  async function handleSizeSettings() {
    if (busy) return;
    const filled = filledPeople();
    const previewList = filled.length ? filled : [people[0]];
    const next = await openSizeDialog(size, previewList);
    if (!next || closed) return;
    size = normalizeSize(next);
    app.saveSetting('nameplate', { ...(app.settings?.nameplate || {}), size });
    updateCountsAndButtons();
    renderPreview();
  }

  async function handleSavePdf() {
    if (busy) return;
    const list = validateAndCollect();
    if (!list) return;
    const firstName = list[0].name.replace(/\s+/g, '');
    const defaultName = list.length === 1
      ? `직원명패_${firstName}.pdf`
      : `직원명패_${firstName} 외 ${list.length - 1}명.pdf`;
    const defPath = await defaultSavePath(app, await window.native.special('desktop'), defaultName);
    const dest = await window.native.saveDialog({
      title: 'PDF로 저장',
      defaultPath: defPath,
      filters: [{ name: 'PDF 문서', extensions: ['pdf'] }]
    });
    if (!dest || closed) return;

    const measure = telemetry?.begin('nameplate');
    busy = true;
    updateCountsAndButtons();
    try {
      const slot = photoSlotRect(size);
      const fonts = await getFontBytes();
      const specPeople = await Promise.all(list.map(async p => {
        const crop = computePhotoCrop(p.photo.srcW, p.photo.srcH, slot.w, slot.h, p.photo);
        const photoBytes = await cropPhotoToJpeg(p.photo, crop);
        return {
          name: p.name.replace(/\s+/g, ''),
          job: p.job.trim(),
          hasPhoto: true,
          precropped: true,
          photoBytes
        };
      }));
      const job = runJob('nameplate', { people: specPeople, size, ...fonts });
      const { bytes } = await job.promise;
      const w = await window.native.write(dest, bytes);
      if (!w.ok) throw Object.assign(new Error(w.message || '파일을 저장하지 못했습니다.'), { code: w.code });
      rememberSaveDir(app, dirName(dest));
      toast('저장했습니다', {
        title: dest,
        actions: [{ label: '폴더 열기', onClick: () => window.native.reveal(dest) }]
      });
      measure?.('done');
      telemetry?.metric('use', 'nameplate.out.pdf');
      telemetry?.metric('use', 'nameplate.pages.' + bucketCount(Math.ceil(list.length / platesPerPage(size))));
    } catch (err) {
      measure?.(err.code === 'CANCELED' ? 'cancel' : 'fail');
      if (!closed && err.code !== 'CANCELED') {
        await explainError('PDF로 저장하지 못했습니다', err, { literals: [dest, baseName(dest)] });
      }
    } finally {
      busy = false;
      if (!closed) updateCountsAndButtons();
    }
  }

  async function waitForPrintAssets(stage, urls) {
    try {
      await document.fonts.ready;
      await document.fonts.load('700 16px "Malgun Gothic"').catch(() => {});
    } catch (e) { /* 무시 */ }
    await Promise.all(urls.filter(Boolean).map(url => new Promise(resolve => {
      const img = new Image();
      img.onload = () => (img.decode ? img.decode().catch(() => {}).finally(resolve) : resolve());
      img.onerror = resolve;
      img.src = url;
    })));
    const svgImgs = [...stage.querySelectorAll('image')];
    await Promise.all(svgImgs.map(el => new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      el.addEventListener('load', finish, { once: true });
      el.addEventListener('error', finish, { once: true });
      setTimeout(finish, 80);
    })));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  }

  async function handleDirectPrint() {
    if (busy) return;
    const list = validateAndCollect();
    if (!list) return;

    const measure = telemetry?.begin('print');
    telemetry?.action('nameplate');
    busy = true;
    updateCountsAndButtons();

    const styleEl = h('style', { id: 'nameplate-print-style' });
    styleEl.textContent = '@page{size:210mm 297mm;margin:0}.print-stage.np-print .p{width:210mm;height:296.8mm}.print-stage.np-print .p svg{display:block;width:210mm;height:297mm}';
    const stage = h('div', { class: 'print-stage np-print', 'aria-hidden': 'true' });

    try {
      const layoutPeople = list.map(buildLayoutPerson);
      const sheets = layoutSheets(layoutPeople, size, measureTextMm);
      const photoUrls = list.map(p => p.photo?.url || null);

      for (const sh of sheets) {
        const svg = renderOpsSvg(sh.ops, {
          viewBoxW: sh.w,
          viewBoxH: sh.h,
          width: '210mm',
          height: '297mm',
          photos: photoUrls
        });
        stage.appendChild(h('div', { class: 'p' }, svg));
      }

      document.head.appendChild(styleEl);
      document.body.appendChild(stage);
      await waitForPrintAssets(stage, photoUrls);

      const res = await window.native.printDirect(selectedPrinter || null);
      if (res?.ok) {
        measure?.('done', undefined, sheets.length);
        telemetry?.metric('use', 'nameplate.out.print');
        telemetry?.metric('use', 'nameplate.pages.' + bucketCount(sheets.length));
        telemetry?.metric('use', 'print.direct.done');
        toast(`인쇄를 보냈습니다 · ${sheets.length}장`);
      } else if (res?.canceled) {
        measure?.('cancel');
      } else {
        measure?.('fail');
        telemetry?.metric('use', 'print.direct.fail');
        await errorBox('인쇄하지 못했습니다', new Error(res?.message || '프린터에 인쇄를 보내지 못했습니다.'));
      }
    } catch (err) {
      measure?.(err.code === 'CANCELED' ? 'cancel' : 'fail');
      if (err.code !== 'CANCELED') {
        telemetry?.metric('use', 'print.direct.fail');
        await errorBox('인쇄하지 못했습니다', err);
      }
    } finally {
      stage.remove();
      styleEl.remove();
      busy = false;
      if (!closed) updateCountsAndButtons();
    }
  }

  // 창 전체 파일 끌어놓기
  const dropRoot = dialog.el.parentElement || dialog.el;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  for (const type of ['dragenter', 'dragover']) {
    dropRoot.addEventListener(type, e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
      dialog.el.classList.toggle('np-drop-active', !busy);
    });
  }
  dropRoot.addEventListener('dragleave', e => {
    if (!hasFiles(e)) return;
    e.stopPropagation();
    if (!dropRoot.contains(e.relatedTarget)) dialog.el.classList.remove('np-drop-active');
  });
  dropRoot.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dialog.el.classList.remove('np-drop-active');
    app.hideDropNow?.();
    if (!busy) void addPhotoPaths(app.dropPaths(e));
  });

  // 열 때마다 기본 프린터로 시작(UI 스레드 비차단)
  updatePrinterLabel();
  window.native.printersList?.().then(info => {
    if (closed || !info) return;
    printers = Array.isArray(info.printers) ? info.printers : [];
    selectedPrinter = info.defaultPrinter || '';
    updatePrinterLabel();
  }).catch(() => {});

  renderAll();

  try {
    await dialog.result;
  } finally {
    closed = true;
    rememberedSelected = selectedIndex;
  }
}
