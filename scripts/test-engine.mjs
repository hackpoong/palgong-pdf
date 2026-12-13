// 엔진 코어 단독 검증: node scripts/test-engine.mjs
import { createEngine } from '../app/js/engine/core.js';
import { findText, maskCharacters } from '../app/js/engine/textfind.js';
import { defaultNotePopup, eraseStrokes, fromDisp } from '../app/js/engine/shared.js';
import { resolveOriginal } from '../app/js/textedit.js';
import fs from 'node:fs';
import unzipper from 'unzipper';
import { mupdf, makeTextPdf, makeScanPdf, makeImage, textOf } from './testlib.mjs';
import { checkGwanoe } from './gwanoe-check.mjs';

const FONT = new Uint8Array(fs.readFileSync(new URL('../app/fonts/Pretendard-Regular.ttf', import.meta.url)));

let pass = 0, fail = 0;
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const base = makeTextPdf([
  { lines: ['온PDF 테스트 문서 첫째 쪽', '담당자 홍길동 연락처 010-1234-5678 입니다.', '주민등록번호 900101-1234567 확인', '이메일 hong.gildong@example.co.kr 로 회신', '차량 12가3456 / 서울 34나 5678', '대표전화 02-123-4567, 1588-1234'] },
  { lines: ['둘째 쪽 본문', '공개 가능한 내용입니다.'], image: makeImage(1600, 1200, 'png') },
  { lines: ['셋째 쪽', '비밀 문구 SECRET-ALPHA 를 포함'], w: 842, h: 595 }
]);
console.log('base pdf bytes', base.length);

const eng = createEngine(mupdf);
const open = eng.addSource('A', { bytes: base, kind: 'pdf' });
ok(open.pageCount === 3, 'pageCount 3');
ok(Math.abs(open.sizes[0] - 595) < 1 && Math.abs(open.sizes[5] - 595) < 1, 'page sizes', Array.from(open.sizes).join(','));

const pi = eng.pageInfo({ src: 'A', idx: 0 });
ok(pi.chars.includes('010-1234-5678'), 'text extracted', pi.chars.slice(0, 60));
ok(pi.rects.length === pi.chars.length * 4, 'rect per char');

const spec = { phone: true, rrn: true, email: true, car: true, literal: { text: '홍길동' }, maskRuns: true };
const hits = eng.find({ src: 'A', idx: 0, spec });
console.log('  hits:', hits.map(h => h.type + ':' + h.text).join(' | '));
ok(hits.some(h => h.type === 'phone' && h.text === '010-1234-5678'), 'find phone');
ok(hits.some(h => h.type === 'phone' && h.text === '02-123-4567'), 'find landline');
ok(hits.some(h => h.type === 'phone' && h.text === '1588-1234'), 'find 대표번호');
ok(hits.some(h => h.type === 'rrn'), 'find rrn');
ok(hits.some(h => h.type === 'email'), 'find email');
ok(hits.filter(h => h.type === 'car').length === 2, 'find 2 car plates', String(hits.filter(h => h.type === 'car').length));
ok(hits.some(h => h.type === 'literal'), 'find literal');

{
  const pii = makeTextPdf([{ lines: [
    '계좌 129-87654-3210', '테스트저축은행 76543210987654', '카드 4111-1111-1111-1111 / 378282246310005',
    '카드 4111-1111-1111-1112', '대구 12-34-567890-12', '여권 M12345678 / S123A4567',
    '건강보험 7-9812345670', '미분류 7-0123456789', '금액 1,234,567,890원 / 1234567890원',
    '문서번호 12345678901 / 일자 2026-12-02', '계좌 안내 · 문서번호 123456789012',
    '계좌 문의 010-8642-9753', '계좌 확인 901010-1239876', '이메일 olive@example.test', '차량 12가9876', '모형-자료'
  ] }]);
  eng.addSource('pii', { bytes: pii, kind: 'pdf' });
  const found = eng.find({ src: 'pii', idx: 0, spec: { account: true, identity: true, phone: true, rrn: true, email: true,
    car: true, literal: { texts: ['모형-자료', '자료'] }, maskRuns: true } });
  const expected = ['129-87654-****', '7654321098****', '4111-11**-****-1111', '378282******005', '대구 12-34-5*****-**',
    'M123*****', 'S123*****', '7-9812******', '010-****-9753', '901010-1******', 'ol***@example.test', '12가****', '○○-○○'];
  ok(found.filter(h => h.type === 'account').length === 4 && found.filter(h => h.type === 'identity').length === 4,
    'account and identity patterns ignore amounts, dates, document numbers and invalid cards', found.map(h => h.text).join(' | '));
  const partial = found.map(h => maskCharacters(h.text, h.kind, 'partial', 'text').map(c => c.glyph).join(''));
  ok(found.length === expected.length && partial.every((value, i) => value === expected[i]),
    'partial replacement rules and no duplicate phone, resident numbers or literals', partial.join(' | '));
  const marks = found.map(h => ({ type: 'mask', shape: 'text', rects: h.mask.partial.textRects, replacement: h.mask.partial.replacement }));
  const output = eng.jobSave({ sources: [{ id: 'pii', bytes: pii, kind: 'pdf' }], main: 'pii', font: FONT, incremental: true,
    pages: [{ id: 'pii-page', src: 'pii', idx: 0, marks }] }).bytes;
  const extracted = textOf(output)[0];
  ok(found.every(h => !extracted.includes(h.text)) && extracted.includes('901010-1') && extracted.includes('@example.test') &&
    extracted.replace(/[^*○]/g, '').length === expected.join('').replace(/[^*○]/g, '').length,
    'saved PDF retains unmasked characters and extracts one glyph per removed character', extracted);
  ok(extracted.includes('4111-1111-1111-1112') && extracted.includes('12345678901') && extracted.includes('2026-12-02'),
    'saving keeps unmasked invalid card, ordinary document number and date');
  eng.dropSource('pii');
}

const r = eng.render({ src: 'A', idx: 0, rot: 0, box: [0, 0, 595, 842], scale: 1 });
ok(r.w === 595 && r.h === 842 && r.pixels.length === 595 * 842 * 4, 'render size', r.w + 'x' + r.h);
const r90 = eng.render({ src: 'A', idx: 0, rot: 90, box: [0, 0, 595, 842], scale: 0.5 });
ok(r90.w === 421 && Math.abs(r90.h - 298) <= 1, 'render rot90', r90.w + 'x' + r90.h);
const rc = eng.render({ src: 'A', idx: 0, rot: 0, box: [0, 0, 595, 842], scale: 2, clip: [100, 100, 300, 250] });
ok(rc.w === 200 && rc.h === 150 && rc.x === 100, 'render clip', rc.w + 'x' + rc.h);

// 저장: 마스킹 + 형광펜 + 회전 + 자르기 + 워터마크 + 번호 + 복제 + 순서 변경
const src = () => [Object.assign({ id: 'A' }, eng.sourceBytes('A'))];
const mk = (idx, extra = {}) => Object.assign({ id: 'p' + idx + Math.random(), src: 'A', idx, w: open.sizes[idx * 2], h: open.sizes[idx * 2 + 1], rot: 0, crop: null, marks: [] }, extra);
const masks = hits.filter(h => h.type !== 'literal').map(h => ({ type: 'mask',
  rects: h.mask[h.type === 'rrn' || h.type === 'email' ? 'partial' : 'all'].fillRects }));
const lit = hits.find(h => h.type === 'literal');
const p0 = mk(0, { marks: [...masks, { type: 'hl', rects: lit.rects, color: [1, 0.9, 0.2], text: '메모 내용' }] });
const p2 = mk(2, { rot: 90, crop: [100, 50, 742, 545] });
const p1 = mk(1);
const p1dup = mk(1, { rot: 180 });
const wm = [{ text: '대외비 CONFIDENTIAL', color: '#c42b1c', size: 40, opacity: 0.3, w: 300, h: 60, angle: 45, layout: 'tile', pages: 'all' }];
const pnum = { pos: 'bc', fmt: 'n/N', start: 1, from: 1, size: 10, margin: 24, color: '#333333' };
let lastP = 0;
const saved = eng.jobSave({ sources: src(), main: 'A', pages: [p2, p0, p1, p1dup], wm, pnum, font: FONT, hf: { size: 9, margin: 20, color: '#555555', items: [{ pos: 'tl', text: '머리글 시험' }, { pos: 'br', text: '' }] } }, p => { lastP = p; }).bytes;
ok(lastP === 1, 'progress reaches 1');
const txt = textOf(saved);
ok(txt.length === 4, 'saved 4 pages', String(txt.length));
const t1 = txt[1];
ok(!t1.includes('010-1234-5678'), 'phone removed');
ok(!t1.includes('234567') && t1.includes('900101-1'), 'rrn partial: date and gender digit kept', t1.split('\n')[2]);
ok(!t1.includes('hong.gildong') && t1.includes('ho') && t1.includes('@example.co.kr'), 'email partial: first two and domain kept', t1);
ok(!t1.includes('12가3456') && !t1.includes('34나'), 'car removed');
ok(!t1.includes('02-123-4567') && !t1.includes('1588-1234'), 'landline removed');
ok(t1.includes('홍길동'), 'unmasked text kept');
ok(!Buffer.from(saved).toString('latin1').includes('010-1234-5678'), 'raw bytes do not contain phone');
ok(txt[0].includes('1 / 4') && txt[0].includes('머리글 시험'), 'page number and header text', JSON.stringify(txt[0].slice(-30)));
{
  const flatWm = [{ text: '대외비 CONFIDENTIAL', color: '#c42b1c', size: 40, opacity: 0.3, w: 300, h: 60, angle: 0, layout: 'center', pages: 'all' }];
  const t2 = textOf(eng.jobSave({ sources: src(), main: 'A', pages: [mk(1), mk(2)], wm: flatWm, pnum: Object.assign({}, pnum, { fmt: 'kN' }), font: FONT }).bytes);
  ok(t2[0].includes('대외비 CONFIDENTIAL') && t2[1].includes('전체 2쪽 중 2쪽'), 'watermark and Korean page number are real text', JSON.stringify(t2[0]));
}
console.log('  saved bytes', saved.length);
{
  const d = new mupdf.PDFDocument(saved);
  const b0 = d.loadPage(0).getBounds();
  ok(Math.abs((b0[2] - b0[0]) - 495) < 1 && Math.abs((b0[3] - b0[1]) - 642) < 1, 'crop+rotate size', b0.join(','));
  const an = d.loadPage(1).getAnnotations();
  ok(an.length === 1 && an[0].getType() === 'Highlight' && an[0].getContents() === '메모 내용', 'highlight with memo', an.map(a => a.getType()).join(','));
  const b3 = d.loadPage(3).getBounds();
  ok(Math.abs(b3[2] - b3[0] - 595) < 1, 'dup page kept size');
  d.destroy();
}

