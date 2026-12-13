// 엔진 워커 호출 래퍼. 렌더 요청은 우선순위 큐로 한 번에 하나씩만 보내 최신 화면을 먼저 그린다.
// 묶은 판(Tauri 설치본)은 <meta name="onpdf-worker">로 묶은 워커 파일을 알려 준다. 위치는 문서 기준이다.
import { toastError } from '../ui.js';
import { telemetry } from '../telemetry.js';

const WORKER_META = globalThis.document?.querySelector('meta[name="onpdf-worker"]');
const WORKER_URL = WORKER_META ? new URL(WORKER_META.content, document.baseURI) : new URL('./worker.js', import.meta.url);
const WATCHDOG_MS = 90_000;
const TIMEOUT_TEXT = '작업이 응답하지 않아 멈췄어요. 다시 해 주세요.';

export class Engine {
  constructor(role = 'viewer') {
    this.role = role;
    this.lastCmdCat = 'edit';
    // boot.js가 미리 띄운 워커가 있으면 넘겨받는다(파일로 시작할 때 첫 쪽을 빨리 그리기 위해).
    const early = globalThis.__ONPDF_EARLY_ENGINE;
    if (early) globalThis.__ONPDF_EARLY_ENGINE = null;
    this.worker = null;
    this.seq = 0;
    this.calls = new Map();
    this.queue = [];
    this.inflight = 0;
    this.dead = false;
    this.onIdle = null;
    this.onFatal = null;
    this.watchdog = null;
    const testTimeout = globalThis.__ONPDF_BOOT?.testWorkerTimeout;
    this.timeout = Number.isSafeInteger(testTimeout) && testTimeout > 0 && testTimeout < WATCHDOG_MS ? testTimeout : WATCHDOG_MS;
    this.ready = new Promise((res, rej) => { this._ready = res; this._fail = rej; });
    this.ready.catch(() => {});
    try { this.worker = early ? early.worker : new Worker(WORKER_URL, { type: 'module' }); }
    catch (e) { this._crash(e); return; }
    this.worker.onmessage = ev => {
      try { this._onMessage(ev.data); }
      catch (e) { this._crash(e); }
    };
    this.worker.onerror = ev => { ev.preventDefault?.(); this._crash(ev); };
    this.worker.onmessageerror = () => this._crash(new Error('워커 응답을 읽을 수 없습니다.'));
    if (early) {
      for (const m of early.msgs) this._onMessage(m);
      if (early.error) this.worker.onerror(early.error);
    }
  }

  _crash(reason) {
    telemetry?.metric('use', 'engine.worker.' + this.role);
    telemetry?.metric('use', 'engine.cmd.' + (this.lastCmdCat || 'edit'));
    telemetry?.metric('use', 'engine.res.crash');
    telemetry?.count('engine', 'fail');
    const err = Object.assign(new Error('PDF 엔진이 멈췄습니다' + (reason?.message ? ' · ' + reason.message : '')), { code: 'ENGINE_STOPPED' });
    if (reason?.error?.stack || reason?.stack) err.stack = reason.error?.stack || reason.stack;
    else if (reason?.filename) err.stack = `${err.message}\n    at ${reason.filename}:${reason.lineno}:${reason.colno}`;
    this._stop(err);
  }

  _onMessage(m) {
    if (m.ready) {
      this._ready();
      this._refreshWatchdog();
      return;
    }
    const c = this.calls.get(m.id);
    if (!c) return;
    if (m.started || m.progress !== undefined || m.part || m.activity) {
      this._refreshWatchdog();
      clearTimeout(c.watchdog);
      c.watchdog = setTimeout(() => this._timeOut(), this.timeout);
      if (m.progress !== undefined) c.onProgress?.(m.progress);
      if (m.part) c.onPart?.(m.part);
      return;
    }
    clearTimeout(c.watchdog);
    this.calls.delete(m.id);
    this._refreshWatchdog();
    if (m.ok) c.resolve(m.result);
    else {
      const e = new Error(m.error.message);
      e.code = m.error.code;
      if (typeof m.error.stack === 'string') e.stack = m.error.stack;
      c.reject(e);
    }
  }

  _refreshWatchdog() {
    clearTimeout(this.watchdog);
    this.watchdog = this.calls.size ? setTimeout(() => this._timeOut(), this.timeout) : null;
  }

