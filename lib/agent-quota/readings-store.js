// 14-day rate-limit trend store (pure JS port of Orca's UsageReadingsStore).
// Stores compact [tSec, usedPercent, resetsAtSec] tuples with reset-boundary-preserving
// thinning and atomic 0o600 persistence.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { replaceFile } from '../atomic-file.js';
import { configDirectory } from '../runtime-config.js';
import { clampPercent, collectWindows } from './model.js';

export const READINGS_VERSION = 1;
export const READINGS_RETENTION_DAYS = 14;
export const READINGS_RETENTION_SEC = READINGS_RETENTION_DAYS * 24 * 60 * 60;
export const MAX_FUTURE_CLOCK_SKEW_SEC = 5 * 60;
export const MAX_POINTS_PER_SERIES = 400;
export const MAX_SERIES_COUNT = 128;
const RESET_CHANGE_TOLERANCE_SEC = 60;
const RESET_DROP_POINTS = 25;
const DEFAULT_DEBOUNCE_MS = 5 * 60_000;

function hasResetChanged(previous, next) {
  if (previous === null || next === null) return previous !== next;
  return Math.abs(next - previous) >= RESET_CHANGE_TOLERANCE_SEC;
}

export function thinReadingPoints(points) {
  const max = MAX_POINTS_PER_SERIES;
  if (!Array.isArray(points) || points.length <= max) return points ? [...points] : [];
  const recentStart = points.length - Math.floor(max / 4);
  const keep = new Set([0]);
  for (let i = recentStart; i < points.length; i += 1) keep.add(i);
  for (let i = 1; i <= recentStart; i += 1) {
    const [prevSec, prevUsed, prevReset] = points[i - 1];
    const [sec, used, reset] = points[i];
    const storedReset = prevReset !== null && reset !== null && prevReset > prevSec
      && sec >= prevReset && hasResetChanged(prevReset, reset);
    if (storedReset || used < prevUsed - RESET_DROP_POINTS) {
      keep.add(i - 1);
      keep.add(i);
    }
  }
  const budget = max - keep.size;
  if (budget > 0) {
    const firstSec = points[0][0];
    const bucketSec = Math.max(1, (points[recentStart][0] - firstSec) / budget);
    const lastInBucket = new Map();
    for (let i = 0; i < recentStart; i += 1) {
      lastInBucket.set(Math.floor((points[i][0] - firstSec) / bucketSec), i);
    }
    for (const idx of lastInBucket.values()) keep.add(idx);
  }
  return [...keep].sort((a, b) => a - b).map((idx) => points[idx]);
}

function sanitizeSegment(value) {
  return String(value || 'default').replaceAll('|', '_');
}

function seriesKey(provider, accountKey, windowKey) {
  return `${sanitizeSegment(provider)}|${sanitizeSegment(accountKey)}|${sanitizeSegment(windowKey)}`;
}

function parseSeriesKey(key) {
  const parts = String(key || '').split('|');
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  return { provider: parts[0], accountKey: parts[1], windowKey: parts[2] };
}

function normalizePoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return [];
  const out = [];
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length !== 3) continue;
    const tSec = Number(pt[0]);
    const usedPercent = Number(pt[1]);
    const resetsAtSec = pt[2] === null ? null : Number(pt[2]);
    if (!Number.isFinite(tSec) || tSec <= 0 || !Number.isFinite(usedPercent)) continue;
    if (resetsAtSec !== null && (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0)) continue;
    out.push([
      Math.floor(tSec),
      Math.round(clampPercent(usedPercent)),
      resetsAtSec === null ? null : Math.floor(resetsAtSec),
    ]);
  }
  return out;
}

