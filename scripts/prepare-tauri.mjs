// Tauri 웹 자산 준비: build-web/ = app/ 사본 + vendor/mupdf/ (*.js, *.wasm)
// 시작을 빠르게 하려고 화면 코드와 엔진 워커 코드를 esbuild로 각각 한 파일로 묶는다.
//  - build-web/js/app.bundle.js (native-tauri.js + app.js 와 그 import 전부)
//  - build-web/js/engine/worker.bundle.js (mupdf는 묶지 않고 vendor/mupdf를 그대로 부른다)
//  - build-web/index.html = 묶은 판, index-modules.html = 묶지 않은 원래 판(비교 측정용, ONPDF_PAGE=modules)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(root, 'app');
const mupdfDir = path.join(root, 'node_modules', 'mupdf', 'dist');
const outDir = path.join(root, 'build-web');
const outMupdf = path.join(outDir, 'vendor', 'mupdf');

fs.rmSync(outDir, { recursive: true, force: true });
fs.cpSync(appDir, outDir, { recursive: true });
fs.mkdirSync(outMupdf, { recursive: true });

for (const name of fs.readdirSync(mupdfDir)) {
  if (!/\.(js|wasm)$/i.test(name)) continue;
  fs.copyFileSync(path.join(mupdfDir, name), path.join(outMupdf, name));
}

const common = { bundle: true, format: 'esm', minify: true, target: 'chrome120', legalComments: 'none', logLevel: 'warning' };
// 워커는 vendor/mupdf/mupdf.js를 묶지 않는다(WASM 경로를 import.meta.url로 찾기 때문). 출력 위치가 같은 폴더라 상대 경로가 그대로 맞는다.
const mupdfExternal = {
  name: 'mupdf-external',
  setup(b) { b.onResolve({ filter: /vendor\/mupdf\/mupdf\.js$/ }, a => ({ path: a.path, external: true })); }
};
await esbuild.build({
  ...common,
  stdin: { contents: "import './js/native-tauri.js';\nimport './js/app.js';\n", resolveDir: appDir, sourcefile: 'app-entry.js' },
  outfile: path.join(outDir, 'js', 'app.bundle.js')
});
await esbuild.build({
  ...common,
  entryPoints: [path.join(appDir, 'js', 'engine', 'worker.js')],
  outfile: path.join(outDir, 'js', 'engine', 'worker.bundle.js'),
  plugins: [mupdfExternal]
});

const html = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8');
fs.writeFileSync(path.join(outDir, 'index-modules.html'), html);
const bundled = html
  .replace('<title>', '<meta name="onpdf-worker" content="js/engine/worker.bundle.js">\n<title>')
  .replace(/<script type="module" src="js\/native-tauri\.js"><\/script>\s*<script type="module" src="js\/app\.js"><\/script>/,
    '<script type="module" src="js/app.bundle.js"></script>');
if (bundled === html || !bundled.includes('app.bundle.js')) throw new Error('index.html 구조가 바뀌어 묶은 판을 만들지 못했습니다');
fs.writeFileSync(path.join(outDir, 'index.html'), bundled);

function dirSize(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    total += ent.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}

const kb = f => (fs.statSync(path.join(outDir, f)).size / 1024).toFixed(0) + 'KB';
const bytes = dirSize(outDir);
console.log(`build-web 준비 완료: ${(bytes / 1048576).toFixed(2)} MB (${bytes} bytes) · app.bundle ${kb('js/app.bundle.js')} · worker.bundle ${kb('js/engine/worker.bundle.js')}`);
