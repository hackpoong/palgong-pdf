// 고르기 대화상자: 메시지 + 단추 여러 개 + 취소. 고른 값(취소·Esc는 null)을 돌려준다.
// 설정의 확인 대화상자와 같은 자리(confirm-dim·confirm-modal)를 쓴다.
let current = null;

export function choiceDialog({ title = '', message = '', choices = [], cancelLabel = '취소' } = {}) {
  const dim = document.getElementById('confirm-dim');
  const modal = document.getElementById('confirm-modal');
  if (!dim || !modal) return Promise.resolve(null);
  if (current) current(null);
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const finish = (value) => {
      if (current !== finish) return;
      current = null;
      window.removeEventListener('keydown', onKey, true);
      dim.removeEventListener('mousedown', onDim);
      dim.hidden = true;
      modal.hidden = true;
      modal.replaceChildren();
      modal.removeAttribute('aria-label');
      try { prevFocus?.focus?.(); } catch { /* 무시 */ }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    const onDim = () => finish(null);
    current = finish;

    modal.replaceChildren();
    if (title) {
      const t = document.createElement('div');
      t.className = 'confirm-title';
      t.textContent = title;
      modal.appendChild(t);
      modal.setAttribute('aria-label', title);
    }
    const msg = document.createElement('div');
    msg.className = 'confirm-msg';
    msg.textContent = message;
    modal.appendChild(msg);

    const acts = document.createElement('div');
    acts.className = 'confirm-actions';
    let first = null;
    for (const c of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn' + (c.primary ? ' pri' : '');
      b.textContent = c.label;
      if (c.title) b.title = c.title;
      b.addEventListener('click', () => finish(c.value));
      acts.appendChild(b);
      first ||= b;
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.textContent = cancelLabel;
    cancel.addEventListener('click', () => finish(null));
    acts.appendChild(cancel);
    modal.appendChild(acts);

    dim.hidden = false;
    modal.hidden = false;
    window.addEventListener('keydown', onKey, true);
    dim.addEventListener('mousedown', onDim);
    (first || cancel).focus();
  });
}
