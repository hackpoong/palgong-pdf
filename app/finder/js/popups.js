import { particleRo } from './filters.js';
import { createSvgUse } from './util.js';

export function createSearchPopupController({
  onAcceptChip,
  onPickRecent,
  onDeleteRecent,
}) {
  const searchBox = document.getElementById('search-box');
  const popEl = document.getElementById('search-pop');

  let mode = null; // null | 'chip' | 'recent'
  let currentChip = null;
  let recentItems = [];
  let recentIdx = 0;

  function anchorToSearchBox() {
    const r = searchBox.getBoundingClientRect();
    popEl.style.left = `${r.left}px`;
    popEl.style.top = `${r.bottom + 6}px`;
    popEl.style.width = `${r.width}px`;
  }

  function close() {
    mode = null;
    currentChip = null;
    recentItems = [];
    recentIdx = 0;
    popEl.hidden = true;
    popEl.replaceChildren();
  }

  function showChipSuggestion(suggestion) {
    if (!suggestion) {
      if (mode === 'chip') close();
      return;
    }
    mode = 'chip';
    currentChip = suggestion;
    recentItems = [];
    popEl.replaceChildren();

    const it = document.createElement('div');
    it.className = 'it on';
    it.appendChild(createSvgUse('search'));

    const span = document.createElement('span');
    span.appendChild(document.createTextNode(`‘${suggestion.raw}’ → `));
    const b = document.createElement('b');
    b.textContent = suggestion.chipText;
    span.appendChild(b);
    span.appendChild(document.createTextNode(`${particleRo(suggestion.chipText)} 좁히기`));
    it.appendChild(span);

    const tabWrap = document.createElement('span');
    tabWrap.className = 'tab';
    const kbd = document.createElement('span');
    kbd.className = 'kbd';
    kbd.textContent = 'Tab';
    tabWrap.appendChild(kbd);
    it.appendChild(tabWrap);

    it.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    it.addEventListener('click', (e) => {
      e.stopPropagation();
      if (currentChip) onAcceptChip?.(currentChip);
    });

    popEl.appendChild(it);
    popEl.hidden = false;
    anchorToSearchBox();
  }

  function paintRecentList() {
    popEl.replaceChildren();
    if (recentItems.length === 0) {
      close();
      return;
    }
    if (recentIdx < 0) recentIdx = 0;
    if (recentIdx >= recentItems.length) recentIdx = recentItems.length - 1;

    const hdr = document.createElement('div');
    hdr.className = 'h';
    hdr.textContent = '최근 검색어';
    popEl.appendChild(hdr);

    recentItems.forEach((q, idx) => {
      const it = document.createElement('div');
      it.className = 'it' + (idx === recentIdx ? ' on' : '');
      it.appendChild(createSvgUse('clock'));

      const lbl = document.createElement('span');
      lbl.className = 'pop-lbl';
      lbl.textContent = q;
      it.appendChild(lbl);

      const xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.tabIndex = -1;
      xBtn.className = 'x2';
      xBtn.setAttribute('aria-label', `${q} 지우기`);
      xBtn.appendChild(createSvgUse('x'));
      xBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      xBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onDeleteRecent?.(q);
      });
      it.appendChild(xBtn);

      it.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      it.addEventListener('mouseenter', () => {
        recentIdx = idx;
        for (let i = 0; i < recentItems.length; i++) {
          const row = popEl.children[i + 1];
          if (row) row.classList.toggle('on', i === recentIdx);
        }
      });
      it.addEventListener('click', (e) => {
        e.stopPropagation();
        onPickRecent?.(q);
      });

      popEl.appendChild(it);
    });
  }

  function showRecentQueries(queries) {
    const list = (queries || []).slice(0, 8);
    if (list.length === 0) {
      close();
      return false;
    }
    mode = 'recent';
    currentChip = null;
    recentItems = list;
    recentIdx = 0;
    paintRecentList();
    popEl.hidden = false;
    anchorToSearchBox();
    return true;
  }

  function removeRecentItem(q) {
    if (mode !== 'recent') return;
    const idx = recentItems.indexOf(q);
    if (idx === -1) return;
    recentItems.splice(idx, 1);
    if (recentIdx >= recentItems.length) {
      recentIdx = Math.max(0, recentItems.length - 1);
    }
    paintRecentList();
  }

  function handleKeyDown(e) {
    if (mode !== 'recent') return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return 'closed';
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      recentIdx = (recentIdx + 1) % recentItems.length;
      paintRecentList();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      recentIdx = recentIdx <= 0 ? recentItems.length - 1 : recentIdx - 1;
      paintRecentList();
      return true;
    }
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      if (recentIdx >= 0 && recentIdx < recentItems.length) {
        e.preventDefault();
        const picked = recentItems[recentIdx];
        close();
        onPickRecent?.(picked);
        return true;
      }
    }
    if (e.key === 'Delete') {
      if (recentIdx >= 0 && recentIdx < recentItems.length) {
        e.preventDefault();
        onDeleteRecent?.(recentItems[recentIdx]);
        return true;
      }
    }
    return false;
  }

  popEl?.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  return {
    showChipSuggestion,
    showRecentQueries,
    removeRecentItem,
    close,
    getMode: () => mode,
    getChipSuggestion: () => currentChip,
    handleKeyDown,
  };
}