// 다시 열어 기존 형광펜을 편집/삭제
{
  const e2 = createEngine(mupdf);
  const o2 = e2.addSource('B', { bytes: saved, kind: 'pdf' });
  const info = e2.pageInfo({ src: 'B', idx: 1 });
  ok(info.annots.length === 1 && info.annots[0].text === '메모 내용', 'existing highlight imported');
  const pages = [0, 1, 2, 3].map(i => ({ id: 'q' + i, src: 'B', idx: i, w: o2.sizes[i * 2], h: o2.sizes[i * 2 + 1], rot: 0, crop: null, marks: [] }));
  pages[1].bdel = { 0: true };
  pages[1].marks = [Object.assign({}, info.annots[0], { text: '바뀐 메모' })];
  const s2 = e2.jobSave({ sources: [Object.assign({ id: 'B' }, e2.sourceBytes('B'))], main: 'B', pages }).bytes;
  const d = new mupdf.PDFDocument(s2);
  const an2 = d.loadPage(1).getAnnotations();
  ok(an2.length === 1 && an2[0].getContents() === '바뀐 메모', 'edit existing memo (replace)');
  d.destroy();
  pages[1].marks = [];
  const s3 = e2.jobSave({ sources: [Object.assign({ id: 'B' }, e2.sourceBytes('B'))], main: 'B', pages }).bytes;
  const d3 = new mupdf.PDFDocument(s3);
  ok(d3.loadPage(1).getAnnotations().length === 0, 'delete existing highlight');
  d3.destroy();
}

// 암호 설정·해제
{
  const enc = eng.jobSave({ sources: src(), main: 'A', pages: [mk(0), mk(1), mk(2)], security: { mode: 'set', user: 'pw1234' } }).bytes;
  let threw = '';
  const e3 = createEngine(mupdf);
  try { e3.addSource('E', { bytes: enc, kind: 'pdf' }); } catch (e) { threw = e.code; }
  ok(threw === 'PASSWORD', 'encrypted needs password', threw);
  try { e3.addSource('E', { password: 'wrong' }); threw = ''; } catch (e) { threw = e.code; }
  ok(threw === 'PASSWORD_WRONG', 'wrong password rejected', threw);
  const o = e3.addSource('E', { password: 'pw1234' });
  ok(o.pageCount === 3 && o.encrypted, 'opens with password');
  const dec = e3.jobSave({ sources: [Object.assign({ id: 'E' }, e3.sourceBytes('E'))], main: 'E', pages: [0, 1, 2].map(i => ({ id: 'e' + i, src: 'E', idx: i, rot: 0, marks: [] })), security: { mode: 'remove' } }).bytes;
  const d = new mupdf.PDFDocument(dec);
  ok(!d.needsPassword() && d.countPages() === 3, 'password removed');
  d.destroy();
  const keep = e3.jobSave({ sources: [Object.assign({ id: 'E' }, e3.sourceBytes('E'))], main: 'E', pages: [0, 1].map(i => ({ id: 'e' + i, src: 'E', idx: i, rot: 0, marks: [] })) }).bytes;
  const dk = new mupdf.PDFDocument(keep);
  ok(dk.needsPassword(), 'encryption kept on normal save');
  dk.destroy();
}

// 이미지 삽입 + 병합
{
  const jpg = makeImage(1200, 800, 'jpg');
  const sources = [...src(), { id: 'I', kind: 'image', bytes: jpg, imgOpts: { size: [595, 842] } }];
  const out = eng.jobSave({ sources, main: 'A', pages: [mk(0), { id: 'i', src: 'I', idx: 0, rot: 0, marks: [] }, mk(1)] }).bytes;
  const d = new mupdf.PDFDocument(out);
  const b = d.loadPage(1).getBounds();
  ok(d.countPages() === 3 && Math.abs(b[2] - 842) < 1 && Math.abs(b[3] - 595) < 1, 'image page inserted (auto landscape)', b.join(','));
  d.destroy();
  const merged = eng.jobSave({ sources: [...src(), { id: 'I', kind: 'image', bytes: makeImage(800, 600, 'png'), imgOpts: { size: 'a4', margin: 20 } }], main: null, pages: [{ id: 'i', src: 'I', idx: 0 }, mk(2), mk(0)] }).bytes;
  const dm = new mupdf.PDFDocument(merged);
  ok(dm.countPages() === 3, 'merge without base');
  dm.destroy();
}

// 분할·이미지 변환·이미지 추출
{
  const parts = [];
  eng.jobSplit({ sources: src(), parts: [{ pages: [mk(0)] }, { pages: [mk(1), mk(2)] }] }, () => {}, (k, bytes) => parts.push([k, bytes]));
  ok(parts.length === 2 && textOf(parts[1][1]).length === 2 && textOf(parts[0][1])[0].includes('홍길동'), 'split into 2 files');
  const imgs = [];
  eng.jobRaster({ sources: src(), pages: [mk(0, { rot: 90 }), mk(2)], raster: { dpi: 72, format: 'png' } }, () => {}, (i, data, meta) => imgs.push(meta));
  ok(imgs.length === 2 && imgs[0].pw === 842 && imgs[0].ph === 595, 'raster rotated page', JSON.stringify(imgs[0]));
  const ex = [];
  eng.jobImages({ sources: src(), pages: [mk(0), mk(1), mk(1)] }, () => {}, (i, data, meta) => ex.push(meta));
  ok(ex.length === 1 && ex[0].page === 2, 'extract images deduped', JSON.stringify(ex));
  const one = eng.extractImage({ src: 'A', idx: 1, n: 0 });
  ok(one.w === 1600 && one.h === 1200, 'extract single image');
}

// 압축
{
  const big = makeTextPdf([{ lines: ['압축 테스트'], image: makeImage(2400, 1800, 'png') }, { lines: ['둘째'], image: makeImage(2000, 1500, 'jpg') }]);
  const e4 = createEngine(mupdf);
  const o = e4.addSource('C', { bytes: big, kind: 'pdf' });
  const pages = [0, 1].map(i => ({ id: 'c' + i, src: 'C', idx: i, rot: 0, marks: [] }));
  const s = () => [Object.assign({ id: 'C' }, e4.sourceBytes('C'))];
  const plain = e4.jobSave({ sources: s(), main: 'C', pages }).bytes;
  const basic = e4.jobSave({ sources: s(), main: 'C', pages, compress: 'basic' }).bytes;
  const strong = e4.jobSave({ sources: s(), main: 'C', pages, compress: 'strong' }).bytes;
  console.log('  sizes: original', big.length, 'plain', plain.length, 'basic', basic.length, 'strong', strong.length);
  ok(basic.length < big.length * 0.8 && strong.length < basic.length, 'compress levels shrink');
  ok(textOf(strong)[0].includes('압축 테스트'), 'text kept after compress');
  ok(o.pageCount === 2, 'compress doc pages');
}

