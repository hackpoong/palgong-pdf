import { createCard } from './util.js';

function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function startOfWeekMonday(d) {
  const day = d.getDay(); // 0=일, 1=월 ... 6=토
  const diff = day === 0 ? 6 : day - 1;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff).getTime();
}

function startOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function groupRecentDocs(items) {
  const now = new Date();
  const todayStart = startOfDay(now);
  const yesterdayStart = todayStart - 86400000;
  const weekStart = startOfWeekMonday(now);
  const monthStart = startOfMonth(now);

  const buckets = [
    { key: '오늘', items: [] },
    { key: '어제', items: [] },
    { key: '이번 주', items: [] },
    { key: '이번 달', items: [] },
    { key: '이전', items: [] },
  ];

  for (const item of items) {
    const t = item.at || item.mtime;
    if (t >= todayStart) {
      buckets[0].items.push(item);
    } else if (t >= yesterdayStart) {
      buckets[1].items.push(item);
    } else if (t >= weekStart) {
      buckets[2].items.push(item);
    } else if (t >= monthStart) {
      buckets[3].items.push(item);
    } else {
      buckets[4].items.push(item);
    }
  }

  return buckets.filter((b) => b.items.length > 0);
}

export function renderHome(container, items, isScanning, handlers) {
  const prevPath = handlers.getSelectedPath ? handlers.getSelectedPath() : null;
  container.replaceChildren();

  if (handlers.hideRecent) {
    // 6-3차: 「검색창이 비었을 때 문서 목록 숨기기」를 켠 경우의 안내
    const empty = document.createElement('div');
    empty.className = 'browse-empty';
    empty.textContent = '찾을 문서의 내용이나 파일 이름을 입력하세요';
    container.appendChild(empty);
    return [];
  }

  const title = document.createElement('div');
  title.className = 'h-sec';
  title.textContent = '최근 문서';
  container.appendChild(title);

  if (!items || items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = isScanning
      ? '파일 목록을 만드는 중입니다…'
      : '최근 문서가 없습니다';
    container.appendChild(empty);
    return [];
  }

  const groups = groupRecentDocs(items);
  const renderedRows = [];

  for (const g of groups) {
    const label = document.createElement('div');
    label.className = 'h-grp';
    label.textContent = g.key;
    container.appendChild(label);

    for (const item of g.items) {
      const { card } = createCard(item, {
        isHome: true,
        onSelect: (el, it, ev) => handlers.onSelect(el, it, ev),
        onOpen: (it) => handlers.onOpen(it),
        onContextMenu: (ev, el, it) => handlers.onContextMenu?.(ev, el, it),
        onPointerDown: (ev, el, it) => handlers.onPointerDown?.(ev, el, it),
      });
      if (prevPath && item.path === prevPath) {
        card.classList.add('sel');
      }
      container.appendChild(card);
      renderedRows.push({ row: card, item, group: null });
    }
  }

  return renderedRows;
}