export function createContextMenuController() {
  const menuEl = document.getElementById('ctx-menu');
  let isOpen = false;
  let menuRows = [];
  let highlightIdx = 0;

  function close() {
    if (!isOpen) return;
    isOpen = false;
    menuRows = [];
    highlightIdx = 0;
    menuEl.hidden = true;
    menuEl.replaceChildren();
  }

  function paintHighlight() {
    for (let i = 0; i < menuRows.length; i++) {
      menuRows[i].el.classList.toggle('on', i === highlightIdx);
    }
  }

  function open(x, y, item, actions) {
    if (item?.archiveId != null) {
      openItems(x, y, [
        { icon: 'open', label: '열기', shortcut: 'Enter', fn: actions.onOpen },
        { icon: 'fold', label: '폴더 열기', shortcut: 'Ctrl+Enter', fn: actions.onReveal },
        { sep: true },
        { icon: 'link', label: '경로 클립보드에 복사', shortcut: 'Ctrl+Shift+C', fn: actions.onCopyPath },
      ]);
      return;
    }
    const isFolder = item?.kind === 'folder';
    const defs = [
      { icon: 'open', label: '열기', shortcut: 'Enter', fn: actions.onOpen },
      { icon: 'fold', label: '폴더 열기', shortcut: 'Ctrl+Enter', fn: actions.onReveal },
      ...(actions.onMerge ? [{ icon: 'merge', label: `팔공PDF로 합치기 (${actions.mergeCount}개)`, fn: actions.onMerge }] : []),
      ...(actions.onToPdf ? [{ icon: 'topdf', label: actions.toPdfCount > 1 ? `PDF로 바꾸기 (${actions.toPdfCount}개)` : 'PDF로 바꾸기', fn: actions.onToPdf }] : []),
      { sep: true },
      {
        icon: 'copy',
        label: isFolder ? '폴더 복사' : '파일 복사',
        shortcut: 'Ctrl+C',
        fn: actions.onCopyFiles,
      },
      { icon: 'link', label: '경로 클립보드에 복사', shortcut: 'Ctrl+Shift+C', fn: actions.onCopyPath },
      { icon: 'cut', label: '잘라내기', shortcut: 'Ctrl+X', fn: actions.onCut },
      { sep: true },
      actions.isPinned
        ? { icon: 'pin', label: '즐겨찾기에서 빼기', shortcut: 'Ctrl+D', fn: () => actions.onPin?.(false) }
        : { icon: 'pin', label: '즐겨찾기에 고정', shortcut: 'Ctrl+D', fn: () => actions.onPin?.(true) },
      ...(actions.isAutoFav && !actions.isPinned ? [{ icon: 'x', label: '즐겨찾기에서 빼기', fn: () => actions.onPin?.(false) }] : []),
      { icon: 'hide', label: '검색에서 제외…', fn: actions.onExclude },
      { sep: true },
      { icon: 'rename', label: '이름 바꾸기', shortcut: 'F2', fn: actions.onRename, disabled: !actions.onRename },
      { icon: 'moveto', label: isFolder ? '폴더 이동…' : '파일 이동…', fn: actions.onMoveTo },
      { icon: 'copyto', label: '다른 폴더로 복사…', fn: actions.onCopyTo },
      { icon: 'trash', label: isFolder ? '폴더 삭제' : '파일 삭제', shortcut: 'Delete', fn: actions.onDelete },
      { sep: true },
      { icon: 'info', label: isFolder ? '폴더 정보' : '파일 정보', shortcut: 'Ctrl+I', fn: actions.onInfo },
    ];
    openItems(x, y, defs);
  }

  /** 일반 메뉴: defs = [{ icon?, label, shortcut?, fn, checked?, disabled? } | { sep: true }] */
  function openItems(x, y, defs) {
    close();
    isOpen = true;
    menuRows = [];
    highlightIdx = 0;
    menuEl.replaceChildren();

    for (const def of defs) {
      if (def.sep) {
        const sep = document.createElement('div');
        sep.className = 'sep';
        menuEl.appendChild(sep);
        continue;
      }
      const it = document.createElement('div');
      it.className = 'it' + (def.disabled ? ' ctx-text-dis' : '');
      if (def.checked) {
        it.appendChild(createSvgUse('check'));
      } else if (def.icon) {
        it.appendChild(createSvgUse(def.icon));
      } else {
        const ph = createSvgUse('check');
        ph.style.visibility = 'hidden';
        it.appendChild(ph);
      }

      const lbl = document.createElement('span');
      lbl.textContent = def.label;
      it.appendChild(lbl);

      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = def.shortcut || '';
      it.appendChild(k);

      const idx = menuRows.length;
      menuRows.push({ el: it, fn: def.disabled ? null : def.fn });

      it.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      it.addEventListener('mouseenter', () => {
        highlightIdx = idx;
        paintHighlight();
      });
      it.addEventListener('click', (e) => {
        e.stopPropagation();
        const fn = def.fn;
        close();
        fn?.();
      });
      menuEl.appendChild(it);
    }

    paintHighlight();
    menuEl.hidden = false;
    menuEl.style.left = `${x}px`;
    menuEl.style.top = `${y}px`;

    const rect = menuEl.getBoundingClientRect();
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    menuEl.style.left = `${clampedX}px`;
    menuEl.style.top = `${clampedY}px`;
  }

  function handleKeyDown(e) {
    if (!isOpen) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return true;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      highlightIdx = (highlightIdx + 1) % menuRows.length;
      paintHighlight();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      highlightIdx = highlightIdx <= 0 ? menuRows.length - 1 : highlightIdx - 1;
      paintHighlight();
      return true;
    }
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      const row = menuRows[highlightIdx];
      close();
      row?.fn?.();
      return true;
    }
    return false;
  }

  menuEl?.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  return {
    open,
    openItems,
    close,
    isOpen: () => isOpen,
    handleKeyDown,
  };
}
