import { Engine, jobTransfers } from '../engine/client.js';

export function runHwpxJob(spec, { onProgress, onOcr }) {
  const engine = new Engine();
  let cancel, canceled = false;
  const stopped = new Promise((_, reject) => {
    cancel = () => {
      canceled = true;
      reject(Object.assign(new Error('취소되었습니다.'), { code: 'CANCELED' }));
    };
  });
  const call = (cmd, args, transfer, progress) => engine.call(cmd, args, transfer, { onProgress: progress });
  const run = async () => {
    const pending = await call('hwpxPrepare', { spec }, jobTransfers(spec), p => onProgress(p * 0.2));
    const ocr = window.native.ocr;
    const recognized = [];
    let available = null;
    for (const [i, index] of pending.entries()) {
      if (canceled || available === false) break;
      onOcr(0.2 + 0.45 * i / pending.length, index);
      if (available === null) {
        const status = await ocr?.available().catch(() => null);
        available = !!status?.available;
        if (canceled || !available) break;
      }
      const { bytes, scale } = await call('hwpxScan', { index });
      const result = await ocr.recognize(bytes.buffer).catch(() => null);
      if (canceled) return;
      if (result?.available === false) available = false;
      if (!result?.ok) continue;
      const lines = result.lines.map(line => line.words.filter(word =>
        word.text?.trim() && word.w > 0 && word.h > 0
      ).map(({ text, x, y, w, h }) => ({ text, rect: [x, y, x + w, y + h].map(v => v / scale) })))
        .filter(line => line.length);
      if (lines.length) recognized.push([index, { lines, angle: result.angle }]);
    }
    if (canceled) return;
    const base = pending.length ? 0.65 : 0.2;
    return call('hwpxFinish', { recognized }, undefined, p => onProgress(base + (1 - base) * p));
  };
  return { cancel, promise: Promise.race([run(), stopped]).finally(() => engine.terminate()) };
}
