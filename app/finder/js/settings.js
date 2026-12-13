import * as api from './api.js';
import { createSvgUse, showToast } from './util.js';

/** 6-8차: 기본 전역 단축키 (finder-core settings::DEFAULT_HOTKEY 와 같게) */
const DEFAULT_HOTKEY = 'Alt+Space';

export function applyTheme(theme) {
  const t = theme === 'light' || theme === 'dark' ? theme : 'system';
  document.documentElement.dataset.theme = t;
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function codeToHotkeyToken(ev) {
  const code = ev.code || '';
  if (code.startsWith('Key') && code.length === 4) {
    return code.slice(3).toUpperCase();
  }
  if (code.startsWith('Digit') && code.length === 6) {
    return code.slice(5);
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
    return code;
  }
  const map = {
    Space: 'Space',
    Enter: 'Enter',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Insert: 'Insert',
    Delete: 'Delete',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
  };
  if (map[code]) return map[code];
  const k = ev.key || '';
  if (/^[a-zA-Z0-9]$/.test(k)) return k.toUpperCase();
  return null;
}

export function createSettingsController({
  onHideRecentChange,
  onSpecialFoldersChange,
  onExcludesChange,
  onExtsChange,
  onAfterClose,
  onIndexRebuilt,
} = {}) {
  const dimEl = document.getElementById('settings-dim');
  const modalEl = document.getElementById('settings-modal');
  const licDimEl = document.getElementById('lic-dim');
  const licModalEl = document.getElementById('lic-modal');
  const confirmDimEl = document.getElementById('confirm-dim');
  const confirmModalEl = document.getElementById('confirm-modal');

  let isOpen = false;
  let licOpen = false;
  let activeTab = 'general'; // 'general' | 'index' | 'data' | 'info'
  let sState = null;
  const openExtGroups = new Set(); // 「찾을 파일 형식」에서 펼친 묶음
  let indexDetails = null;
  let expandedReasons = new Map(); // reason -> files[]
  let capturingHotkey = false;
  let dataSpaceError = '';
  let rewriteOldPath = '';
  let rewriteNewPath = '';
  let rewriteStatus = '';
  let rewriteBusy = false;
  let licensesCache = null;
  let updateInfo = null;
  let netStatus = null;
  let checkingUpdate = false;
  let fastIndexBusy = false;
  let compState = null;
  let confirmResolver = null;

  function loadLicenses() {
    if (!licensesCache) {
      licensesCache = fetch('../licenses/components.json')
        .then((r) => {
          if (!r.ok) throw new Error('licenses');
          return r.json();
        })
        .catch((err) => {
          licensesCache = null;
          throw err;
        });
    }
    return licensesCache;
  }

  function closeLicensesModal() {
    if (!licOpen) return;
    licOpen = false;
    if (licDimEl) licDimEl.hidden = true;
    if (licModalEl) {
      licModalEl.hidden = true;
      licModalEl.replaceChildren();
    }
    onAfterClose?.();
  }

  async function showLicensesModal() {
    let data;
    try {
      data = await loadLicenses();
    } catch {
      showToast('라이선스 정보를 읽지 못했어요');
      return;
    }
    if (!licDimEl || !licModalEl) return;
    close();
    licOpen = true;
    licModalEl.replaceChildren();

    const mh = document.createElement('div');
    mh.className = 'mh';
    const title = document.createElement('b');
    title.textContent = '오픈소스 라이선스';
    mh.appendChild(title);
    const sp = document.createElement('span');
    sp.style.flex = '1';
    mh.appendChild(sp);
    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'ibtn';
    xBtn.title = '닫기';
    xBtn.setAttribute('aria-label', '닫기');
    xBtn.appendChild(createSvgUse('x'));
    xBtn.addEventListener('click', closeLicensesModal);
    mh.appendChild(xBtn);

    const mb = document.createElement('div');
    mb.className = 'mb';
    const { app, components, texts } = data;
    const sub = document.createElement('p');
    sub.className = 'lic-sub';
    sub.textContent =
      `팔공PDF는 AGPL-3.0 자유 소프트웨어예요. 아래 구성 요소 ${components.length}개가 함께 들어 있어요. 항목을 누르면 라이선스 전문이 보여요.` +
      (app?.source ? ` 소스 코드: ${app.source}` : '');
    mb.appendChild(sub);

    const lazyItem = (nameText, metaText, cls, fill) => {
      const item = document.createElement('details');
      item.className = 'lic-item' + (cls ? ' ' + cls : '');
      const summary = document.createElement('summary');
      const nameEl = document.createElement('span');
      nameEl.className = 'lic-name';
      nameEl.textContent = nameText;
      const metaEl = document.createElement('span');
      metaEl.className = 'lic-meta';
      metaEl.textContent = metaText;
      summary.appendChild(nameEl);
      summary.appendChild(metaEl);
      const body = document.createElement('pre');
      body.className = 'lic-text';
      item.appendChild(summary);
      item.appendChild(body);
      item.addEventListener('toggle', async () => {
        if (!item.open || body.textContent) return;
        body.textContent = '읽는 중…';
        try {
          body.textContent = await fill();
        } catch {
          body.textContent = '전문을 읽지 못했어요';
        }
      });
      return item;
    };

    const sep = '\n\n' + '─'.repeat(40) + '\n\n';
    const list = document.createElement('div');
    list.className = 'lic-list';
    list.appendChild(
      lazyItem(
        `${app?.name || '팔공PDF'} ${app?.version || ''}`.trim(),
        app?.license || 'AGPL-3.0-or-later',
        'lic-app',
        () => fetch('../licenses/LICENSE-AGPL-3.0.txt').then((r) => {
          if (!r.ok) throw new Error('agpl');
          return r.text();
        }),
      ),
    );
    for (const c of components) {
      list.appendChild(
        lazyItem(
          c.name + (c.version ? ' ' + c.version : ''),
          `${c.kind} · ${c.license}`,
          '',
          async () =>
            c.texts.length
              ? c.texts.map((i) => texts[i]).join(sep)
              : '같은 라이선스를 쓰는 다른 항목의 전문을 참고하세요.',
        ),
      );
    }
    mb.appendChild(list);

    const mf = document.createElement('div');
    mf.className = 'mf';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn pri';
    closeBtn.textContent = '닫기';
    closeBtn.addEventListener('click', closeLicensesModal);
    mf.appendChild(closeBtn);

    licModalEl.appendChild(mh);
    licModalEl.appendChild(mb);
    licModalEl.appendChild(mf);
    licDimEl.hidden = false;
    licModalEl.hidden = false;
    closeBtn.focus();
  }

  function showConfirm(message, { confirmLabel = '확인', cancelLabel = '취소', danger = false } = {}) {
    return new Promise((resolve) => {
      if (confirmResolver) {
        confirmResolver(false);
        confirmResolver = null;
      }
      confirmResolver = resolve;
      confirmModalEl.replaceChildren();

      const msg = document.createElement('div');
      msg.className = 'confirm-msg';
      msg.textContent = message;
      confirmModalEl.appendChild(msg);

      const acts = document.createElement('div');
      acts.className = 'confirm-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = cancelLabel;
      cancelBtn.addEventListener('click', () => finishConfirm(false));

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn ' + (danger ? 'danger' : 'pri');
      okBtn.textContent = confirmLabel;
      okBtn.addEventListener('click', () => finishConfirm(true));

      acts.appendChild(okBtn);
      acts.appendChild(cancelBtn);
      confirmModalEl.appendChild(acts);

      confirmDimEl.hidden = false;
      confirmModalEl.hidden = false;
      cancelBtn.focus();
    });
  }

  function finishConfirm(result) {
    confirmDimEl.hidden = true;
    confirmModalEl.hidden = true;
    confirmModalEl.replaceChildren();
    const res = confirmResolver;
    confirmResolver = null;
    if (res) res(result);
  }

  function stopHotkeyCapture(resume = true) {
    if (!capturingHotkey) return;
    capturingHotkey = false;
    window.removeEventListener('keydown', onCaptureKeyDown, true);
    // 새 키를 저장할 때는 저장하면서 다시 등록하므로 따로 되살리지 않음
    if (resume) api.hotkeyPause(false).catch(() => {});
  }

  async function onCaptureKeyDown(e) {
    if (!capturingHotkey) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === 'Escape') {
      stopHotkeyCapture();
      renderBody();
      return;
    }

    if (
      e.key === 'Control' ||
      e.key === 'Alt' ||
      e.key === 'Shift' ||
      e.key === 'Meta' ||
      e.key === 'Process' ||
      e.key === 'HangulMode' ||
      e.key === 'HanjaMode'
    ) {
      return;
    }

    if (!e.ctrlKey && !e.altKey) {
      return; // Ctrl이나 Alt가 들어간 조합만 (글자 하나·Shift+글자·F키 혼자는 안 됨)
    }

    const token = codeToHotkeyToken(e);
    if (!token) return;

    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Win');
    parts.push(token);
    const combo = parts.join('+');

    stopHotkeyCapture(false);
    try {
      const enabled = sState?.settings?.hotkey?.enabled !== false;
      sState = await api.setHotkey(enabled, combo);
      renderBody();
    } catch (err) {
      showToast(typeof err === 'string' ? err : '단축키를 바꾸지 못했습니다.');
      renderBody();
    }
  }

  function startHotkeyCapture() {
    if (capturingHotkey) return;
    capturingHotkey = true;
    api.hotkeyPause(true).catch(() => {});
    window.addEventListener('keydown', onCaptureKeyDown, true);
    renderBody();
  }

  function makeSwitch(checked, onToggle, disabled = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'switch';
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');
    btn.className = 'sw' + (checked ? ' on' : '');
    btn.disabled = !!disabled;
    btn.addEventListener('click', () => {
      if (!disabled) onToggle(!checked);
    });
    return btn;
  }

  function makeRowText(title, desc) {
    const tx = document.createElement('div');
    tx.className = 'tx';
    const t1 = document.createElement('div');
    t1.className = 't1';
    t1.textContent = title;
    tx.appendChild(t1);
    if (desc) {
      const t2 = document.createElement('div');
      t2.className = 't2';
      t2.textContent = desc;
      tx.appendChild(t2);
    }
    return tx;
  }

  function renderGeneralTab(mb) {
    const cfg = sState.settings;

    // 1. 테마
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(makeRowText('화면 색', null));

      const sel = document.createElement('div');
      sel.className = 'sel3';
      const opts = [
        { id: 'light', label: '밝게' },
        { id: 'dark', label: '어둡게' },
        { id: 'system', label: 'Windows 설정 따르기' },
      ];
      for (const opt of opts) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = opt.label;
        b.className = cfg.theme === opt.id ? 'on' : '';
        b.addEventListener('click', async () => {
          try {
            applyTheme(opt.id);
            sState = await api.setTheme(opt.id);
            renderBody();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '테마를 바꾸지 못했습니다.');
          }
        });
        sel.appendChild(b);
      }
      row.appendChild(sel);
      mb.appendChild(row);
    }

    // 2. 부르기 단축키
    {
      const row = document.createElement('div');
      row.className = 'row col';

      const head = document.createElement('div');
      head.className = 'row-head';
      head.appendChild(
        makeRowText(
          '부르기 단축키',
          '어디서든 누르면 팔공Finder가 맨 앞에 뜨고 검색창에 커서가 갑니다. 한 번 더 누르면 숨깁니다',
        ),
      );

      const keycap = document.createElement('div');
      keycap.className = 'keycap';

      const box = document.createElement('div');
      box.className = 'keycap-box' + (capturingHotkey ? ' capturing' : '');
      box.tabIndex = 0;
      if (capturingHotkey) {
        box.textContent = 'Ctrl이나 Alt와 함께 누르세요';
      } else {
        const parts = (cfg.hotkey?.keys || DEFAULT_HOTKEY).split('+').filter(Boolean);
        for (const p of parts) {
          const k = document.createElement('span');
          k.className = 'kbd';
          k.textContent = p;
          box.appendChild(k);
        }
      }
      box.addEventListener('click', () => {
        if (!capturingHotkey) startHotkeyCapture();
      });
      keycap.appendChild(box);

      const chgBtn = document.createElement('button');
      chgBtn.type = 'button';
      chgBtn.className = 'btn sm';
      chgBtn.textContent = capturingHotkey ? '취소' : '바꾸기';
      chgBtn.addEventListener('click', () => {
        if (capturingHotkey) {
          stopHotkeyCapture();
          renderBody();
        } else {
          startHotkeyCapture();
        }
      });
      keycap.appendChild(chgBtn);

      const curKeys = cfg.hotkey?.keys || DEFAULT_HOTKEY;
      if (!capturingHotkey && curKeys !== DEFAULT_HOTKEY) {
        const defBtn = document.createElement('button');
        defBtn.type = 'button';
        defBtn.className = 'btn sm';
        defBtn.textContent = '기본값';
        defBtn.title = `${DEFAULT_HOTKEY}로 되돌리기`;
        defBtn.addEventListener('click', async () => {
          try {
            sState = await api.setHotkey(cfg.hotkey?.enabled !== false, DEFAULT_HOTKEY);
          } catch (err) {
            showToast(typeof err === 'string' ? err : '단축키를 바꾸지 못했습니다.');
          }
          renderBody();
        });
        keycap.appendChild(defBtn);
      }

      head.appendChild(keycap);
      head.appendChild(
        makeSwitch(cfg.hotkey?.enabled !== false, async (next) => {
          stopHotkeyCapture();
          try {
            sState = await api.setHotkey(next, cfg.hotkey?.keys || DEFAULT_HOTKEY);
            renderBody();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '단축키 설정에 실패했습니다.');
          }
        }),
      );

      row.appendChild(head);

      if (sState.hotkeyError) {
        const errEl = document.createElement('div');
        errEl.className = 'row-err';
        errEl.textContent = '다른 프로그램이 이 단축키를 쓰고 있습니다. 다른 키를 지정하세요.';
        row.appendChild(errEl);
      }

      mb.appendChild(row);
    }

    // 3. 최근 기록 숨기기
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(
        makeRowText(
          '검색창이 비었을 때 문서 목록 숨기기',
          '여러 사람이 쓰는 PC라면 켜세요. 검색창이 비었을 때의 문서 목록·최근 검색어·자주 고른 결과를 화면에서 숨깁니다(기록은 남음)',
        ),
      );
      row.appendChild(
        makeSwitch(!!cfg.hideRecent, async (next) => {
          try {
            sState = await api.setHideRecent(next);
            onHideRecentChange?.(next);
            renderBody();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '설정을 저장하지 못했습니다.');
          }
        }),
      );
      mb.appendChild(row);
    }

    // 4. Windows 시작 시 자동 실행
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(
        makeRowText(
          'Windows 시작 시 자동 실행',
          '켜 두면 PC를 켤 때부터 바뀐 문서를 바로 반영합니다 (팔공PDF의 빠른 시작과 같은 설정)',
        ),
      );
      row.appendChild(
        makeSwitch(!!sState.autorun, async (next) => {
          try {
            sState = await api.setAutorun(next);
            renderBody();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '자동 실행을 바꾸지 못했습니다.');
          }
        }),
      );
      mb.appendChild(row);
    }

    // 5. 구성 요소 (DESIGN §11-1·11-4, 0-5)
    {
      const c = compState || {
        pdfEnabled: true,
        automation: true,
        finderEnabled: true,
        isDefaultPdf: false,
        canSetDefault: false,
        fastIndex: sState.fastIndex || 'off',
        isDev: true,
      };
      const pdfOn = c.pdfEnabled !== false;
      const autoOn = c.automation !== false;
      const finderOn = c.finderEnabled !== false;
      const fi = c.fastIndex || sState.fastIndex || 'off';

      const hdr = document.createElement('div');
      hdr.className = 'comp-sec-title';
      hdr.textContent = '구성 요소';
      mb.appendChild(hdr);

      const applyComp = async (key, nextVal) => {
        try {
          compState = await api.applyComponent(key, nextVal);
          if (compState?.fastIndex) sState.fastIndex = compState.fastIndex;
          if (key === 'finder' && !nextVal) {
            close();
            return;
          }
          renderBody();
        } catch (err) {
          showToast(typeof err === 'string' ? err : '구성 요소를 바꾸지 못했습니다.');
        }
      };

      // 팔공PDF
      {
        const row = document.createElement('div');
        row.className = 'row' + (!finderOn ? ' comp-dim' : '');
        row.appendChild(
          makeRowText(
            '팔공PDF',
            'PDF 보기·편집·변환' + (!finderOn ? ' (마지막 하나는 끌 수 없어요)' : ''),
          ),
        );
        row.appendChild(makeSwitch(pdfOn, (next) => applyComp('pdf', next), !finderOn));
        mb.appendChild(row);
      }

      // ㄴ 업무자동화 도구(beta)
      {
        const row = document.createElement('div');
        row.className = 'row indent' + (!pdfOn ? ' comp-dim' : '');
        row.appendChild(makeRowText('ㄴ 업무자동화 도구(beta)', '팔공PDF 홈 묶음과 설정 탭 보이기'));
        row.appendChild(makeSwitch(pdfOn && autoOn, (next) => applyComp('automation', next), !pdfOn));
        mb.appendChild(row);
      }

      // ㄴ 팔공PDF를 기본 프로그램으로
      {
        const defDis = !pdfOn || !c.canSetDefault;
        const row = document.createElement('div');
        row.className = 'row indent' + (defDis ? ' comp-dim' : '');
        const desc = !pdfOn
          ? '팔공PDF를 켜면 바꿀 수 있어요'
          : c.isDefaultPdf
            ? '팔공PDF가 기본 PDF 뷰어입니다.'
            : c.canSetDefault
              ? '켜면 Windows 기본 앱 설정이 열려요.'
              : '개발용 실행에서는 기본 앱을 바꿀 수 없어요.';
        row.appendChild(makeRowText('ㄴ 팔공PDF를 기본 프로그램으로', desc));
        row.appendChild(
          makeSwitch(
            pdfOn && !!c.isDefaultPdf,
            (next) => {
              if (next || c.isDefaultPdf) applyComp('defaultPdf', true);
            },
            defDis,
          ),
        );
        mb.appendChild(row);
      }

      // 팔공Finder
      {
        const row = document.createElement('div');
        row.className = 'row' + (!pdfOn ? ' comp-dim' : '');
        row.appendChild(
          makeRowText(
            '팔공Finder',
            'PC의 문서를 내용으로 찾기' + (!pdfOn ? ' (마지막 하나는 끌 수 없어요)' : ''),
          ),
        );
        row.appendChild(
          makeSwitch(
            finderOn,
            async (next) => {
              if (!next) {
                const ok = await showConfirm('팔공Finder를 끄면 이 창이 닫혀요. 끌까요?', {
                  confirmLabel: '끄기',
                  cancelLabel: '취소',
                });
                if (!ok) return;
              }
              await applyComp('finder', next);
            },
            !pdfOn,
          ),
        );
        mb.appendChild(row);
      }

      // ㄴ 빠른 색인 (0-5: 상태 표시와 단추만)
      {
        const row = document.createElement('div');
        row.className = 'row indent' + (!finderOn ? ' comp-dim' : '');
        const descMap = {
          on: '켜짐 · 파일 목록을 디스크에서 바로 읽어요',
          off: '꺼짐 · 관리자 확인 창이 한 번 떠요',
          blocked: '막힘 · 보안 프로그램이나 정책 때문에 쓸 수 없어요',
          outdated: '새 버전으로 바꿔야 해요 · 관리자 확인 창이 한 번 떠요',
        };
        row.appendChild(makeRowText('ㄴ 빠른 색인', descMap[fi] || descMap.off));
        const ctl = document.createElement('div');
        ctl.className = 'comp-fi-ctl';
        const stLbl = document.createElement('span');
        stLbl.className = 'comp-fi-state';
        stLbl.textContent =
          fi === 'on' ? '켜짐' : fi === 'blocked' ? '막힘' : fi === 'outdated' ? '업데이트 필요' : '꺼짐';
        ctl.appendChild(stLbl);
        if (fi === 'off' || fi === 'outdated') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn sm';
          btn.textContent = fastIndexBusy ? '켜는 중…' : '빠른 색인 켜기';
          btn.disabled = fastIndexBusy || !finderOn;
          btn.addEventListener('click', async () => {
            fastIndexBusy = true;
            renderBody();
            try {
              compState = await api.suiteEnableFastIndex();
              if (compState?.fastIndex) sState.fastIndex = compState.fastIndex;
              if (sState.fastIndex === 'on') showToast('빠른 색인을 켰습니다.');
              else if (sState.fastIndex === 'blocked') {
                showToast('보안 프로그램이나 정책 때문에 빠른 색인을 쓸 수 없어요.');
              }
            } catch (err) {
              showToast(typeof err === 'string' ? err : '빠른 색인을 켜지 못했습니다.');
            } finally {
              fastIndexBusy = false;
              if (isOpen && activeTab === 'general') renderBody();
            }
          });
          ctl.appendChild(btn);
        } else if (fi === 'blocked') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn sm';
          btn.textContent = fastIndexBusy ? '확인 중…' : '다시 시도';
          btn.disabled = fastIndexBusy || !finderOn;
          btn.addEventListener('click', async () => {
            fastIndexBusy = true;
            renderBody();
            try {
              compState = await api.suiteRetryFastIndex();
              if (compState?.fastIndex) sState.fastIndex = compState.fastIndex;
              if (sState.fastIndex === 'on') showToast('빠른 색인을 켰습니다.');
            } catch (err) {
              showToast(typeof err === 'string' ? err : '다시 시도하지 못했습니다.');
            } finally {
              fastIndexBusy = false;
              if (isOpen && activeTab === 'general') renderBody();
            }
          });
          ctl.appendChild(btn);
        }
        row.appendChild(ctl);
        mb.appendChild(row);
      }
    }
    // 팔공 업무도구: 창을 닫으면 늘 트레이로 숨으므로 「창 닫을 때 트레이로」는 뺐다
  }

  function renderIndexTab(mb) {
    const cfg = sState.settings;

    // 1. 주요 폴더
    {
      const row = document.createElement('div');
      row.className = 'row col';

      const head = document.createElement('div');
      head.className = 'row-head';
      head.appendChild(makeRowText('주요 폴더', '바탕화면·다운로드·문서는 기본으로 포함됩니다'));

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn';
      addBtn.textContent = '폴더 추가';
      addBtn.addEventListener('click', async () => {
        try {
          const picked = await api.pickFolder('주요 폴더 추가');
          if (!picked) return;
          sState = await api.addExtraRoot(picked);
          onSpecialFoldersChange?.();
          renderBody();
          refreshIndexDetails();
        } catch (err) {
          showToast(typeof err === 'string' ? err : '폴더를 추가하지 못했습니다.');
        }
      });
      head.appendChild(addBtn);
      row.appendChild(head);

      const list = document.createElement('div');
      list.className = 'root-list';

      for (const df of sState.defaultRoots || []) {
        const it = document.createElement('div');
        it.className = 'root-item muted';
        const lbl = document.createElement('span');
        lbl.className = 'r-lbl';
        lbl.textContent = df.label;
        const pth = document.createElement('span');
        pth.className = 'r-path';
        pth.textContent = df.path;
        pth.title = df.path;
        it.appendChild(lbl);
        it.appendChild(pth);
        list.appendChild(it);
      }

      for (const extra of cfg.extraRoots || []) {
        const it = document.createElement('div');
        it.className = 'root-item';
        const pth = document.createElement('span');
        pth.className = 'r-path';
        pth.textContent = extra;
        pth.title = extra;
        it.appendChild(pth);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'btn sm';
        rmBtn.textContent = '제거';
        rmBtn.addEventListener('click', async () => {
          try {
            sState = await api.removeExtraRoot(extra);
            onSpecialFoldersChange?.();
            renderBody();
            refreshIndexDetails();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '폴더를 제거하지 못했습니다.');
          }
        });
        it.appendChild(rmBtn);
        list.appendChild(it);
      }

      row.appendChild(list);
      mb.appendChild(row);
    }

    // 2. 모든 드라이브 색인
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(makeRowText('모든 드라이브 색인', '끄면 주요 폴더만 읽습니다'));
      row.appendChild(
        makeSwitch(cfg.fullDrives !== false, async (next) => {
          if (!next) {
            const ok = await showConfirm('주요 폴더 밖의 파일을 색인에서 지웁니다.');
            if (!ok) return;
          }
          try {
            sState = await api.setFullDrives(next);
            renderBody();
            refreshIndexDetails();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '설정을 바꾸지 못했습니다.');
          }
        }),
      );
      mb.appendChild(row);
    }

    // 2-0. 빠른 색인
    {
      const row = document.createElement('div');
      row.className = 'row';
      const fi = sState.fastIndex || 'off';
      const descMap = {
        on: '켜짐 · 파일 목록을 디스크에서 바로 읽어요',
        off: '꺼짐 · 관리자 확인 창이 한 번 떠요',
        blocked: '보안 프로그램이나 정책 때문에 쓸 수 없어요',
        outdated: '새 버전으로 바꿔야 해요 · 관리자 확인 창이 한 번 떠요',
      };
      row.appendChild(makeRowText('빠른 색인', descMap[fi] || descMap.off));
      if (fi === 'off' || fi === 'outdated') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = fastIndexBusy ? '켜는 중…' : '빠른 색인 켜기';
        btn.disabled = fastIndexBusy;
        btn.addEventListener('click', async () => {
          fastIndexBusy = true;
          renderBody();
          try {
            sState = await api.enableFastIndex();
            if (sState?.fastIndex === 'on') {
              showToast('빠른 색인을 켰습니다.');
            } else if (sState?.fastIndex === 'blocked') {
              showToast('보안 프로그램이나 정책 때문에 빠른 색인을 쓸 수 없어요.');
            }
          } catch (err) {
            showToast(typeof err === 'string' ? err : '빠른 색인을 켜지 못했습니다.');
          } finally {
            fastIndexBusy = false;
            if (isOpen && activeTab === 'index') renderBody();
          }
        });
        row.appendChild(btn);
      } else if (fi === 'blocked') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = fastIndexBusy ? '확인 중…' : '다시 시도';
        btn.disabled = fastIndexBusy;
        btn.addEventListener('click', async () => {
          fastIndexBusy = true;
          renderBody();
          try {
            sState = await api.retryFastIndex();
            if (sState?.fastIndex === 'on') {
              showToast('빠른 색인을 켰습니다.');
            }
          } catch (err) {
            showToast(typeof err === 'string' ? err : '다시 시도하지 못했습니다.');
          } finally {
            fastIndexBusy = false;
            if (isOpen && activeTab === 'index') renderBody();
          }
        });
        row.appendChild(btn);
      }
      mb.appendChild(row);
    }

    // 2-1. 찾을 파일 형식: 늘 찾는 형식 밖의 것을 묶음·확장자별로 켜고 끈다 (모두 이름으로만 찾는다)
    {
      const row = document.createElement('div');
      row.className = 'row col';
      row.appendChild(
        makeRowText(
          '찾을 파일 형식',
          '한글·PDF·엑셀·워드·피피티·그림·zip은 늘 찾습니다. 아래 형식은 파일 이름으로만 찾아 느려지지 않습니다',
        ),
      );
      const on = new Set(sState.extsEnabled || []);
      const saveExts = async (exts, enabled) => {
        try {
          sState = await api.setExts(exts, enabled);
          renderBody();
          refreshIndexDetails();
          onExtsChange?.(sState.extsEnabled || []);
        } catch (err) {
          showToast(typeof err === 'string' ? err : '형식을 바꾸지 못했습니다.');
        }
      };
      const list = document.createElement('div');
      list.className = 'ext-set';
      for (const g of sState.extGroups || []) {
        const cnt = g.exts.filter((e) => on.has(e)).length;
        const item = document.createElement('div');
        item.className = 'ext-set-item' + (openExtGroups.has(g.id) ? ' open' : '');
        const head = document.createElement('div');
        head.className = 'ext-set-head';
        const lb = document.createElement('label');
        lb.className = 'ext-set-name';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = cnt === g.exts.length;
        cb.indeterminate = cnt > 0 && cnt < g.exts.length;
        cb.addEventListener('change', () => saveExts(g.exts, cnt < g.exts.length));
        lb.append(cb, document.createTextNode(g.label));
        head.appendChild(lb);
        const sum = document.createElement('button');
        sum.type = 'button';
        sum.className = 'ext-set-sum';
        const shown = g.exts.slice(0, 5).join('·');
        sum.textContent = g.exts.length > 5 ? `${shown} 외 ${g.exts.length - 5}개` : shown;
        sum.appendChild(createSvgUse('chev'));
        sum.title = '확장자별로 고르기';
        sum.addEventListener('click', () => {
          if (openExtGroups.has(g.id)) openExtGroups.delete(g.id);
          else openExtGroups.add(g.id);
          item.classList.toggle('open', openExtGroups.has(g.id));
        });
        head.appendChild(sum);
        item.appendChild(head);
        const grid = document.createElement('div');
        grid.className = 'ext-set-grid';
        for (const e of g.exts) {
          const el = document.createElement('label');
          el.className = 'ext-ck';
          const c = document.createElement('input');
          c.type = 'checkbox';
          c.checked = on.has(e);
          c.addEventListener('change', () => saveExts([e], c.checked));
          el.append(c, document.createTextNode(e));
          grid.appendChild(el);
        }
        item.appendChild(grid);
        list.appendChild(item);
        if (g.id === 'zip') {
          const sub = document.createElement('label');
          sub.className = 'ext-sub-chk';
          const scb = document.createElement('input');
          scb.type = 'checkbox';
          scb.checked = sState.indexArchiveNames !== false;
          scb.addEventListener('change', async () => {
            try {
              sState = await api.setIndexArchiveNames(scb.checked);
              renderBody();
              refreshIndexDetails();
              onIndexRebuilt?.();
            } catch (err) {
              showToast(typeof err === 'string' ? err : '설정을 바꾸지 못했습니다.');
            }
          });
          sub.append(scb, document.createTextNode('압축 파일 속 이름도 찾기'));
          list.appendChild(sub);
        }
      }
      row.appendChild(list);
      mb.appendChild(row);
    }

    // 3. 검색에서 제외 (파일·폴더). 결과의 오른쪽 클릭 「검색에서 제외」로 넣고, 여기서 줄마다 되살린다.
    {
      const row = document.createElement('div');
      row.className = 'row col';

      const head = document.createElement('div');
      head.className = 'row-head';
      head.appendChild(
        makeRowText(
          '검색에서 제외',
          'Windows·Program Files·AppData·점(.)으로 시작하는 폴더 등은 기본으로 읽지 않습니다',
        ),
      );
      const excludes = cfg.excludes || [];
      const saveExcludes = async (next, failMsg) => {
        try {
          sState = await api.setExcludes(next);
          renderBody();
          refreshIndexDetails();
          onExcludesChange?.();
        } catch (err) {
          showToast(typeof err === 'string' ? err : failMsg);
        }
      };
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn';
      addBtn.textContent = '폴더 추가';
      addBtn.addEventListener('click', async () => {
        let picked = null;
        try {
          picked = await api.pickFolder('검색에서 뺄 폴더 고르기');
        } catch (err) {
          showToast(typeof err === 'string' ? err : '폴더를 고르지 못했습니다.');
          return;
        }
        if (!picked) return;
        if (excludes.some((p) => p.toLowerCase() === picked.toLowerCase())) return;
        await saveExcludes([...excludes, picked], '폴더를 빼지 못했습니다.');
      });
      head.appendChild(addBtn);
      row.appendChild(head);

      const list = document.createElement('div');
      list.className = 'root-list';
      if (excludes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'root-item muted';
        empty.textContent = '뺀 파일·폴더가 없습니다. 결과에서 오른쪽 클릭 › 「검색에서 제외」로 뺄 수 있습니다.';
        list.appendChild(empty);
      }
      const kinds = sState.excludeFiles || [];
      excludes.forEach((ex, i) => {
        const it = document.createElement('div');
        it.className = 'root-item ex-item';
        it.appendChild(createSvgUse(kinds[i] ? 'page' : 'folder'));
        const pth = document.createElement('span');
        pth.className = 'r-path';
        pth.textContent = ex;
        pth.title = ex;
        it.appendChild(pth);
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn sm';
        back.textContent = '다시 포함';
        back.title = '다시 찾을 수 있게 합니다';
        back.addEventListener('click', () => {
          saveExcludes(excludes.filter((_, j) => j !== i), '되살리지 못했습니다.');
        });
        it.appendChild(back);
        list.appendChild(it);
      });
      row.appendChild(list);
      mb.appendChild(row);
    }

    // 4. 상태
    {
      const row = document.createElement('div');
      row.className = 'row';
      let summary = '불러오는 중…';
      if (indexDetails) {
        const st = indexDetails.stats || {};
        const total = Number(st.total || 0).toLocaleString('ko-KR');
        const ok = Number(st.okCount || 0).toLocaleString('ko-KR');
        const large = Number(st.largePending || 0).toLocaleString('ko-KR');
        const ocr = Number(st.ocrPending || 0).toLocaleString('ko-KR');
        const ocrText =
          indexDetails.ocrAvailable !== false
            ? '글자 인식 사용 가능'
            : '글자 인식 불가(Windows 한국어 OCR 없음)';
        summary = `문서 ${total}개 · 본문 읽음 ${ok} · 큰 파일 남음 ${large} · 스캔 파일 남음 ${ocr} · ${ocrText}`;
      }
      row.appendChild(makeRowText('상태', summary));
      mb.appendChild(row);
    }

    // 5. 읽지 못한 파일
    {
      const row = document.createElement('div');
      row.className = 'row col';
      row.appendChild(makeRowText('읽지 못한 파일', '누르면 목록을 펼치고, 줄을 더블클릭하면 폴더를 엽니다'));

      const list = document.createElement('div');
      list.className = 'unreadable-list';
      const groups = indexDetails?.unreadable || [
        { reason: 'drm', label: '문서보안', count: 0 },
        { reason: 'encrypted', label: '암호', count: 0 },
        { reason: 'corrupt', label: '손상', count: 0 },
        { reason: 'too_large', label: '너무 큼', count: 0 },
        { reason: 'timeout', label: '너무 오래 걸림', count: 0 },
        { reason: 'crashed', label: '읽다가 멈춤', count: 0 },
        { reason: 'no_text', label: '글자 없음', count: 0 },
      ];

      for (const g of groups) {
        const grpEl = document.createElement('div');
        grpEl.className = 'unreadable-group';

        const isExpanded = expandedReasons.has(g.reason);
        const hdr = document.createElement('button');
        hdr.type = 'button';
        hdr.className = 'unreadable-hdr';
        hdr.appendChild(createSvgUse(isExpanded ? 'up' : 'chev'));

        const lbl = document.createElement('span');
        lbl.className = 'u-lbl';
        lbl.textContent = g.label;
        hdr.appendChild(lbl);

        const cnt = document.createElement('span');
        cnt.className = 'u-cnt';
        cnt.textContent = `${Number(g.count || 0).toLocaleString('ko-KR')}개`;
        hdr.appendChild(cnt);

        hdr.addEventListener('click', async () => {
          if (expandedReasons.has(g.reason)) {
            expandedReasons.delete(g.reason);
            renderBody();
            return;
          }
          try {
            const files = await api.getUnreadableFiles(g.reason, 200);
            expandedReasons.set(g.reason, files || []);
            renderBody();
          } catch (err) {
            showToast(typeof err === 'string' ? err : '목록을 불러오지 못했습니다.');
          }
        });

        grpEl.appendChild(hdr);

        if (isExpanded) {
          const filesBox = document.createElement('div');
          filesBox.className = 'unreadable-files';
          const items = expandedReasons.get(g.reason) || [];
          if (items.length === 0) {
            const emp = document.createElement('div');
            emp.className = 'unreadable-empty';
            emp.textContent = '해당하는 파일이 없습니다';
            filesBox.appendChild(emp);
          } else {
            for (const f of items) {
              const fRow = document.createElement('div');
              fRow.className = 'unreadable-file';
              fRow.title = f.path;
              const fn = document.createElement('span');
              fn.className = 'uf-name';
              fn.textContent = f.name;
              const fd = document.createElement('span');
              fd.className = 'uf-dir';
              fd.textContent = f.dir;
              fRow.appendChild(fn);
              fRow.appendChild(fd);
              fRow.addEventListener('dblclick', async () => {
                try {
                  await api.revealPath(f.path);
                } catch (err) {
                  showToast(typeof err === 'string' ? err : '폴더를 열 수 없습니다.');
                }
              });
              filesBox.appendChild(fRow);
            }
          }
          grpEl.appendChild(filesBox);
        }

        list.appendChild(grpEl);
      }

      row.appendChild(list);
      mb.appendChild(row);
    }

    // 6. 색인 다시 만들기
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(
        makeRowText(
          '색인 다시 만들기',
          '색인을 지우고 처음부터 다시 읽습니다(설정·검색 기록은 유지됩니다)',
        ),
      );
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.textContent = '다시 만들기';
      btn.addEventListener('click', async () => {
        const ok = await showConfirm(
          '색인을 지우고 처음부터 다시 읽습니다. 몇 분에서 수십 분 걸립니다.',
        );
        if (!ok) return;
        try {
          expandedReasons.clear();
          await api.rebuildIndex();
          onIndexRebuilt?.();
          showToast('색인을 처음부터 다시 만들기 시작했습니다.');
          refreshIndexDetails();
        } catch (err) {
          showToast(typeof err === 'string' ? err : '색인을 다시 만들지 못했습니다.');
        }
      });
      row.appendChild(btn);
      mb.appendChild(row);
    }
  }

  function renderDataTab(mb) {
    // 1. 색인 저장 위치
    {
      const row = document.createElement('div');
      row.className = 'row col';

      const head = document.createElement('div');
      head.className = 'row-head';
      head.appendChild(
        makeRowText(
          '색인 저장 위치',
          `${sState.dataDir || ''} (${formatBytes(sState.dataUsedBytes)})`,
        ),
      );

      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'btn';
      moveBtn.textContent = '위치 바꾸기';
      moveBtn.addEventListener('click', async () => {
        dataSpaceError = '';
        try {
          const picked = await api.pickFolder('색인 저장 위치 선택');
          if (!picked) return;
          const chk = await api.checkDataMoveTarget(picked);
          if (!chk.ok) {
            if (chk.error) {
              showToast(chk.error);
            } else if (chk.requiredGbText) {
              dataSpaceError = `공간이 부족합니다 (필요 ${chk.requiredGbText} GB)`;
              renderBody();
            }
            return;
          }
          const ok = await showConfirm(`${chk.targetDir}로 옮기고 다시 시작합니다.`);
          if (!ok) return;
          await api.moveDataDir(chk.targetDir);
        } catch (err) {
          showToast(typeof err === 'string' ? err : '저장 위치를 바꾸지 못했습니다.');
        }
      });
      head.appendChild(moveBtn);
      row.appendChild(head);

      if (dataSpaceError) {
        const errEl = document.createElement('div');
        errEl.className = 'row-err';
        errEl.textContent = dataSpaceError;
        row.appendChild(errEl);
      }

      mb.appendChild(row);
    }

    // 2. 폴더 경로 바꾸기 (DESIGN §8-6)
    {
      const row = document.createElement('div');
      row.className = 'row col';

      const head = document.createElement('div');
      head.className = 'row-head';
      head.appendChild(
        makeRowText(
          '폴더 경로 바꾸기',
          '폴더를 옮겼을 때 다시 읽지 않고 색인 DB의 경로 앞부분만 바꿉니다',
        ),
      );
      row.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'rewrite-grid';

      const makePickerLine = (labelText, value, placeholder, onInput, pickTitle) => {
        const line = document.createElement('div');
        line.className = 'rewrite-line';
        const lbl = document.createElement('span');
        lbl.className = 'rewrite-lbl';
        lbl.textContent = labelText;

        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'txt-in rewrite-in';
        inp.placeholder = placeholder;
        inp.value = value;
        inp.disabled = rewriteBusy;
        inp.addEventListener('input', () => onInput(inp.value));

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'btn';
        pickBtn.textContent = '찾아보기…';
        pickBtn.disabled = rewriteBusy;
        pickBtn.addEventListener('click', async () => {
          try {
            const picked = await api.pickFolder(pickTitle);
            if (picked) {
              inp.value = picked;
              onInput(picked);
            }
          } catch (err) {
            showToast(typeof err === 'string' ? err : '폴더를 고르지 못했습니다.');
          }
        });

        line.append(lbl, inp, pickBtn);
        return line;
      };

      grid.appendChild(
        makePickerLine(
          '이전 경로',
          rewriteOldPath,
          '예: D:\\이전폴더',
          (v) => { rewriteOldPath = v; },
          '이전 경로 선택',
        ),
      );
      grid.appendChild(
        makePickerLine(
          '새 경로',
          rewriteNewPath,
          '예: E:\\새폴더',
          (v) => { rewriteNewPath = v; },
          '새 경로 선택',
        ),
      );
      row.appendChild(grid);

      const foot = document.createElement('div');
      foot.className = 'rewrite-foot';
      const statusEl = document.createElement('div');
      statusEl.className = 't2 rewrite-status';
      statusEl.textContent = rewriteStatus;

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn';
      applyBtn.textContent = '경로 바꾸기';
      applyBtn.disabled = rewriteBusy;
      applyBtn.addEventListener('click', async () => {
        const oldP = rewriteOldPath.trim();
        const newP = rewriteNewPath.trim();
        if (!oldP || !newP) {
          showToast('이전 경로와 새 경로를 모두 고르세요.');
          return;
        }
        try {
          const pv = await api.previewPathRewrite(oldP, newP);
          if (!pv || pv.matchedFiles === 0) {
            rewriteStatus = '이전 경로에 해당하는 색인 파일이 없습니다.';
            renderBody();
            return;
          }
          const ok = await showConfirm(
            `${pv.matchedFiles.toLocaleString()}개 파일의 경로를 바꿀까요?\n` +
            `${pv.oldPrefix} → ${pv.newPrefix}\n` +
            `새 경로에서 표본 ${pv.sampled}개 중 ${pv.foundInNew}개를 확인했습니다. 되돌릴 수 없습니다.`,
            { confirmLabel: '바꾸기', cancelLabel: '취소' },
          );
          if (!ok) return;

          rewriteBusy = true;
          rewriteStatus = '경로를 바꾸는 중…';
          renderBody();

          const moved = await api.rewritePathPrefix(pv.oldPrefix, pv.newPrefix);
          rewriteBusy = false;
          rewriteStatus = `${Number(moved || 0).toLocaleString()}개 파일의 경로를 바꿨어요`;
          sState = await api.getSettingsState().catch(() => sState);
          renderBody();
          onSpecialFoldersChange?.();
          onExcludesChange?.();
          onIndexRebuilt?.();
        } catch (err) {
          rewriteBusy = false;
          rewriteStatus = '';
          renderBody();
          showToast(typeof err === 'string' ? err : '경로를 바꾸지 못했습니다.');
        }
      });

      foot.append(statusEl, applyBtn);
      row.appendChild(foot);
      mb.appendChild(row);
    }

    // 3. 모든 데이터 초기화
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(
        makeRowText(
          '모든 데이터 초기화',
          '색인·설정·검색 기록을 모두 지웁니다. 원본 문서는 그대로입니다',
        ),
      );

      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn danger';
      resetBtn.textContent = '모든 데이터 초기화';
      resetBtn.addEventListener('click', async () => {
        const ok = await showConfirm(
          '색인·설정·검색 기록을 모두 지웁니다. 원본 문서는 그대로입니다.',
          { confirmLabel: '초기화', cancelLabel: '취소', danger: true },
        );
        if (!ok) return;
        try {
          await api.resetAllData();
        } catch (err) {
          showToast(typeof err === 'string' ? err : '초기화에 실패했습니다.');
        }
      });
      row.appendChild(resetBtn);
      mb.appendChild(row);
    }
  }

  function renderInfoTab(mb) {
    // 1. 버전
    {
      const row = document.createElement('div');
      row.className = 'row';
      // 팔공PDF 설정 > 정보와 같은 꼴: 번호는 같고 이름은 따로
      row.appendChild(makeRowText('버전', '현재 실행 중인 팔공Finder 버전입니다.'));
      const v = document.createElement('span');
      v.className = 'row-v';
      v.textContent = `팔공Finder ${sState.appVersion || ''}`.trim();
      row.appendChild(v);
      mb.appendChild(row);
    }

    // 2. 자동 업데이트 (팔공PDF 업데이트 엔진 공유)
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(makeRowText('자동 업데이트', null));

      const acts = document.createElement('div');
      acts.className = 'row-actions';

      const statusEl = document.createElement('span');
      statusEl.className = 'row-v';
      statusEl.setAttribute('role', 'status');

      const configured = !!updateInfo?.configured;
      const offline =
        configured &&
        (netStatus?.update === 'no' ||
          (updateInfo?.lastCheck?.status === 'error' && netStatus?.update !== 'ok'));

      if (checkingUpdate) {
        statusEl.textContent = '확인 중…';
      } else if (offline) {
        statusEl.classList.add('muted');
        statusEl.textContent = '인터넷에 연결되지 않아 업데이트를 확인하지 않아요';
      } else if (updateInfo) {
        statusEl.textContent = !configured
          ? '자동 업데이트가 꺼진 판이에요'
          : ({
              'up-to-date': '최신 버전이에요',
              downloaded: '새 버전 준비됨 · 다음에 켤 때 적용돼요',
            }[updateInfo.lastCheck?.status] || '');
      }
      acts.appendChild(statusEl);

      if (configured && !offline) {
        const checkBtn = document.createElement('button');
        checkBtn.type = 'button';
        checkBtn.className = 'btn';
        checkBtn.textContent = '업데이트 확인';
        checkBtn.disabled = checkingUpdate;
        checkBtn.addEventListener('click', async () => {
          checkingUpdate = true;
          renderBody();
          try {
            const nextInfo = await api.checkUpdate();
            if (nextInfo) updateInfo = nextInfo;
            const nextNet = await api.netStatus().catch(() => null);
            if (nextNet) netStatus = nextNet;
          } catch {
            netStatus = { ...(netStatus || {}), update: 'no' };
          } finally {
            checkingUpdate = false;
            if (isOpen && activeTab === 'info') renderBody();
          }
        });
        acts.appendChild(checkBtn);
      }

      row.appendChild(acts);
      mb.appendChild(row);
    }

    // 3. 데이터 폴더 열기
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(makeRowText('데이터 폴더', sState.dataDir || ''));
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn';
      openBtn.textContent = '데이터 폴더 열기';
      openBtn.addEventListener('click', async () => {
        try {
          await api.openDataDir();
        } catch (err) {
          showToast(typeof err === 'string' ? err : '폴더를 열지 못했습니다.');
        }
      });
      row.appendChild(openBtn);
      mb.appendChild(row);
    }

    // 3. 오픈소스 라이선스
    {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(
        makeRowText(
          '오픈소스 라이선스',
          '팔공PDF는 AGPL-3.0 자유 소프트웨어예요. 누구나 소스 코드를 받을 수 있어요.',
        ),
      );

      const acts = document.createElement('div');
      acts.className = 'row-actions';

      const sourceBtn = document.createElement('button');
      sourceBtn.type = 'button';
      sourceBtn.className = 'btn';
      sourceBtn.textContent = '소스 코드';
      sourceBtn.hidden = true;
      sourceBtn.addEventListener('click', async () => {
        try {
          const { app } = await loadLicenses();
          if (app?.source) await api.openExternal(app.source);
        } catch {
          // 무시
        }
      });
      loadLicenses()
        .then(({ app }) => {
          if (sourceBtn.isConnected) sourceBtn.hidden = !app?.source;
        })
        .catch(() => {});

      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'btn';
      viewBtn.textContent = '라이선스 보기';
      viewBtn.addEventListener('click', () => {
        showLicensesModal();
      });

      acts.appendChild(sourceBtn);
      acts.appendChild(viewBtn);
      row.appendChild(acts);
      mb.appendChild(row);
    }
  }

  async function refreshUpdateState() {
    try {
      const [uInfo, nStatus] = await Promise.all([
        api.updateInfo().catch(() => null),
        api.netStatus().catch(() => null),
      ]);
      if (uInfo) updateInfo = uInfo;
      if (nStatus) netStatus = nStatus;
    } catch {
      // 무시
    }
  }

  async function refreshIndexDetails() {
    try {
      indexDetails = await api.getIndexDetails();
      if (isOpen && activeTab === 'index') {
        renderBody();
      }
    } catch {
      // 무시
    }
  }

  function renderBody() {
    if (!isOpen || !sState) return;
    const mb = modalEl.querySelector('.mb');
    if (!mb) return;
    const scrollTop = mb.scrollTop;
    mb.replaceChildren();

    if (activeTab === 'general') {
      renderGeneralTab(mb);
    } else if (activeTab === 'index') {
      renderIndexTab(mb);
    } else if (activeTab === 'data') {
      renderDataTab(mb);
    } else if (activeTab === 'info') {
      renderInfoTab(mb);
    }
    mb.scrollTop = scrollTop;
  }

  function renderShell() {
    modalEl.replaceChildren();

    const mh = document.createElement('div');
    mh.className = 'mh';

    const title = document.createElement('b');
    title.textContent = '설정';
    mh.appendChild(title);

    const tabs = [
      { id: 'general', label: '일반' },
      { id: 'index', label: '색인' },
      { id: 'data', label: '데이터' },
      { id: 'info', label: '정보' },
    ];
    for (const t of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab' + (activeTab === t.id ? ' on' : '');
      btn.dataset.tab = t.id;
      btn.textContent = t.label;
      btn.addEventListener('click', async () => {
        if (activeTab === t.id) return;
        stopHotkeyCapture();
        dataSpaceError = '';
        activeTab = t.id;
        for (const el of mh.querySelectorAll('.tab')) {
          el.classList.toggle('on', el.dataset.tab === activeTab);
        }
        if (activeTab === 'index') {
          await refreshIndexDetails();
        } else if (activeTab === 'info') {
          await refreshUpdateState();
        } else if (activeTab === 'data' || activeTab === 'general') {
          try {
            sState = await api.getSettingsState();
          } catch {
            // 무시
          }
        }
        renderBody();
      });
      mh.appendChild(btn);
    }

    const sp = document.createElement('span');
    sp.style.flex = '1';
    mh.appendChild(sp);

    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'ibtn';
    xBtn.title = '닫기';
    xBtn.setAttribute('aria-label', '닫기');
    xBtn.appendChild(createSvgUse('x'));
    xBtn.addEventListener('click', close);
    mh.appendChild(xBtn);

    const mb = document.createElement('div');
    mb.className = 'mb';

    const mf = document.createElement('div');
    mf.className = 'mf';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn';
    closeBtn.textContent = '닫기';
    closeBtn.addEventListener('click', close);
    mf.appendChild(closeBtn);

    modalEl.appendChild(mh);
    modalEl.appendChild(mb);
    modalEl.appendChild(mf);
  }

  async function open(tab = 'general') {
    activeTab = tab;
    dataSpaceError = '';
    rewriteStatus = '';
    rewriteBusy = false;
    stopHotkeyCapture();
    try {
      const [settingsRes, uInfo, nStatus, cState] = await Promise.all([
        api.getSettingsState(),
        api.updateInfo().catch(() => null),
        api.netStatus().catch(() => null),
        api.getComponents().catch(() => null),
      ]);
      sState = settingsRes;
      if (uInfo) updateInfo = uInfo;
      if (nStatus) netStatus = nStatus;
      if (cState) compState = cState;
      applyTheme(sState?.settings?.theme);
    } catch (err) {
      showToast(typeof err === 'string' ? err : '설정을 불러오지 못했습니다.');
      return;
    }
    isOpen = true;
    renderShell();
    renderBody();
    dimEl.hidden = false;
    modalEl.hidden = false;
    if (activeTab === 'index') {
      refreshIndexDetails();
    }
  }

  function close() {
    if (!isOpen) return;
    stopHotkeyCapture();
    if (confirmResolver) {
      finishConfirm(false);
    }
    isOpen = false;
    dimEl.hidden = true;
    modalEl.hidden = true;
    modalEl.replaceChildren();
    onAfterClose?.();
  }

  function handleKeyDown(e) {
    if (licOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeLicensesModal();
      }
      return true;
    }
    if (!isOpen) return false;
    if (confirmResolver) {
      if (e.key === 'Escape') {
        e.preventDefault();
        finishConfirm(false);
      }
      return true;
    }
    if (capturingHotkey) {
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return true;
    }
    return true;
  }

  dimEl?.addEventListener('click', () => {
    if (!confirmResolver && !capturingHotkey) {
      close();
    }
  });
  licDimEl?.addEventListener('click', () => closeLicensesModal());
  confirmDimEl?.addEventListener('click', () => finishConfirm(false));

  return {
    open,
    close,
    isOpen: () => isOpen || licOpen,
    handleKeyDown,
    setUpdateInfo(info) {
      if (info) updateInfo = info;
      if (isOpen && activeTab === 'info') renderBody();
    },
    setNetStatus(status) {
      if (status) netStatus = status;
      if (isOpen && activeTab === 'info') renderBody();
    },
    setFastIndex(status) {
      if (sState && status) sState.fastIndex = status;
      if (compState && status) compState.fastIndex = status;
      if (isOpen && (activeTab === 'index' || activeTab === 'general')) renderBody();
    },
    setComponents(nextComp) {
      if (!nextComp) return;
      compState = nextComp;
      if (sState && nextComp.fastIndex) sState.fastIndex = nextComp.fastIndex;
      if (isOpen && activeTab === 'general') renderBody();
    },
  };
}