// 표준 주석 왕복: 그리기·도형·메모·텍스트 상자·밑줄·취소선
{
  const marks = [
    { type: 'ink', strokes: [[60, 300, 120, 330, 180, 310], [200, 300]], color: [0.9, 0.1, 0.1], width: 3, opacity: 1 },
    { type: 'ink', strokes: [[60, 360, 240, 360]], color: [1, 0.92, 0.23], width: 12, opacity: 0.4 },
    { type: 'shape', shape: 'rect', a: [60, 400], b: [160, 460], color: [0, 0.4, 0.8], width: 2 },
    { type: 'shape', shape: 'oval', a: [180, 400], b: [280, 460], color: [0, 0.4, 0.8], width: 2 },
    { type: 'shape', shape: 'arrow', a: [60, 500], b: [200, 540], color: [0, 0, 0], width: 1.5 },
    { type: 'shape', shape: 'line', a: [220, 500], b: [300, 500], color: [0, 0, 0], width: 1.5 },
    { type: 'note', x: 400, y: 100, text: '스티커 노트', color: [1, 0.82, 0.3], open: true, pop: [430, 100] },
    { type: 'ul', rects: [[60, 70, 200, 90]], color: [0, 0, 1], text: '' },
    { type: 'st', rects: [[60, 96, 200, 116]], color: [1, 0, 0], text: '' },
    { type: 'hl', rects: [[60, 122, 200, 142]], color: [1, 0.78, 0.36], text: '글자 메모', open: false, pop: [300, 122] },
    { type: 'text', x: 300, y: 600, w: 200, dir: 0, size: 16, color: [0.1, 0.2, 0.8], sp: 1, text: '넣은 글자 Text\n둘째 줄', lines: ['넣은 글자 Text', '둘째 줄'] }
  ];
  const pg = mk(0, { marks });
  const rotated = mk(2, { rot: 90, marks: [{ type: 'text', x: 100, y: 500, w: 160, dir: 270, size: 14, color: [0, 0, 0], sp: 0, text: '회전 쪽 글자', lines: ['회전 쪽 글자'] }] });
  const out = eng.jobSave({ sources: src(), main: 'A', pages: [pg, rotated], font: FONT, meta: { title: '바꾼 제목', author: '작성자' } }).bytes;
  const d = new mupdf.PDFDocument(out);
  const types = d.loadPage(0).getAnnotations().map(a => a.getType());
  ok(types.join(',') === 'Ink,Ink,Square,Circle,Line,Line,Text,Underline,StrikeOut,Highlight,FreeText', 'annotation types written', types.join(','));
  ok(d.getMetaData('info:Title') === '바꾼 제목' && d.getMetaData('info:Author') === '작성자', 'metadata saved');
  const ft = d.loadPage(0).getAnnotations()[10];
  ok(ft.getContents() === '넣은 글자 Text\n둘째 줄' && !ft.getObject().get('AP').isNull(), 'FreeText keeps contents and custom appearance');
  // 글자가 실제로 그려지는지: 텍스트 상자 영역의 파란 픽셀
  const pix = d.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
  const px = pix.getPixels(), pw = pix.getWidth();
  let blue = 0;
  for (let y = 600 * 2; y < 650 * 2; y++) for (let x = 300 * 2; x < 500 * 2; x++) { const i = (y * pw + x) * 3; if (px[i] < 110 && px[i + 2] > 130) blue++; }
  ok(blue > 300, 'FreeText Korean glyphs rendered', String(blue));
  d.destroy();
  const plainLen = eng.jobSave({ sources: src(), main: 'A', pages: [mk(0), mk(2, { rot: 90 })] }).bytes.length;
  console.log('  annotated bytes', out.length, 'without annotations', plainLen);
  ok(out.length - plainLen < 120000, 'embedded font is subset', String(out.length - plainLen));

  // 다시 열면 편집 가능한 마크로 읽힌다
  const e5 = createEngine(mupdf);
  const o5 = e5.addSource('N', { bytes: out, kind: 'pdf' });
  const notes = e5.sourceMemos({ src: 'N', from: 0, to: o5.pageCount });
  ok(notes.length === 1 && notes[0].idx === 0 && notes[0].notes.map(n => n.base).join(',') === '6,9',
    '원본 메모 색인은 글이 있는 주석과 원래 주석 번호만 읽음');
  const inf = e5.pageInfo({ src: 'N', idx: 0 });
  const kinds = inf.annots.map(a => a && a.type + (a.shape ? ':' + a.shape : '')).join(',');
  ok(kinds === 'ink,ink,shape:rect,shape:oval,shape:arrow,shape:line,note,ul,st,hl,text', 'annotations re-imported as marks', kinds);
  const ink = inf.annots[0], hl = inf.annots[1], note = inf.annots[6], memo = inf.annots[9], tx = inf.annots[10];
  ok(ink.strokes[0].length === 6 && Math.abs(ink.width - 3) < 0.01 && ink.opacity === 1, 'ink strokes/width kept');
  ok(hl.hl === true && hl.opacity === 1 && Math.abs(hl.width - 12) < 0.01, 'legacy translucent ink imported as a highlighter');
  ok(note.text === '스티커 노트' && note.open === true && note.pop && Math.abs(note.pop[0] - 430) < 1 && Math.abs(note.x - 400) < 1, 'sticky note position/open/popup kept', JSON.stringify(note));
  ok(memo.text === '글자 메모' && memo.open === false && memo.pop && Math.abs(memo.pop[0] - 300) < 1, 'text memo popup kept');
  const restored = eng.jobSave({ sources: src(), main: 'A', pages: [mk(0, { marks: [
    { ...note, pop: defaultNotePopup(note) }, { ...memo, pop: defaultNotePopup(memo) }
  ] })] }).bytes;
  const rd = new mupdf.PDFDocument(restored), rp = rd.loadPage(0);
  const restoredNotes = rp.getAnnotations();
  ok(restoredNotes.length === 2 && restoredNotes.every((a, i) =>
    defaultNotePopup([note, memo][i]).every((coord, j) => Math.abs(a.getPopup()[j] - coord) < 0.6)),
  '메모와 글자 주석의 복원 좌표를 PDF 팝업에 저장');
  rp.destroy(); rd.destroy();
  ok(tx.text === '넣은 글자 Text\n둘째 줄' && Math.abs(tx.size - 16) < 0.01 && Math.abs(tx.sp - 1) < 0.01 && tx.dir === 0 && Math.abs(tx.x - 300) < 0.5 && Math.abs(tx.y - 600) < 0.5 && Math.abs(tx.w - 200) < 0.5, 'text box properties kept', JSON.stringify(tx));
  const inf1 = e5.pageInfo({ src: 'N', idx: 1 });
  const rt = inf1.annots[0];
  // 저장하며 90도 돌린 쪽은 새 파일에서 좌표계가 돌아가므로, 글상자는 바로 선 방향(0)과 돌린 좌표로 읽혀야 한다.
  ok(rt && rt.type === 'text' && rt.dir === 0 && Math.abs(rt.x - 95) < 0.5 && Math.abs(rt.y - 100) < 0.5 && Math.abs(rt.w - 160) < 0.5, 'rotated-page text box stays upright in place', JSON.stringify(rt));
  // 떼어 낸 주석은 보기용 렌더에 그려지지 않는다
  const rr = e5.render({ src: 'N', idx: 0, rot: 0, box: [0, 0, 595, 842], scale: 1 });
  let red = 0;
  for (let y = 295; y < 335; y++) for (let x = 55; x < 185; x++) { const i = (y * rr.w + x) * 4; if (rr.pixels[i] > 180 && rr.pixels[i + 1] < 90) red++; }
  ok(red === 0, 'stripped annotations are not baked into the view render', String(red));
  // 그리기 지우기 + 텍스트 고치기(원본 삭제 + 새 주석), 나머지는 그대로
  const pages5 = [0, 1].map(i => ({ id: 'n' + i, src: 'N', idx: i, w: o5.sizes[i * 2], h: o5.sizes[i * 2 + 1], rot: 0, crop: null, marks: [] }));
  pages5[0].bdel = { 0: true, 10: true };
  pages5[0].marks = [Object.assign({}, tx, { text: '고친 글자', lines: ['고친 글자'] })];
  const out2 = e5.jobSave({ sources: [Object.assign({ id: 'N' }, e5.sourceBytes('N'))], main: 'N', pages: pages5, font: FONT }).bytes;
  const d2 = new mupdf.PDFDocument(out2);
  const an = d2.loadPage(0).getAnnotations();
  ok(an.length === 10 && an[0].getType() === 'Ink' && an[9].getType() === 'FreeText' && an[9].getContents() === '고친 글자', 'erase ink + edit text box', an.map(a => a.getType()).join(','));
  ok(d2.loadPage(1).getAnnotations().length === 1, 'untouched page annotations kept');
  d2.destroy();
  // 제출용 정리: 주석 합치기 + 숨은 정보 제거
  const flat = e5.jobSave({ sources: [Object.assign({ id: 'N' }, e5.sourceBytes('N'))], main: 'N', pages: pages5.map(p => Object.assign({}, p, { bdel: null, marks: [] })), clean: { flatten: true, strip: true } }).bytes;
  const d3 = new mupdf.PDFDocument(flat);
  ok(d3.loadPage(0).getAnnotations().length === 0, 'flatten removes annotation objects', String(d3.loadPage(0).getAnnotations().length));
  ok(!d3.getMetaData('info:Title') && !d3.getMetaData('info:Author'), 'hidden info stripped', d3.getMetaData('info:Title'));
  const fp = d3.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, false);
  const fpx = fp.getPixels(), fw = fp.getWidth();
  let red3 = 0;
  for (let y = 295; y < 335; y++) for (let x = 55; x < 185; x++) { const i = (y * fw + x) * 3; if (fpx[i] > 180 && fpx[i + 1] < 90) red3++; }
  ok(red3 > 20, 'flattened ink is part of the page content', String(red3));
  d3.destroy();
}

// 권한 암호, 빈 페이지, 책갈피·링크, 이미지 목록
{
  const lim = eng.jobSave({ sources: src(), main: 'A', pages: [mk(0)], security: { mode: 'set', user: '', owner: 'own123', perms: { print: false, copy: false, edit: true } } }).bytes;
  const d = new mupdf.PDFDocument(lim);
  ok(!d.needsPassword() && !d.hasPermission('print') && !d.hasPermission('copy') && d.hasPermission('edit'), 'permission password: opens freely, print/copy restricted',
    [d.needsPassword(), d.hasPermission('print'), d.hasPermission('copy'), d.hasPermission('edit')].join(','));
  d.destroy();
  const e6 = createEngine(mupdf);
  const ob = e6.addSource('K', { kind: 'blank', imgOpts: { size: [420, 595] } });
  ok(ob.pageCount === 1 && Math.abs(ob.sizes[0] - 420) < 1, 'blank page source');
  const withBlank = eng.jobSave({ sources: [...src(), Object.assign({ id: 'K' }, e6.sourceBytes('K'))], main: 'A', pages: [mk(0), { id: 'k', src: 'K', idx: 0, rot: 0, marks: [] }, mk(1)] }).bytes;
  const db = new mupdf.PDFDocument(withBlank);
  const bb = db.loadPage(1).getBounds();
  ok(db.countPages() === 3 && Math.abs(bb[2] - 420) < 1, 'blank page inserted');
  db.destroy();
  // 책갈피·링크가 있는 문서
  const doc = new mupdf.PDFDocument(base);
  const it = doc.outlineIterator();
  it.insert({ title: '첫 장', uri: '#page=1', open: true });
  it.insert({ title: '셋째 장', uri: '#page=3', open: false });
  const pg0 = doc.loadPage(0);
  pg0.createLink([60, 60, 200, 90], '#page=3');
  pg0.createLink([60, 100, 200, 130], 'https://example.com/');
  const withNav = doc.saveToBuffer('').asUint8Array().slice();
  doc.destroy();
  const e7 = createEngine(mupdf);
  e7.addSource('L', { bytes: withNav, kind: 'pdf' });
  const ol = e7.outline({ src: 'L' });
  ok(ol.length === 2 && ol[0].title === '첫 장' && ol[1].page === 2, 'outline read', JSON.stringify(ol));
  const lk = e7.pageInfo({ src: 'L', idx: 0 }).links;
  ok(lk.length === 2 && lk.some(l => l.page === 2) && lk.some(l => l.uri === 'https://example.com/'), 'links read', JSON.stringify(lk));
  // 이미지 목록과 선택 저장
  const list = [];
  eng.jobImageList({ sources: src(), pages: [mk(0), mk(1), mk(1)] }, () => {}, (i, data, meta) => list.push(Object.assign({ len: data.length }, meta)));
  ok(list.length === 1 && list[0].w === 1600 && list[0].page === 2 && list[0].len > 100, 'image list with thumbnail', JSON.stringify(list));
  const sel = [], none = [];
  eng.jobImages({ sources: src(), pages: [mk(0), mk(1)], only: [list[0].key] }, () => {}, (i, data, meta) => sel.push(meta));
  eng.jobImages({ sources: src(), pages: [mk(0), mk(1)], only: ['A:99999'] }, () => {}, (i, data, meta) => none.push(meta));
  ok(sel.length === 1 && none.length === 0, 'save only selected images');
}

