import {
  DURATIONS,
  EXPECTED,
  FEATURES,
  FILE_SIZES,
  PAGE_COUNTS,
  TIMES,
  bucketCount,
  bucketFgMinutes,
  bucketRatio,
  isAllowedPerfKey,
  isAllowedUseKey
} from './telemetry-keys.js';

export { bucketCount, bucketFgMinutes, bucketRatio };

const ENDPOINT = 'https://script.google.com/macros/s/AKfycbxYHnFmWKU2m0UT94hd9nO94SopkUo7ksuI5D8JLQGcCDSoqN39YFWrKso0cWcDPxh3/exec';
const STORE = 'palgong.telemetry.days';
const ACTIVE = 'palgong.telemetry.active';
const INSTALL_VER = 'palgong.telemetry.installVer';
const FINDER_SNAP_DAY = 'palgong.telemetry.finderSnapDay';
const DAILY_META = 'palgong.telemetry.daily';
const CELL_LIMIT = 2800;
const MAX_POSTS_PER_HOUR = 55;
const HOUR_MS = 3600000;

const ISSUE_ERROR_TYPES = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'URIError', 'AggregateError', 'ENGINE_STOPPED', 'ENGINE_TIMEOUT'
]);
const ISSUE_MESSAGES = new Set([
  '프로그램 오류', '문서를 열 수 없습니다', 'PDF 엔진이 멈췄습니다', '변환 실패',
  '글자 인식', '이미지를 저장하지 못했습니다', '인쇄하지 못했습니다', '저장 실패'
]);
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
const increment = (obj, key, delta = 1) => {
  if (delta > 0) obj[key] = (obj[key] || 0) + delta;
};
function bucket(obj, metric, value, limits) {
  if (!Number.isFinite(value) || value < 0) return;
  const index = limits.findIndex(limit => value < limit);
  increment(obj, metric + '.' + (index < 0 ? 'max' : limits[index]));
}

function sanitizeIdent(raw) {
  if (typeof raw !== 'string') return '';
  return [...raw.trim()].filter(c => /[\p{L}\p{N}._-]/u.test(c)).slice(0, 64).join('');
}

function sanitizeNet(net) {
  if (!net || typeof net !== 'object') return undefined;
  const okVal = v => v === 'ok' || v === 'no' || v === 'unknown' ? v : 'unknown';
  return { update: okVal(net.update), report: okVal(net.report) };
}

export function safeEnvironment(info, scale) {
  const env = {};
  for (const key of ['windows', 'webview2', 'hwp']) {
    if (/^\d{1,6}(?:\.\d{1,6}){0,3}$/.test(info?.[key] || '')) env[key] = info[key];
  }
  if (['<4', '4-8', '8-16', '16-32', '32+'].includes(info?.memory)) env.memory = info.memory;
  if (Number.isFinite(scale) && scale > 0 && scale <= 10) env.scale = Math.round(scale * 100);
  if (['light', 'dark', 'system'].includes(info?.theme)) env.theme = info.theme;
  if (typeof info?.defaultPdf === 'boolean') env.defaultPdf = info.defaultPdf;
  if (typeof info?.resident === 'boolean') env.resident = info.resident;
  if (['domain', 'workgroup', 'unknown'].includes(info?.join)) env.join = info.join;
  if (['kst', 'other'].includes(info?.tz)) env.tz = info.tz;
  if (['ko', 'other'].includes(info?.locale)) env.locale = info.locale;
  if (['manual', 'auto', 'both', 'none', 'unknown'].includes(info?.proxy)) env.proxy = info.proxy;
  if (['noreg', 'otherview', 'cmd', 'nores', 'ok'].includes(info?.hwpStage)) env.hwpStage = info.hwpStage;
  const domain = sanitizeIdent(info?.domain);
  if (domain) env.domain = domain;
  const pc = sanitizeIdent(info?.pc);
  if (pc) env.pc = pc;
  const net = sanitizeNet(info?.net);
  if (net) env.net = net;
  return env;
}

function filterMap(obj, allowFn) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [key, val] of Object.entries(obj)) {
    if (allowFn(key) && Number.isSafeInteger(val) && val > 0) out[key] = val;
  }
  return out;
}

