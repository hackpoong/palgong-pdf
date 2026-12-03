// 이미지 넣기: 사진·캡처를 쪽 위에 올린다. 도장과 같은 표식(type 'stamp', image: true)으로 다뤄
// 크기·회전 손잡이, 복사·복제·삭제, 저장(쪽에 합치기)을 그대로 쓴다.
import { h, openDialog, clamp, toastError, IMAGE_EXTS } from './ui.js';

const MAX_SIDE = 3000;      // 너무 큰 사진은 긴 변 3000px로 줄여 넣는다(문서 용량).
const DPI = 150;            // 처음 크기: 150dpi 기준, 20~120mm

export const INSERT_FILTERS = [{ name: '이미지', extensions: IMAGE_EXTS }];

function dataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// 파일·클립보드 그림 → 찍기용 객체. JPEG는 JPEG로, 나머지는 PNG로(투명 유지). 회전 정보(EXIF)는 그림에 반영한다.
export async function imageStamp(blob, name = '이미지') {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k)), hgt = Math.max(1, Math.round(bmp.height * k));
    const c = new OffscreenCanvas(w, hgt);
    c.getContext('2d').drawImage(bmp, 0, 0, w, hgt);
    const jpeg = blob.type === 'image/jpeg';
    const out = await c.convertToBlob(jpeg ? { type: 'image/jpeg', quality: 0.92 } : { type: 'image/png' });
    const wmm = clamp(w / DPI * 25.4, 20, 120);
    return { id: '@image', image: true, name, png: await dataURL(out), w, h: hgt, lastWmm: wmm };
  } finally { bmp.close(); }
}

// 자르기 대화상자: 사각형을 끌어 남길 부분을 고른다. 결과: { png, w, h } 또는 null
// data URL → Blob(앱 보안 정책상 fetch로 data URL을 읽을 수 없다)
function blobOf(url) {
  const comma = url.indexOf(','), type = url.slice(5, url.indexOf(';'));
  const bin = atob(url.slice(comma + 1)), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

export async function cropDialog(png) {
  const blob = blobOf(png);
  const bmp = await createImageBitmap(blob);
  const W = bmp.width, H = bmp.height;
  const k = Math.min(640 / W, 440 / H, 1 / 0.0001);
  const vw = Math.round(W * k), vh = Math.round(H * k);
  let r = { x: 0, y: 0, w: vw, h: vh };
  const img = h('img', { src: png, alt: '', draggable: false, style: { width: vw + 'px', height: vh + 'px' } });
  const sel = h('div', { class: 'crop-sel' }, ...['nw', 'ne', 'sw', 'se'].map(c => h('span', { class: 'crop-h ' + c, dataset: { c } })));
  const stage = h('div', { class: 'crop-stage', style: { width: vw + 'px', height: vh + 'px' } }, img, sel);
  const size = h('div', { class: 'crop-size' });
  const paint = () => {
    Object.assign(sel.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    size.textContent = `${Math.round(r.w / k)} × ${Math.round(r.h / k)}px`;
  };
  sel.addEventListener('pointerdown', e => {
    e.preventDefault();
    const c = e.target.dataset?.c, s = { ...r }, sx = e.clientX, sy = e.clientY;
    const move = ev => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy, min = 12;
      if (!c) { r.x = clamp(s.x + dx, 0, vw - s.w); r.y = clamp(s.y + dy, 0, vh - s.h); }
      else {
        let x0 = s.x, y0 = s.y, x1 = s.x + s.w, y1 = s.y + s.h;
        if (c.includes('w')) x0 = clamp(x0 + dx, 0, x1 - min); else x1 = clamp(x1 + dx, x0 + min, vw);
        if (c.includes('n')) y0 = clamp(y0 + dy, 0, y1 - min); else y1 = clamp(y1 + dy, y0 + min, vh);
        r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
      paint();
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  paint();
  const dialog = openDialog({ title: '이미지 자르기', cls: 'crop-dlg',
    content: h('div', { class: 'crop-body' }, stage, h('div', { class: 'crop-foot' }, size, h('small', null, '모서리를 끌어 남길 부분을 고르세요'))),
    buttons: [{ label: '자르기', kind: 'primary', value: true }, { label: '취소' }] });
  const ok = await dialog.result;
  try {
    if (!ok) return null;
    const sx = Math.round(r.x / k), sy = Math.round(r.y / k), sw = Math.max(1, Math.round(r.w / k)), sh = Math.max(1, Math.round(r.h / k));
    if (sx === 0 && sy === 0 && sw >= W - 1 && sh >= H - 1) return null;
    const c = new OffscreenCanvas(sw, sh);
    c.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
    const jpeg = blob.type === 'image/jpeg';
    const out = await c.convertToBlob(jpeg ? { type: 'image/jpeg', quality: 0.92 } : { type: 'image/png' });
    return { png: await dataURL(out), w: sw, h: sh, fx: sx / W, fy: sy / H, fw: sw / W, fh: sh / H };
  } catch (e) {
    toastError('이미지를 자르지 못했습니다');
    return null;
  } finally { bmp.close(); }
}
