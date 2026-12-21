// GitHub Copilot quota collector (read-only).
// Verifies login identity from ~/.copilot/config.json, queries `gh api /copilot_internal/user`
// matching the same GitHub login/host, and falls back to Copilot CLI's 7-day cache.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
  MONTHLY_WINDOW_MINUTES,
  STATUS_ENUM,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
  selectTightestWindow,
} from '../model.js';
import { execCommand, findExecutable, makeProviderResult } from './common.js';

const GH_TIMEOUT_MS = 8_000;
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeHost(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'github.com';
  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname.toLowerCase() || 'github.com';
  } catch {
    return 'github.com';
  }
}

function stripJsoncComments(raw) {
  return String(raw || '')
    .replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g, (m, c) => (c ? '' : m))
    .replace(/,\s*([}\]])/g, '$1');
}

function parseJsonc(raw) {
  try {
    return JSON.parse(stripJsoncComments(raw));
  } catch {
    return null;
  }
}

function configPaths(home, env, platform) {
  const fromEnv = env.COPILOT_HOME?.trim();
  if (fromEnv && isAbsolute(fromEnv)) return [join(fromEnv, 'config.json')];
  const list = [join(home, '.copilot', 'config.json')];
  if (platform === 'linux' && env.XDG_CONFIG_HOME?.trim() && isAbsolute(env.XDG_CONFIG_HOME.trim())) {
    list.push(join(env.XDG_CONFIG_HOME.trim(), 'copilot', 'config.json'));
  }
  return list;
}

