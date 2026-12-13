let flashTimer = null;
let lastStatus = null;
let onPauseToggleHandler = null;

export function setupStatusPause(onToggle) {
  onPauseToggleHandler = onToggle;
  const btn = document.getElementById('btn-status-pause');
  if (!btn) return;
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', () => {
    if (onPauseToggleHandler && lastStatus) {
      onPauseToggleHandler(!lastStatus.paused);
    }
  });
}

export function flashStatusMessage(message, durationMs = 2000) {
  const text = document.getElementById('status-text');
  const progBar = document.getElementById('status-bar');
  const dot = document.getElementById('status-dot');
  if (!text) return;

  if (flashTimer) {
    clearTimeout(flashTimer);
  }
  if (progBar) progBar.hidden = true;
  if (dot) dot.style.background = 'var(--accent)';
  text.textContent = message;

  flashTimer = setTimeout(() => {
    flashTimer = null;
    if (dot) dot.style.background = '';
    if (lastStatus) {
      renderStatus(lastStatus);
    }
  }, durationMs);
}

function appendSlowPart(container, message) {
  const sep = document.createElement('span');
  sep.className = 'sep';
  container.appendChild(sep);

  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = message;
  container.appendChild(sub);
}

export function renderStatus(status) {
  lastStatus = status;
  const barEl = document.getElementById('statusbar');
  const text = document.getElementById('status-text');
  const progBar = document.getElementById('status-bar');
  const progFill = document.getElementById('status-bar-fill');
  const pauseBtn = document.getElementById('btn-status-pause');
  const slowEl = document.getElementById('status-slow');
  if (!barEl || !text || !progBar || !progFill) return;

  const isMainIndexing = status.stage !== 'done';
  const largePending = Number(status.largePending || 0);
  const ocrPending = Number(status.ocrPending || 0);
  const ocrAvailable = status.ocrAvailable !== false;
  const hasLarge = largePending > 0;
  const hasOcr = ocrAvailable && ocrPending > 0;
  const hasSlow = hasLarge || hasOcr;
  const isPaused = !!status.paused;
  const memLimit = Number(status.memoryLimit || 0);

  barEl.classList.toggle('busy', isMainIndexing && !isPaused && memLimit < 2);

  if (pauseBtn) {
    pauseBtn.hidden = !(isMainIndexing || hasSlow);
    if (isMainIndexing || hasSlow) {
      const useEl = pauseBtn.querySelector('use');
      if (useEl) {
        useEl.setAttribute('href', isPaused ? '#play' : '#pause');
      }
      const label = isPaused ? '색인 이어하기' : '색인 일시정지';
      pauseBtn.title = label;
      pauseBtn.setAttribute('aria-label', label);
    }
  }

  if (slowEl) {
    slowEl.replaceChildren();
    if (!hasSlow || isPaused || memLimit >= 2) {
      slowEl.hidden = true;
    } else if (status.slowPausedByBattery) {
      slowEl.hidden = false;
      appendSlowPart(slowEl, '배터리 사용 중이라 큰 파일·스캔 파일 읽기를 멈췄습니다');
    } else if (memLimit >= 1) {
      slowEl.hidden = false;
      appendSlowPart(slowEl, '메모리 부족으로 큰 파일·스캔 파일 읽기를 멈췄습니다');
    } else {
      slowEl.hidden = false;
      if (hasLarge) {
        const done = Number(status.largeDone || 0).toLocaleString('ko-KR');
        const total = Number(status.largeTotal || largePending).toLocaleString('ko-KR');
        appendSlowPart(slowEl, `큰 파일 내용 분석 중... (${done}건/${total}건)`);
      }
      if (hasOcr) {
        const done = Number(status.ocrDone || 0).toLocaleString('ko-KR');
        const total = Number(status.ocrTotal || ocrPending).toLocaleString('ko-KR');
        appendSlowPart(slowEl, `스캔파일 내용 분석 중... (${done}건/${total}건)`);
      }
    }
  }

  // 일시 안내 문구가 떠 있는 동안에는 왼쪽 텍스트를 덮어쓰지 않는다
  if (flashTimer) return;

  if ((isMainIndexing || hasSlow) && isPaused) {
    progBar.hidden = true;
    text.textContent = '일시정지됨';
    return;
  }

  if ((isMainIndexing || hasSlow) && memLimit >= 2) {
    progBar.hidden = true;
    text.textContent = '메모리 부족으로 색인을 잠시 멈췄습니다';
    return;
  }

  if (status.stage === 'priority') {
    progBar.hidden = true;
    text.textContent = `주요 폴더 훑는 중 · 파일 ${Number(status.found || 0).toLocaleString('ko-KR')}개`;
  } else if (status.stage === 'drives') {
    progBar.hidden = true;
    const label = status.current || '드라이브';
    text.textContent = `${label} 훑는 중 · 파일 ${Number(status.found || 0).toLocaleString('ko-KR')}개`;
  } else if (status.stage === 'rescan') {
    progBar.hidden = true;
    text.textContent = `바뀐 파일 확인 중 · ${Number(status.found || 0).toLocaleString('ko-KR')} / ${Number(status.total || 0).toLocaleString('ko-KR')}`;
  } else if (status.stage === 'content') {
    const done = Number(status.contentDone || 0);
    const total = Number(status.contentTotal || 0);
    text.textContent = `문서 내용 읽는 중 · ${done.toLocaleString('ko-KR')} / ${total.toLocaleString('ko-KR')}`;
    if (total > 0) {
      const pct = Math.min(100, Math.max(0, (done / total) * 100));
      progBar.hidden = false;
      progFill.style.width = `${pct.toFixed(1)}%`;
    } else {
      progBar.hidden = true;
    }
  } else {
    progBar.hidden = true;
    text.textContent = `색인 완료 · 문서 ${Number(status.total || 0).toLocaleString('ko-KR')}개`;
  }
}