  _timeOut() {
    telemetry?.metric('use', 'engine.worker.' + this.role);
    telemetry?.metric('use', 'engine.cmd.' + (this.lastCmdCat || 'edit'));
    telemetry?.metric('use', 'engine.res.timeout');
    telemetry?.count('engine', 'fail');
    const error = Object.assign(new Error(TIMEOUT_TEXT), { code: 'ENGINE_TIMEOUT' });
    this._stop(error);
    if (globalThis.document?.body) toastError(TIMEOUT_TEXT);
  }

  call(cmd, args, transfer, hooks) {
    if (this.dead) return Promise.reject(this.stopReason);
    this.lastCmdCat = cmd === 'open' ? 'open' : (cmd === 'render' || cmd === 'ocrPng') ? 'render' : 'edit';
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject, onProgress: hooks && hooks.onProgress, onPart: hooks && hooks.onPart });
      if (this.watchdog === null) this._refreshWatchdog();
      this.ready.then(() => {
        if (this.dead) return;
        try { this.worker.postMessage({ id, cmd, args }, transfer || []); }
        catch (e) { this._crash(e); }
      }, () => {});
    });
  }

  // prio: 낮을수록 먼저. 반환값의 cancel()로 아직 보내지 않은 요청을 취소한다.
  render(args, prio = 5) {
    const job = { args, prio, canceled: false, sent: false, seq: ++this.seq };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    job.promise.catch(() => {});
    if (this.dead) {
      job.cancel = () => {};
      job.reject(this.stopReason);
      return job;
    }
    job.cancel = () => {
      if (job.canceled) return;
      job.canceled = true;
      if (job.sent) {
        job.dropped = true;
        job.reject(Object.assign(new Error('취소'), { code: 'CANCELED' }));
        return;
      }
      const i = this.queue.indexOf(job);
      if (i >= 0) this.queue.splice(i, 1);
      job.reject(Object.assign(new Error('취소'), { code: 'CANCELED' }));
    };
    this.queue.push(job);
    this._pump();
    return job;
  }

  _pump() {
    if (this.inflight >= 1 || this.dead) return;
    if (!this.queue.length) { if (this.onIdle) this.onIdle(); return; }
    let best = 0;
    for (let i = 1; i < this.queue.length; i++) {
      const a = this.queue[i], b = this.queue[best];
      if (a.prio < b.prio || (a.prio === b.prio && a.seq > b.seq)) best = i;
    }
    const job = this.queue.splice(best, 1)[0];
    job.sent = true;
    this.inflight++;
    this.call('render', job.args).then(r => {
      this.inflight--;
      if (job.dropped) { try { r.bitmap.close(); } catch (e) { /* 무시 */ } } else job.resolve(r);
      this._pump();
    }, e => {
      this.inflight--;
      if (!job.dropped) job.reject(e);
      this._pump();
    });
  }

  get busy() {
    return this.inflight > 0 || this.queue.length > 0;
  }

  flush() {
    return this.call('flush');
  }

  terminate() {
    this._stop(Object.assign(new Error('취소되었습니다.'), { code: 'CANCELED' }));
  }

  _stop(err) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.watchdog);
    this.watchdog = null;
    this.stopReason = err;
    this.worker?.terminate();
    this._fail(err);
    for (const c of this.calls.values()) {
      clearTimeout(c.watchdog);
      c.reject(err);
    }
    this.calls.clear();
    for (const j of this.queue) j.reject(err);
    this.queue = [];
    if (err.code !== 'CANCELED') this.onFatal?.(err);
  }
}

// 작업 전용 사본만 넘긴다. 편집 탭의 원본과 공용 글꼴은 호출자에게 남는다.
export function jobTransfers(spec) {
  const bytes = (spec.sources || []).map(source => source.bytes);
  if (spec.ocrFont) bytes.push(spec.ocrFont);
  for (const person of spec.people || []) if (person.precropped) bytes.push(person.photoBytes);
  return [...new Set(bytes.map(value => value instanceof ArrayBuffer ? value : value?.buffer)
    .filter(buffer => buffer instanceof ArrayBuffer && buffer.byteLength))];
}

// 일회용 작업 실행. 반환: {promise, cancel}
export function runJob(cmd, spec, hooks = {}) {
  const eng = new Engine(hooks.role || 'export');
  const promise = eng.call(cmd, { spec }, jobTransfers(spec), hooks).finally(() => eng.terminate());
  return { promise, cancel: () => eng.terminate() };
}