export function createReadingsStore({
  configDir,
  filePath,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  now = () => Date.now(),
} = {}) {
  const resolvedDir = configDirectory({ configDir });
  const storePath = filePath || join(resolvedDir, 'agent-quota-readings.json');
  let snapshot = { version: READINGS_VERSION, series: {} };
  let loaded = false;
  let loadPromise = null;
  let dirty = false;
  let timer = null;
  let writeQueue = Promise.resolve();
  let stopped = false;

  async function ensureLoaded() {
    if (loaded) return;
    if (!loadPromise) {
      loadPromise = readFile(storePath, 'utf8')
        .then((raw) => {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && parsed.series && typeof parsed.series === 'object') {
            const cleaned = {};
            for (const [key, entry] of Object.entries(parsed.series).slice(0, MAX_SERIES_COUNT)) {
              if (!parseSeriesKey(key) || !entry || typeof entry !== 'object') continue;
              const points = normalizePoints(entry.points);
              if (!points.length) continue;
              cleaned[key] = {
                windowMinutes: Number.isFinite(Number(entry.windowMinutes)) ? Number(entry.windowMinutes) : 0,
                points: thinReadingPoints(points),
              };
            }
            snapshot = { version: READINGS_VERSION, series: cleaned };
          }
        })
        .catch(() => {})
        .finally(() => { loaded = true; });
    }
    await loadPromise;
  }

  function prune(nowSec) {
    const cutoff = nowSec - READINGS_RETENTION_SEC;
    const maxSec = nowSec + MAX_FUTURE_CLOCK_SKEW_SEC;
    let changed = false;
    for (const [key, entry] of Object.entries(snapshot.series)) {
      const kept = entry.points.filter((pt) => pt[0] >= cutoff && pt[0] <= maxSec);
      if (kept.length === 0) {
        delete snapshot.series[key];
        changed = true;
      } else if (kept.length !== entry.points.length) {
        entry.points = kept;
        changed = true;
      }
    }
    return changed;
  }

  function scheduleWrite() {
    dirty = true;
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, Math.max(0, debounceMs));
    timer.unref?.();
  }

  async function flush() {
    await ensureLoaded();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return writeQueue;
    dirty = false;
    const payload = JSON.stringify(snapshot);
    const op = writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
      const tmp = `${storePath}.tmp.${process.pid}.${Date.now()}`;
      await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      await replaceFile(tmp, storePath);
      await chmod(storePath, 0o600).catch(() => {});
    });
    writeQueue = op;
    return op;
  }

  async function record(providerResult, nowMs = now()) {
    if (stopped || !providerResult || providerResult.status !== 'ok') return false;
    await ensureLoaded();
    const windows = collectWindows(providerResult).filter((w) => w.windowMinutes > 0);
    if (!windows.length) return false;
    const tSec = Math.floor(nowMs / 1000);
    if (!Number.isFinite(tSec) || tSec <= 0) return false;
    const accountKey = providerResult.accountId || providerResult.activeProfile?.id || 'default';
    let changed = prune(tSec);

    for (const win of windows) {
      const key = seriesKey(providerResult.provider, accountKey, win.id);
      if (!snapshot.series[key]) {
        if (Object.keys(snapshot.series).length >= MAX_SERIES_COUNT) continue;
        snapshot.series[key] = { windowMinutes: win.windowMinutes, points: [] };
      }
      const series = snapshot.series[key];
      const used = Math.round(clampPercent(win.usedPercent));
      const resetSec = win.resetsAt ? Math.floor(win.resetsAt / 1000) : null;
      const last = series.points[series.points.length - 1];
      if (last && last[0] === tSec && last[1] === used && !hasResetChanged(last[2], resetSec)) {
        continue;
      }
      if (last && tSec - last[0] < 60 && last[1] === used && !hasResetChanged(last[2], resetSec)) {
        continue;
      }
      series.points.push([tSec, used, resetSec]);
      if (series.points.length > MAX_POINTS_PER_SERIES) {
        series.points = thinReadingPoints(series.points);
      }
      changed = true;
    }
    if (changed) scheduleWrite();
    return changed;
  }

  async function query({ provider = '', days = READINGS_RETENTION_DAYS } = {}) {
    await ensureLoaded();
    const nowSec = Math.floor(now() / 1000);
    const boundedDays = Math.max(1, Math.min(READINGS_RETENTION_DAYS, Number(days) || READINGS_RETENTION_DAYS));
    const cutoffSec = nowSec - boundedDays * 24 * 60 * 60;
    const out = {};
    for (const [key, entry] of Object.entries(snapshot.series)) {
      const parsed = parseSeriesKey(key);
      if (!parsed) continue;
      if (provider && parsed.provider !== provider) continue;
      const points = entry.points.filter((pt) => pt[0] >= cutoffSec);
      if (!points.length) continue;
      out[key] = {
        ...parsed,
        windowMinutes: entry.windowMinutes,
        points,
      };
    }
    return { version: READINGS_VERSION, days: boundedDays, series: out };
  }

  async function dispose() {
    stopped = true;
    await flush().catch(() => {});
  }

  return {
    storePath,
    record,
    query,
    flush,
    dispose,
  };
}
