// 설치본에 묶이는 구성 요소의 라이선스를 모은다: node scripts/make-notices.mjs
// 결과: app/licenses/LICENSE-AGPL-3.0.txt, THIRD-PARTY-NOTICES.txt, components.json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'app', 'licenses');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const texts = [];
const textIndex = new Map();
const addText = text => {
  const body = text.replace(/\r\n?/g, '\n').trim();
  const key = crypto.createHash('sha1').update(body.replace(/\s+/g, ' ')).digest('hex');
  if (!textIndex.has(key)) { textIndex.set(key, texts.length); texts.push(body); }
  return textIndex.get(key);
};
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice|unlicense)(?:[-_.].*)?$/i;
const licenseFiles = dir => {
  try {
    return fs.readdirSync(dir).filter(name => LICENSE_FILE.test(name) && fs.statSync(path.join(dir, name)).isFile()).sort();
  } catch { return []; }
};
const readTexts = (dir, names) => names.map(name => addText(fs.readFileSync(path.join(dir, name), 'utf8')));

const MIT = owner => `MIT License\n\nCopyright (c) ${owner}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const ZLIB = `zlib/libpng License\n\nThis software is provided 'as-is', without any express or implied warranty. In no event will the authors be held liable for any damages arising from the use of this software.\n\nPermission is granted to anyone to use this software for any purpose, including commercial applications, and to alter it and redistribute it freely, subject to the following restrictions:\n\n1. The origin of this software must not be misrepresented; you must not claim that you wrote the original software. If you use this software in a product, an acknowledgment in the product documentation would be appreciated but is not required.\n\n2. Altered source versions must be plainly marked as such, and must not be misrepresented as being the original software.\n\n3. This notice may not be removed or altered from any source distribution.`;

const components = [];
const jsPackage = (name, kind, fallback) => {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  let ids = readTexts(dir, licenseFiles(dir));
  if (!ids.length && fs.existsSync(path.join(dir, 'dist'))) ids = readTexts(path.join(dir, 'dist'), licenseFiles(path.join(dir, 'dist')));
  if (!ids.length && fallback) ids = [addText(fallback)];
  if (!ids.length) throw new Error(`${name}: 라이선스 전문을 찾지 못했습니다`);
  components.push({ name: meta.name, version: meta.version, license: meta.license, kind, texts: ids });
};
jsPackage('mupdf', 'PDF 엔진');
jsPackage('pretendard', '글꼴');
jsPackage('@fluentui/svg-icons', '아이콘', MIT('Microsoft Corporation'));

// Rust: Windows 대상의 일반 의존성만(빌드·개발용 제외)
const cargo = process.env.CARGO || 'cargo';
const meta = JSON.parse(execFileSync(cargo, ['metadata', '--format-version', '1', '--offline', '--filter-platform', 'x86_64-pc-windows-msvc'],
  { cwd: path.join(root, 'src-tauri'), maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }));
const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]));
const packages = new Map(meta.packages.map(p => [p.id, p]));
const seen = new Set();
const queue = [meta.resolve.root];
while (queue.length) {
  const id = queue.shift();
  for (const dep of nodes.get(id)?.deps || []) {
    if (!dep.dep_kinds.some(k => k.kind === null) || seen.has(dep.pkg)) continue;
    seen.add(dep.pkg);
    queue.push(dep.pkg);
  }
}
const rust = [...seen].map(id => packages.get(id)).filter(p => p && p.source).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const missing = [];
for (const p of rust) {
  const dir = path.dirname(p.manifest_path);
  const names = licenseFiles(dir);
  if (p.license_file && !names.includes(path.basename(p.license_file))) names.push(path.relative(dir, path.resolve(dir, p.license_file)));
  const ids = readTexts(dir, names);
  if (!ids.length) missing.push(p.name);
  components.push({ name: p.name, version: p.version, license: p.license || '(파일 참조)', kind: 'Rust 라이브러리', texts: ids });
}
components.push({ name: 'NSIS', version: '', license: 'Zlib', kind: '설치 프로그램', texts: [addText('NSIS (Nullsoft Scriptable Install System)\n\n' + ZLIB)] });

fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(out, 'LICENSE-AGPL-3.0.txt'));
const { githubRepo = '' } = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'updater.json'), 'utf8'));
const app = { name: '팔공PDF', version: pkg.version, license: 'AGPL-3.0-or-later', source: githubRepo ? `https://github.com/${githubRepo}` : '' };
fs.writeFileSync(path.join(out, 'components.json'), JSON.stringify({ app, components, texts }));
const rule = '='.repeat(72);
const lines = [`${app.name} ${app.version} — 제3자 구성 요소 고지`, '',
  `${app.name}은(는) ${app.license} 라이선스로 배포됩니다(LICENSE-AGPL-3.0.txt).` + (app.source ? ` 소스 코드: ${app.source}` : ''),
  '아래 구성 요소가 설치본에 함께 들어 있습니다.', ''];
for (const c of components) lines.push(`- ${c.name}${c.version ? ' ' + c.version : ''} (${c.kind}) — ${c.license}` + (c.texts.length ? ` [전문 ${c.texts.map(i => '#' + (i + 1)).join(', ')}]` : ' [전문: 같은 라이선스의 다른 전문 참조]'));
texts.forEach((t, i) => lines.push('', rule, `전문 #${i + 1}`, rule, '', t));
fs.writeFileSync(path.join(out, 'THIRD-PARTY-NOTICES.txt'), lines.join('\n') + '\n');
console.log(`라이선스 고지: 구성 요소 ${components.length}개, 전문 ${texts.length}개` + (missing.length ? `, 전문 파일 없는 Rust 라이브러리 ${missing.length}개(${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''})` : ''));