function cachePaths(home, env, platform) {
  const list = [];
  const fromEnv = env.COPILOT_HOME?.trim();
  if (fromEnv && isAbsolute(fromEnv)) list.push(join(fromEnv, 'copilot-user-cache.json'));
  if (platform === 'darwin') {
    list.push(join(home, 'Library', 'Caches', 'copilot', 'copilot-user-cache.json'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    list.push(join(localAppData, 'copilot', 'copilot-user-cache.json'));
  } else {
    const xdgCache = env.XDG_CACHE_HOME?.trim();
    const root = xdgCache && isAbsolute(xdgCache) ? xdgCache : join(home, '.cache');
    list.push(join(root, 'copilot', 'copilot-user-cache.json'));
  }
  return list;
}

function formatPlanType(resp) {
  if (resp?.access_type_sku === 'free_limited_copilot') return 'Free';
  const raw = String(resp?.copilot_plan || '').trim().toLowerCase();
  const map = {
    individual_max: 'Max',
    copilot_max: 'Max',
    individual_pro: 'Pro',
    individual: 'Pro',
    copilot_pro: 'Pro',
    individual_pro_plus: 'Pro+',
    copilot_pro_plus: 'Pro+',
    individual_free: 'Free',
    free: 'Free',
    business: 'Business',
    copilot_for_business: 'Business',
    enterprise: 'Enterprise',
    copilot_for_enterprise: 'Enterprise',
  };
  return map[raw] || resp?.copilot_plan?.trim() || null;
}

function snapshotUsedPercent(snap, isPremium = false) {
  if (!snap || typeof snap !== 'object') return null;
  if (snap.unlimited === true) {
    return isPremium && snap.has_quota === false ? 100 : 0;
  }
  if (snap.entitlement === 0) return null;
  if (typeof snap.percent_remaining === 'number' && Number.isFinite(snap.percent_remaining)) {
    return clampPercent(100 - snap.percent_remaining);
  }
  if (typeof snap.entitlement === 'number' && snap.entitlement > 0 && typeof snap.remaining === 'number' && Number.isFinite(snap.remaining)) {
    return clampPercent(((snap.entitlement - snap.remaining) / snap.entitlement) * 100);
  }
  return null;
}

function mapCopilotResponse(resp, credentialSource, host, now) {
  const resetsAt = normalizeEpochMs(resp.quota_reset_date_utc ?? resp.quota_reset_date);
  const snaps = resp.quota_snapshots || {};
  const buckets = [];
  const specs = [
    ['premium', '高级请求', snaps.premium_interactions, true],
    ['chat', '对话', snaps.chat, false],
    ['completions', '补全', snaps.completions, false],
  ];
  for (const [id, label, snap, isPremium] of specs) {
    const used = snapshotUsedPercent(snap, isPremium);
    if (used === null) continue;
    const norm = normalizeWindow({
      id,
      label,
      usedPercent: Math.round(used * 10) / 10,
      windowMinutes: MONTHLY_WINDOW_MINUTES,
      resetsAt,
    });
    if (norm) buckets.push(norm);
  }
  const tight = selectTightestWindow({ buckets });
  return makeProviderResult('copilot', {
    status: buckets.length ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    monthly: tight ? { ...tight, id: 'monthly', label: '月额度' } : null,
    buckets,
    planType: formatPlanType(resp),
    activeProfile: {
      id: `copilot:${resp.login || 'default'}`,
      name: resp.login ? `@${resp.login}` : 'Copilot',
      kind: 'subscription',
      mode: 'official',
    },
    usageMetadata: {
      source: 'cli',
      credentialSource,
      lastSuccessfulSource: 'cli',
      host,
    },
  });
}

export async function collectCopilotQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  exec = execCommand,
  findBin = findExecutable,
  now = Date.now(),
  signal,
} = {}) {
  let cliLogin = null;
  for (const file of configPaths(home, env, platform)) {
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (!raw) continue;
    const parsed = parseJsonc(raw);
    const user = parsed?.lastLoggedInUser || parsed?.loggedInUsers?.[0] || parsed?.logged_in_users?.[0];
    if (user?.login) {
      cliLogin = { login: String(user.login).trim(), host: normalizeHost(user.host) };
      break;
    }
  }

  let cacheEntry = null;
  for (const file of cachePaths(home, env, platform)) {
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (!raw) continue;
    const parsed = parseJsonc(raw);
    const cacheMap = parsed?.copilotUserCache;
    if (!cacheMap || typeof cacheMap !== 'object') continue;
    for (const entry of Object.values(cacheMap)) {
      const login = entry?.response?.login;
      if (!login) continue;
      if (cliLogin && login.toLowerCase() !== cliLogin.login.toLowerCase()) continue;
      const retrievedMs = entry.retrievedAt ? Date.parse(entry.retrievedAt) : NaN;
      if (!Number.isFinite(retrievedMs) || now - retrievedMs > MAX_CACHE_AGE_MS) continue;
      const resetMs = normalizeEpochMs(entry.response.quota_reset_date_utc ?? entry.response.quota_reset_date);
      if (resetMs && resetMs <= now) continue;
      if (!cacheEntry || retrievedMs >= cacheEntry.retrievedMs) {
        cacheEntry = { response: entry.response, retrievedMs };
      }
    }
  }

  const expectedLogin = cliLogin?.login || cacheEntry?.response?.login || null;
  const host = cliLogin?.host || 'github.com';
  if (!expectedLogin) {
    return makeProviderResult('copilot', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未检测到 GitHub Copilot CLI 登录',
      usageMetadata: { source: 'cli', failureKind: 'missing-credentials' },
    });
  }

  const ghBin = await findBin(['gh'], { home, env, platform });
  if (ghBin) {
    const run = await exec(ghBin, ['api', '--hostname', host, '/copilot_internal/user'], {
      timeoutMs: GH_TIMEOUT_MS,
      env,
      signal,
    });
    if (run.code === 0 && !run.timedOut) {
      let resp = null;
      try { resp = JSON.parse(run.stdout); } catch { resp = null; }
      if (resp?.login) {
        if (resp.login.toLowerCase() === expectedLogin.toLowerCase()) {
          return mapCopilotResponse(resp, 'gh-cli', host, now);
        }
        if (cacheEntry) {
          return mapCopilotResponse(cacheEntry.response, 'cli-cache', host, cacheEntry.retrievedMs);
        }
        return makeProviderResult('copilot', {
          status: STATUS_ENUM.ERROR,
          updatedAt: now,
          error: `gh 登录账号 (@${resp.login}) 与 Copilot CLI (@${expectedLogin}) 不一致`,
          usageMetadata: { source: 'cli', failureKind: 'usage-unavailable' },
        });
      }
    }
  }

  if (cacheEntry) {
    return mapCopilotResponse(cacheEntry.response, 'cli-cache', host, cacheEntry.retrievedMs);
  }

  return makeProviderResult('copilot', {
    status: STATUS_ENUM.ERROR,
    updatedAt: now,
    error: ghBin ? 'Copilot 配额读取失败，请运行一次 copilot 或 gh auth login' : '未检测到 gh CLI 且无本地 Copilot 缓存',
    usageMetadata: { source: 'cli', failureKind: ghBin ? 'usage-unavailable' : 'cli-unavailable' },
  });
}
