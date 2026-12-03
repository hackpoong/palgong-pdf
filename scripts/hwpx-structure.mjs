import { readFileSync } from 'node:fs';
import { Worker as NodeWorker } from 'node:worker_threads';

const usage = 'Usage: node scripts/hwpx-structure.mjs <pdf> <page> [--band y0,y1]';
const [pdf, pageArg, flag, bandArg, ...extra] = process.argv.slice(2);
const page = /^\d+$/.test(pageArg ?? '') ? Number(pageArg) : NaN;
const band = bandArg?.split(',').map(value => value.trim() === '' ? NaN : Number(value));
const validBand = flag === '--band' && band?.length === 2 && band.every(Number.isFinite) && band[0] <= band[1];

async function inspect() {
  const [{ mupdf }, { createEngine }, { runJob }] = await Promise.all([
    import('./testlib.mjs'), import('../app/js/engine/core.js'), import('../app/js/engine/client.js')
  ]);
  mupdf.setLog({ error() {}, warning() {} });
  const workerModule = new URL('../app/js/engine/worker.js', import.meta.url);
  const nodeMupdf = new URL('../node_modules/mupdf/dist/mupdf.js', import.meta.url);
  // Use the same browser-worker adapter and MuPDF resolution as trial-new.mjs.
  const bootstrap = `
    import { parentPort } from 'node:worker_threads';
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(s, c, n) {
      return s === '../../vendor/mupdf/mupdf.js' ? { url: ${JSON.stringify(nodeMupdf.href)}, shortCircuit: true } : n(s, c);
    } });
    globalThis.__hwpxTrace = Object.assign(
      event => parentPort.postMessage({ structureTrace: event }), { band: ${JSON.stringify(band)} }
    );
    globalThis.self = { postMessage: (d, t) => parentPort.postMessage(d, t) };
    await import(${JSON.stringify(workerModule.href)});
    parentPort.on('message', data => self.onmessage({ data }));
  `;

  globalThis.Worker = class {
    constructor() {
      this.worker = new NodeWorker(new URL('data:text/javascript,' + encodeURIComponent(bootstrap)));
      this.worker.on('message', data => {
        if (data.structureTrace) process.stdout.write(JSON.stringify({ ...data.structureTrace, page }) + '\n');
        else this.onmessage({ data });
      });
      this.worker.on('messageerror', error => this.onmessageerror(error));
      this.worker.on('error', error => this.onerror(error));
    }
    postMessage(data, transfer) { this.worker.postMessage(data, transfer); }
    terminate() { this.worker.terminate(); }
  };

  let bytes;
  try { bytes = readFileSync(pdf); }
  catch { process.stderr.write('Could not read the input PDF.\n'); return 1; }
  const id = 'input';
  const source = { id, kind: 'pdf', bytes: Uint8Array.from(bytes) };
  const engine = createEngine(mupdf);
  const { sizes } = engine.addSource(id, source);
  engine.dropSource(id);
  if (page > sizes.length / 2) {
    process.stderr.write(`Page is out of range (1–${sizes.length / 2}).\n`);
    return 2;
  }
  const idx = page - 1;
  const pages = [{ src: id, idx, w: sizes[idx * 2], h: sizes[idx * 2 + 1], rot: 0, marks: [] }];
  await runJob('hwpx', { sources: [source], pages, main: id }, {}).promise;
  return 0;
}

if (!pdf || !Number.isSafeInteger(page) || page < 1 || extra.length || (flag !== undefined && !validBand)) {
  process.stderr.write(usage + '\n');
  process.exitCode = 2;
} else {
  try { process.exitCode = await inspect(); }
  catch {
    // Engine errors can contain input paths or PDF metadata.
    process.stderr.write('HWPX structure conversion failed.\n');
    process.exitCode = 1;
  }
}