// 글자와 색이 있는 배경에서 혼합 및 마스킹 결과를 확인한다.
const styled = (() => {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Helvetica');
  const res = doc.newDictionary(), fonts = doc.newDictionary();
  fonts.put('F0', doc.addSimpleFont(font));
  res.put('Font', fonts);
  const ops = '0.6 0.75 0.9 rg 20 45 160 95 re f\n0 g BT /F0 14 Tf\n' +
    '1 0 0 1 30 110 Tm (GRAY SECRET) Tj\n1 0 0 1 30 70 Tm (WHITE SECRET) Tj\n' +
    '1 0 0 1 30 30 Tm (KEEP) Tj\nET';
  doc.insertPage(-1, doc.addPage([0, 0, 200, 160], 0, res, ops));
  const buf = doc.saveToBuffer('');
  const bytes = buf.asUint8Array().slice();
  buf.destroy();
  font.destroy();
  doc.destroy();
  return bytes;
})();
const styledSpec = (marks, extra = {}) => Object.assign({
  sources: [{ id: 'S', kind: 'pdf', bytes: styled }],
  main: 'S', pages: [{ id: 's0', src: 'S', idx: 0, marks }]
}, extra);

// 자유 곡선 형광펜의 모양 스트림과 실제 합성 결과
{
  const mark = { type: 'ink', hl: true, strokes: [[22, 44, 155, 44]], color: [1, 0.8, 0.2], width: 18, opacity: 1 };
  const bytes = eng.jobSave(styledSpec([mark])).bytes;
  const original = new mupdf.PDFDocument(styled), saved = new mupdf.PDFDocument(bytes);
  const page = saved.loadPage(0), before = original.loadPage(0);
  const ink = page.getAnnotations()[0], obj = ink.getObject(), ap = obj.get('AP', 'N');
  const stream = ap.readStream();
  ok(ink.getOpacity() === 1 && obj.get('BM').asName() === 'Multiply' &&
    ap.get('Resources', 'ExtGState', 'OnMultiply', 'BM').asName() === 'Multiply' &&
    stream.asString().startsWith('/OnMultiply gs\n'), 'saved Ink appearance starts with the Multiply state');
  stream.destroy();
  const pix0 = before.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const pix1 = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const p0 = pix0.getPixels(), p1 = pix1.getPixels();
  let dark = 0, tint = 0, lift = 0;
  for (let y = 36; y < 51; y++) {
    for (let x = 27; x < 148; x++) {
      const i = (y * pix0.getWidth() + x) * 3;
      if (Math.max(p0[i], p0[i + 1], p0[i + 2]) <= 30) {
        dark++;
        lift = Math.max(lift, p1[i] - p0[i], p1[i + 1] - p0[i + 1], p1[i + 2] - p0[i + 2]);
      } else if (p0[i + 2] > 200 && p1[i + 2] < 80) {
        tint++;
      }
    }
  }
  ok(dark > 30 && lift <= 10 && tint > 100, 'Multiply tints the background while keeping text dark', `dark ${dark}, lift ${lift}, tint ${tint}`);
  pix0.destroy();
  pix1.destroy();
  before.destroy();
  original.destroy();
  eng.addSource('HL', { bytes });
  const imported = eng.pageInfo({ src: 'HL', idx: 0 }).annots[0];
  ok(imported?.hl === true && imported.opacity === 1, 'Multiply Ink imports as an opaque highlighter');
  eng.dropSource('HL');
  obj.delete('BM');
  const apOnly = saved.saveToBuffer('');
  eng.addSource('HL', { bytes: apOnly.asUint8Array().slice() });
  ok(eng.pageInfo({ src: 'HL', idx: 0 }).annots[0]?.hl === true, 'Multiply in appearance resources alone is recognized');
  eng.dropSource('HL');
  apOnly.destroy();
  page.destroy();
  saved.destroy();
}

// 마스킹은 글자를 지우고 본문에 지정한 색만 그린다.
{
  const bytes = eng.jobSave(styledSpec([
    { type: 'mask', rects: [[25, 34, 142, 55]], color: [0.5, 0.5, 0.5] },
    { type: 'mask', rects: [[25, 74, 142, 95]], color: [1, 1, 1] }
  ])).bytes;
  const [text] = textOf(bytes);
  ok(!text.includes('SECRET') && !text.includes('GRAY') && !text.includes('WHITE') && text.includes('KEEP'), 'colored masks remove only covered text', JSON.stringify(text));
  const d = new mupdf.PDFDocument(bytes), page = d.loadPage(0);
  const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, false);
  const pixels = pix.getPixels();
  const at = (x, y) => {
    const i = (y * pix.getWidth() + x) * 3;
    return Array.from(pixels.subarray(i, i + 3));
  };
  ok(at(30, 45).every(c => Math.abs(c - 128) <= 1) && at(30, 85).every(c => c === 255) &&
    at(150, 85)[0] < 200 && page.getAnnotations().length === 0, 'gray and white masks are filled page content');
  pix.destroy();
  page.destroy();
  d.destroy();
}

// 채우기, 투명도, 선 굵기에 따른 점선 간격을 보존한다.
{
  const marks = [
    { shape: 'rect', fill: [1, 0.5, 0.25], opacity: 0.5 },
    { shape: 'oval', fill: [0.25, 0.5, 1], opacity: 0 },
    { shape: 'line', fill: null, opacity: 0.25 },
    { shape: 'arrow', fill: null, opacity: 0.75 }
  ].map((mk, i) => Object.assign({ type: 'shape', a: [10 + 40 * i, 10], b: [40 + 40 * i, 40], color: [0, 0, 0], width: 4.5, dash: true }, mk));
  const bytes = eng.jobSave(styledSpec(marks)).bytes;
  eng.addSource('SH', { bytes });
  const shapes = eng.pageInfo({ src: 'SH', idx: 0 }).annots;
  ok(shapes.length === marks.length && marks.every((mk, i) => {
    const a = shapes[i];
    return a?.shape === mk.shape && a.opacity === mk.opacity && a.dash === true &&
      JSON.stringify(a.fill) === JSON.stringify(mk.fill);
  }), 'shape fill, opacity and dashed style round-trip', JSON.stringify(shapes));
  eng.dropSource('SH');
  const d = new mupdf.PDFDocument(bytes), page = d.loadPage(0);
  ok(page.getAnnotations().every(a => a.getBorderDashPattern().join(',') === '9,6'), 'shape dash pattern scales with width');
  page.destroy();
  d.destroy();
}

// 증분 저장은 원본 바이트를 보존하고, 복구된 PDF는 전체 저장한다.
{
  const note = { type: 'note', x: 40, y: 40, text: '증분 메모' };
  const spec = styledSpec([note], { incremental: true, meta: { title: '증분 저장' } });
  const bytes = eng.jobSave(spec).bytes;
  ok(bytes.length > styled.length && Buffer.from(bytes.subarray(0, styled.length)).equals(styled), 'incremental save preserves every original byte');
  const d = new mupdf.PDFDocument(bytes), page = d.loadPage(0);
  ok(page.getAnnotations()[0]?.getContents() === note.text && d.getMetaData('info:Title') === spec.meta.title, 'incremental annotation and metadata reopen');
  page.destroy();
  d.destroy();
  const text = { type: 'text', x: 30, y: 115, w: 140, size: 14, color: [0, 0, 0], text: '증분 글상자' };
  const second = styledSpec([text], { incremental: true, font: FONT });
  second.sources[0].bytes = bytes;
  const next = eng.jobSave(second).bytes;
  const nextDoc = new mupdf.PDFDocument(next), nextPage = nextDoc.loadPage(0);
  const annots = nextPage.getAnnotations();
  ok(Buffer.from(next.subarray(0, bytes.length)).equals(bytes) && annots.length === 2 &&
    annots[0].getContents() === note.text && annots[1].getContents() === text.text &&
    annots[1].getObject().get('AP', 'N').isStream(), 'second incremental save preserves existing annotations and embeds FreeText');
  nextPage.destroy();
  nextDoc.destroy();

  const damaged = Buffer.from(styled);
  const start = damaged.lastIndexOf('startxref\n') + 'startxref\n'.length;
  damaged.fill(0x30, start, damaged.indexOf(0x0a, start));
  const repaired = new mupdf.PDFDocument(damaged);
  ok(!repaired.canBeSavedIncrementally(), 'repaired PDF reports incremental saving unavailable');
  repaired.destroy();
  spec.sources[0].bytes = damaged;
  const fallback = eng.jobSave(spec).bytes;
  const full = new mupdf.PDFDocument(fallback), fullPage = full.loadPage(0);
  ok(!Buffer.from(fallback.subarray(0, damaged.length)).equals(damaged) &&
    fullPage.getAnnotations()[0]?.getContents() === note.text, 'incremental request falls back to full save on repaired PDF');
  fullPage.destroy();
  full.destroy();
}

