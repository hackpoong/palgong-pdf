'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const inv = (ch, ...a) => ipcRenderer.invoke(ch, ...a);
const on = (ch, fn) => {
  const h = (e, ...a) => fn(...a);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};
on('app:startup-timing', timing => console.debug('[ONpdf 시작]', JSON.stringify(timing)));

contextBridge.exposeInMainWorld('native', {
  ready: () => inv('app:ready'),
  setState: (key, value) => inv('state:set', key, value),
  openDialog: o => inv('dialog:open', o),
  saveDialog: o => inv('dialog:save', o),
  folderDialog: o => inv('dialog:folder', o),
  write: (file, data, newOnly) => inv('fs:write', file, data, newOnly),
  stat: file => inv('fs:stat', file),
  recovery: {
    list: () => inv('recovery:list'),
    copy: (...args) => inv('recovery:copy', ...args),
    write: (id, record) => inv('recovery:write', id, record),
    read: id => inv('recovery:read', id),
    remove: id => inv('recovery:remove', id)
  },
  unique: file => inv('fs:unique', file),
  trash: file => inv('fs:trash', file),
  pathInfo: file => inv('path:info', file),
  join: (...parts) => inv('path:join', ...parts),
  special: name => inv('path:special', name),
  openPath: file => inv('shell:open', file),
  reveal: file => inv('shell:reveal', file),
  copyText: text => inv('clipboard:write', text),
  readText: () => inv('clipboard:read-text'),
  closeWindow: () => inv('win:close'),
  setTitle: t => inv('win:title', t),
  setOverlay: o => inv('win:overlay', o),
  printBegin: () => inv('print:begin'),
  printPage: (id, index, data, w, h) => inv('print:page', id, index, data, w, h),
  printRun: (id, title, sheets) => inv('print:run', id, title, sheets),
  printCancel: id => inv('print:cancel', id),
  copyImage: data => inv('clipboard:image', data),
  startDrag: (file, iconPng) => ipcRenderer.send('drag:start', file, iconPng),
  ocr: {
    available: () => inv('ocr:available'),
    recognize: png => inv('ocr:recognize', png),
    font: (bold = false) => inv('ocr:font', bold)
  },
  hwp: {
    available: () => inv('hwp:available'),
    toPdf: file => inv('hwp:to-pdf', file),
    toPdfBeside: file => inv('hwp:to-pdf-beside', file)
  },
  pickStampImage: () => inv('stamps:pick'),
  stampClipboard: hashOnly => inv('stamps:clipboard', hashOnly),
  stamps: {
    list: () => inv('stamps:list'),
    seeded: () => inv('stamps:seeded'),
    save: data => inv('stamps:save', data),
    initBuiltin: data => inv('stamps:init-builtin', data),
    setBuiltinHidden: id => inv('stamps:builtin-hidden', id),
    rename: (id, name) => inv('stamps:rename', id, name),
    remove: id => inv('stamps:remove', id),
    read: id => inv('stamps:read', id),
    setLastSize: (id, wmm) => inv('stamps:set-last-size', id, wmm)
  },
  openExternal: url => inv('shell:external', url),
  progress: p => inv('win:progress', p),
  attention: () => inv('win:attention'),
  setFullScreen: on => inv('win:fullscreen', on),
  defaultInfo: () => inv('app:default-info'),
  setDefault: () => inv('app:set-default'),
  updateInfo: () => inv('app:update-info'),
  installUpdate: () => inv('app:install-update'),
  pathForFile: f => { try { return webUtils.getPathForFile(f); } catch (e) { return ''; } },
  onOpenFiles: fn => on('app:open-files', fn),
  onVerb: fn => on('app:verb', fn),
  onFullScreen: fn => on('win:fs', fn),
  onCloseRequest: fn => on('app:close-request', fn),
  onSystemTheme: fn => on('app:system-theme', fn),
  onUpdateReady: fn => on('app:update-ready', fn),
  onWinState: fn => on('win:state', fn),
  onWinFocus: fn => on('win:focus', fn)
});
