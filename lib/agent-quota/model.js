// Pure domain constants, normalization, health thresholds, pace and redaction
// helpers for AnyMux's unified Agent Quota engine.

export const PROVIDER_CATALOG = Object.freeze([
  Object.freeze({ id: 'claude', name: 'Claude', group: 'core', supportsManualKey: false, supportsSite: false, iconKey: 'claude' }),
  Object.freeze({ id: 'codex', name: 'Codex', group: 'core', supportsManualKey: false, supportsSite: false, iconKey: 'codex' }),
  Object.freeze({ id: 'antigravity', name: 'Antigravity', group: 'core', supportsManualKey: false, supportsSite: false, iconKey: 'antigravity' }),
  Object.freeze({ id: 'gemini', name: 'Gemini', group: 'core', supportsManualKey: false, supportsSite: false, iconKey: 'gemini' }),
  Object.freeze({ id: 'qoder', name: 'Qoder', group: 'core', supportsManualKey: false, supportsSite: false, iconKey: 'qoder' }),
  Object.freeze({ id: 'enterprise', name: '集团资源池', group: 'enterprise', supportsManualKey: false, supportsSite: false, iconKey: 'enterprise' }),
  Object.freeze({ id: 'copilot', name: 'Copilot', group: 'longtail', supportsManualKey: false, supportsSite: false, iconKey: 'copilot' }),
  Object.freeze({ id: 'deepseek', name: 'DeepSeek', group: 'longtail', supportsManualKey: true, supportsSite: false, iconKey: 'deepseek' }),
  Object.freeze({ id: 'kimi', name: 'Kimi', group: 'longtail', supportsManualKey: false, supportsSite: false, iconKey: 'kimi' }),
  Object.freeze({ id: 'zcode', name: 'ZCode (GLM)', group: 'longtail', supportsManualKey: true, supportsSite: true, iconKey: 'zcode' }),
  Object.freeze({ id: 'opencode-go', name: 'OpenCode Go', group: 'longtail', supportsManualKey: true, supportsSite: false, iconKey: 'opencode-go' }),
  Object.freeze({ id: 'minimax', name: 'MiniMax', group: 'longtail', supportsManualKey: true, supportsSite: true, iconKey: 'minimax' }),
  Object.freeze({ id: 'grok', name: 'Grok', group: 'longtail', supportsManualKey: false, supportsSite: false, iconKey: 'grok' }),
  Object.freeze({ id: 'mistral-vibe', name: 'Mistral Vibe', group: 'longtail', supportsManualKey: false, supportsSite: false, iconKey: 'mistral-vibe' }),
  Object.freeze({ id: 'muse', name: 'Muse', group: 'longtail', supportsManualKey: false, supportsSite: false, iconKey: 'muse' }),
]);

export const PROVIDER_IDS = Object.freeze(PROVIDER_CATALOG.map((item) => item.id));
export const PROVIDER_BY_ID = Object.freeze(Object.fromEntries(PROVIDER_CATALOG.map((item) => [item.id, item])));

export const STATUS_ENUM = Object.freeze({
  IDLE: 'idle',
  FETCHING: 'fetching',
  OK: 'ok',
  ERROR: 'error',
  UNAVAILABLE: 'unavailable',
});

export const FAILURE_KINDS = Object.freeze([
  'missing-credentials',
  'stale-token',
  'refreshable-credentials-without-token',
  'delegated-refresh-required',
  'deferred-by-live-session',
  'keychain-unavailable',
  'missing-scope',
  'no-subscription',
  'rate-limited',
  'cli-unavailable',
  'usage-unavailable',
  'network',
  'server',
  'parse',
  'paused',
  'unsupported',
  'timeout',
  'unknown',
]);

export const LONG_RETENTION_FAILURE_KINDS = new Set([
  'rate-limited',
  'delegated-refresh-required',
  'paused',
  'deferred-by-live-session',
]);

export const WARNING_PERCENT = 80;
export const URGENT_PERCENT = 90;
export const EXHAUSTED_PERCENT = 99.5;
export const SESSION_WINDOW_MINUTES = 300;
export const WEEKLY_WINDOW_MINUTES = 10_080;
export const MONTHLY_WINDOW_MINUTES = 43_200;