// 도장은 회전한 쪽에서도 화면 좌표와 그림 방향을 유지하며, 투명 부분에는 원래 본문이 보인다.
{
  const rgb = mupdf.ColorSpace.DeviceRGB;
  const pix = new mupdf.Pixmap(rgb, [0, 0, 16, 8], true);
  const pixels = pix.getPixels();
  pixels.fill(0);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) {
    const i = (y * 16 + x) * 4;
    if (x < 5 && y < 4) { pixels[i] = 255; pixels[i + 3] = 255; }
    if (x >= 11 && y >= 4) { pixels[i] = 128; pixels[i + 3] = 128; }
  }
  const png = 'data:image/png;base64,' + Buffer.from(pix.asPNG()).toString('base64');
  pix.destroy();

  const base = new mupdf.PDFDocument();
  for (const rot of [0, 0, 270, 90]) {
    base.insertPage(-1, base.addPage([0, 0, 180, 140], rot, base.newDictionary(), '0 0.6 1 rg 0 0 180 140 re f'));
  }
  const buffer = base.saveToBuffer('');
  const original = buffer.asUint8Array().slice();
  buffer.destroy();
  base.destroy();
  const opened = eng.addSource('ST', { bytes: original, kind: 'pdf' });
  const pages = [0, 90, 0, 180].map((rot, idx) => {
    const page = { id: 'st' + idx, src: 'ST', idx, w: opened.sizes[2 * idx], h: opened.sizes[2 * idx + 1], rot };
    return { ...page, marks: [{ type: 'stamp', stampId: 'pixel-stamp', rect: [...fromDisp(page, 30, 40), ...fromDisp(page, 110, 80)], png }] };
  });
  const saved = eng.jobSave({ sources: [{ id: 'ST', bytes: original, kind: 'pdf' }], main: 'ST', pages, incremental: true }).bytes;
  ok(!Buffer.from(saved.subarray(0, original.length)).equals(original), 'stamps force a full save');
  const reopened = new mupdf.PDFDocument(saved);
  const near = (actual, expected) => actual.every((n, i) => Math.abs(n - expected[i]) <= 2);
  for (const [i, label] of ['plain', 'edited rotation', 'source rotation', 'source and edited rotation'].entries()) {
    const page = reopened.loadPage(i), xobjs = page.getObject().getInheritable('Resources').get('XObject');
    let image = null;
    xobjs.forEach(ref => { if (ref.get('Subtype').asName() === 'Image') image = ref; });
    ok(image?.get('SMask').isStream() && page.getAnnotations().length === 0, 'stamp is a page image with an SMask, ' + label);
    const render = page.toPixmap(mupdf.Matrix.identity, rgb, false, false);
    const data = render.getPixels();
    const at = (x, y) => Array.from(data.subarray((y * render.getWidth() + x) * 3, (y * render.getWidth() + x) * 3 + 3));
    ok(near(at(42, 50), [255, 0, 0]) && near(at(98, 70), [128, 76, 127]) &&
      near(at(98, 50), [0, 153, 255]) && near(at(25, 50), [0, 153, 255]),
    'stamp position, orientation, and transparent pixels survive reopening, ' + label);
    render.destroy();
    page.destroy();
  }
  reopened.destroy();
  eng.dropSource('ST');
}

// 긴 직선은 두 조각으로 나뉘고, 닿지 않은 획은 같은 배열을 사용한다.
{
  const strokes = [[0, 0, 100, 0], [0, 20, 100, 20]];
  const erased = eraseStrokes(strokes, 50, 0, 10);
  const [left, right, untouched] = erased.strokes;
  ok(erased.changed && erased.strokes.length === 3 && left?.at(-2) < 40 &&
    right?.[0] > 60 && untouched === strokes[1], 'eraser splits the touched stroke and retains the untouched stroke');
  const missed = eraseStrokes(strokes, 50, 50, 10);
  ok(!missed.changed && missed.strokes === strokes, 'eraser leaves all strokes unchanged when it misses');
  const short = eraseStrokes([[0, 0, 2, 0], [0, 0, 6, 0]], 0, 0, 5);
  ok(short.changed && short.strokes.length === 0, 'eraser drops fully erased and one-point fragments');
}

// OCR 글자층은 전체 저장하며, 렌더를 바꾸지 않고 제 위치에서 다시 찾을 수 있다.
{
  const ocr = createEngine(mupdf);
  const scan = makeScanPdf(makeTextPdf([{ lines: ['홍길동 연락처 010-1234-5678'] }]));
  ocr.addSource('O', { bytes: scan, kind: 'pdf' });
  const info = ocr.pageInfo({ src: 'O', idx: 0 });
  ok(info.scan && !info.chars && !pi.scan, 'OCR identifies an image-only page and skips native text');
  const rect = [60, 67, 102, 82], phone = [160, 67, 260, 82];
  const p = {
    src: 'O', idx: 0, marks: [],
    ocr: { page: { w: 595, h: 842, rot: 0 }, lines: [[{ text: '홍길동', rect }, { text: '010-1234-5678', rect: phone }]] }
  };
  const spec = {
    sources: [{ id: 'O', kind: 'pdf', bytes: scan }], main: 'O', pages: [p], incremental: true,
    ocrFont: fs.readFileSync('C:/Windows/Fonts/malgun.ttf')
  };
  const bytes = ocr.jobSave(spec).bytes;
  ok(!Buffer.from(bytes.subarray(0, scan.length)).equals(Buffer.from(scan)), 'OCR layer forces a full save');
  ok(bytes.length - scan.length < 120000, 'OCR font is subset');
  ocr.addSource('saved', { bytes, kind: 'pdf' });
  const re = ocr.find({ src: 'saved', idx: 0, spec: { literal: { text: '홍길동' }, phone: true } });
  ok(re.length === 2 && re[0].rects[0].every((v, i) => Math.abs(v - rect[i]) < 2), 'OCR search reopens near the source rectangle', JSON.stringify(re));
  const render = src => ocr.render({ src, idx: 0, box: [0, 0, 595, 842], scale: 1, rot: 0 }).pixels;
  ok(Buffer.from(render('O')).equals(Buffer.from(render('saved'))), 'OCR text is invisible in the rendered page');
  const masked = ocr.jobSave({ ...spec, pages: [{ ...p, marks: [{ type: 'mask', rects: [phone.map((v, i) => v + (i < 2 ? -1 : 1))] }] }] }).bytes;
  const maskedText = textOf(masked)[0];
  ok(maskedText.includes('홍길동') && !/1234|5678/.test(maskedText), 'redaction removes OCR text and keeps the other word', maskedText);

  const rotated = ocr.jobSave({ ...spec, pages: [{ ...p, rot: 90, ocr: { ...p.ocr, page: { ...p.ocr.page, rot: 90 } } }] }).bytes;
  ocr.addSource('turned', { bytes: rotated, kind: 'pdf' });
  const turned = ocr.find({ src: 'turned', idx: 0, spec: { literal: { text: '홍길동' } } });
  ok(turned[0]?.rects[0].every((v, i) => Math.abs(v - rect[i]) < 2), 'OCR search geometry follows a rotated view', JSON.stringify(turned));
}

