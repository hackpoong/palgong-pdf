// 관내출장 서류: 인사랑 「출장내역서」 PDF → 출장 건 목록.
// 엔진 pageInfo(글자+위치)의 줄을 표 머리(1쪽)의 열 위치에 맞춰 나누고,
// 성명 칸의 「이름」·「(사번)」 줄을 한 건의 중심으로 삼아 위아래 줄을 묶는다.

const HEADERS = ['성명', '직급', '구분', '공무용차량', '출장목적', '출장시작일시', '출장종료일시', '총출장시간', '여비등급', '출장지', '결재상태'];
const KEYS = ['name', 'title', 'kind', 'car', 'purpose', 'start', 'end', 'dur', 'grade', 'place', 'status'];
const ID_RE = /^\(\s*([A-Za-z0-9]+)\s*\)$/;
const DT_RE = /(\d{4})-(\d{1,2})-(\d{1,2})\s*(\d{1,2}):(\d{2})/;
const TOTAL_RE = /총\s*(\d+)\s*건/;
const ROW_REACH = 24; // 한 건의 중심에서 위아래로 묶을 거리(pt)

// pageInfo → 줄 목록 [{ text, x0, y0, x1, y1, cx, cy }]
export function pageLines(pi) {
  const out = [];
  const n = pi.lines.length / 4;
  const texts = Array.from({ length: n }, () => '');
  for (let i = 0; i < pi.chars.length; i++) {
    const li = pi.lineOf[i];
    if (li >= 0 && pi.chars[i] !== '\n') texts[li] += pi.chars[i];
  }
  for (let li = 0; li < n; li++) {
    const [x0, y0, x1, y1] = pi.lines.subarray(li * 4, li * 4 + 4);
    if (!texts[li].trim()) continue;
    out.push({ text: texts[li], x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 });
  }
  return out;
}

const squash = s => s.replace(/\s+/g, '');

export function isTripReport(page) {
  if (!page) return false;
  const lines = pageLines(page);
  const header = findHeader(lines);
  return !!header && lines.some(line => line.cy < header.bottom && squash(line.text) === '출장내역서');
}

// 표 머리: 열 이름 11개가 같은 높이에 있는 줄들
function findHeader(lines) {
  const heads = lines.filter(l => HEADERS.includes(squash(l.text)));
  if (heads.length < 8) return null;
  const y = heads.find(l => squash(l.text) === '성명')?.cy;
  if (y == null) return null;
  const row = heads.filter(l => Math.abs(l.cy - y) < 6);
  const centers = HEADERS.map(name => row.find(l => squash(l.text) === name)?.cx);
  if (centers.filter(v => v != null).length < 9) return null;
  // 빠진 열은 이웃 사이 가운데로 메운다
  for (let i = 0; i < centers.length; i++) {
    if (centers[i] != null) continue;
    const a = centers.slice(0, i).reverse().find(v => v != null), b = centers.slice(i + 1).find(v => v != null);
    centers[i] = a != null && b != null ? (a + b) / 2 : (a ?? b);
  }
  return { centers, bottom: Math.max(...row.map(l => l.y1)) };
}

const colOf = (centers, x) => {
  let best = 0;
  for (let i = 1; i < centers.length; i++) if (Math.abs(centers[i] - x) < Math.abs(centers[best] - x)) best = i;
  return best;
};

export function parseMinutes(text, start, end) {
  const s = squash(text || '');
  let m = 0, found = false;
  const d = s.match(/(\d+)일/), h = s.match(/(\d+)시간/), mi = s.match(/(\d+)분/);
  if (d) { m += +d[1] * 1440; found = true; }
  if (h) { m += +h[1] * 60; found = true; }
  if (mi) { m += +mi[1]; found = true; }
  if (!found && start && end) m = Math.max(0, Math.round((end - start) / 60000));
  return m;
}