function restoreDays(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row?.day) && /^\d+\.\d+\.\d+$/.test(row?.v))
    .map(({ day, v, env, use, perf }) => ({
      day,
      v,
      env: safeEnvironment(env, env?.scale / 100),
      use: filterMap(use, isAllowedUseKey),
      perf: filterMap(perf, isAllowedPerfKey)
    }));
}

function chunkObject(obj, limit = CELL_LIMIT) {
  const entries = Object.entries(obj || {}).filter(([, v]) => v !== undefined);
  if (!entries.length) return [{}];
  if (JSON.stringify(obj).length <= limit) return [{ ...obj }];
  const chunks = [];
  let current = {};
  for (const [k, v] of entries) {
    const next = { ...current, [k]: v };
    if (Object.keys(current).length > 0 && JSON.stringify(next).length > limit) {
      chunks.push(current);
      current = { [k]: v };
    } else {
      current = next;
    }
  }
  if (Object.keys(current).length > 0) chunks.push(current);
  return chunks;
}

export function splitRowPayloads(envelope, row, limit = CELL_LIMIT) {
  const envChunks = chunkObject(row.env || {}, limit);
  const useChunks = chunkObject(row.use || {}, limit);
  const perfChunks = chunkObject(row.perf || {}, limit);
  const total = Math.max(envChunks.length, useChunks.length, perfChunks.length);
  const out = [];
  for (let i = 0; i < total; i++) {
    out.push({
      ...envelope,
      day: row.day,
      v: row.v,
      env: envChunks[i] || (i === 0 ? {} : undefined),
      use: useChunks[i] || {},
      perf: perfChunks[i] || {}
    });
  }
  return out;
}

function subtractCounts(target, sent) {
  if (!target || !sent) return;
  for (const [k, v] of Object.entries(sent)) {
    if (!Number.isFinite(v) || v <= 0) continue;
    const rem = (target[k] || 0) - v;
    if (rem > 0) target[k] = rem;
    else delete target[k];
  }
}

export class Telemetry {
  constructor({ settings, version, test, issueEnabled, issueTest, saveSetting, storage, environment,
    drainNative, finderStats, literals,
    fetcher = (...args) => globalThis.fetch(...args), now = () => new Date(), schedule = idle }) {
    Object.assign(this, {
      settings, version, test, issueEnabled, issueTest, saveSetting, storage, environment,
      drainNative, finderStats, literals, fetcher, now, schedule
    });
    this.issueErrors = [];
    this.steps = [];
    this.seen = new Set();
    this.sent = new Set();
    this.generation = 0;
    this.day = localDay(now());
    this.days = this.enabled ? restoreDays(this.read(STORE, [])) : [];
    this.activeDay = this.read(ACTIVE, '');
    this.finderSnapDay = this.read(FINDER_SNAP_DAY, '');
    this.dailyMeta = this.read(DAILY_META, { day: this.day, fgMs: 0, docs: 0, flushedDay: '' });
    this.fgSince = null;
    this.statsRequests = new Set();
    this.postTimes = [];
    this.id = UUID.test(settings.telemetryId || '') ? settings.telemetryId : crypto.randomUUID();
    if (this.id !== settings.telemetryId) this.saveSetting('telemetryId', this.id);
    if (!this.enabled) {
      this.write(STORE);
      this.write(DAILY_META);
    }
  }

