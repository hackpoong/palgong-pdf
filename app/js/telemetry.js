const ENDPOINT = 'https://script.google.com/macros/s/AKfycbxYHnFmWKU2m0UT94hd9nO94SopkUo7ksuI5D8JLQGcCDSoqN39YFWrKso0cWcDPxh3/exec';
const STORE = 'palgong.telemetry.days';
const ACTIVE = 'palgong.telemetry.active';
const FEATURES = new Set([
  'open', 'save', 'extract', 'split', 'merge', 'compress', 'img2pdf', 'hwp2pdf', 'pdf2hwpx',
  'pdf2img', 'images', 'protect', 'unlock', 'ocr', 'print', 'gwannae', 'nameplate', 'engine', 'app',
  'organize', 'watermark', 'crop', 'pnum', 'mask', 'pen', 'hl', 'ul', 'st', 'eraser', 'shape', 'textedit', 'note', 'stamp'
]);
const TIMES = new Set(['save', 'extract', 'split', 'merge', 'compress', 'img2pdf', 'hwp2pdf', 'pdf2hwpx',
  'pdf2img', 'images', 'protect', 'unlock', 'ocr', 'print', 'gwannae', 'nameplate']);
const EXPECTED = new Set(['CANCELED', 'ABORT_ERR', 'BADPDF', 'BADIMG', 'EMPTY', 'NOGLYPH', 'READ', 'ENOENT', 'EBUSY', 'EPERM',
  'EACCES', 'EROFS', 'ENOSPC', 'ENCRYPTED', 'PASSWORD', 'PASSWORD_WRONG', 'KEEP_ENCRYPTION',
  'RASTER_LIMIT', 'MEMORY_LIMIT', 'nohwp', 'open', 'canceled', 'invalid', 'exists']);
const ISSUE_ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'URIError', 'AggregateError', 'ENGINE_STOPPED', 'ENGINE_TIMEOUT']);
const ISSUE_MESSAGES = new Set(['프로그램 오류', '문서를 열 수 없습니다', 'PDF 엔진이 멈췄습니다', '변환 실패',
  '글자 인식', '이미지를 저장하지 못했습니다', '인쇄하지 못했습니다', '저장 실패']);
const DURATIONS = [250, 1000, 3000, 10000, 30000, 120000];
const FILE_SIZES = [1, 10, 50, 100, 500];
const PAGE_COUNTS = [2, 11, 51, 201, 1001];
const MIB = 1024 ** 2;
const DAY_MS = 86400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const idle = fn => globalThis.requestIdleCallback
  ? globalThis.requestIdleCallback(fn, { timeout: 3000 })
  : setTimeout(fn, 0);

export function canReport(error) {
  const msg = String(error?.message ?? error ?? '').trim();
  return !EXPECTED.has(error?.code) && error?.name !== 'AbortError' &&
    !/ResizeObserver|^(?:cancel(?:ed|led|lation)?\b)|취소(?:되었습니다|했습니다)?[.!]?$/i.test(msg);
}

