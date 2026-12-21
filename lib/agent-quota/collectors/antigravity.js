// Antigravity (`agy`) quota collector.
// Uses `detectAgentCli('antigravity')`, enforces hard version gate >= 1.5.22
// (or >= 1.5.30 when unified-session files exist), runs ONLY `agy usage --output-format json`
// with AGY_CLI_DISABLE_AUTO_UPDATE=true, trips a circuit-breaker if model-turn output
// is detected, and holds sign-in prompts until manual refresh.

import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { detectAgentCli } from '../../agent-hooks.js';
import {
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
  selectTightestWindow,
} from '../model.js';
import { execCommand, hasReachedSemver, makeProviderResult, parseSemver } from './common.js';

const MIN_VERSION = '1.5.22';
const MIN_UNIFIED_VERSION = '1.5.30';
const VERSION_TIMEOUT_MS = 5_000;
const USAGE_TIMEOUT_MS = 30_000;

const versionCache = new Map();
let circuitTripped = false;
let signInHold = false;

async function fileExists(p) {
  try {
    await access(p, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasUnifiedSession(home) {
  return (await fileExists(join(home, '.gemini', 'antigravity-unified-session')))
    || (await fileExists(join(home, '.gemini', 'antigravity-oauth-token-unified-session')));
}

export function didAgyRunModelTurn(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (typeof obj.num_turns === 'number' && obj.num_turns > 0) return true;
  if (Array.isArray(obj.denied_actions) && obj.denied_actions.length > 0) return true;
  if (typeof obj.conversation_id === 'string' && obj.conversation_id.length > 0) return true;
  return false;
}

export function parseAgyUsageStdout(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (didAgyRunModelTurn(obj)) {
      return { modelTurn: true, error: 'agy 尝试执行模型回合，已触发安全熔断' };
    }
    if (obj.status === 'ERROR') {
      return { error: typeof obj.error === 'string' ? obj.error : 'agy 返回错误' };
    }
    if (obj.status === 'SUCCESS' && obj.command?.name === 'usage' && Array.isArray(obj.command?.data?.groups)) {
      const buckets = [];
      for (const group of obj.command.data.groups) {
        const groupName = typeof group?.name === 'string' ? group.name.trim() : '';
        if (!groupName) continue;
        const rawBuckets = Array.isArray(group.buckets) ? group.buckets.filter((b) => b && b.disabled !== true) : [];
        for (const b of rawBuckets) {
          if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
          const usedPercent = clampPercent(Math.round((1 - b.remaining_fraction) * 100));
          const winMins = b.window === 'weekly' ? WEEKLY_WINDOW_MINUTES : (b.window === '5h' ? SESSION_WINDOW_MINUTES : 0);
          const rawWinName = typeof b.name === 'string' ? b.name.replace(/\s*\([^)]*\)\s*$/, '').trim() : '';
          const strippedWinName = rawWinName.replace(/\s*(?:limit\s+)?remaining\s*$/i, '').trim();
          let winName = strippedWinName;
          if (/^(?:five\s*hour|5\s*h(?:our)?|5h)$/i.test(strippedWinName) || b.window === '5h') {
            winName = '5h';
          } else if (/^(?:weekly|7\s*d(?:ay)?|7d)$/i.test(strippedWinName) || b.window === 'weekly') {
            winName = '7d';
          }
          const label = rawBuckets.length > 1 && winName ? `${groupName} · ${winName}` : groupName;
          const norm = normalizeWindow({
            id: String(b.id || `${groupName}:${winName || winMins}`),
            label,
            group: groupName,
            windowName: winName || undefined,
            usedPercent,
            windowMinutes: winMins,
            resetsAt: normalizeEpochMs(b.reset_time),
          });
          if (norm) buckets.push(norm);
        }
      }
      if (obj.command.data.groups.length > 0 && buckets.length === 0) {
        return { error: 'agy 配额返回为空' };
      }
      const session = selectTightestWindow({ buckets: buckets.filter((b) => b.windowMinutes === SESSION_WINDOW_MINUTES) });
      const weekly = selectTightestWindow({ buckets: buckets.filter((b) => b.windowMinutes === WEEKLY_WINDOW_MINUTES) });
      return { ok: true, session, weekly, buckets, description: obj.command.data.description || null };
    }
  }
  return null;
}

function isSignInError(text) {
  return /\b(?:not signed in|not logged in|sign in|login required|authenticate|oauth)\b/i.test(String(text || ''));
}

export function resetAntigravityGuardState() {
  versionCache.clear();
  circuitTripped = false;
  signInHold = false;
}

export async function collectAntigravityQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  detectCli = detectAgentCli,
  exec = execCommand,
  statFile = stat,
  force = false,
  now = Date.now(),
  signal,
} = {}) {
  if (circuitTripped && !force) {
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'agy 安全熔断中（曾检测到非只读回合），需手动刷新恢复',
      usageMetadata: { source: 'cli', failureKind: 'paused' },
    });
  }
  if (force) {
    circuitTripped = false;
    signInHold = false;
  }
  if (signInHold) {
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Antigravity 需登录（已暂停后台探测以防弹浏览器，登录后点刷新）',
      usageMetadata: { source: 'cli', failureKind: 'missing-credentials', paused: true },
    });
  }

  const detected = await detectCli('antigravity', { home, env, platform });
  if (!detected?.found || !detected.path) {
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未检测到 agy CLI',
      usageMetadata: { source: 'cli', failureKind: 'cli-unavailable' },
    });
  }

  const cliPath = detected.path;
  let cacheKey = cliPath;
  try {
    const info = await statFile(cliPath);
    cacheKey = `${cliPath}\0${info.mtimeMs}\0${info.size}`;
  } catch { /* fallback to path key */ }

  let version = versionCache.get(cacheKey) || null;
  if (!version) {
    const vRun = await exec(cliPath, ['--version'], {
      timeoutMs: VERSION_TIMEOUT_MS,
      env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      signal,
    });
    if (vRun.code === 0 && !vRun.timedOut) {
      const parsed = parseSemver(vRun.stdout.trim() || vRun.stderr.trim());
      if (parsed) {
        version = parsed.join('.');
        versionCache.set(cacheKey, version);
      }
    }
  }

  const minReq = (await hasUnifiedSession(home)) ? MIN_UNIFIED_VERSION : MIN_VERSION;
  if (!version || !hasReachedSemver(version, minReq)) {
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: version
        ? `agy 版本过旧 (${version})，需 >= ${minReq} 以支持静默只读查询`
        : '无法读取 agy 版本',
      usageMetadata: { source: 'cli', failureKind: 'cli-unavailable', version },
    });
  }

  const run = await exec(cliPath, ['usage', '--output-format', 'json'], {
    timeoutMs: USAGE_TIMEOUT_MS,
    env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    signal,
  });

  const parsed = parseAgyUsageStdout(run.stdout);
  if (parsed?.modelTurn) {
    circuitTripped = true;
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: parsed.error,
      usageMetadata: { source: 'cli', failureKind: 'paused' },
    });
  }
  if (parsed?.ok) {
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.OK,
      updatedAt: now,
      session: parsed.session,
      weekly: parsed.weekly,
      buckets: parsed.buckets,
      planType: version ? `agy ${version}` : 'Antigravity',
      activeProfile: { id: 'agy-cli', name: 'Antigravity CLI', kind: 'subscription', mode: 'official' },
      usageMetadata: { source: 'cli', credentialSource: 'antigravity-cli', lastSuccessfulSource: 'cli', version, description: parsed.description || null },
    });
  }

  const errText = parsed?.error || run.stderr || run.stdout || '';
  if (isSignInError(errText)) {
    signInHold = true;
    return makeProviderResult('antigravity', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Antigravity 未登录，请在终端执行 agy 登录',
      usageMetadata: { source: 'cli', failureKind: 'missing-credentials', paused: true },
    });
  }

  return makeProviderResult('antigravity', {
    status: STATUS_ENUM.ERROR,
    updatedAt: now,
    error: run.timedOut ? 'agy 查询超时' : (parsed?.error || 'agy 配额读取失败'),
    usageMetadata: {
      source: 'cli',
      failureKind: run.timedOut ? 'timeout' : 'usage-unavailable',
      version,
    },
  });
}
