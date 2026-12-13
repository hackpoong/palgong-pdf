// Tauri 설치본 빌드: 웹 자산 준비 → tauri build → dist-tauri에 설치본 복사
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriCli = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(root, 'src-tauri', process.env.CARGO_TARGET_DIR)
  : path.join(root, 'src-tauri', 'target');
const nsisDir = path.join(targetDir, 'release', 'bundle', 'nsis');
const distDir = process.env.ONPDF_DIST_DIR || path.join(root, 'dist-tauri');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const targetSetup = path.join(distDir, process.env.ONPDF_SETUP_NAME || `PalgongPDF-Setup-${version}.exe`);
const { githubRepo } = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'updater.json'), 'utf8'));
if (typeof githubRepo !== 'string' || (githubRepo !== '' && !/^[\w.-]+\/[\w.-]+$/.test(githubRepo))) {
  throw new Error('updater.json의 githubRepo에는 owner/repo를 넣어 주세요.');
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

run(process.execPath, [path.join(root, 'scripts', 'make-notices.mjs')]);
run(process.execPath, [path.join(root, 'scripts', 'prepare-tauri.mjs')]);

const cargo = process.env.CARGO || 'cargo';
run(cargo, ['build', '--release', '--offline', '--manifest-path', path.join(root, 'crates', 'index-svc', 'Cargo.toml')]);
const indexSvcBin = path.join(root, 'crates', 'index-svc', 'target', 'release', 'PalgongIndexSvc.exe');
if (!fs.existsSync(indexSvcBin)) {
  throw new Error(`빠른 색인 서비스 실행 파일을 찾지 못했습니다: ${indexSvcBin}`);
}
const indexSvcBytes = fs.statSync(indexSvcBin).size;
console.log(`PalgongIndexSvc.exe 빌드 완료: ${(indexSvcBytes / 1048576).toFixed(2)} MB (${indexSvcBytes} bytes)`);

const buildArgs = [tauriCli, 'build'];
const signed = Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY?.trim());
const resources = {
  '../crates/index-svc/target/release/PalgongIndexSvc.exe': 'PalgongIndexSvc.exe',
};
const hwpModule = '../vendor/hwp/FilePathCheckerModuleExample.dll';
if (fs.existsSync(path.join(root, 'src-tauri', hwpModule))) {
  resources[hwpModule] = 'hwp/FilePathCheckerModuleExample.dll';
}
const bundle = { createUpdaterArtifacts: signed, resources };
const endpoints = githubRepo ? [`https://github.com/${githubRepo}/releases/latest/download/latest.json`] : [];
buildArgs.push('--config', JSON.stringify({ bundle, plugins: { updater: { endpoints } } }));
run(process.execPath, buildArgs);

if (!fs.existsSync(nsisDir)) {
  throw new Error(`NSIS 출력 폴더를 찾지 못했습니다: ${nsisDir}`);
}
const setups = fs.readdirSync(nsisDir)
  .filter(name => name.startsWith(`팔공PDF_${version}_`) && name.endsWith('-setup.exe'))
  .map(name => ({ name, path: path.join(nsisDir, name), mtime: fs.statSync(path.join(nsisDir, name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);

if (!setups.length) {
  throw new Error(`NSIS 설치 파일을 찾지 못했습니다: ${nsisDir}`);
}

fs.mkdirSync(distDir, { recursive: true });
const bytes = fs.statSync(setups[0].path).size;
if (bytes >= 43_000_000) throw new Error('설치본이 43 MB 제한을 초과했습니다.');
fs.copyFileSync(setups[0].path, targetSetup);
if (signed) fs.copyFileSync(`${setups[0].path}.sig`, `${targetSetup}.sig`);
console.log(`설치본 복사 완료: ${targetSetup} (${(bytes / 1048576).toFixed(2)} MB, ${bytes} bytes)`);