// 한글 본문 글줄 수정: 원래 줄의 글자만 지우고 선과 이미지는 그대로 둔다.
{
  const text = ['검토 결과 안내', '검토 담당자 확인 전입니다.', '이 문서를 보관해 주세요.'];
  const doc = new mupdf.PDFDocument(makeTextPdf([{ lines: text }]));
  const page = doc.loadPage(0), obj = page.getObject();
  const image = new mupdf.Image(makeImage(12, 8));
  const xo = doc.newDictionary(), contents = doc.newArray();
  xo.put('Im0', doc.addImage(image));
  obj.get('Resources').put('XObject', xo);
  contents.push(doc.addStream('q 12 0 0 8 192 727 cm /Im0 Do Q\n', doc.newDictionary()));
  contents.push(obj.get('Contents'));
  contents.push(doc.addStream('0 0 1 RG 1 w 45 730 m 275 730 l S\n', doc.newDictionary()));
  obj.put('Contents', contents);
  const buf = doc.saveToBuffer('compress=yes');
  const bytes = buf.asUint8Array().slice();
  buf.destroy();
  image.destroy();
  page.destroy();
  doc.destroy();

  const editor = createEngine(mupdf);
  editor.addSource('E', { bytes, kind: 'pdf' });
  const info = editor.pageInfo({ src: 'E', idx: 0 });
  const rect = Array.from(info.lines.slice(4, 8)), style = info.lineStyles[1];
  ok(style.baseline === 106 && style.size === 14 && rect[2] > 195, 'text edit reads the original line baseline, size and bounds', JSON.stringify({ rect, style }));
  const batang = { family: 'Batang', fullName: 'Batang', postscriptName: 'Batang', style: 'Regular' };
  const malgun = { family: 'Malgun Gothic', fullName: 'Malgun Gothic', postscriptName: 'MalgunGothic', style: 'Regular' };
  const fallback = resolveOriginal([batang, malgun], { name: 'ABCDEF+HCRBatang,BoldItalic' });
  ok(fallback.face === batang && fallback.bold && fallback.italic && fallback.label.includes('(대신: 바탕)'), 'missing HCR Batang resolves to Batang with style and a fallback label');
  const hcr = { family: 'HCR Batang', fullName: 'HCR Batang Bold', postscriptName: 'HCRBatang-Bold', style: 'Bold' };
  ok(resolveOriginal([batang, hcr], { name: 'ABCDEF+HCRBatang,Bold' }).face === hcr, 'subset prefix and Bold suffix match the installed HCR face');

  const mk = {
    type: 'textedit', rect, text: '승인 완료', font: { family: batang.family, postscriptName: batang.postscriptName },
    color: [0.06, 0.42, 0.74], size: style.size, baseline: style.baseline, bold: true, italic: true, sp: 0.5,
    bg: [1, 1, 1], ocr: false
  };
  const spec = {
    sources: [{ id: 'E', bytes, kind: 'pdf' }], main: 'E', incremental: true,
    pages: [{ src: 'E', idx: 0, marks: [mk] }],
    textEditFonts: { Batang: { bytes: fs.readFileSync('C:/Windows/Fonts/batang.ttc'), index: 0 } }
  };
  // Batang의 TTC 얼굴 번호는 아래에서 실제 PostScript 이름으로 확인한다.
  const batangBytes = spec.textEditFonts.Batang.bytes;
  for (let i = 0; i < batangBytes.readUInt32BE(8); i++) {
    const face = new mupdf.Font('font', batangBytes, i), name = face.getName();
    face.destroy();
    if (name === 'Batang') { spec.textEditFonts.Batang.index = i; break; }
  }
  const out = editor.jobSave(spec).bytes;
  ok(!Buffer.from(out.subarray(0, bytes.length)).equals(Buffer.from(bytes)), 'text edit forces a full save');
  ok(out.length - bytes.length < 1000000, 'text edit embeds a subset under 1 MB', String(out.length - bytes.length));
  editor.addSource('reopened', { bytes: out, kind: 'pdf' });
  const after = editor.pageInfo({ src: 'reopened', idx: 0 });
  ok(after.chars.includes(mk.text) && !after.chars.includes(text[1]), 'reopened PDF extracts the replacement and loses the original line', after.chars);
  ok(after.chars.includes(text[0]) && after.chars.includes(text[2]), 'text editing keeps both neighboring lines');
  const draw = src => editor.render({ src, idx: 0, box: [0, 0, 595, 842], scale: 2, rot: 0 });
  const beforePix = draw('E'), afterPix = draw('reopened');
  const row = (pix, x, y, n) => Buffer.from(pix.pixels.subarray((y * pix.w + x) * 4, (y * pix.w + x + n) * 4));
  ok(row(beforePix, 250, 224, 130).equals(row(afterPix, 250, 224, 130)), 'text redaction keeps the overlapping table line pixels');
  ok(after.images.length === 1 && row(beforePix, 384, 218, 24).equals(row(afterPix, 384, 218, 24)), 'text redaction keeps the overlapping image pixels');

  const scan = makeScanPdf(makeTextPdf([{ lines: ['원래 스캔 문장', '아래 스캔 문장'] }]));
  const ocr = { page: { w: 595, h: 842, rot: 0 }, lines: [
    [{ text: '원래 스캔 문장', rect: [58, 66, 156, 86] }],
    [{ text: '아래 스캔 문장', rect: [58, 92, 156, 112] }]
  ] };
  const ocrMk = { ...mk, rect: ocr.lines[0][0].rect, baseline: 81, ocr: true, bg: [1, 1, 0.8] };
  const editedScan = editor.jobSave({ ...spec, sources: [{ id: 'E', bytes: scan, kind: 'pdf' }],
    pages: [{ src: 'E', idx: 0, ocr, marks: [ocrMk] }], ocrFont: fs.readFileSync('C:/Windows/Fonts/malgun.ttf') }).bytes;
  editor.addSource('editedScan', { bytes: editedScan, kind: 'pdf' });
  const scanInfo = editor.pageInfo({ src: 'editedScan', idx: 0 });
  ok(scanInfo.chars.includes(mk.text) && scanInfo.chars.includes('아래 스캔 문장') && !scanInfo.chars.includes('원래 스캔 문장'), 'edited OCR line extracts once and the unedited OCR line remains searchable');
  ok(scanInfo.images.length === 1 && row(draw('editedScan'), 298, 136, 1).equals(Buffer.from([255, 255, 204, 255])), 'edited OCR line is covered with its background color');
  const savedOcr = scanInfo.lineStyles.findIndex(s => s?.ocr);
  ok(savedOcr >= 0 && scanInfo.lineStyles.some(s => s && !s.ocr), 'reopening distinguishes the stage 5 OCR layer from visible text');
  const editSavedOcr = { ...ocrMk, text: '다시 확인', rect: Array.from(scanInfo.lines.slice(savedOcr * 4, savedOcr * 4 + 4)),
    baseline: scanInfo.lineStyles[savedOcr].baseline };
  const outAgain = editor.jobSave({ ...spec, sources: [{ id: 'E', bytes: editedScan, kind: 'pdf' }],
    pages: [{ src: 'E', idx: 0, marks: [editSavedOcr] }] }).bytes;
  const [afterOcr] = textOf(outAgain);
  ok(afterOcr.includes(editSavedOcr.text) && !afterOcr.includes('아래 스캔 문장') && afterOcr.includes(mk.text), 'editing a saved OCR layer replaces its invisible text too', afterOcr);

  const box = { type: 'text', x: 65, y: 180, w: 150, dir: 0, size: 15, sp: 0.5, color: mk.color,
    font: mk.font, bold: true, italic: true, text: '새 글 상자\n둘째 줄', lines: ['새 글 상자', '둘째 줄'] };
  const boxBytes = editor.jobSave({ ...spec, pages: [{ src: 'E', idx: 0, marks: [box] }] }).bytes;
  editor.addSource('textBox', { bytes: boxBytes, kind: 'pdf' });
  const styled = editor.pageInfo({ src: 'textBox', idx: 0 }).annots.find(a => a?.type === 'text');
  ok(styled?.text === box.text && styled.font?.postscriptName === 'Batang' && styled.bold && styled.italic && styled.sp === box.sp,
    'styled multiline text box reopens as editable FreeText with its original properties', JSON.stringify(styled));
  ok(Buffer.from(boxBytes.subarray(0, bytes.length)).equals(Buffer.from(bytes)), 'styled FreeText supports incremental save');
}

// 12e: 도형 채우기/선 불투명도 분리·윤곽선 없음·둘 다 없음 금지
{
  const shapeEngine = createEngine(mupdf);
  shapeEngine.addSource('S', { bytes: base, kind: 'pdf' });
  const shapes = [
    { type: 'shape', shape: 'rect', a: [60, 120], b: [180, 200], color: [0.91, 0.07, 0.14], width: 4, fill: [0.06, 0.42, 0.74], strokeOpacity: 0.8, fillOpacity: 0.3, dash: true },
    { type: 'shape', shape: 'oval', a: [220, 120], b: [320, 200], color: null, width: 3, fill: [0.14, 0.88, 0], strokeOpacity: 0.9, fillOpacity: 0.5, dash: false },
    { type: 'shape', shape: 'rect', a: [60, 230], b: [160, 290], color: [0, 0, 0], width: 2, fill: [1, 0.9, 0], opacity: 0.4 },
    { type: 'shape', shape: 'rect', a: [200, 230], b: [300, 290], color: null, width: 2, fill: null }
  ];
  const savedShapes = shapeEngine.jobSave({
    sources: [{ id: 'S', ...shapeEngine.sourceBytes('S') }], main: 'S',
    pages: [{ id: 's0', src: 'S', idx: 0, rot: 0, crop: null, marks: shapes }]
  }).bytes;
  const pdf = new mupdf.PDFDocument(savedShapes);
  const annots = pdf.loadPage(0).getAnnotations();
  const gs0 = annots[0].getObject().get('AP', 'N', 'Resources', 'ExtGState', 'H');
  ok(Math.abs(annots[0].getOpacity() - 0.8) < 0.02 && Math.abs(gs0.get('CA').asNumber() - 0.8) < 0.02 && Math.abs(gs0.get('ca').asNumber() - 0.3) < 0.02,
    'PDF stores stroke opacity in /CA and separate fill/stroke ca/CA in AP ExtGState');
  const pix = pdf.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const px = pix.getPixels(), pw = pix.getWidth();
  const at = (x, y) => [px[(y * pw + x) * 3], px[(y * pw + x) * 3 + 1], px[(y * pw + x) * 3 + 2]];
  const fillPx = at(120, 160);
  ok(Math.abs(fillPx[0] - 183) <= 4 && Math.abs(fillPx[2] - 235) <= 4, 'shape interior renders with fillOpacity 0.3', fillPx.join(','));
  const strokePx = at(60, 160);
  ok(strokePx[0] > 210 && strokePx[1] < 80, 'shape border renders with strokeOpacity 0.8', strokePx.join(','));
  pix.destroy();
  pdf.destroy();

  const reopen = createEngine(mupdf);
  reopen.addSource('R', { bytes: savedShapes, kind: 'pdf' });
  const rAnnots = reopen.pageInfo({ src: 'R', idx: 0 }).annots;
  ok(Math.abs(rAnnots[0].strokeOpacity - 0.8) < 0.02 && Math.abs(rAnnots[0].fillOpacity - 0.3) < 0.02,
    'reopened shape preserves separate fillOpacity and strokeOpacity', JSON.stringify(rAnnots[0]));
  ok(rAnnots[1].color === null && rAnnots[1].fill && Math.abs(rAnnots[1].fillOpacity - 0.5) < 0.02 && Math.abs(rAnnots[1].strokeOpacity - 0.9) < 0.02,
    'reopened outline-none shape keeps color:null and separate opacities', JSON.stringify(rAnnots[1]));
  ok(Math.abs(rAnnots[2].fillOpacity - 0.4) < 0.02 && Math.abs(rAnnots[2].strokeOpacity - 0.4) < 0.02,
    'legacy single-opacity shape reads both fillOpacity and strokeOpacity as that value');
  ok(rAnnots[3].color !== null || rAnnots[3].fill !== null,
    'shape never saves/reopens with both fill and outline as none');
  reopen.dropSource('R');
  shapeEngine.dropSource('S');
}

