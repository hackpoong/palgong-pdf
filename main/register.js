'use strict';
// Windows 등록: PDF 연결 후보, 기본 앱 목록, 탐색기 우클릭 메뉴.
// 모두 현재 사용자(HKCU)에만 쓴다. 기본 앱 지정 자체는 Windows 설정 화면에서 사용자가 고른다.
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { shell } = require('electron');
// 제거 프로그램을 실행하기 전에 app.asar 파일이 실제로 있는지 확인한다.
let rawFs = fs;
try { rawFs = require('original-fs'); } catch (e) { /* Electron 밖(시험)에서는 보통 fs */ }

const PROG = 'ONpdf.Document';
const CLS = 'HKCU\\Software\\Classes';
const CAPS = 'HKCU\\Software\\ONpdf\\Capabilities';
const VERBS = [
  ['ONpdfMerge', '온PDF로 병합', '--merge', ['.hwp', '.hwpx', '.pdf']],
  ['ONpdfToPdf', 'PDF로 변환', '--to-pdf', ['.hwp', '.hwpx']],
  ['ONpdfCompress', 'PDF 압축하기', '--compress', ['.pdf']]
];

function verbKey(ext, key) {
  return `${CLS}\\SystemFileAssociations\\${ext}\\shell\\${key}`;
}

// 시험용: ONPDF_REG_DRYRUN=파일 이면 레지스트리 대신 그 파일에 명령을 적는다.
function reg(args) {
  const dry = process.env.ONPDF_REG_DRYRUN;
  if (dry) {
    try { fs.appendFileSync(dry, JSON.stringify(args) + '\n'); } catch (e) { /* 무시 */ }
    return Promise.resolve({ ok: true, out: '' });
  }
  return new Promise(resolve => {
    execFile('reg.exe', args, { windowsHide: true, encoding: 'utf8' }, (err, out) => resolve({ ok: !err, out: String(out || '') }));
  });
}

async function register(exe) {
  const q = `"${exe}"`;
  const cmds = [
    ['add', `${CLS}\\${PROG}`, '/ve', '/d', 'PDF 문서', '/f'],
    ['add', `${CLS}\\${PROG}`, '/v', 'FriendlyTypeName', '/d', 'PDF 문서', '/f'],
    ['add', `${CLS}\\${PROG}\\DefaultIcon`, '/ve', '/d', `${q},0`, '/f'],
    ['add', `${CLS}\\${PROG}\\shell\\open\\command`, '/ve', '/d', `${q} "%1"`, '/f'],
    ['add', `${CLS}\\.pdf\\OpenWithProgids`, '/v', PROG, '/t', 'REG_NONE', '/f'],
    ['add', `${CLS}\\Applications\\ONpdf.exe`, '/v', 'FriendlyAppName', '/d', '온PDF', '/f'],
    ['add', `${CLS}\\Applications\\ONpdf.exe\\SupportedTypes`, '/v', '.pdf', '/d', '', '/f'],
    ['add', `${CLS}\\Applications\\ONpdf.exe\\shell\\open\\command`, '/ve', '/d', `${q} "%1"`, '/f'],
    ['add', CAPS, '/v', 'ApplicationName', '/d', '온PDF', '/f'],
    ['add', CAPS, '/v', 'ApplicationDescription', '/d', 'PDF 보기·페이지 편집·마스킹 도구', '/f'],
    ['add', CAPS, '/v', 'ApplicationIcon', '/d', `${q},0`, '/f'],
    ['add', `${CAPS}\\FileAssociations`, '/v', '.pdf', '/d', PROG, '/f'],
    ['add', 'HKCU\\Software\\RegisteredApplications', '/v', 'ONpdf', '/d', 'Software\\ONpdf\\Capabilities', '/f']
  ];
  for (const [key, label, flag, exts] of VERBS) {
    for (const ext of exts) {
      const k = verbKey(ext, key);
      cmds.push(
        ['add', k, '/v', 'MUIVerb', '/d', label, '/f'],
        ['add', k, '/v', 'Icon', '/d', `${q},0`, '/f'],
        ['add', k, '/v', 'MultiSelectModel', '/d', 'Player', '/f'],
        ['add', `${k}\\command`, '/ve', '/d', `${q} ${flag} "%1"`, '/f']);
    }
  }
  let ok = true;
  for (const c of cmds) ok = (await reg(c)).ok && ok;
  return ok;
}

async function unregister() {
  const cmds = [
    ['delete', `${CLS}\\${PROG}`, '/f'],
    ['delete', `${CLS}\\.pdf\\OpenWithProgids`, '/v', PROG, '/f'],
    ['delete', `${CLS}\\Applications\\ONpdf.exe`, '/f'],
    ['delete', 'HKCU\\Software\\ONpdf', '/f'],
    ['delete', 'HKCU\\Software\\RegisteredApplications', '/v', 'ONpdf', '/f']
  ];
  for (const [key, , , exts] of VERBS) {
    for (const ext of exts) cmds.push(['delete', verbKey(ext, key), '/f']);
  }
  for (const c of cmds) await reg(c);
  return true;
}

async function isDefault() {
  if (process.env.ONPDF_REG_DRYRUN) return false;
  const r = await reg(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice', '/v', 'ProgId']);
  return r.ok && /ONpdf/i.test(r.out);
}

function openDefaultsPage() {
  if (process.env.ONPDF_REG_DRYRUN) return Promise.resolve(true);
  return shell.openExternal('ms-settings:defaultapps?registeredAppUser=ONpdf').then(() => true, () => shell.openExternal('ms-settings:defaultapps').then(() => true, () => false));
}

function kind(app) {
  return app.isPackaged ? 'installed' : 'dev';
}

// NSIS 제거 프로그램이 있으면 실행하고, 없으면 Windows 연결만 해제한다.
async function selfUninstall() {
  const dir = path.dirname(process.execPath);
  if (!rawFs.existsSync(path.join(dir, 'resources', 'app.asar')) || !/onpdf/i.test(path.basename(process.execPath))) throw new Error('설치된 온PDF가 아닙니다.');
  const nsis = fs.readdirSync(dir).find(f => /^Uninstall .*\.exe$/i.test(f));
  if (nsis) {
    spawn(path.join(dir, nsis), [], { detached: true, stdio: 'ignore' }).unref();
    return 'nsis';
  }
  await unregister();
}

module.exports = { register, unregister, isDefault, openDefaultsPage, kind, selfUninstall };