function decode(text) {
  // 로컬 파일 URL과 Windows 경로의 이스케이프된 표기도 같은 방식으로 지운다.
  return text.replace(/(?:%[\da-f]{2})+/gi, part => {
    try { return decodeURIComponent(part); } catch { return part; }
  }).replace(/\\u([\da-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/\\\\/g, '\\');
}

export function scrub(value, literals = []) {
  let text = decode(String(value ?? ''));
  const known = [...new Set(literals.flatMap(v => typeof v === 'string' && v
    ? [v, decode(v), v.replaceAll('\\', '/')] : []))].sort((a, b) => b.length - a.length);
  if (known.length) text = text.replace(new RegExp(known.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi'), '[삭제]');
  return text
    .replace(/\b(?:https?|file|blob):\/{2}[^\r\n)\]>"']+/gi, url => {
      const position = url.match(/:\d+:\d+$/)?.[0] || '';
      return '[주소]' + position;
    })
    .replace(/(?:[a-z]:[\\/]|\\{1,2}[^\\/\s]+[\\/]|\/\/[^/\s]+\/)[^\r\n<>"|]*/gi, '[경로]')
    .replace(/[\p{L}\p{N}_+.!#$%&'*\/=?^`{|}~-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, '[메일]')
    .replace(/(^|[\s"'(`\[<>=:;,])[^\r\n"':<>=\\/|?*]*?[\p{L}\p{N}_)\]-]\.[\p{L}\p{N}]{1,15}(?=$|[\s"'`)\]>,:;!?]|\.(?=\s|$))/gimu, '$1[파일]')
    .replace(/\d{7,}|(?<!\d)\d(?:[- .]?\d){6,}(?!\d)/g, '[숫자]');
}

const localDay = (date = new Date()) => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
  .map(value => String(value).padStart(2, '0')).join('-');
const dayNumber = day => Date.parse(day + 'T00:00:00Z') / DAY_MS;
const increment = (obj, key) => { obj[key] = (obj[key] || 0) + 1; };
function bucket(obj, metric, value, limits) {
  if (!Number.isFinite(value) || value < 0) return;
  const index = limits.findIndex(limit => value < limit);
  increment(obj, metric + '.' + (index < 0 ? 'max' : limits[index]));
}

function safeEnvironment(info, scale) {
  const env = {};
  for (const key of ['windows', 'webview2', 'hwp']) {
    if (/^\d{1,6}(?:\.\d{1,6}){0,3}$/.test(info?.[key] || '')) env[key] = info[key];
  }
  if (['<4', '4-8', '8-16', '16-32', '32+'].includes(info?.memory)) env.memory = info.memory;
  if (Number.isFinite(scale) && scale > 0 && scale <= 10) env.scale = Math.round(scale * 100);
  return env;
}

function restoreDays(rows) {
  if (!Array.isArray(rows)) return [];
  const useKeys = [...FEATURES].flatMap(id => ['start', 'done', 'cancel'].map(result => id + '.' + result));
  const keysFor = (id, limits) => [...limits, 'max'].map(limit => id + '.' + limit);
  const perfKeys = [
    ...[...TIMES, 'startup'].flatMap(id => keysFor(id + 'Ms', DURATIONS)),
    ...keysFor('fileMiB', FILE_SIZES), ...keysFor('pages', PAGE_COUNTS),
    ...[...FEATURES].map(id => 'fail.' + id)
  ];
  const counts = (obj, keys) => Object.fromEntries(keys.flatMap(key =>
    Number.isSafeInteger(obj?.[key]) && obj[key] > 0 ? [[key, obj[key]]] : []));
  return rows.filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row?.day) && /^\d+\.\d+\.\d+$/.test(row.v))
    .map(({ day, v, env, use, perf }) => ({
      day, v, env: safeEnvironment(env, env?.scale / 100), use: counts(use, useKeys), perf: counts(perf, perfKeys)
    }));
}

export class Telemetry {
  constructor({ settings, version, test, issueEnabled, issueTest, saveSetting, storage, environment, literals,
    fetcher = (...args) => globalThis.fetch(...args), now = () => new Date(), schedule = idle }) {
    Object.assign(this, { settings, version, test, issueEnabled, issueTest, saveSetting, storage, environment, literals, fetcher, now, schedule });
    this.issueErrors = [];
    this.steps = [];
    this.seen = new Set();
    this.sent = new Set();
    this.generation = 0;
    this.day = localDay(now());
    this.days = this.enabled ? restoreDays(this.read(STORE, [])) : [];
    this.activeDay = this.read(ACTIVE, '');
    this.statsRequests = new Set();
    this.id = UUID.test(settings.telemetryId || '') ? settings.telemetryId : crypto.randomUUID();
    if (this.id !== settings.telemetryId) this.saveSetting('telemetryId', this.id);
    if (!this.enabled) this.write(STORE);
  }

  get enabled() { return !this.test && this.settings.telemetryStats !== false; }
  get reportChecked() { return this.settings.telemetryErrors !== false; }

  read(key, fallback) {
    try { return JSON.parse(this.storage?.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
  }

  write(key, value) {
    try {
      if (value === undefined) this.storage?.removeItem(key);
      else this.storage?.setItem(key, JSON.stringify(value));
    } catch { /* 저장 공간이 없어도 앱 작업은 이어 간다. */ }
  }

  setStats(enabled) {
    this.saveSetting('telemetryStats', enabled);
    this.generation++;
    if (!enabled) {
      for (const request of this.statsRequests) request.abort();
      this.days = [];
      this.write(STORE);
      return;
    }
    this.requestFlush();
  }

  action(id) {
    if (!FEATURES.has(id)) return;
    this.steps.push(id);
    if (this.steps.length > 20) this.steps.shift();
  }

  currentDay() {
    const day = localDay(this.now());
    if (day !== this.day) {
      this.day = day;
      this.requestFlush();
    }
    return day;
  }

  dayRecord() {
    const day = this.currentDay();
    let row = this.days.find(item => item.day === day);
    if (!row) {
      row = { day, v: this.version, env: this.env(), use: {}, perf: {} };
      this.days.push(row);
    }
    return row;
  }

  begin(id) {
    if (!FEATURES.has(id)) return () => {};
    this.action(id);
    if (!this.enabled) return () => {};
    const generation = this.generation, start = performance.now();
    this.count(id, 'start');
    let done = false;
    return (result, size, pages, timingId = id) => {
      if (done || generation !== this.generation || !this.enabled) return;
      done = true;
      this.count(id, result, size, pages, TIMES.has(timingId) ? performance.now() - start : null, timingId);
    };
  }

  count(id, result, size, pages, elapsed, timingId = id) {
    if (!this.enabled || !FEATURES.has(id) || !['start', 'done', 'cancel', 'fail'].includes(result)) return;
    const row = this.dayRecord();
    if (result === 'fail') increment(row.perf, 'fail.' + id);
    else increment(row.use, id + '.' + result);
    if (result === 'done') {
      bucket(row.perf, 'fileMiB', size / MIB, FILE_SIZES);
      bucket(row.perf, 'pages', pages, PAGE_COUNTS);
    }
    if (TIMES.has(timingId)) bucket(row.perf, timingId + 'Ms', elapsed ?? NaN, DURATIONS);
    this.write(STORE, this.days);
  }

  env() { return safeEnvironment(this.info, globalThis.devicePixelRatio); }

  loadEnv() {
    this.infoPromise ||= Promise.resolve().then(() => this.environment?.()).then(info => {
      this.info = info;
    }, () => {});
    return this.infoPromise;
  }

  start(ms) {
    this.opened();
    if (this.enabled) {
      bucket(this.dayRecord().perf, 'startupMs', ms, DURATIONS);
      this.write(STORE, this.days);
    }
    if (this.enabled || this.reportChecked && !this.test) this.schedule(() => { this.loadEnv(); });
    this.requestFlush();
    this.watchDay();
  }

  opened() {
    this.activationDay = this.currentDay();
    if (this.activeDay !== this.activationDay) this.requestFlush();
  }

  watchDay() {
    if (this.test) return;
    const tomorrow = this.now();
    tomorrow.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => { this.currentDay(); this.watchDay(); }, Math.max(1, tomorrow - this.now() + 100));
    timer.unref?.();
  }

  requestFlush() {
    if (!this.enabled || this.scheduled) return;
    if (this.flushing) { this.flushAgain = true; return; }
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      this.flush().catch(() => {});
    });
  }

  async flush() {
    if (!this.enabled || this.flushing) return;
    const generation = this.generation;
    this.flushing = true;
    try {
      this.day = localDay(this.now());
      const today = this.day;
      this.days = this.days.filter(({ day }) => {
        const age = dayNumber(today) - dayNumber(day);
        return age >= 0 && age <= 7;
      });
      this.write(STORE, this.days);
      await this.loadEnv();
      if (!this.enabled || generation !== this.generation) return;
      const env = this.env();
      const current = this.days.find(row => row.day === today);
      if (current) { current.env = env; this.write(STORE, this.days); }
      if (this.activationDay === today && this.activeDay !== today) {
        if (await this.post({ ...this.envelope('stat'), day: today, env, use: {}, perf: {} })) {
          if (generation !== this.generation) return;
          this.activeDay = today;
          this.write(ACTIVE, today);
        }
      }
      for (const row of this.days.filter(item => item.day < today)) {
        if (!this.enabled || generation !== this.generation) return;
        if (await this.post({ ...this.envelope('stat'), ...row }) && generation === this.generation) {
          this.days = this.days.filter(item => item !== row);
          this.write(STORE, this.days);
        }
      }
    } finally {
      this.flushing = false;
      const again = this.flushAgain;
      this.flushAgain = false;
      if (again || generation !== this.generation) this.requestFlush();
    }
  }

  envelope(type) { return { key: 'palgong-1', type, id: this.id, v: this.version }; }

  recordIssueError(error, title) {
    if (!this.issueEnabled) return;
    // 원본 오류 메시지는 문서의 글이나 파일 이름을 그대로 포함할 수 있다.
    const type = [error?.code, error?.name].find(value => ISSUE_ERROR_TYPES.has(value)) ?? 'Error';
    const message = ISSUE_MESSAGES.has(title) ? title : '작업 중 오류가 발생했습니다.';
    this.issueErrors.unshift({ type, message });
    if (this.issueErrors.length > 5) this.issueErrors.pop();
  }

  async issueDetails() {
    await this.loadEnv();
    return { version: this.version, windows: this.env().windows, errors: this.issueErrors.slice() };
  }

  postIssue(details, text) {
    if (!this.issueEnabled) return Promise.resolve(false);
    return this.post({
      ...this.envelope('error'), id: crypto.randomUUID(), msg: '문제 알리기',
      where: details.errors.map(({ type, message }) => `${type} · ${message}`).join('\n'),
      steps: [], env: details.windows ? { windows: details.windows } : {},
      note: scrub(text, this.literals?.()).slice(0, 200)
    }, { issue: true });
  }

  diagnostic(error, text, extra = []) {
    const literals = [...(this.literals?.() ?? []), ...extra];
    const msg = scrub(text ?? error?.message ?? error ?? '알 수 없는 오류', literals).slice(0, 3000);
    const where = scrub(String(error?.stack || '').split('\n').slice(0, 6).join('\n'), literals).slice(0, 3000);
    const steps = this.steps.slice(), env = this.env();
    return { key: JSON.stringify([msg, where]), payload: note => ({
      ...this.envelope('error'), msg, where, steps, env, note: scrub(note, literals).slice(0, 3000)
    }) };
  }

  async post(payload, { issue = false } = {}) {
    const stats = payload.type === 'stat';
    if (this.test && !(issue && this.issueTest) || stats && !this.enabled) return false;
    const endpoint = this.test ? '/__onpdf-test-report' : ENDPOINT;
    const request = new AbortController();
    if (stats) this.statsRequests.add(request);
    const timer = setTimeout(() => request.abort(), 8000);
    try {
      const response = await this.fetcher(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, redirect: 'follow',
        credentials: 'omit', referrerPolicy: 'no-referrer', body: JSON.stringify(payload), signal: request.signal
      });
      const body = await response.json();
      return !request.signal.aborted && (!issue || response.ok) && body?.ok === true;
    } catch { return false; }
    finally { clearTimeout(timer); this.statsRequests.delete(request); }
  }
}

export let telemetry;
export function initTelemetry(options) { return telemetry = new Telemetry(options); }