  get enabled() { return !this.test && this.settings.telemetryStats !== false; }
  get reportChecked() { return this.settings.telemetryErrors !== false; }
  canReportError() { return this.issueEnabled === true; }
  setIssueEnabled(on) { this.issueEnabled = !!on; }
  setNetStatus(status) {
    this.netStatus = sanitizeNet(status);
    if (this.info && typeof this.info === 'object' && this.netStatus) {
      this.info = { ...this.info, net: this.netStatus };
    }
  }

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
      this.fgSince = null;
      this.dailyMeta = { day: this.day, fgMs: 0, docs: 0, flushedDay: '' };
      this.write(STORE);
      this.write(DAILY_META);
      return;
    }
    this.requestFlush();
  }

  action(id) {
    if (!FEATURES.has(id)) return;
    this.steps.push(id);
    if (this.steps.length > 20) this.steps.shift();
  }

  _rollDailyMeta(nextDay) {
    if (!this.dailyMeta || this.dailyMeta.day !== nextDay) {
      if (this.dailyMeta?.day && this.dailyMeta.day < nextDay && this.dailyMeta.flushedDay !== this.dailyMeta.day) {
        const prevRow = this.dayRecord(this.dailyMeta.day);
        increment(prevRow.use, 'day.fg.' + bucketFgMinutes(this.dailyMeta.fgMs / 60000));
        increment(prevRow.use, 'day.docs.' + bucketCount(this.dailyMeta.docs));
      }
      this.dailyMeta = { day: nextDay, fgMs: 0, docs: 0, flushedDay: '' };
      this.write(DAILY_META, this.dailyMeta);
    }
  }

  currentDay() {
    const day = localDay(this.now());
    if (day !== this.day) {
      if (this.fgSince != null) {
        const nowMs = this.now().getTime();
        this.dailyMeta.fgMs += Math.max(0, nowMs - this.fgSince);
        this.fgSince = nowMs;
      }
      this._rollDailyMeta(day);
      this.day = day;
      this.activationDay = day;
      this.requestFlush({ incremental: true });
    }
    return day;
  }

  dayRecord(day = this.currentDay(), v = this.version) {
    let row = this.days.find(item => item.day === day && item.v === v);
    if (!row) {
      row = { day, v, env: this.env(), use: {}, perf: {} };
      this.days.push(row);
    }
    return row;
  }

  focus(isFocused) {
    if (!this.enabled) return;
    const nowMs = this.now().getTime();
    this.currentDay();
    if (isFocused) {
      this.fgSince ??= nowMs;
    } else if (this.fgSince != null) {
      this.dailyMeta.fgMs += Math.max(0, nowMs - this.fgSince);
      this.fgSince = null;
      this.write(DAILY_META, this.dailyMeta);
    }
  }

  docOpened() {
    if (!this.enabled) return;
    this.currentDay();
    this.dailyMeta.docs = (this.dailyMeta.docs || 0) + 1;
    this.write(DAILY_META, this.dailyMeta);
  }

  recordInstall(previousVersion) {
    if (!this.enabled || !this.version) return;
    const recorded = this.read(INSTALL_VER, '');
    if (recorded === this.version) return;
    const row = this.dayRecord();
    if (!previousVersion && !recorded) {
      increment(row.use, 'install.new');
    } else {
      const prev = previousVersion || recorded;
      if (prev && prev !== this.version) {
        increment(row.use, 'install.update');
        if (/^\d+\.\d+\.\d+$/.test(prev)) increment(row.use, 'from.' + prev);
      } else {
        increment(row.use, 'install.same');
      }
    }
    this.write(INSTALL_VER, this.version);
    this.write(STORE, this.days);
  }

  via(feature, source) {
    if (!this.enabled) return;
    const key = `${feature}.via.${source}`;
    if (!isAllowedUseKey(key)) return;
    increment(this.dayRecord().use, key);
    this.write(STORE, this.days);
  }

  panel(name, action) {
    if (!this.enabled) return;
    const key = `${name}.panel.${action}`;
    if (!isAllowedUseKey(key)) return;
    increment(this.dayRecord().use, key);
    this.write(STORE, this.days);
  }

  docKind(kind) {
    if (!this.enabled) return;
    const key = `doc.kind.${kind}`;
    if (!isAllowedUseKey(key)) return;
    increment(this.dayRecord().use, key);
    this.write(STORE, this.days);
  }

  metric(group, key, delta = 1) {
    if (!this.enabled || !(delta > 0)) return;
    if (group === 'use' && isAllowedUseKey(key)) {
      increment(this.dayRecord().use, key, delta);
      this.write(STORE, this.days);
    } else if (group === 'perf' && isAllowedPerfKey(key)) {
      increment(this.dayRecord().perf, key, delta);
      this.write(STORE, this.days);
    }
  }

  ms(name, elapsed) {
    if (!this.enabled) return;
    const metricName = name.endsWith('Ms') ? name : name + 'Ms';
    const row = this.dayRecord();
    const tmp = {};
    bucket(tmp, metricName, elapsed, DURATIONS);
    for (const [k, v] of Object.entries(tmp)) {
      if (isAllowedPerfKey(k)) increment(row.perf, k, v);
    }
    this.write(STORE, this.days);
  }

  errCode(code) {
    if (!this.enabled || !EXPECTED.has(code)) return;
    increment(this.dayRecord().perf, 'err.' + code);
    this.write(STORE, this.days);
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

  env() {
    const base = safeEnvironment(this.info, globalThis.devicePixelRatio);
    if (this.netStatus && !base.net) base.net = this.netStatus;
    return base;
  }

  loadEnv() {
    const hasUseful = this.info && typeof this.info === 'object' &&
      Object.keys(this.info).some(k => k !== 'net');
    if (hasUseful) return Promise.resolve(this.info);
    this.infoPromise ||= Promise.resolve().then(() => this.environment?.()).then(info => {
      if (info && typeof info === 'object' && Object.keys(info).length > 0) {
        this.info = this.netStatus ? { net: this.netStatus, ...info } : info;
      }
      this.infoPromise = null;
      return this.info;
    }, () => { this.infoPromise = null; });
    return this.infoPromise;
  }

  start(ms, { kind = 'cold', previousVersion = null } = {}) {
    this.opened();
    if (this.enabled) {
      const row = this.dayRecord();
      bucket(row.perf, 'startupMs', ms, DURATIONS);
      increment(row.use, 'day.launch');
      if (kind === 'cold' || kind === 'install' || kind === 'resident') {
        increment(row.use, 'startup.kind.' + kind);
      }
      this.recordInstall(previousVersion);
      this.write(STORE, this.days);
    }
    if (this.enabled || this.reportChecked && !this.test) this.schedule(() => { this.loadEnv(); });
    this.requestFlush();
    this.watchDay();
    this.startHourlyTimer();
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

  startHourlyTimer() {
    if (this.test || this._hourlyTimer) return;
    this._hourlyTimer = setInterval(() => {
      if (this.enabled) this.flush({ incremental: true }).catch(() => {});
    }, HOUR_MS);
    this._hourlyTimer.unref?.();
  }

  async _drainExternal(today) {
    if (!this.enabled) return;
    const row = this.dayRecord(today);
    let changed = false;
    if (this.drainNative) {
      try {
        const native = await this.drainNative();
        for (const [k, v] of Object.entries(native?.use || {})) {
          if (isAllowedUseKey(k) && v > 0) { increment(row.use, k, v); changed = true; }
        }
        for (const [k, v] of Object.entries(native?.perf || {})) {
          if (isAllowedPerfKey(k) && v > 0) {
            if (k.endsWith('.ms_max') || k.endsWith('.secs_max')) {
              row.perf[k] = Math.max(row.perf[k] || 0, v);
            } else {
              increment(row.perf, k, v);
            }
            changed = true;
          }
        }
      } catch { /* ignore */ }
    }
    if (this.finderStats) {
      try {
        const fsData = await this.finderStats();
        if (fsData?.enabled) {
          const m = fsData.metrics || {};
          if (m.searchCount > 0) { increment(row.use, 'finder.search', m.searchCount); changed = true; }
          if (m.indexRuns > 0) {
            increment(row.use, 'finder.index.run', m.indexRuns);
            bucket(row.perf, 'finderIndexMs', m.indexMsSum / m.indexRuns, DURATIONS);
            changed = true;
          }
          if (m.largeFiles > 0) {
            increment(row.perf, 'finder.large.files', m.largeFiles);
            increment(row.perf, 'finder.large.ms_sum', m.largeMsSum);
            row.perf['finder.large.ms_max'] = Math.max(row.perf['finder.large.ms_max'] || 0, m.largeMsMax || 0);
            bucket(row.perf, 'finderLargeMs', m.largeMsSum / m.largeFiles, DURATIONS);
            changed = true;
          }
          if (m.ocrFiles > 0) {
            increment(row.perf, 'finder.ocr.files', m.ocrFiles);
            increment(row.perf, 'finder.ocr.ms_sum', m.ocrMsSum);
            row.perf['finder.ocr.ms_max'] = Math.max(row.perf['finder.ocr.ms_max'] || 0, m.ocrMsMax || 0);
            bucket(row.perf, 'finderOcrMs', m.ocrMsSum / m.ocrFiles, DURATIONS);
            changed = true;
          }
          if (m.fastScanRuns > 0) {
            increment(row.use, 'finder.fast_scan.run', m.fastScanRuns);
            increment(row.perf, 'finder.fast_scan.secs_sum', Math.max(1, Math.round((m.fastScanMsSum || 0) / 1000)));
            row.perf['finder.fast_scan.secs_max'] = Math.max(
              row.perf['finder.fast_scan.secs_max'] || 0,
              Math.max(1, Math.round((m.fastScanMsMax || 0) / 1000))
            );
            bucket(row.perf, 'finderFastScanMs', (m.fastScanMsSum || 0) / m.fastScanRuns, DURATIONS);
            changed = true;
          }
          const snap = fsData.snapshot;
          if (snap && this.finderSnapDay !== today) {
            this.finderSnapDay = today;
            this.write(FINDER_SNAP_DAY, today);
            if (['on', 'off', 'blocked', 'outdated'].includes(fsData.fastIndex)) {
              increment(row.use, `finder.fast_index.${fsData.fastIndex}`);
            }
            if (snap.totalFiles > 0) increment(row.use, 'finder.docs.total', snap.totalFiles);
            if (snap.okDocs > 0) increment(row.use, 'finder.docs.ok', snap.okDocs);
            if (snap.drmFiles > 0) increment(row.use, 'finder.docs.drm', snap.drmFiles);
            for (const [ext, cnt] of snap.extCounts || []) {
              const key = 'finder.ext.' + String(ext || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
              if (cnt > 0 && isAllowedUseKey(key)) increment(row.use, key, cnt);
            }
            if (snap.large50100 > 0) increment(row.use, 'finder.large.50_100', snap.large50100);
            if (snap.large100200 > 0) increment(row.use, 'finder.large.100_200', snap.large100200);
            if (snap.largeOver200 > 0) increment(row.use, 'finder.large.200+', snap.largeOver200);
            if (snap.scanFiles > 0) increment(row.use, 'finder.scan.files', snap.scanFiles);
            if (snap.ocrPagesSum > 0) increment(row.use, 'finder.scan.ocr_pages_sum', snap.ocrPagesSum);
            for (const [reason, cnt] of snap.errors || []) {
              const key = 'finder.err.' + reason;
              if (cnt > 0 && isAllowedPerfKey(key)) increment(row.perf, key, cnt);
            }
            changed = true;
          }
        }
      } catch { /* ignore */ }
    }
    if (changed) this.write(STORE, this.days);
  }

  _canSendWithinRateLimit() {
    const cutoff = this.now().getTime() - HOUR_MS;
    this.postTimes = this.postTimes.filter(t => t > cutoff);
    return this.postTimes.length < MAX_POSTS_PER_HOUR;
  }

  requestFlush({ incremental = false } = {}) {
    if (!this.enabled || this.scheduled) return;
    if (this.flushing) { this.flushAgain = true; return; }
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      this.flush({ incremental }).catch(() => {});
    });
  }

  async flush({ incremental = false, final = false } = {}) {
    if (!this.enabled || this.flushing) return;
    const generation = this.generation;
    this.flushing = true;
    try {
      this.day = localDay(this.now());
      const today = this.day;
      this._rollDailyMeta(today);
      if (final) {
        if (this.fgSince != null) {
          this.dailyMeta.fgMs += Math.max(0, this.now().getTime() - this.fgSince);
          this.fgSince = null;
        }
        if (this.dailyMeta.flushedDay !== today) {
          const row = this.dayRecord(today);
          increment(row.use, 'day.fg.' + bucketFgMinutes(this.dailyMeta.fgMs / 60000));
          increment(row.use, 'day.docs.' + bucketCount(this.dailyMeta.docs));
          this.dailyMeta.flushedDay = today;
        }
        this.write(DAILY_META, this.dailyMeta);
      }

      this.days = this.days.filter(({ day }) => {
        const age = dayNumber(today) - dayNumber(day);
        return age >= 0 && age <= 7;
      });
      this.write(STORE, this.days);

      await this._drainExternal(today);
      await this.loadEnv();
      if (!this.enabled || generation !== this.generation) return;
      const env = this.env();
      for (const row of this.days) {
        if (row.day === today) row.env = env;
      }
      this.write(STORE, this.days);

      const postTimeout = final ? 1200 : 8000;
      if (this.activationDay === today && this.activeDay !== today && this._canSendWithinRateLimit()) {
        const envPayloads = splitRowPayloads(this.envelope('stat'), { day: today, v: this.version, env, use: {}, perf: {} });
        if (await this.post(envPayloads[0], { timeoutMs: postTimeout })) {
          if (generation !== this.generation) return;
          this.activeDay = today;
          this.write(ACTIVE, today);
        }
      }

      const targets = this.days.filter(item => item.day < today || (incremental && item.day === today));
      for (const row of targets) {
        if (!this.enabled || generation !== this.generation) return;
        const hasData = Object.keys(row.use || {}).length > 0 || Object.keys(row.perf || {}).length > 0;
        if (!hasData) {
          if (row.day < today) this.days = this.days.filter(item => item !== row);
          continue;
        }
        const envObj = { ...this.envelope('stat'), v: row.v };
        const chunks = splitRowPayloads(envObj, row);
        for (const chunk of chunks) {
          if (!this.enabled || generation !== this.generation) return;
          if (!this._canSendWithinRateLimit()) break;
          if (await this.post(chunk, { timeoutMs: postTimeout }) && generation === this.generation) {
            subtractCounts(row.use, chunk.use);
            subtractCounts(row.perf, chunk.perf);
            this.write(STORE, this.days);
          }
        }
        const stillHasData = Object.keys(row.use || {}).length > 0 || Object.keys(row.perf || {}).length > 0;
        if (!stillHasData && row.day < today) {
          this.days = this.days.filter(item => item !== row);
          this.write(STORE, this.days);
        }
      }
    } finally {
      this.flushing = false;
      const again = this.flushAgain;
      this.flushAgain = false;
      if (again || generation !== this.generation) this.requestFlush({ incremental });
    }
  }

  envelope(type) { return { key: 'palgong-1', type, id: this.id, v: this.version }; }

  recordIssueError(error, title) {
    if (!this.issueEnabled) return;
    const type = [error?.code, error?.name].find(value => ISSUE_ERROR_TYPES.has(value)) ?? 'Error';
    const message = ISSUE_MESSAGES.has(title) ? title : '작업 중 오류가 발생했습니다.';
    this.issueErrors.unshift({ type, message });
    if (this.issueErrors.length > 5) this.issueErrors.pop();
  }

  async issueDetails() {
    await this.loadEnv();
    const env = this.env();
    return {
      version: this.version,
      windows: env.windows,
      domain: env.domain,
      pc: env.pc,
      errors: this.issueErrors.slice()
    };
  }

  postIssue(details, text) {
    if (!this.issueEnabled) return Promise.resolve(false);
    const env = {};
    if (details.windows) env.windows = details.windows;
    if (details.domain) env.domain = details.domain;
    if (details.pc) env.pc = details.pc;
    return this.post({
      ...this.envelope('error'), id: crypto.randomUUID(), msg: '문제 알리기',
      where: details.errors.map(({ type, message }) => `${type} · ${message}`).join('\n'),
      steps: [], env,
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

  async post(payload, { issue = false, timeoutMs = 8000 } = {}) {
    const stats = payload.type === 'stat';
    if (this.test && !(issue && this.issueTest) || stats && !this.enabled) return false;
    if (stats) this.postTimes.push(this.now().getTime());
    const endpoint = this.test ? '/__onpdf-test-report' : ENDPOINT;
    const request = new AbortController();
    if (stats) this.statsRequests.add(request);
    const timer = setTimeout(() => request.abort(), timeoutMs);
    try {
      const response = await this.fetcher(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, redirect: 'follow',
        credentials: 'omit', referrerPolicy: 'no-referrer', body: JSON.stringify(payload), signal: request.signal
      });
      const body = await response.json();
      return !request.signal.aborted && response.ok !== false && (!issue || response.ok) && body?.ok === true;
    } catch { return false; }
    finally { clearTimeout(timer); this.statsRequests.delete(request); }
  }
}

export let telemetry;
export function initTelemetry(options) { return telemetry = new Telemetry(options); }