// 12e: 회색 표 칸 안의 가짜 번호 ○○○ 글자 마스킹(원래 글자색·원래 바탕색, 추출/래스터/HWPX/스캔OCR)
{
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Malgun', fs.readFileSync('C:/Windows/Fonts/malgun.ttf'));
  const fref = doc.addFont(font);
  const res = doc.newDictionary(), fd = doc.newDictionary();
  fd.put('F1', fref);
  res.put('Font', fd);
  const hexOf = s => '<' + [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('') + '>';
  const ops = [
    '0.82 0.82 0.82 rg 40 710 260 32 re f',
    '0 0 0 RG 1 w 40 710 260 32 re S',
    'BT /F1 13 Tf 0.06 0.42 0.74 rg 1 0 0 1 56 721 Tm ' + hexOf('연락처 010-2468-1357') + ' Tj ET'
  ].join('\n');
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, ops));
  const buf = doc.saveToBuffer('compress=yes');
  const cellPdf = buf.asUint8Array().slice();
  buf.destroy();
  doc.destroy();
  font.destroy();

  const me = createEngine(mupdf);
  me.addSource('G', { bytes: cellPdf, kind: 'pdf' });
  const hits = me.find({ src: 'G', idx: 0, spec: { phone: true, maskRuns: true } });
  const mask = hits[0].mask.partial;
  const [colors] = me.maskColors({ src: 'G', idx: 0, items: [{ rects: hits[0].rects, mrects: hits[0].mrects, maskSample: mask.sample }] });
  ok(colors.bg.every(v => Math.abs(v - 0.82) < 0.03), 'sampled gray table cell background', JSON.stringify(colors.bg));
  ok(Math.abs(colors.textColor[0] - 0.06) < 0.03 && Math.abs(colors.textColor[2] - 0.74) < 0.03,
    'sampled original text color from first character', JSON.stringify(colors.textColor));

  const maskMk = {
    type: 'mask', shape: 'text', rects: mask.textRects, replacement: mask.replacement,
    bg: colors.bg, textColor: colors.textColor
  };
  const spec = { sources: [{ id: 'G', ...me.sourceBytes('G') }], main: 'G', font: FONT, pages: [{ id: 'g0', src: 'G', idx: 0, marks: [maskMk] }] };
  const saved = me.jobSave(spec).bytes;
  const extracted = textOf(saved)[0];
  ok(extracted.includes('010-') && extracted.includes('-1357') && extracted.replace(/[^*]/g, '').length === 4 && !extracted.includes('2468'),
    'gray cell mask extracts masked number without original digits', extracted);
  const rendered = me.render ? (() => {
    const chk = createEngine(mupdf);
    chk.addSource('S', { bytes: saved, kind: 'pdf' });
    const px = chk.render({ src: 'S', idx: 0, rot: 0, box: [0, 0, 595, 842], scale: 2 });
    chk.dropSource('S');
    return px;
  })() : null;
  const [mx0, my0, mx1, my1] = mask.textRects[0];
  const pxAt = (x, y) => { const i = (y * rendered.w + x) * 4; return [rendered.pixels[i], rendered.pixels[i + 1], rendered.pixels[i + 2]]; };
  const cellBgPx = pxAt(Math.round((mx0 + 0.3) * 2), Math.round((my0 + 0.3) * 2));
  ok(cellBgPx.every(v => Math.abs(v - 209) <= 6), 'saved PDF keeps gray background inside masked area', cellBgPx.join(','));
  let blueText = 0;
  for (let y = Math.floor(my0 * 2); y < Math.ceil(my1 * 2); y++) for (let x = Math.floor(mx0 * 2); x < Math.ceil(mx1 * 2); x++) {
    const [r, g, b] = pxAt(x, y);
    if (r < 90 && b > 140) blueText++;
  }
  ok(blueText > 20, 'saved PDF draws replacement text in original blue color', String(blueText));

  const rasterOut = [];
  me.jobRaster({ ...spec, raster: { dpi: 144, format: 'png' } }, () => {}, (i, data) => rasterOut.push(data));
  const rImg = new mupdf.Image(rasterOut[0]), rPix = rImg.toPixmap();
  const rData = rPix.getPixels(), rw = rPix.getWidth();
  const rAt = (x, y) => { const i = (y * rw + x) * 3; return [rData[i], rData[i + 1], rData[i + 2]]; };
  const rBg = rAt(Math.round((mx0 + 0.3) * 2), Math.round((my0 + 0.3) * 2));
  ok(rBg.every(v => Math.abs(v - 209) <= 6), 'raster export keeps gray background', rBg.join(','));
  rPix.destroy(); rImg.destroy();

  const hwpx = await me.jobHwpx(spec);
  const hwpxZip = await unzipper.Open.buffer(Buffer.from(hwpx.bytes));
  const secXml = (await hwpxZip.files.find(f => f.path === 'Contents/section0.xml').buffer()).toString('utf8');
  const hwpxPlain = secXml.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
  ok(hwpxPlain.includes('010-****-1357') && !hwpxPlain.includes('010-2468-1357'),
    'HWPX contains replacement text without original phone number', hwpxPlain);

  // 스캔·OCR 쪽 회색 칸 시험
  const scanCellPdf = makeScanPdf(cellPdf);
  const me2 = createEngine(mupdf);
  me2.addSource('SC', { bytes: scanCellPdf, kind: 'pdf' });
  const ocrInfo = me2.pageInfo({ src: 'SC', idx: 0 });
  const [rx0, ry0, rx1, ry1] = hits[0].rects[0];
  const ocrText = '010-2468-1357';
  const charW = (rx1 - rx0) / ocrText.length;
  const fakeOcr = {
    ...ocrInfo,
    chars: ocrText,
    rects: new Float32Array(ocrText.split('').flatMap((_, k) => [rx0 + k * charW, ry0, rx0 + (k + 1) * charW, ry1])),
    lineOf: new Int32Array(ocrText.length).fill(0),
    colors: new Uint32Array(0),
    lines: new Float32Array([rx0, ry0, rx1, ry1])
  };
  const scanHits = findText(fakeOcr, { phone: true, maskRuns: true });
  const [scanColors] = me2.maskColors({ src: 'SC', idx: 0, items: [{ rects: scanHits[0].rects, mrects: scanHits[0].mrects,
    maskSample: scanHits[0].mask.partial.sample }] });
  ok(scanColors.bg.every(v => Math.abs(v - 0.82) < 0.04), 'scan/OCR samples gray cell background', JSON.stringify(scanColors.bg));
  ok(scanColors.textColor[2] > scanColors.textColor[0] + 0.25, 'scan/OCR samples original blue stroke color', JSON.stringify(scanColors.textColor));
  me2.dropSource('SC');
  me.dropSource('G');
}

await checkGwanoe(ok);

