'use strict';
// 앱 아이콘 만들기: electron scripts/make-icon.js → build/icon.png (512px)
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const font = pathToFileURL(path.join(root, 'app', 'fonts', 'PretendardVariable.woff2')).toString();
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:P;font-weight:45 920;src:url('${font}') format('woff2-variations')}
html,body{margin:0;width:512px;height:512px;background:transparent;overflow:hidden}
.i{position:absolute;inset:16px;border-radius:108px;background:linear-gradient(140deg,#2a97ea 0%,#0f6cbd 55%,#0b4f8f 100%);box-shadow:inset 0 -10px 24px rgba(0,0,0,.18), inset 0 6px 14px rgba(255,255,255,.22)}
.p{position:absolute;left:112px;top:84px;width:288px;height:344px;border-radius:26px;background:#fff;box-shadow:0 10px 26px rgba(0,0,0,.22)}
.p:after{content:'';position:absolute;right:0;top:0;border-style:solid;border-width:0 76px 76px 0;border-color:transparent #0f6cbd #cfe4f7 transparent;border-radius:0 0 0 18px}
.t{position:absolute;left:112px;top:150px;width:288px;text-align:center;font:800 190px/1 P,'Malgun Gothic',sans-serif;color:#0f6cbd;letter-spacing:-6px}
.s{position:absolute;left:112px;top:352px;width:288px;text-align:center;font:800 52px/1 P,'Segoe UI',sans-serif;color:#c42b1c;letter-spacing:3px}
</style></head><body><div class="i"></div><div class="p"></div><div class="t">온</div><div class="s">PDF</div></body></html>`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const dir = path.join(root, 'build');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'icon.html');
  fs.writeFileSync(file, html);
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  await win.loadFile(file);
  await win.webContents.executeJavaScript('document.fonts.ready.then(() => new Promise(r => setTimeout(r, 400)))');
  const img = await win.webContents.capturePage();
  const png = img.resize({ width: 512, height: 512 }).toPNG();
  fs.writeFileSync(path.join(dir, 'icon.png'), png);
  fs.unlinkSync(file);
  console.log('icon.png', png.length, img.getSize());
  app.quit();
});