export function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

export function normalizeEpochMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 10_000_000_000 ? Math.round(raw) : Math.round(raw * 1000);
  }
  const str = String(raw).trim();
  if (!str) return null;
  const num = Number(str);
  if (Number.isFinite(num) && num > 0) {
    return num > 10_000_000_000 ? Math.round(num) : Math.round(num * 1000);
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function windowLabelForMinutes(minutes, fallback = '额度') {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return fallback;
  if (m === 300) return '5h';
  if (m === 10080) return '7d';
  if (m >= 40320 && m <= 44640) return '月';
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

export function normalizeWindow(win) {
  if (!win || typeof win !== 'object') return null;
  const rawUsed = win.usedPercent ?? win.utilization ?? win.used_percent;
  let usedPercent = rawUsed === null || rawUsed === undefined ? NaN : Number(rawUsed);
  const limit = Number(win.total ?? win.totalCredits ?? win.limit);
  const remaining = Number(win.remaining ?? win.remainingCredits);
  const used = Number(win.used ?? win.usedCredits);
  if (!Number.isFinite(usedPercent) && Number.isFinite(limit) && limit > 0) {
    if (Number.isFinite(used)) usedPercent = (used / limit) * 100;
    else if (Number.isFinite(remaining)) usedPercent = ((limit - remaining) / limit) * 100;
  }
  if (!Number.isFinite(usedPercent)) return null;
  const windowMinutes = Number.isFinite(Number(win.windowMinutes ?? win.window_minutes))
    ? Math.max(0, Math.round(Number(win.windowMinutes ?? win.window_minutes)))
    : 0;
  const resetsAt = normalizeEpochMs(win.resetsAt ?? win.resets_at ?? win.reset_at ?? win.expiresAt);
  const label = typeof win.label === 'string' && win.label.trim()
    ? win.label.trim()
    : (typeof win.name === 'string' && win.name.trim() ? win.name.trim() : windowLabelForMinutes(windowMinutes));
  const out = {
    id: String(win.id || label || `w-${windowMinutes}`),
    label,
    usedPercent: Math.round(clampPercent(usedPercent) * 10) / 10,
    windowMinutes,
    resetsAt,
    resetDescription: typeof win.resetDescription === 'string' ? win.resetDescription : null,
  };
  if (typeof win.group === 'string' && win.group) out.group = win.group;
  if (typeof win.windowName === 'string' && win.windowName) out.windowName = win.windowName;
  if (typeof win.blockedBy === 'string' && win.blockedBy) out.blockedBy = win.blockedBy;
  if (Number.isFinite(used)) out.used = used;
  if (Number.isFinite(limit)) out.total = limit;
  if (Number.isFinite(remaining)) out.remaining = remaining;
  if (typeof win.unit === 'string' && win.unit) out.unit = win.unit;
  return out;
}

/**
 * Strip windows whose reset timestamp has passed so retained stale snapshots
 * never show expired exhausted bars as current.
 */
export function withoutResetWindows(snapshot, now = Date.now()) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const filterWindow = (w) => (w && w.resetsAt && w.resetsAt <= now ? null : w);
  const next = { ...snapshot };
  if ('session' in next) next.session = filterWindow(next.session);
  if ('weekly' in next) next.weekly = filterWindow(next.weekly);
  if ('fableWeekly' in next) next.fableWeekly = filterWindow(next.fableWeekly);
  if ('monthly' in next) next.monthly = filterWindow(next.monthly);
  if (Array.isArray(next.buckets)) {
    next.buckets = next.buckets.filter((b) => !b?.resetsAt || b.resetsAt > now);
  }
  return next;
}

/**
 * Mark shorter windows as blocked when an enclosing outer window (such as 7d or
 * monthly) has reached exhaustion.
 */
export function applyOuterBlocking(windows) {
  if (!Array.isArray(windows) || windows.length < 2) return windows || [];
  const valid = windows.filter((w) => w && Number.isFinite(w.usedPercent));
  const blocking = valid
    .filter((w) => w.windowMinutes > 0 && w.usedPercent >= EXHAUSTED_PERCENT)
    .sort((a, b) => b.windowMinutes - a.windowMinutes)[0];
  if (!blocking) return windows;
  return windows.map((w) => {
    if (!w || w === blocking || !w.windowMinutes || w.windowMinutes >= blocking.windowMinutes) {
      return w;
    }
    return { ...w, blockedBy: blocking.label || blocking.id || 'outer' };
  });
}

export function displayPercent(usedPercent, metric = 'used') {
  const used = Math.round(clampPercent(usedPercent));
  return metric === 'remaining' ? Math.max(0, 100 - used) : used;
}

export function healthTone(usedPercent) {
  const n = Number(usedPercent);
  if (!Number.isFinite(n)) return 'muted';
  if (n >= EXHAUSTED_PERCENT) return 'exhausted';
  if (n >= URGENT_PERCENT) return 'urgent';
  if (n >= WARNING_PERCENT) return 'warning';
  return 'healthy';
}

export function computeQuotaPace(usedPercent, resetsAtMs, windowMinutes, now = Date.now()) {
  const used = Number(usedPercent);
  const reset = normalizeEpochMs(resetsAtMs);
  const totalMs = Number(windowMinutes) * 60_000;
  if (!Number.isFinite(used) || !reset || !(totalMs > 0) || reset <= now) return null;
  const elapsedMs = totalMs - (reset - now);
  if (elapsedMs <= 0) return null;
  const elapsedPct = Math.max(0, Math.min(100, (elapsedMs / totalMs) * 100));
  if (elapsedPct < 3 && used < 5) return null;
  const deltaPct = Math.round(used - elapsedPct);
  const projectedEndPct = elapsedPct >= 5 ? Math.min(999, Math.round((used / elapsedPct) * 100)) : null;
  let status = 'on-track';
  if (deltaPct >= 15 || (projectedEndPct !== null && projectedEndPct >= 115)) status = 'ahead';
  else if (deltaPct <= -15) status = 'behind';
  return {
    elapsedPct: Math.round(elapsedPct),
    deltaPct,
    projectedEndPct,
    status,
  };
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(24 * 3600_000, Math.max(1000, Math.round(seconds * 1000)));
  }
  const target = Date.parse(raw);
  if (Number.isFinite(target) && target > nowMs) {
    return Math.min(24 * 3600_000, Math.max(1000, target - nowMs));
  }
  return null;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      out = out.replaceAll(secret.trim(), '[redacted]');
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
    .replace(/Cookie:\s*[^\r\n]+/gi, 'Cookie: [redacted]')
    .replace(/sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/g, '[redacted]');
  return out;
}

