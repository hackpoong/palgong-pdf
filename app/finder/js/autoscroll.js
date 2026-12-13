// 휠 클릭 자동 스크롤 (6차): 목록·미리보기에서 가운데 단추를 누르면 Windows처럼 위아래로 저절로 흐른다.
// - 눌렀다 바로 떼면: 다음 클릭(아무 단추)·Esc·휠까지 계속
// - 누른 채 끌면: 떼는 순간 멈춤
const DEAD = 10; // 이 거리 안에서는 멈춰 있음
const HOLD_MS = 300; // 이보다 오래 누르고 있다 떼면 '누른 채' 방식

export function setupAutoscroll(targets, { onStart } = {}) {
  let active = null; // { el, x, y, sticky, downAt }
  let mouseY = 0;
  let raf = 0;
  let marker = null;
  let carry = 0;
  let eatClick = false;

  function stop() {
    if (!active) return;
    active = null;
    cancelAnimationFrame(raf);
    raf = 0;
    carry = 0;
    marker?.remove();
    marker = null;
    document.body.classList.remove('autoscrolling');
  }

  function tick() {
    if (!active) return;
    const dy = mouseY - active.y;
    const ad = Math.abs(dy);
    if (ad > DEAD) {
      // 거리에 따라 빨라짐 (프레임당 픽셀)
      const v = Math.sign(dy) * Math.min(60, ((ad - DEAD) / 12) ** 1.4);
      carry += v;
      const step = carry > 0 ? Math.floor(carry) : Math.ceil(carry);
      if (step !== 0) {
        active.el.scrollTop += step;
        carry -= step;
      }
    }
    raf = requestAnimationFrame(tick);
  }

  function start(el, ev) {
    stop();
    onStart?.();
    active = { el, x: ev.clientX, y: ev.clientY, sticky: true, downAt: performance.now() };
    mouseY = ev.clientY;
    marker = document.createElement('div');
    marker.className = 'ascroll';
    marker.textContent = '▲\n▼';
    marker.style.whiteSpace = 'pre';
    marker.style.left = `${ev.clientX}px`;
    marker.style.top = `${ev.clientY}px`;
    document.body.appendChild(marker);
    document.body.classList.add('autoscrolling');
    raf = requestAnimationFrame(tick);
  }

  for (const getEl of targets) {
    const el = typeof getEl === 'function' ? getEl() : getEl;
    if (!el) continue;
    el.addEventListener(
      'mousedown',
      (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        if (active) {
          stop();
          return;
        }
        if (el.scrollHeight <= el.clientHeight) return;
        start(el, e);
      },
      true,
    );
    // 가운데 단추 클릭이 링크 열기 등으로 이어지지 않게
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) e.preventDefault();
    });
  }

  window.addEventListener(
    'mousedown',
    (e) => {
      if (active && e.button !== 1) {
        e.preventDefault();
        e.stopPropagation();
        stop();
        eatClick = true; // 멈추려고 누른 클릭은 카드 선택 등으로 이어지지 않게
        setTimeout(() => {
          eatClick = false;
        }, 400);
      }
    },
    true,
  );
  window.addEventListener(
    'click',
    (e) => {
      if (eatClick) {
        eatClick = false;
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  window.addEventListener('mousemove', (e) => {
    if (active) mouseY = e.clientY;
  });
  window.addEventListener('mouseup', (e) => {
    if (!active || e.button !== 1) return;
    const moved = Math.abs(e.clientY - active.y) > DEAD;
    if (moved || performance.now() - active.downAt > HOLD_MS) stop();
  });
  window.addEventListener(
    'wheel',
    () => {
      if (active) stop();
    },
    { passive: true },
  );
  window.addEventListener('blur', stop);

  return {
    stop,
    isActive: () => !!active,
  };
}