function parseDate(text) {
  const m = (text || '').match(DT_RE);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

function makeTrip(cells, page) {
  const nameCell = cells.name || [];
  const idLine = nameCell.find(l => ID_RE.test(l.text.trim()));
  const name = squash(nameCell.filter(l => l !== idLine).map(l => l.text).join(''));
  const join = key => (cells[key] || []).map(l => l.text).join('').replace(/\s+/g, ' ').trim();
  const start = parseDate(join('start'));
  if (!name || !start) return null;
  const end = parseDate(join('end')) || start;
  const dur = join('dur');
  return {
    name,
    empId: idLine ? idLine.text.trim().match(ID_RE)[1] : '',
    title: squash(join('title')),
    kind: squash(join('kind')),
    car: squash(join('car')) === '사용',
    purpose: join('purpose'),
    start, end,
    minutes: parseMinutes(dur, start, end),
    durText: squash(dur),
    place: join('place'),
    status: squash(join('status')),
    page
  };
}

function footerOrg(lines, bottom, left, right) {
  const center = (left + right) / 2;
  const marker = lines.find(l => l.y0 >= bottom && Math.abs(l.cx - center) < (right - left) * 0.12
    && /^\d+\s*\/\s*\d+$/.test(l.text.trim()));
  const footer = lines.filter(l => l.y0 >= bottom && l.x0 < left + (right - left) * 0.15);
  const text = (marker ? footer.filter(l => Math.abs(l.cy - marker.cy) < 5)
    : footer.filter(l => /^\S+[시도]\s+\S/.test(l.text.trim())).slice(-1))
    .sort((a, b) => a.x0 - b.x0).map(l => l.text.trim()).join(' ');
  return text.replace(/^\S+[시도](?:\s+|$)/, '');
}

// pages: 한 파일의 pageInfo 배열. 행 좌표는 PDF의 왼쪽 위를 기준으로 한 pt 값이다.
export function parseTrips(pages, fileIndex = 0) {
  const all = pages.map(pageLines);
  let header = null;
  for (const lines of all) { header = findHeader(lines); if (header) break; }
  let declared = null;
  for (const lines of all) {
    for (const l of lines) { const m = l.text.match(TOTAL_RE); if (m) { declared = +m[1]; break; } }
    if (declared != null) break;
  }
  if (!header) return { trips: fallbackParse(pages, fileIndex), declared, method: 'regex', organization: '' };
  const trips = [];
  let organization = '';
  all.forEach((lines, page) => {
    const pageHeader = findHeader(lines);
    const { centers } = pageHeader || header;
    const left = centers[0] - (centers[1] - centers[0]) / 2;
    const last = centers.length - 1;
    const right = centers[last] + (centers[last] - centers[last - 1]) / 2;
    const top = pageHeader ? pageHeader.bottom + 2 : -Infinity;
    const body = lines.filter(l => l.cy > top);
    // 한 건의 중심: 성명 칸의 (사번) 줄과 바로 위 이름 줄
    const anchors = [];
    for (const l of body) {
      if (colOf(centers, l.cx) !== 0 || !ID_RE.test(l.text.trim())) continue;
      const nameLine = body.filter(n => n !== l && colOf(centers, n.cx) === 0 && !ID_RE.test(n.text.trim()) && n.cy < l.cy && l.cy - n.cy < 30)
        .sort((a, b) => b.cy - a.cy)[0];
      anchors.push({ cy: nameLine ? (nameLine.cy + l.cy) / 2 : l.cy - 6 });
    }
    // 사번이 없는 자료(다른 양식) 대비: 이름 줄만으로도 중심을 잡는다
    if (!anchors.length) {
      for (const l of body) if (colOf(centers, l.cx) === 0 && /^[가-힣]{2,5}$/.test(squash(l.text))) anchors.push({ cy: l.cy });
    }
    anchors.sort((a, b) => a.cy - b.cy);
    if (!anchors.length) return;
    const cellsOf = anchors.map(() => ({}));
    for (const l of body) {
      if (l.cy < anchors[0].cy - ROW_REACH || l.cy > anchors[anchors.length - 1].cy + ROW_REACH) continue;
      let k = 0;
      for (let i = 1; i < anchors.length; i++) if (Math.abs(anchors[i].cy - l.cy) < Math.abs(anchors[k].cy - l.cy)) k = i;
      if (Math.abs(anchors[k].cy - l.cy) > ROW_REACH) continue;
      const key = KEYS[colOf(centers, l.cx)];
      (cellsOf[k][key] ||= []).push(l);
    }
    const parsed = [];
    for (const cells of cellsOf) {
      for (const key in cells) cells[key].sort((a, b) => a.cy - b.cy || a.cx - b.cx);
      const t = makeTrip(cells, page);
      if (!t) continue;
      const lines = Object.values(cells).flat();
      parsed.push({ trip: t, y0: Math.min(...lines.map(l => l.y0)), y1: Math.max(...lines.map(l => l.y1)) });
    }
    const gaps = parsed.slice(1).map((row, i) => row.y0 - parsed[i].y1).filter(gap => gap > 0).sort((a, b) => a - b);
    const padding = gaps.length ? gaps[Math.floor(gaps.length / 2)] / 2 : 3;
    for (const [i, { trip, y0, y1 }] of parsed.entries()) {
      const before = parsed[i - 1], after = parsed[i + 1];
      const rect = { x0: left, x1: right,
        y0: Math.max(0, y0 - padding, before ? (before.y1 + y0) / 2 : 0),
        y1: Math.min(y1 + padding, after ? (y1 + after.y0) / 2 : Infinity) };
      trips.push({ ...trip, fileIndex, pageIndex: page, rect });
    }
    organization ||= footerOrg(lines, parsed.at(-1)?.y1 ?? top, left, right);
  });
  return { trips: trips.length ? trips : fallbackParse(pages, fileIndex), declared, method: trips.length ? 'table' : 'regex', organization };
}

// 예비: 쪽 글자 전체에서 정규식으로 찾는다(이전 관내여비명세서 프로그램의 FALLBACK_RE).
const FALLBACK_RE = new RegExp(
  String.raw`(?<name>[^\s()]+)\s*\((?<emp>[A-Za-z0-9]+)\)\s+(?<title>\S+)\s+(?<kind>근무지\S*)\s+(?<car>미사용|사용)\s+` +
  String.raw`(?<purpose>[\s\S]*?)\s*(?<s>\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2})\s+(?<e>\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2})\s+` +
  String.raw`(?<dur>[\d일시간분 ]+?)\s+(?<grade>제\s*\d+\s*호)\s+(?<rest>[\s\S]*?)(?<status>결재\S+|반려|진행중|임시저장)`, 'g');

function fallbackParse(pages, fileIndex) {
  const trips = [];
  pages.forEach((pi, page) => {
    for (const m of pi.chars.matchAll(FALLBACK_RE)) {
      const g = m.groups, start = parseDate(g.s), end = parseDate(g.e) || start;
      if (!start) continue;
      const bounds = new Set(pi.lineOf?.subarray(m.index, m.index + m[0].length));
      bounds.delete(-1);
      const boxes = [...bounds].map(i => pi.lines.subarray(i * 4, i * 4 + 4));
      const rect = boxes.length ? {
        x0: Math.min(...boxes.map(b => b[0])), y0: Math.min(...boxes.map(b => b[1])),
        x1: Math.max(...boxes.map(b => b[2])), y1: Math.max(...boxes.map(b => b[3]))
      } : null;
      trips.push({ name: g.name, empId: g.emp, title: g.title, kind: squash(g.kind), car: g.car === '사용',
        purpose: g.purpose.replace(/\s+/g, ' ').trim(), start, end, minutes: parseMinutes(g.dur, start, end),
        durText: squash(g.dur), place: g.rest.replace(/\s+/g, ' ').trim(), status: squash(g.status), page, fileIndex, pageIndex: page, rect });
    }
  });
  return trips;
}