{
  // 넓은 마스킹 위치 보정 검증 (synthetic PDF 변형 x 부분/전체 마스킹 + 폴백)
  const extractGlyphs = (bytes, spaces = true) => {
    const doc = new mupdf.PDFDocument(bytes);
    const page = doc.loadPage(0);
    const text = page.toStructuredText('preserve-whitespace,inhibit-spaces,ignore-actualtext');
    const glyphs = [];
    try {
      text.walk({
        onChar(ch, origin, face, _size, quad) {
          try { if (spaces || ch.trim()) glyphs.push({ ch, origin, font: face.getName(), quad }); }
          finally { face.destroy(); }
        }
      });
    } finally {
      text.destroy();
      page.destroy();
      doc.destroy();
    }
    return glyphs;
  };
  const quadDelta = (a, b) => Math.max(...a.quad.map((v, i) => Math.abs(v - b.quad[i])));

  const makeVariantPdf = (kind, mode) => {
    const seed = makeTextPdf([{ lines: [] }]);
    const doc = new mupdf.PDFDocument(seed);
    const page = doc.loadPage(0);
    const pageObj = page.getObject();
    const isSimple = kind === 'simple';
    const pdfFont = isSimple ? new mupdf.Font('Helvetica') : new mupdf.Font('Pretendard', FONT);
    try {
      const fRef = isSimple ? doc.addSimpleFont(pdfFont, 'Latin') : doc.addFont(pdfFont);
      if (kind === 'vertical') fRef.put('Encoding', doc.newName('Identity-V'));
      else if (kind === 'cmapStream') {
        const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n' +
          '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
          '/CMapName /Custom-H def /CMapType 1 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n' +
          '1 begincidrange <0000> <FFFF> 0 endcidrange\nendcmap CMapName currentdict /CMap defineresource pop end end\n';
        const cdict = doc.newDictionary();
        cdict.put('Type', doc.newName('CMap'));
        cdict.put('CMapName', doc.newName('Custom-H'));
        fRef.put('Encoding', doc.addStream(cmap, cdict));
      }
      const res = doc.newDictionary(), fonts = doc.newDictionary();
      fonts.put('F1', fRef);
      res.put('Font', fonts);

      const sample = isSimple ? 'Tel 010-1234-5678 hon@example.com' : '홍길동 010-1234-5678 hon@example.com';
      const hexOf = ch => (isSimple ? ch.charCodeAt(0) : pdfFont.encodeCharacter(ch.codePointAt(0)))
        .toString(16).padStart(isSimple ? 2 : 4, '0');
      const escLit = s => '(' + s.replace(/[()\\]/g, m => '\\' + m) + ')';
      const codes = [...sample].map(hexOf);
      const pieces = codes.map(c => '<' + c + '>');
      const adv = ch => 14 * (isSimple ? 0.55 : pdfFont.advanceGlyph(pdfFont.encodeCharacter(ch.codePointAt(0)), 0)) * 0.86;

      let textBody = '';
      if (mode === 'Tj') textBody = '<' + codes.join('') + '> Tj';
      else if (mode === 'TJ') textBody = '[' + pieces.slice(0, 7).join(' ') + ' -32 ' + pieces.slice(7, 14).join(' ') + ' 25 ' + pieces.slice(14).join(' ') + '] TJ';
      else if (mode === 'Td') {
        textBody = [...sample].map((ch, i) => {
          const dx = i ? adv(sample[i - 1]) + 0.12 : 0;
          return dx.toFixed(4) + ' 0 Td ' + pieces[i] + ' Tj';
        }).join('\n');
      } else if (mode === 'Mixed') {
        const half = Math.floor(pieces.length / 2);
        let xShift = 0;
        for (let i = 0; i < half; i++) xShift += adv(sample[i]) + 0.12;
        textBody = '[' + pieces.slice(0, 4).join(' ') + ' -20 ' + pieces.slice(4, half).join(' ') + '] TJ\n' +
          xShift.toFixed(4) + ' 0 Td <' + codes.slice(half).join('') + '> Tj';
      } else if (mode === 'Quote') textBody = "18 TL\n<" + codes.join('') + "> '";
      else if (mode === 'DQuote') textBody = '18 TL\n0.2 0.1 <' + codes.join('') + '> "';
      else if (mode === 'TwTcTz') textBody = '0.6 Tw 0.18 Tc 82 Tz\n<' + codes.join('') + '> Tj';
      else if (mode === 'TjLiteral') textBody = escLit(sample) + ' Tj';
      else if (mode === 'TJLiteral') textBody = '[ ' + escLit(sample.slice(0, 12)) + ' -28 ' + escLit(sample.slice(12)) + ' ] TJ';
      else if (mode === 'QuoteLiteral') textBody = '18 TL\n' + escLit(sample) + " '";
      else if (mode === 'DQuoteLiteral') textBody = '18 TL\n0.2 0.1 ' + escLit(sample) + ' "';
      else textBody = '<' + codes.join('') + '> Tj';

      const btPos = kind === 'vertical' ? '100 720' : '50 180';
      const streamOps = 'BT /F1 14 Tf 86 Tz 0.12 Tc 1 0 0 1 ' + btPos + ' Tm\n' + textBody + '\nET\n';

      if (mode === 'Form') {
        const fdict = doc.newDictionary();
        fdict.put('Subtype', doc.newName('Form'));
        fdict.put('BBox', [0, 0, 595, 842]);
        fdict.put('Resources', res);
        const xobj = doc.newDictionary();
        xobj.put('FX', doc.addStream(streamOps, fdict));
        const outer = doc.newDictionary();
        outer.put('XObject', xobj);
        pageObj.put('Resources', outer);
        pageObj.put('Contents', doc.addStream('q /FX Do Q', doc.newDictionary()));
      } else if (mode === 'MultiStream') {
        pageObj.put('Resources', res);
        const arr = doc.newArray();
        const hdrHex = [...'제목'].map(hexOf).join('');
        arr.push(doc.addStream('BT /F1 14 Tf 1 0 0 1 50 220 Tm <' + hdrHex + '> Tj ET\n', doc.newDictionary()));
        arr.push(doc.addStream(streamOps, doc.newDictionary()));
        pageObj.put('Contents', arr);
      } else if (mode === 'InlineImage') {
        pageObj.put('Resources', res);
        const bi = 'q 10 0 0 10 20 20 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80 EI Q\n';
        pageObj.put('Contents', doc.addStream(bi + streamOps, doc.newDictionary()));
      } else {
        pageObj.put('Resources', res);
        pageObj.put('Contents', doc.addStream(streamOps, doc.newDictionary()));
      }
      const buf = doc.saveToBuffer('compress=yes');
      try { return buf.asUint8Array().slice(); } finally { buf.destroy(); }
    } finally {
      pdfFont.destroy();
      page.destroy();
      doc.destroy();
    }
  };

  const verifyLinePositions = (origGlyphs, savedGlyphs, expected, label) => {
    const remaining = [...savedGlyphs];
    let okMatch = true;
    for (let i = 0; i < expected.length; i++) {
      const ch = expected[i];
      if (ch === '\0') continue;
      const from = origGlyphs[i];
      const sub = ch === '*' || ch === '○';
      const idx = remaining.findIndex(to => to.ch === ch && (sub
        ? Math.hypot(from.origin[0] - to.origin[0], from.origin[1] - to.origin[1]) <= 0.5
        : to.font === from.font && quadDelta(from, to) <= 0.5));
      if (idx < 0) { okMatch = false; break; }
      remaining.splice(idx, 1);
    }
    ok(okMatch && remaining.length === 0, label, remaining.length ? 'extra=' + remaining.map(g => g.ch).join('') : '');
  };

  const compensableCases = [
    ['cid', 'Tj'],
    ['cid', 'TJ'],
    ['cid', 'Td'],
    ['cid', 'Mixed'],
    ['cid', 'Quote'],
    ['cid', 'DQuote'],
    ['cid', 'TwTcTz'],
    ['cid', 'Form'],
    ['cid', 'MultiStream'],
    ['simple', 'TjLiteral'],
    ['simple', 'TJLiteral'],
    ['simple', 'QuoteLiteral'],
    ['simple', 'DQuoteLiteral']
  ];

  const vEng = createEngine(mupdf);
  for (const [idxCase, [kind, mode]] of compensableCases.entries()) {
    const srcId = 'MC' + idxCase;
    const bytes = makeVariantPdf(kind, mode);
    vEng.addSource(srcId, { bytes, kind: 'pdf' });
    const pi = vEng.pageInfo({ src: srcId, idx: 0 });
    const fSpec = { phone: true, email: true, literal: kind === 'cid' ? { text: '홍길동' } : undefined, maskRuns: true };
    const hits = findText(pi, fSpec);
    const origAll = extractGlyphs(bytes, false);
    const expectedLine = (kind === 'simple' ? 'Tel010-1234-5678hon@example.com' : '홍길동010-1234-5678hon@example.com');
    const origLine = mode === 'MultiStream' ? origAll.filter(g => g.ch !== '제' && g.ch !== '목') : origAll;
    ok(origLine.map(g => g.ch).join('') === expectedLine, `synth baseline ${kind}/${mode}`);

    for (const [range, shape, expectStr] of [
      ['partial', 'fill', (kind === 'simple' ? 'Tel010-\x00\x00\x00\x00-5678ho\x00@example.com' : '홍\x00\x00010-\x00\x00\x00\x00-5678ho\x00@example.com')],
      ['partial', 'text', (kind === 'simple' ? 'Tel010-****-5678ho*@example.com' : '홍○○010-****-5678ho*@example.com')],
      ['all', 'text', (kind === 'simple' ? 'Tel***-****-****hon@example.com' : '○○○***-****-****hon@example.com')]
    ]) {
      // all + email would mask email too; keep email partial only for all-separator check by passing only phone+literal for 'all'
      const hitsUse = range === 'all' ? hits.filter(h => h.type !== 'email') : hits;
      const marks = hitsUse.map(h => {
        const g = h.mask[range];
        return {
          type: 'mask', shape, rects: shape === 'text' ? g.textRects : g.fillRects,
          replacement: shape === 'text' ? g.replacement : undefined, fullRects: h.mask.all.fillRects,
          color: [0, 0, 0], bg: [1, 1, 1], textColor: [0, 0, 0]
        };
      });
      const { bytes: out } = vEng.jobSave({
        sources: [{ id: srcId, kind: 'pdf', bytes }],
        main: srcId,
        font: FONT,
        pages: [{ id: 'p0', src: srcId, idx: 0, marks }]
      });
      const outGlyphs = extractGlyphs(out, false);
      const outLine = mode === 'MultiStream' ? outGlyphs.filter(g => g.ch !== '제' && g.ch !== '목') : outGlyphs;
      verifyLinePositions(origLine, outLine, expectStr, `compensate ${kind}/${mode} ${range}-${shape}`);
    }
    vEng.dropSource(srcId);
  }

  // 비보정 폴백 검증 (Identity-V, non-Identity-H CMap 스트림, 인라인 이미지 BI): 남길 글자 포함 0자 남김
  for (const [idxFb, [kind, mode]] of [
    ['vertical', 'Tj'],
    ['cmapStream', 'Tj'],
    ['cid', 'InlineImage']
  ].entries()) {
    const srcId = 'FB' + idxFb;
    const bytes = makeVariantPdf(kind, mode);
    vEng.addSource(srcId, { bytes, kind: 'pdf' });
    const pi = vEng.pageInfo({ src: srcId, idx: 0 });
    let hits = findText(pi, { phone: true, email: true, maskRuns: true });
    if (kind === 'vertical' && !hits.length) {
      const charRects = [];
      for (let i = 0; i < pi.chars.length; i++) {
        if (/\S/.test(pi.chars[i])) charRects.push(Array.from(pi.rects.subarray(i * 4, i * 4 + 4)));
      }
      // skip '홍','길','동' (first 3 non-space glyphs), take remaining target glyphs individually
      const targets = charRects.slice(3);
      hits = [{
        mask: {
          partial: { textRects: targets.slice(4, 8), fillRects: targets.slice(4, 8), replacement: [{ text: '****', x: targets[4][0], y: targets[4][3], dx: 1, dy: 0, size: 12, width: 20 }] },
          all: { fillRects: targets }
        }
      }];
    }
    ok(hits.length > 0, `fallback baseline ${kind}/${mode} has hits`);
    for (const shape of ['fill', 'text']) {
      const marks = hits.map(h => ({
        type: 'mask', shape,
        rects: shape === 'text' ? h.mask.partial.textRects : h.mask.partial.fillRects,
        replacement: shape === 'text' ? h.mask.partial.replacement : undefined,
        fullRects: h.mask.all.fillRects,
        color: [0, 0, 0], bg: [1, 1, 1], textColor: [0, 0, 0]
      }));
      const { bytes: out } = vEng.jobSave({
        sources: [{ id: srcId, kind: 'pdf', bytes }],
        main: srcId,
        font: FONT,
        pages: [{ id: 'p0', src: srcId, idx: 0, marks }]
      });
      const remainingText = textOf(out)[0].replace(/\s+/g, '');
      ok(remainingText === '홍길동', `fallback ${kind}/${mode} ${shape} removes 100% of match`, remainingText);
    }
    vEng.dropSource(srcId);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
