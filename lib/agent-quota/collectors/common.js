// Shared utilities for Agent Quota collectors: CLI lookup, bounded command execution,
// semver comparison, error classification, and standardized result shaping.

import { execFile } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  PROVIDER_BY_ID,
  STATUS_ENUM,
  collectWindows,
  parseRetryAfterMs,
  redactSecrets,
  selectTightestWindow,
} from '../model.js';

export function extraCliDirs(home = homedir(), platform = process.platform) {
  if (platform === 'win32') return [];
  return [
    join(home, '.local', 'bin'),
    join(home, '.gemini', 'antigravity-cli', 'bin'),
    join(home, '.qoder', 'entry'),
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
}

async function isExecutable(filePath, platform) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (platform === 'win32') return true;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findExecutable(bins, {
  home = homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const list = Array.isArray(bins) ? bins : [bins];
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = String(env.PATH || '');
  const dirs = [...new Set([
    ...rawPath.split(delimiter).filter(Boolean),
    ...extraCliDirs(home, platform),
  ])];
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const bin of list) {
    if (!bin) continue;
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, bin + ext);
        if (await isExecutable(candidate, platform)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

export function execCommand(command, args = [], {
  timeoutMs = 10_000,
  env = process.env,
  cwd,
  maxBuffer = 512 * 1024,
  signal,
} = {}) {
  return new Promise((resolve) => {
    const opts = {
      timeout: timeoutMs,
      maxBuffer,
      env,
      ...(cwd ? { cwd } : {}),
      ...(signal ? { signal } : {}),
    };
    execFile(command, args, opts, (error, stdout = '', stderr = '') => {
      if (!error) {
        resolve({ code: 0, signal: null, stdout: String(stdout), stderr: String(stderr), timedOut: false, error: null });
        return;
      }
      const timedOut = Boolean(error.killed && (error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT'))
        || error.name === 'AbortError'
        || error.code === 'ABORT_ERR';
      const exitCode = typeof error.code === 'number' ? error.code : null;
      resolve({
        code: exitCode,
        signal: error.signal || null,
        stdout: String(stdout),
        stderr: String(stderr),
        timedOut,
        error,
      });
    });
  });
}

export function parseSemver(raw) {
  const match = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function hasReachedSemver(detected, minimum) {
  const a = parseSemver(detected);
  const b = parseSemver(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

export function classifyThrownError(err) {
  if (!err) return 'unknown';
  if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ETIMEDOUT' || err.code === 'ABORT_ERR') {
    return 'timeout';
  }
  const code = err.code || err.cause?.code;
  if (code && ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return 'network';
  }
  if (err instanceof SyntaxError) return 'parse';
  return 'network';
}

export function buildTimeoutSignal(parentSignal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
}

export async function fetchJsonWithTimeout(url, {
  fetchImpl = globalThis.fetch,
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 10_000,
  signal,
  secrets = [],
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, failureKind: 'network', error: 'fetch unavailable', retryAtMs: null, data: null };
  }
  const combined = buildTimeoutSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: combined,
    });
    if (!response.ok) {
      const retryAfterMs = (response.status === 429 || response.status >= 500)
        ? parseRetryAfterMs(response.headers?.get?.('retry-after'))
        : null;
      await response.body?.cancel?.().catch(() => {});
      let failureKind = 'server';
      if (response.status === 401) failureKind = 'stale-token';
      else if (response.status === 403) failureKind = 'missing-scope';
      else if (response.status === 429) failureKind = 'rate-limited';
      return {
        ok: false,
        status: response.status,
        failureKind,
        error: `HTTP ${response.status}`,
        retryAtMs: retryAfterMs ? Date.now() + retryAfterMs : null,
        data: null,
      };
    }
    const data = await response.json();
    return { ok: true, status: response.status, failureKind: null, error: null, retryAtMs: null, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      failureKind: classifyThrownError(err),
      error: redactSecrets(err?.message || 'Request failed', secrets),
      retryAtMs: null,
      data: null,
    };
  }
}

export function makeProviderResult(provider, fields = {}) {
  const meta = PROVIDER_BY_ID[provider];
  const base = {
    provider,
    name: fields.name || meta?.name || provider,
    group: fields.group || meta?.group || 'longtail',
    status: fields.status || STATUS_ENUM.UNAVAILABLE,
    updatedAt: Number.isFinite(fields.updatedAt) ? fields.updatedAt : Date.now(),
    stale: Boolean(fields.stale),
    error: fields.error ? redactSecrets(fields.error) : null,
    session: fields.session || null,
    weekly: fields.weekly || null,
    fableWeekly: fields.fableWeekly || null,
    monthly: fields.monthly || null,
    buckets: Array.isArray(fields.buckets) ? fields.buckets : [],
    extraUsage: fields.extraUsage || null,
    prepaidBalance: fields.prepaidBalance || null,
    resetCredits: fields.resetCredits || null,
    apiSpend: fields.apiSpend || null,
    planType: fields.planType || null,
    activeProfile: fields.activeProfile || null,
    profiles: Array.isArray(fields.profiles) ? fields.profiles : [],
    inactiveProfiles: Array.isArray(fields.inactiveProfiles) ? fields.inactiveProfiles : [],
    usageMetadata: fields.usageMetadata || {},
  };
  const windows = collectWindows(base);
  base.windows = windows;
  base.tightestWindow = selectTightestWindow(base);
  return base;
}