export function collectWindows(entry) {
  if (!entry) return [];
  const raw = [];
  if (entry.session) raw.push({ ...entry.session, id: entry.session.id || 'session', label: entry.session.label || windowLabelForMinutes(entry.session.windowMinutes, '5h') });
  if (entry.weekly) raw.push({ ...entry.weekly, id: entry.weekly.id || 'weekly', label: entry.weekly.label || windowLabelForMinutes(entry.weekly.windowMinutes, '7d') });
  if (entry.fableWeekly) raw.push({ ...entry.fableWeekly, id: 'fableWeekly', label: 'Fable' });
  if (entry.monthly) raw.push({ ...entry.monthly, id: entry.monthly.id || 'monthly', label: entry.monthly.label || '月' });
  if (Array.isArray(entry.buckets)) {
    for (const bucket of entry.buckets) {
      if (bucket) raw.push(bucket);
    }
  }
  return applyOuterBlocking(raw.map(normalizeWindow).filter(Boolean));
}

export function selectTightestWindow(entry) {
  const windows = collectWindows(entry);
  if (!windows.length) return null;
  const active = windows.filter((w) => !w.blockedBy);
  const pool = active.length ? active : windows;
  return pool.slice().sort((a, b) => {
    if (b.usedPercent !== a.usedPercent) return b.usedPercent - a.usedPercent;
    const am = a.windowMinutes || Number.MAX_SAFE_INTEGER;
    const bm = b.windowMinutes || Number.MAX_SAFE_INTEGER;
    return am - bm;
  })[0];
}
