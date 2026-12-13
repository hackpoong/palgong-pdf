import { FILE_TOO_LARGE_MESSAGE, toastError } from './ui.js';

// Tauri WebView2용 window.native 브리지.
// Electron(preload.js가 이미 window.native를 등록한 경우)에서는 아무것도 하지 않는다.
if (!window.native && window.__TAURI__) {
  const { core, event } = window.__TAURI__;
  const invoke = (cmd, args, opts) => core.invoke(cmd, args, opts).catch(err => {
    throw err instanceof Error ? err : new Error(typeof err === 'string' ? err : (err?.message || String(err)));
  });
  const on = (name, fn) => {
    let off = null;
    let canceled = false;
    event.listen(name, e => fn(e.payload)).then(u => {
      if (canceled) u();
      else off = u;
    });
    return () => {
      canceled = true;
      if (off) off();
    };
  };
  const toBytes = data => {
    if (data instanceof Uint8Array) return data;
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    return new Uint8Array(0);
  };
  const unpackEnvelope = buf => {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < 4) return null;
    const len = new DataView(buf).getUint32(0, true);
    const meta = new TextDecoder().decode(new Uint8Array(buf, 4, len));
    const bytes = buf.slice(4 + len);
    return { meta, bytes };
  };
  const fileUrl = path => 'http://onpdf-local.localhost/' + encodeURIComponent(path);

  // Tauri 창 파일 끌어놓기 이벤트 → DOM DragEvent 다리 (경로 매핑 + 도장 이미지 내용 포함)
  const dropPaths = new WeakMap();
  const IMAGE_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    bmp: 'image/bmp',
    gif: 'image/gif',
    webp: 'image/webp'
  };
  const toLogical = pos => {
    const dpr = window.devicePixelRatio || 1;
    return { x: (pos?.x || 0) / dpr, y: (pos?.y || 0) / dpr };
  };
  const targetAt = (x, y) => document.elementFromPoint(x, y) || document.body || document.documentElement;
  const makeTransfer = (paths, bytesMap) => {
    const dt = new DataTransfer();
    for (const p of paths) {
      const name = p.split(/[\\/]/).pop() || 'file';
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
      const mime = IMAGE_MIME[ext] || (ext === 'pdf' ? 'application/pdf' : '');
      const bytes = bytesMap?.get(p);
      const file = new File(bytes ? [bytes] : [], name, mime ? { type: mime } : undefined);
      dropPaths.set(file, p);
      dt.items.add(file);
    }
    return dt;
  };
  const dispatchDrag = (el, type, x, y, dt, relatedTarget = null) => {
    el.dispatchEvent(new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      relatedTarget,
      dataTransfer: dt
    }));
  };

  let dragPaths = [];
  let dragTransfer = null;
  let lastTarget = null;

  event.listen('tauri://drag-enter', e => {
    dragPaths = e.payload?.paths || [];
    dragTransfer = makeTransfer(dragPaths);
    const { x, y } = toLogical(e.payload?.position);
    const el = targetAt(x, y);
    lastTarget = el;
    dispatchDrag(el, 'dragenter', x, y, dragTransfer);
  });

  event.listen('tauri://drag-over', e => {
    const { x, y } = toLogical(e.payload?.position);
    const el = targetAt(x, y);
    const dt = dragTransfer || (dragTransfer = makeTransfer(dragPaths));
    if (el !== lastTarget) {
      dispatchDrag(el, 'dragenter', x, y, dt, lastTarget);
      if (lastTarget) dispatchDrag(lastTarget, 'dragleave', x, y, dt, el);
      lastTarget = el;
    }
    dispatchDrag(el, 'dragover', x, y, dt);
  });

  event.listen('tauri://drag-leave', () => {
    if (lastTarget) {
      dispatchDrag(lastTarget, 'dragleave', 0, 0, dragTransfer || makeTransfer(dragPaths), null);
    }
    lastTarget = null;
    dragPaths = [];
    dragTransfer = null;
  });

  event.listen('tauri://drag-drop', async e => {
    const paths = e.payload?.paths || dragPaths;
    const { x, y } = toLogical(e.payload?.position);
    let el = targetAt(x, y);
    let bytesMap = null;
    const oversized = new Set();
    if (el.closest('.stamp-stage, .rp-inner')) {
      bytesMap = new Map();
      await Promise.all(paths.map(async p => {
        const dot = p.lastIndexOf('.');
        const ext = dot > 0 ? p.slice(dot + 1).toLowerCase() : '';
        if (!IMAGE_MIME[ext]) return;
        try {
          const res = await fetch(fileUrl(p));
          if (res.ok) bytesMap.set(p, await res.arrayBuffer());
          else if (res.status === 413) oversized.add(p);
        } catch (err) { /* 읽기 실패 시 빈 File로 둔다 */ }
      }));
      if (oversized.size) {
        toastError(FILE_TOO_LARGE_MESSAGE);
        if (paths.every(p => oversized.has(p))) {
          if (lastTarget) dispatchDrag(lastTarget, 'dragleave', x, y, dragTransfer || makeTransfer(paths));
          lastTarget = null;
          dragPaths = [];
          dragTransfer = null;
          return;
        }
      }
      el = targetAt(x, y);
    }
    const dt = bytesMap ? makeTransfer(paths.filter(p => !oversized.has(p)), bytesMap) : (dragTransfer || makeTransfer(paths));
    if (el !== lastTarget) {
      dispatchDrag(el, 'dragenter', x, y, dt, lastTarget);
      if (lastTarget) dispatchDrag(lastTarget, 'dragleave', x, y, dt, el);
    }
    dispatchDrag(el, 'drop', x, y, dt);
    lastTarget = null;
    dragPaths = [];
    dragTransfer = null;
  });

  const saveStamp = (cmd, data) => {
    if (!(data?.png instanceof ArrayBuffer)) {
      return Promise.reject(new Error('PNG 그림을 읽을 수 없습니다.'));
    }
    const meta = {
      id: data.id ?? null,
      name: data.name,
      textSettings: data.textSettings ?? null
    };
    return invoke(cmd, toBytes(data.png), {
      headers: { 'x-meta': encodeURIComponent(JSON.stringify(meta)) }
    });
  };

  window.native = {
    ready: () => invoke('app_ready'),
    migrationDefaultPdf: shown => invoke('migration_default_pdf', { shown }),
    showWindow: () => invoke('app_show'),
    debugTiming: payload => invoke('debug_timing', { payload }),
    telemetryEnvironment: () => invoke('telemetry_environment'),
    drainNativeTelemetry: () => invoke('telemetry_drain_native'),
    finderTelemetryStats: () => invoke('telemetry_finder_stats'),
    setState: (key, value) => invoke('state_set', { key, value }),
    openDialog: o => invoke('dialog_open', { o: o || null }),
    saveDialog: o => invoke('dialog_save', { o: o || null }),
    folderDialog: o => invoke('dialog_folder', { o: o || null }),
    write: (file, data, newOnly = false, besideSource) => invoke('fs_write', toBytes(data), {
      headers: { 'x-file': encodeURIComponent(file), ...(newOnly ? { 'x-new-only': '1' } : {}),
        ...(besideSource ? { 'x-beside-source': encodeURIComponent(besideSource) } : {}) }
    }),
    stat: file => invoke('fs_stat', { file }),
    gwannaeDocs: {
      list: () => invoke('gwannae_docs_list'),
      write: record => invoke('gwannae_docs_write', { record })
    },
    unique: file => invoke('fs_unique', { file }),
    trash: file => invoke('fs_trash', { file }),
    pathInfo: file => invoke('path_info', { file }),
    join: (...parts) => invoke('path_join', { parts }),
    special: name => invoke('path_special', { name }),
    openPath: file => invoke('shell_open', { file }),
    reveal: file => invoke('shell_reveal', { file }),
    copyText: text => invoke('clipboard_write', { text: String(text || '') }),
    readText: () => invoke('clipboard_read_text'),
    closeWindow: () => invoke('win_close'),
    hideWindow: activation => invoke('win_hide', { activation }),
    setResident: on => invoke('app_set_resident', { on: !!on }),
    residentStatus: () => invoke('resident_status'),
    finderEnabled: () => invoke('suite_finder_enabled'),
    openFinder: q => invoke('suite_finder_open', { q: q || null }),
    getComponents: () => invoke('suite_get_components'),
    applyComponent: (key, value) => invoke('suite_apply_component', { key, value: !!value }),
    enableFastIndex: () => invoke('suite_enable_fast_index'),
    retryFastIndex: () => invoke('suite_retry_fast_index'),
    residentReady: () => invoke('resident_ready'),
    residentReduced: (request, stage) => invoke('resident_reduced', { request, stage }),
    bindResident: listeners => Promise.all(Object.entries(listeners).map(([name, fn]) => event.listen(name, e => fn(e.payload)))),
    setTitle: t => invoke('win_title', { t: t || '' }),
    setOverlay: o => invoke('win_overlay', { o: o || {} }),
    printUi: firstSheet => invoke('print_ui', { firstSheet: firstSheet ?? null }),
    printDirect: printer => invoke('print_direct', { printer: printer ?? null }),
    printersList: () => invoke('printers_list'),
    copyImage: data => invoke('clipboard_image', toBytes(data)),
    dragImage: (name, image, thumbnail) => {
      const bytes = new Uint8Array(thumbnail.length + image.length);
      bytes.set(thumbnail);
      bytes.set(image, thumbnail.length);
      return invoke('drag_start', bytes, {
        headers: { 'x-name': encodeURIComponent(name), 'x-thumbnail-len': String(thumbnail.length) }
      });
    },
    ocr: {
      available: () => invoke('ocr_available'),
      recognize: png => invoke('ocr_recognize', toBytes(png)),
      font: async (bold = false) => new Uint8Array(await invoke('ocr_font', { bold }))
    },
    hwp: {
      available: () => invoke('hwp_available'),
      toPdf: (file, request, onProgress) => invoke('hwp_to_pdf', { file, request, progress: new core.Channel(onProgress || (() => {})) }),
      toPdfBeside: (file, request, onProgress) => invoke('hwp_to_pdf_beside', { file, request, progress: new core.Channel(onProgress || (() => {})) }),
      cancel: request => invoke('hwp_cancel', { request })
    },
    pickStampImage: async () => {
      const buf = await invoke('stamps_pick');
      const env = unpackEnvelope(buf);
      if (!env) return null;
      return { name: env.meta, bytes: env.bytes };
    },
    stampClipboard: async hashOnly => {
      const buf = await invoke('stamps_clipboard', { hashOnly: !!hashOnly });
      const env = unpackEnvelope(buf);
      if (!env) return null;
      const meta = JSON.parse(env.meta);
      return hashOnly ? { hash: meta.hash } : { type: meta.type, bytes: env.bytes, hash: meta.hash };
    },
    stamps: {
      list: () => invoke('stamps_list'),
      seeded: () => invoke('stamps_seeded'),
      save: data => saveStamp('stamps_save', data),
      initBuiltin: data => saveStamp('stamps_init_builtin', data),
      rename: (id, name) => invoke('stamps_rename', { id, name }),
      remove: id => invoke('stamps_remove', { id }),
      read: id => invoke('stamps_read', { id }),
      setLastSize: (id, wmm) => invoke('stamps_set_last_size', { id, wmm })
    },
    openExternal: url => invoke('shell_external', { url }),
    progress: p => invoke('win_progress', { p: typeof p === 'number' ? p : null }),
    attention: () => invoke('win_attention'),
    setFullScreen: on => invoke('win_fullscreen', { on: !!on }),
    defaultInfo: () => invoke('app_default_info'),
    setDefault: () => invoke('app_set_default'),
    updateInfo: () => invoke('app_update_info'),
    checkUpdate: () => invoke('app_check_update'),
    installUpdate: () => invoke('app_install_update'),
    netStatus: () => invoke('app_net_status'),
    netProbe: () => invoke('app_net_probe'),
    pathForFile: f => dropPaths.get(f) || '',
    fileUrl,
    onOpenFiles: fn => on('app:open-files', fn),
    onOpenAt: fn => on('app:open-at', fn),
    onVerb: fn => on('app:verb', fn),
    onFullScreen: fn => on('win:fs', fn),
    onCloseRequest: fn => on('app:close-request', fn),
    onWinState: fn => on('win:state', fn),
    onWinFocus: fn => on('win:focus', fn),
    onComponentsChanged: fn => on('suite:components-changed', fn),
    // Tauri 판만: 제목 줄 창 버튼(화면이 직접 그림). Electron에는 없다(Windows가 그려 줌).
    caption: {
      minimize: () => invoke('win_minimize'),
      toggleMaximize: () => invoke('win_toggle_maximize'),
      isMaximized: () => invoke('win_is_maximized'),
      close: () => invoke('win_request_close'),
      snapLayouts: () => invoke('win_snap_layouts')
    }
  };
}
