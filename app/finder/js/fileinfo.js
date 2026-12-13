// 파일 정보 창 (6차 #f8): 우클릭 → 파일 정보 (Ctrl+I)
import * as api from './api.js';
import { createFileIcon, extFromName } from './util.js';
import { formatSize } from './results.js';

const KIND_NAMES = {
  hwp: '한글 문서',
  hwpx: '한글 문서',
  pdf: 'PDF 문서',
  docx: 'Word 문서',
  xlsx: 'Excel 통합 문서',
  xls: 'Excel 통합 문서',
  pptx: 'PowerPoint 프레젠테이션',
  txt: '텍스트 문서',
};

const STATUS_TEXT = {
  ok: '본문 색인됨',
  pending: '본문을 아직 읽지 않음',
  pending_large: '본문을 아직 읽지 않음 (큰 파일)',
  skipped: '크기가 커서 본문을 읽지 않음',
  pending_ocr: '스캔본 · 글자 인식 대기',
  no_text: '스캔본 · 글자 인식 대기',
  encrypted: '암호가 걸려 본문을 읽지 못함',
  drm: '문서보안 파일이라 본문을 읽지 못함',
  unreadable: '읽을 수 없는 형식',
  error: '읽기 실패',
  name_only: '파일 이름만 색인',
};
const BAD = new Set(['encrypted', 'drm', 'unreadable', 'error']);

function fmtFull(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} (${days[d.getDay()]}) ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function createFileInfoController({ onReveal, onAfterClose }) {
  const dim = document.getElementById('info-dim');
  const box = document.getElementById('info-modal');
  let openFlag = false;
  let seq = 0;

  function close() {
    if (!openFlag) return;
    openFlag = false;
    seq++;
    dim.hidden = true;
    box.hidden = true;
    box.replaceChildren();
    onAfterClose?.();
  }

  function row(body, label, value, extra) {
    if (value === null || value === undefined || value === '') return;
    const r = document.createElement('div');
    r.className = 'row';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = 'v';
    if (value instanceof Node) v.appendChild(value);
    else v.textContent = value;
    if (extra) v.appendChild(extra);
    r.append(k, v);
    body.appendChild(r);
  }

  function link(text, fn) {
    const a = document.createElement('span');
    a.className = 'lk';
    a.textContent = text;
    a.addEventListener('click', fn);
    return a;
  }

  function render(item, info) {
    box.replaceChildren();
    const isFolder = (info?.kind || item.kind) === 'folder';
    const name = info?.name || item.name;
    const ext = isFolder ? '' : info?.ext || item.ext || extFromName(name);

    const head = document.createElement('div');
    head.className = 'ih';
    head.appendChild(createFileIcon(isFolder ? 'folder' : 'file', ext, item.path));
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.textContent = name;
    head.appendChild(nm);
    box.appendChild(head);

    const body = document.createElement('div');
    body.className = 'ib';
    box.appendChild(body);

    if (!info) {
      const r = document.createElement('div');
      r.className = 'row';
      r.textContent = '정보를 불러오는 중…';
      body.appendChild(r);
    } else {
      let kind = isFolder ? '폴더' : KIND_NAMES[ext] || (ext ? `${ext.toUpperCase()} 파일` : '파일');
      if (info.pages) kind += ` · ${info.pages}`;
      row(body, '종류', kind);
      if (!isFolder && info.size != null) {
        row(body, '크기', `${formatSize(info.size)} (${info.size.toLocaleString('ko-KR')}바이트)`);
      }
      row(
        body,
        '위치',
        info.dir,
        link('폴더 열기', () => onReveal?.({ ...item, path: info.path })),
      );
      row(body, '만든 날짜', fmtFull(info.created));
      row(body, '고친 날짜', fmtFull(info.modified));
      row(body, '마지막으로 연 날', info.opened ? fmtFull(info.opened) : '팔공Finder에서 연 적 없음');
      row(body, '작성자', info.author);
      if (!isFolder) {
        const st = document.createElement('span');
        if (!info.status) {
          st.textContent = '아직 색인에 없음';
        } else {
          let t = STATUS_TEXT[info.status] || info.status;
          if (info.status === 'ok' && info.chars) t += ` · 글자 ${info.chars.toLocaleString('ko-KR')}자`;
          if (info.ocrPages) t += ` · 글자 인식 ${info.ocrPages}쪽${info.ocrPartial ? '(일부)' : ''}`;
          st.textContent = t;
          st.className = info.status === 'ok' ? 'ok' : BAD.has(info.status) ? 'bad' : '';
          if (info.error) {
            const er = document.createElement('div');
            er.className = 'bad';
            er.style.fontWeight = '400';
            er.style.fontSize = '12.5px';
            er.textContent = info.error;
            st.appendChild(er);
          }
        }
        row(body, '색인', st);
      }
      if (info.copies && info.copies.length > 0) {
        const c = document.createElement('div');
        c.className = 'cps';
        c.textContent = info.copies.map((x) => x.path).join('\n');
        c.style.whiteSpace = 'pre-line';
        row(body, `똑같은 파일 ${info.copies.length}개`, c);
      }
    }

    const foot = document.createElement('div');
    foot.className = 'if';
    const props = document.createElement('button');
    props.type = 'button';
    props.className = 'btn';
    props.textContent = 'Windows 속성';
    props.addEventListener('click', () => {
      const p = info?.path || item.path;
      close();
      api.showProperties(p).catch(() => {});
    });
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn pri';
    ok.textContent = '닫기';
    ok.addEventListener('click', close);
    for (const b of [props, ok]) b.addEventListener('mousedown', (e) => e.preventDefault());
    foot.append(props, ok);
    box.appendChild(foot);
  }

  async function open(item) {
    if (!item) return;
    openFlag = true;
    const mySeq = ++seq;
    dim.hidden = false;
    box.hidden = false;
    render(item, null);
    try {
      const info = await api.fileInfo(item.path);
      if (mySeq !== seq) return;
      render(item, info);
    } catch (err) {
      if (mySeq !== seq) return;
      render(item, { kind: item.kind, name: item.name, path: item.path, dir: item.dir, error: String(err) });
    }
  }

  dim?.addEventListener('mousedown', (e) => {
    e.preventDefault();
    close();
  });

  return {
    open,
    close,
    isOpen: () => openFlag,
    handleKeyDown(e) {
      if (!openFlag) return false;
      if (e.key === 'Escape' || (e.key === 'Enter' && !e.isComposing)) {
        e.preventDefault();
        close();
        return true;
      }
      // 창이 떠 있는 동안 다른 단축키는 막는다 (Ctrl+C 글자 복사는 허용)
      if (e.ctrlKey && (e.key === 'c' || e.key === 'C')) return true;
      e.preventDefault();
      return true;
    },
  };
}
