// Collectors for the 8 pure-JS long-tail providers (MIT protocol ports from Orca):
// deepseek, kimi, zcode, opencode-go (API-Key only), minimax (API-Key only),
// grok, mistral-vibe, and muse.

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { parse as parseToml } from 'smol-toml';

import { runSQLiteJson } from '../../sqlite-json.js';
import {
  MONTHLY_WINDOW_MINUTES,
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
  redactSecrets,
} from '../model.js';
import {
  execCommand,
  fetchJsonWithTimeout,
  findExecutable,
  makeProviderResult,
} from './common.js';

const HTTP_TIMEOUT_MS = 10_000;

async function readCcSwitchKey(home, runSQLite, matcher) {
  try {
    const dbPath = join(home, '.cc-switch', 'cc-switch.db');
    const stdout = await runSQLite(
      dbPath,
      'select id, name, category, settings_config, is_current from providers order by is_current desc, sort_index asc',
      { readonly: true },
    );
    const rows = JSON.parse(stdout || '[]');
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
      let cfg;
      try { cfg = JSON.parse(row.settings_config || '{}'); } catch { continue; }
      const env = cfg?.env && typeof cfg.env === 'object' ? cfg.env : {};
      const auth = cfg?.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
      const url = String(env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || cfg.baseUrl || '');
      const key = String(
        env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || auth.OPENAI_API_KEY || auth.api_key || cfg.apiKey || '',
      ).trim();
      if (!key) continue;
      if (matcher(row, url, cfg)) return { key, url, row };
    }
  } catch { /* cc-switch absent */ }
  return null;
}

// ── DeepSeek ─────────────────────────────────────────────────────────────────

export async function collectDeepSeekQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  credentialsStore = null,
  runSQLite = runSQLiteJson,
  now = Date.now(),
  signal,
} = {}) {
  const saved = await credentialsStore?.getSecret('deepseek');
  let apiKey = saved?.apiKey || env.DEEPSEEK_API_KEY?.trim() || '';
  let source = saved?.apiKey ? 'saved' : (apiKey ? 'env' : null);

  if (!apiKey) {
    const found = await readCcSwitchKey(home, runSQLite, (row, url) => (
      /deepseek/i.test(String(row.name || '')) || /deepseek\.com/i.test(url)
    ));
    if (found?.key) {
      apiKey = found.key;
      source = 'cc-switch';
    }
  }

  if (!apiKey) {
    return makeProviderResult('deepseek', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未配置 DeepSeek API Key',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const res = await fetchJsonWithTimeout('https://api.deepseek.com/user/balance', {
    fetchImpl,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [apiKey],
  });

  if (!res.ok) {
    return makeProviderResult('deepseek', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 || res.status === 403 ? 'DeepSeek API Key 无效或已过期' : `DeepSeek 余额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'web',
        credentialSource: source,
        failureKind: res.status === 401 || res.status === 403 ? 'stale-token' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const data = res.data;
  if (!data || typeof data.is_available !== 'boolean' || !Array.isArray(data.balance_infos)) {
    return makeProviderResult('deepseek', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'DeepSeek 返回余额格式无效',
      usageMetadata: { source: 'web', failureKind: 'parse', credentialSource: source },
    });
  }

  const entries = data.balance_infos
    .map((row) => ({
      currencyCode: String(row.currency || '').trim().toUpperCase(),
      total: Number(row.total_balance),
      granted: Number(row.granted_balance),
      toppedUp: Number(row.topped_up_balance),
    }))
    .filter((e) => e.currencyCode && Number.isFinite(e.total))
    .sort((a, b) => {
      const rank = (c) => (c === 'USD' ? 0 : c === 'CNY' ? 1 : 2);
      return rank(a.currencyCode) - rank(b.currencyCode) || a.currencyCode.localeCompare(b.currencyCode);
    });

  return makeProviderResult('deepseek', {
    status: STATUS_ENUM.OK,
    updatedAt: now,
    prepaidBalance: { available: data.is_available, entries },
    planType: data.is_available ? '预付费余额' : '余额不足',
    activeProfile: { id: 'deepseek-api', name: 'DeepSeek API', kind: 'api', mode: source },
    usageMetadata: { source: 'web', credentialSource: source, lastSuccessfulSource: 'web' },
  });
}

// ── Kimi ─────────────────────────────────────────────────────────────────────

function resolveKimiRuntime(configToml, env) {
  let managed = null;
  try {
    const parsed = parseToml(configToml || '');
    managed = parsed?.providers?.['managed:kimi-code'] || null;
  } catch { managed = null; }

  const strip = (v) => String(v || '').trim().replace(/\/+$/, '');
  const envBase = env.KIMI_CODE_BASE_URL?.trim() ? strip(env.KIMI_CODE_BASE_URL) : '';
  const envOauth = env.KIMI_CODE_OAUTH_HOST?.trim()
    ? strip(env.KIMI_CODE_OAUTH_HOST)
    : (env.KIMI_OAUTH_HOST?.trim() ? strip(env.KIMI_OAUTH_HOST) : '');
  const hasOverride = Boolean(envBase || envOauth);
  const baseUrl = envBase || strip(managed?.base_url) || 'https://api.kimi.com/coding/v1';
  const oauthHost = (hasOverride ? envOauth : strip(managed?.oauth?.oauth_host)) || 'https://auth.kimi.com';
  const isDefault = oauthHost === 'https://auth.kimi.com' && baseUrl === 'https://api.kimi.com/coding/v1';
  const tokenName = isDefault
    ? 'kimi-code'
    : `kimi-code-env-${createHash('sha256').update(JSON.stringify({ oauthHost, baseUrl })).digest('hex').slice(0, 16)}`;
  return { tokenName, usageUrl: `${baseUrl}/usages` };
}

function kimiWindow(detail, minutes, id, label) {
  if (!detail || typeof detail !== 'object') return null;
  const limit = Number(detail.limit);
  let used = Number(detail.used);
  if (!Number.isFinite(used) && Number.isFinite(Number(detail.remaining)) && Number.isFinite(limit)) {
    used = limit - Number(detail.remaining);
  }
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return null;
  return normalizeWindow({
    id,
    label,
    usedPercent: clampPercent((used / limit) * 100),
    windowMinutes: minutes,
    resetsAt: normalizeEpochMs(detail.resetTime ?? detail.resetAt),
  });
}

function kimiDurationMinutes(win) {
  const duration = Number(win?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const unit = String(win?.timeUnit || '').toUpperCase();
  if (unit.includes('MINUTE')) return duration;
  if (unit.includes('HOUR')) return duration * 60;
  if (unit.includes('DAY')) return duration * 1440;
  if (unit.includes('SECOND')) return Math.round(duration / 60);
  return duration;
}

export async function collectKimiQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  signal,
} = {}) {
  const kimiHome = env.KIMI_HOME?.trim() || join(home, '.kimi');
  const configRaw = await readFile(join(kimiHome, 'config.toml'), 'utf8').catch(() => '');
  const runtime = resolveKimiRuntime(configRaw, env);
  const credsRaw = await readFile(join(kimiHome, 'credentials', `${runtime.tokenName}.json`), 'utf8').catch(() => null);
  if (!credsRaw) {
    return makeProviderResult('kimi', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未登录 Kimi Code',
      usageMetadata: { source: 'oauth', failureKind: 'missing-credentials' },
    });
  }
  let creds;
  try { creds = JSON.parse(credsRaw); } catch { creds = null; }
  if (!creds?.access_token) {
    return makeProviderResult('kimi', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Kimi 凭据文件无效',
      usageMetadata: { source: 'oauth', failureKind: 'parse' },
    });
  }
  if (typeof creds.expires_at === 'number' && creds.expires_at - Math.floor(now / 1000) <= 5) {
    return makeProviderResult('kimi', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Kimi 会话已过期，请运行 kimi 刷新',
      usageMetadata: { source: 'oauth', failureKind: 'delegated-refresh-required' },
    });
  }

  const res = await fetchJsonWithTimeout(runtime.usageUrl, {
    fetchImpl,
    headers: { Authorization: `Bearer ${creds.access_token}`, Accept: 'application/json' },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [creds.access_token],
  });
  if (!res.ok) {
    return makeProviderResult('kimi', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 || res.status === 403 ? 'Kimi 登录已失效，请重新登录' : `Kimi 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'oauth',
        failureKind: res.status === 401 ? 'delegated-refresh-required' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const d = res.data || {};
  const weekly = kimiWindow(d.usage, WEEKLY_WINDOW_MINUTES, 'weekly', '7d');
  let session = null;
  for (const item of Array.isArray(d.limits) ? d.limits : []) {
    const mins = kimiDurationMinutes(item?.window) ?? SESSION_WINDOW_MINUTES;
    const mapped = kimiWindow(item?.detail, mins, 'session', mins === 300 ? '5h' : undefined);
    if (!mapped) continue;
    if (!session || Math.abs(mins - SESSION_WINDOW_MINUTES) < Math.abs(session.windowMinutes - SESSION_WINDOW_MINUTES)) {
      session = mapped;
    }
  }
  const monthRatio = Number(d.usages?.limit_month_total?.used_ratio);
  const monthly = Number.isFinite(monthRatio)
    ? normalizeWindow({
        id: 'monthly',
        label: '月额度',
        usedPercent: clampPercent(monthRatio * 100),
        windowMinutes: MONTHLY_WINDOW_MINUTES,
        resetsAt: normalizeEpochMs(d.usages?.limit_month_total?.reset_time),
      })
    : null;

  return makeProviderResult('kimi', {
    status: session || weekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.ERROR,
    updatedAt: now,
    error: session || weekly || monthly ? null : 'Kimi 返回无有效配额窗口',
    session,
    weekly,
    monthly,
    activeProfile: { id: 'kimi-code', name: 'Kimi Code', kind: 'subscription', mode: 'oauth' },
    usageMetadata: { source: 'oauth', credentialSource: 'kimi-credentials', lastSuccessfulSource: 'oauth' },
  });
}

// ── ZCode (GLM Coding Plan: bigmodel.cn / z.ai) ──────────────────────────────

const ZCODE_SITE_BASES = {
  bigmodel: 'https://open.bigmodel.cn',
  zai: 'https://api.z.ai',
};

function mapZcodeWindow(limit) {
  if (!limit || typeof limit !== 'object') return null;
  let usedPercent = null;
  const total = Number(limit.usage);
  if (Number.isFinite(total) && total > 0) {
    if (Number.isFinite(Number(limit.currentValue))) usedPercent = (Number(limit.currentValue) / total) * 100;
    else if (Number.isFinite(Number(limit.remaining))) usedPercent = ((total - Number(limit.remaining)) / total) * 100;
  }
  if (usedPercent === null && Number.isFinite(Number(limit.percentage))) {
    usedPercent = Number(limit.percentage);
  }
  if (usedPercent === null) return null;

  let windowMinutes = null;
  if (limit.type === 'TIME_LIMIT' && limit.unit === 5 && limit.number === 1) {
    windowMinutes = MONTHLY_WINDOW_MINUTES;
  } else {
    const mult = { 1: 1440, 3: 60, 5: 1, 6: 10080 }[Number(limit.unit)];
    const count = Number(limit.number);
    if (mult && Number.isInteger(count) && count > 0) windowMinutes = mult * count;
  }
  if (!windowMinutes) return null;
  return normalizeWindow({
    id: windowMinutes === 300 ? 'session' : (windowMinutes === 10080 ? 'weekly' : 'monthly'),
    usedPercent: clampPercent(usedPercent),
    windowMinutes,
    resetsAt: normalizeEpochMs(limit.nextResetTime),
  });
}

export async function collectZcodeQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  credentialsStore = null,
  runSQLite = runSQLiteJson,
  now = Date.now(),
  signal,
} = {}) {
  const saved = await credentialsStore?.getSecret('zcode');
  let apiKey = saved?.apiKey || '';
  let baseOrigin = saved?.site ? (ZCODE_SITE_BASES[saved.site] || ZCODE_SITE_BASES.bigmodel) : '';
  let source = saved?.apiKey ? 'saved' : null;

  if (!apiKey) {
    const cliRaw = await readFile(join(home, '.zcode', 'cli', 'config.json'), 'utf8').catch(() => null);
    if (cliRaw) {
      try {
        const cfg = JSON.parse(cliRaw);
        const mainName = typeof cfg.model === 'string' ? cfg.model : cfg.model?.main;
        const providerName = typeof mainName === 'string' && mainName.includes('/') ? mainName.split('/')[0] : '';
        const opts = cfg.provider?.[providerName]?.options;
        if (opts?.apiKey && opts?.baseURL) {
          const host = new URL(opts.baseURL).hostname;
          if (['api.z.ai', 'open.bigmodel.cn', 'dev.bigmodel.cn'].includes(host)) {
            apiKey = String(opts.apiKey).trim();
            baseOrigin = new URL(opts.baseURL).origin;
            source = 'zcode-cli';
          }
        }
      } catch { /* ignore */ }
    }
  }

  if (!apiKey) {
    if (env.ZAI_API_KEY?.trim()) {
      apiKey = env.ZAI_API_KEY.trim();
      baseOrigin = ZCODE_SITE_BASES.zai;
      source = 'env';
    } else if (env.ZHIPU_API_KEY?.trim()) {
      apiKey = env.ZHIPU_API_KEY.trim();
      baseOrigin = ZCODE_SITE_BASES.bigmodel;
      source = 'env';
    }
  }

  if (!apiKey) {
    const cc = await readCcSwitchKey(home, runSQLite, (row, url) => (
      row.category === 'cn_official' || /bigmodel\.cn|z\.ai/i.test(url)
    ));
    if (cc?.key) {
      apiKey = cc.key;
      baseOrigin = /z\.ai/i.test(cc.url) ? ZCODE_SITE_BASES.zai : ZCODE_SITE_BASES.bigmodel;
      source = 'cc-switch';
    }
  }

  if (!apiKey) {
    return makeProviderResult('zcode', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未配置 ZCode / GLM Coding Plan 凭据',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const quotaUrl = `${baseOrigin || ZCODE_SITE_BASES.bigmodel}/api/monitor/usage/quota/limit`;
  const res = await fetchJsonWithTimeout(quotaUrl, {
    fetchImpl,
    headers: {
      Authorization: apiKey,
      'Accept-Language': 'en-US,en',
      'Content-Type': 'application/json',
    },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [apiKey],
  });

  if (!res.ok) {
    return makeProviderResult('zcode', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: `ZCode 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'web',
        credentialSource: source,
        failureKind: res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const payload = res.data;
  const limits = Array.isArray(payload?.data?.limits) ? payload.data.limits : null;
  if (!payload?.success || !limits) {
    return makeProviderResult('zcode', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: redactSecrets(payload?.msg || 'ZCode 响应格式无效', [apiKey]),
      usageMetadata: { source: 'web', failureKind: 'parse', credentialSource: source },
    });
  }

  const mapped = limits
    .filter((l) => l && (l.type === 'TOKENS_LIMIT' || l.type === 'CREDIT_LIMIT'))
    .map(mapZcodeWindow)
    .filter(Boolean)
    .sort((a, b) => a.windowMinutes - b.windowMinutes);
  const session = mapped.find((w) => w.windowMinutes === SESSION_WINDOW_MINUTES) || null;
  const weekly = mapped.find((w) => w.windowMinutes === WEEKLY_WINDOW_MINUTES) || null;
  const monthly = mapZcodeWindow(limits.find((l) => l && l.type === 'TIME_LIMIT'));

  return makeProviderResult('zcode', {
    status: session || weekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    session,
    weekly,
    monthly,
    planType: typeof payload.data?.level === 'string' ? payload.data.level : (baseOrigin.includes('z.ai') ? 'Z.ai' : '智谱'),
    activeProfile: {
      id: `zcode:${baseOrigin.includes('z.ai') ? 'zai' : 'bigmodel'}`,
      name: baseOrigin.includes('z.ai') ? 'Z.ai Coding Plan' : '智谱 Coding Plan',
      kind: 'subscription',
      mode: source,
    },
    usageMetadata: { source: 'web', credentialSource: source, lastSuccessfulSource: 'web' },
  });
}

// ── OpenCode Go (API-Key mode ONLY) ──────────────────────────────────────────

async function readOpenCodeAuthFileKey(home, env, platform) {
  const candidates = [];
  if (platform === 'win32' && env.APPDATA) candidates.push(join(env.APPDATA, 'opencode', 'auth.json'));
  if (env.XDG_DATA_HOME) candidates.push(join(env.XDG_DATA_HOME, 'opencode', 'auth.json'));
  candidates.push(join(home, '.local', 'share', 'opencode', 'auth.json'));
  candidates.push(join(home, 'Library', 'Application Support', 'opencode', 'auth.json'));

  for (const file of candidates) {
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const entry = parsed?.['opencode-go'];
      if (entry?.type === 'api' && typeof entry.key === 'string' && entry.key.trim()) {
        return entry.key.trim();
      }
    } catch { /* try next */ }
  }
  return '';
}

export async function collectOpenCodeGoQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  credentialsStore = null,
  now = Date.now(),
  signal,
} = {}) {
  const saved = await credentialsStore?.getSecret('opencode-go');
  let apiKey = saved?.apiKey || '';
  let source = saved?.apiKey ? 'saved' : null;

  if (!apiKey && env.OPENCODE_AUTH_CONTENT) {
    try {
      const entry = JSON.parse(env.OPENCODE_AUTH_CONTENT)?.['opencode-go'];
      if (entry?.type === 'api' && entry.key?.trim()) {
        apiKey = entry.key.trim();
        source = 'env';
      }
    } catch { /* ignore */ }
  }
  if (!apiKey) {
    apiKey = await readOpenCodeAuthFileKey(home, env, platform);
    if (apiKey) source = 'opencode-auth';
  }
  if (!apiKey && env.OPENCODE_API_KEY?.trim()) {
    apiKey = env.OPENCODE_API_KEY.trim();
    source = 'env';
  }

  if (!apiKey) {
    return makeProviderResult('opencode-go', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未配置 OpenCode Go API Key',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const res = await fetchJsonWithTimeout('https://opencode.ai/zen/go/v1/usage', {
    fetchImpl,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [apiKey],
  });

  if (!res.ok) {
    const failureKind = res.status === 401 ? 'stale-token' : (res.status === 403 ? 'no-subscription' : res.failureKind);
    return makeProviderResult('opencode-go', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 ? 'OpenCode Go API Key 无效' : `OpenCode Go 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'web',
        credentialSource: source,
        failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const u = res.data?.usage || {};
  const mapMeter = (m, mins, id, label) => (
    m && typeof m.percent === 'number' && Number.isFinite(m.percent)
      ? normalizeWindow({ id, label, usedPercent: clampPercent(m.percent), windowMinutes: mins, resetsAt: normalizeEpochMs(m.resetsAt) })
      : null
  );
  const session = mapMeter(u.rolling, SESSION_WINDOW_MINUTES, 'session', '5h');
  const weekly = mapMeter(u.weekly, WEEKLY_WINDOW_MINUTES, 'weekly', '7d');
  const monthly = mapMeter(u.monthly, MONTHLY_WINDOW_MINUTES, 'monthly', '月额度');

  return makeProviderResult('opencode-go', {
    status: session || weekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.ERROR,
    updatedAt: now,
    error: session || weekly || monthly ? null : 'OpenCode Go 响应无效',
    session,
    weekly,
    monthly,
    activeProfile: { id: 'opencode-go', name: 'OpenCode Go', kind: 'subscription', mode: source },
    usageMetadata: { source: 'web', credentialSource: source, lastSuccessfulSource: 'web' },
  });
}

// ── MiniMax (API-Key mode ONLY) ──────────────────────────────────────────────

function parseMiniMaxPercent(rem, used, total) {
  const clean = (v) => {
    if (v === null || v === undefined || v === '') return NaN;
    return Number(typeof v === 'string' ? v.trim().replace(/%$/, '') : v);
  };
  const r = clean(rem);
  if (Number.isFinite(r) && r >= 0) return clampPercent(100 - r);
  const u = clean(used);
  if (!Number.isFinite(u) || u < 0) return null;
  const t = clean(total);
  const denom = Number.isFinite(t) && t > 0 ? t : 100;
  return clampPercent(Math.round((u / denom) * 100));
}

export async function collectMiniMaxQuota({
  env = process.env,
  fetchImpl = globalThis.fetch,
  credentialsStore = null,
  now = Date.now(),
  signal,
} = {}) {
  const saved = await credentialsStore?.getSecret('minimax');
  const apiKey = saved?.apiKey || env.MINIMAX_API_KEY?.trim() || '';
  const site = saved?.site || (env.MINIMAX_SITE === 'cn' ? 'cn' : 'intl');
  const source = saved?.apiKey ? 'saved' : (apiKey ? 'env' : null);

  if (!apiKey) {
    return makeProviderResult('minimax', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未配置 MiniMax API Key',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const endpoint = site === 'cn'
    ? 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'
    : 'https://platform.minimax.io/v1/api/openplatform/coding_plan/remains';

  const res = await fetchJsonWithTimeout(endpoint, {
    fetchImpl,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [apiKey],
  });

  if (!res.ok) {
    return makeProviderResult('minimax', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 || res.status === 403 ? 'MiniMax API Key 已过期' : `MiniMax 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'web',
        credentialSource: source,
        failureKind: res.status === 401 || res.status === 403 ? 'stale-token' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const payload = res.data;
  const code = payload?.base_resp?.status_code;
  if (code !== undefined && code !== 0) {
    const expired = code === 1004 || code === 1016;
    return makeProviderResult('minimax', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: expired ? 'MiniMax API Key 无效或已过期' : redactSecrets(payload?.base_resp?.status_msg || 'MiniMax 返回错误', [apiKey]),
      usageMetadata: { source: 'web', failureKind: expired ? 'stale-token' : 'usage-unavailable', credentialSource: source },
    });
  }

  const items = Array.isArray(payload?.model_remains) ? payload.model_remains : [];
  const chosen = items.find((i) => i?.model_name === 'general') || (items.length === 1 ? items[0] : items[0]);
  if (!chosen) {
    return makeProviderResult('minimax', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'MiniMax 未返回有效模型配额',
      usageMetadata: { source: 'web', failureKind: 'usage-unavailable', credentialSource: source },
    });
  }

  const sessionPct = parseMiniMaxPercent(
    chosen.current_interval_remaining_percent,
    chosen.current_interval_used_percent,
    chosen.current_interval_total_percent,
  );
  const weeklyPct = parseMiniMaxPercent(
    chosen.current_weekly_remaining_percent,
    chosen.current_weekly_used_percent,
    chosen.current_weekly_total_percent,
  );
  const session = sessionPct !== null ? normalizeWindow({
    id: 'session',
    label: '5h',
    usedPercent: sessionPct,
    windowMinutes: SESSION_WINDOW_MINUTES,
    resetsAt: normalizeEpochMs(chosen.end_time),
  }) : null;
  const weekly = weeklyPct !== null ? normalizeWindow({
    id: 'weekly',
    label: '7d',
    usedPercent: weeklyPct,
    windowMinutes: WEEKLY_WINDOW_MINUTES,
    resetsAt: normalizeEpochMs(chosen.weekly_end_time)
      || (Number.isFinite(Number(chosen.weekly_remains_time)) && Number(chosen.weekly_remains_time) >= 0
        ? now + Number(chosen.weekly_remains_time)
        : null),
  }) : null;

  return makeProviderResult('minimax', {
    status: session || weekly ? STATUS_ENUM.OK : STATUS_ENUM.ERROR,
    updatedAt: now,
    session,
    weekly,
    planType: site === 'cn' ? '国内版' : '国际版',
    activeProfile: { id: `minimax:${site}`, name: `MiniMax (${site === 'cn' ? '国内' : '国际'})`, kind: 'subscription', mode: source },
    usageMetadata: { source: 'web', credentialSource: source, lastSuccessfulSource: 'web' },
  });
}

// ── Grok ─────────────────────────────────────────────────────────────────────

export async function collectGrokQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  signal,
} = {}) {
  const grokHome = env.GROK_HOME?.trim() || join(home, '.grok');
  const raw = await readFile(join(grokHome, 'auth.json'), 'utf8').catch(() => null);
  if (!raw) {
    return makeProviderResult('grok', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未登录 Grok CLI',
      usageMetadata: { source: 'oauth', failureKind: 'missing-credentials' },
    });
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    return makeProviderResult('grok', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Grok auth.json 无效',
      usageMetadata: { source: 'oauth', failureKind: 'parse' },
    });
  }

  let selected = null;
  for (const [key, entry] of Object.entries(parsed)) {
    if (key === 'cursor::session' || !entry || typeof entry.key !== 'string' || !entry.key) continue;
    const isPref = key === 'https://auth.x.ai' || key.startsWith('https://auth.x.ai::');
    if (isPref) {
      selected = entry;
      break;
    }
    if (!selected) selected = entry;
  }

  if (!selected) {
    return makeProviderResult('grok', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未找到可用的 Grok xAI 登录凭证',
      usageMetadata: { source: 'oauth', failureKind: 'missing-credentials' },
    });
  }

  const expiresMs = normalizeEpochMs(selected.expires_at);
  if (expiresMs && expiresMs - now <= 5 * 60_000) {
    return makeProviderResult('grok', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Grok 登录已过期，请运行 grok 刷新',
      usageMetadata: { source: 'oauth', failureKind: 'delegated-refresh-required' },
    });
  }

  const base = (env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim() || 'https://cli-chat-proxy.grok.com/v1').replace(/\/$/, '');
  const headers = {
    Authorization: `Bearer ${selected.key}`,
    'X-XAI-Token-Auth': 'xai-grok-cli',
    Accept: 'application/json',
    ...(selected.user_id ? { 'x-userid': String(selected.user_id) } : {}),
  };

  let res = await fetchJsonWithTimeout(`${base}/billing?format=credits`, {
    fetchImpl,
    headers,
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [selected.key],
  });
  if (!res.ok) {
    return makeProviderResult('grok', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 || res.status === 403 ? 'Grok 登录未授权' : `Grok 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'oauth',
        failureKind: res.status === 401 ? 'delegated-refresh-required' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  let cfg = res.data?.config || res.data || {};
  const parseMoney = (m) => {
    const num = typeof m?.val === 'string' ? Number.parseFloat(m.val) : Number(m?.val);
    return Number.isFinite(num) ? num : null;
  };
  let weekly = typeof cfg.creditUsagePercent === 'number' && Number.isFinite(cfg.creditUsagePercent)
    ? normalizeWindow({
        id: 'weekly',
        label: '7d',
        usedPercent: clampPercent(cfg.creditUsagePercent),
        windowMinutes: WEEKLY_WINDOW_MINUTES,
        resetsAt: normalizeEpochMs(cfg.currentPeriod?.end ?? cfg.billingPeriodEnd),
      })
    : null;

  let monthly = null;
  const extractMonthly = (c) => {
    const lim = parseMoney(c?.monthlyLimit);
    const used = parseMoney(c?.used);
    if (lim !== null && lim > 0 && used !== null) {
      return normalizeWindow({
        id: 'monthly',
        label: '月额度',
        usedPercent: clampPercent((used / lim) * 100),
        windowMinutes: MONTHLY_WINDOW_MINUTES,
        resetsAt: normalizeEpochMs(c.currentPeriod?.end ?? c.billingPeriodEnd),
      });
    }
    return null;
  };
  monthly = extractMonthly(cfg);

  if (!weekly && !monthly) {
    const fallback = await fetchJsonWithTimeout(`${base}/billing`, {
      fetchImpl,
      headers,
      timeoutMs: HTTP_TIMEOUT_MS,
      signal,
      secrets: [selected.key],
    });
    if (fallback.ok) {
      cfg = fallback.data?.config || fallback.data || cfg;
      monthly = extractMonthly(cfg);
      if (!weekly && typeof cfg.creditUsagePercent === 'number' && Number.isFinite(cfg.creditUsagePercent)) {
        weekly = normalizeWindow({
          id: 'weekly',
          label: '7d',
          usedPercent: clampPercent(cfg.creditUsagePercent),
          windowMinutes: WEEKLY_WINDOW_MINUTES,
          resetsAt: normalizeEpochMs(cfg.currentPeriod?.end ?? cfg.billingPeriodEnd),
        });
      }
    }
  }

  return makeProviderResult('grok', {
    status: weekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    weekly,
    monthly,
    planType: cfg.subscriptionTier || null,
    activeProfile: {
      id: selected.email || selected.user_id || 'grok',
      name: selected.email || 'Grok',
      kind: 'subscription',
      mode: 'oauth',
    },
    usageMetadata: { source: 'oauth', credentialSource: 'grok-auth', lastSuccessfulSource: 'oauth' },
  });
}

// ── Mistral Vibe ─────────────────────────────────────────────────────────────

export async function collectMistralVibeQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  signal,
} = {}) {
  let apiKey = env.MISTRAL_API_KEY?.trim() || '';
  let source = apiKey ? 'env' : null;
  if (!apiKey) {
    const vibeHome = env.VIBE_HOME?.trim() || join(home, '.vibe');
    const dotenvRaw = await readFile(join(vibeHome, '.env'), 'utf8').catch(() => null);
    if (dotenvRaw) {
      try {
        const parsed = parseEnv(dotenvRaw);
        if (parsed.MISTRAL_API_KEY?.trim()) {
          apiKey = parsed.MISTRAL_API_KEY.trim();
          source = 'dotenv';
        }
      } catch { /* ignore */ }
    }
  }

  if (!apiKey) {
    return makeProviderResult('mistral-vibe', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未配置 MISTRAL_API_KEY',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const res = await fetchJsonWithTimeout('https://api.mistral.ai/v1/billing/budget', {
    fetchImpl,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    timeoutMs: HTTP_TIMEOUT_MS,
    signal,
    secrets: [apiKey],
  });

  if (!res.ok) {
    return makeProviderResult('mistral-vibe', {
      status: res.status === 404 ? STATUS_ENUM.UNAVAILABLE : STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401 ? 'Mistral API Key 无效' : `Mistral Vibe 配额读取失败 (${res.error})`,
      usageMetadata: {
        source: 'web',
        credentialSource: source,
        failureKind: res.status === 401 ? 'stale-token' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  const budget = res.data?.vibe_budget;
  if (!budget || typeof budget.usage_percentage !== 'number' || Number(budget.initial_budget) <= 0) {
    return makeProviderResult('mistral-vibe', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '当前账号无 Mistral Vibe 预算额度',
      usageMetadata: { source: 'web', failureKind: 'no-subscription', credentialSource: source },
    });
  }

  const monthly = normalizeWindow({
    id: 'monthly',
    label: '月预算',
    usedPercent: clampPercent(budget.usage_percentage),
    windowMinutes: MONTHLY_WINDOW_MINUTES,
    resetsAt: normalizeEpochMs(budget.reset_at),
  });

  return makeProviderResult('mistral-vibe', {
    status: monthly ? STATUS_ENUM.OK : STATUS_ENUM.ERROR,
    updatedAt: now,
    monthly,
    activeProfile: { id: 'mistral-vibe', name: 'Mistral Vibe', kind: 'subscription', mode: source },
    usageMetadata: { source: 'web', credentialSource: source, lastSuccessfulSource: 'web' },
  });
}

// ── Muse ─────────────────────────────────────────────────────────────────────

const museHelpCache = new Map();

export function museHelpHasUsage(helpText) {
  const clean = String(helpText || '').replace(/\x1b\[[0-9;]*m/g, '');
  const section = clean.split(/^Commands:\s*$/m)[1]?.split(/^\S/m)[0];
  return Boolean(section && /^\s+usage(?:\s{2,}|\s*$)/m.test(section));
}

export async function collectMuseQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  findBin = findExecutable,
  exec = execCommand,
  statFile = stat,
  now = Date.now(),
  signal,
} = {}) {
  const museBin = await findBin(['muse'], { home, env, platform });
  if (!museBin) {
    return makeProviderResult('muse', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未检测到 muse CLI',
      usageMetadata: { source: 'cli', failureKind: 'cli-unavailable' },
    });
  }

  const probeEnv = { ...env, MUSE_NO_AUTO_UPDATE: '1', MUSE_LOGIN: '0', MUSE_LAUNCHER_INSTALL: '0' };
  let cacheKey = museBin;
  try {
    const info = await statFile(museBin);
    cacheKey = `${museBin}\0${info.mtimeMs}\0${info.size}`;
  } catch { /* ignore */ }

  let listsUsage = museHelpCache.get(cacheKey);
  if (listsUsage === undefined) {
    const help = await exec(museBin, ['--help'], { timeoutMs: 2_500, env: probeEnv, signal });
    if (help.code !== 0 || help.timedOut) {
      return makeProviderResult('muse', {
        status: STATUS_ENUM.ERROR,
        updatedAt: now,
        error: 'muse --help 执行失败',
        usageMetadata: { source: 'cli', failureKind: 'usage-unavailable' },
      });
    }
    listsUsage = museHelpHasUsage(help.stdout);
    museHelpCache.set(cacheKey, listsUsage);
  }
  if (!listsUsage) {
    return makeProviderResult('muse', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: 'muse 版本过旧，不支持 usage 子命令',
      usageMetadata: { source: 'cli', failureKind: 'cli-unavailable' },
    });
  }

  const run = await exec(museBin, ['usage', '--json'], { timeoutMs: 6_000, env: probeEnv, signal });
  if (run.timedOut || run.code !== 0) {
    const combined = `${run.stdout}\n${run.stderr}`;
    const signedOut = /\bnot (?:logged|signed) in\b/i.test(combined);
    return makeProviderResult('muse', {
      status: signedOut ? STATUS_ENUM.UNAVAILABLE : STATUS_ENUM.ERROR,
      updatedAt: now,
      error: signedOut ? 'Muse 未登录，请运行 muse login' : (run.timedOut ? 'Muse 查询超时' : 'Muse 配额查询失败'),
      usageMetadata: { source: 'cli', failureKind: signedOut ? 'missing-credentials' : (run.timedOut ? 'timeout' : 'server') },
    });
  }

  let payload = null;
  try { payload = JSON.parse(run.stdout.trim()); } catch { payload = null; }
  if (!payload || payload.schemaVersion !== 1 || !('allowance' in payload)) {
    return makeProviderResult('muse', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Muse 返回配额格式无效',
      usageMetadata: { source: 'cli', failureKind: 'parse' },
    });
  }

  const allowance = payload.allowance;
  if (!allowance || typeof allowance !== 'object') {
    return makeProviderResult('muse', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: payload.reason === 'api_key' ? 'Muse 使用 API Key 计费，无订阅配额' : 'Muse 暂无订阅配额',
      usageMetadata: { source: 'cli', failureKind: 'no-subscription' },
    });
  }

  const mapWin = (w, mins, id, label) => (
    w && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
      ? normalizeWindow({ id, label, usedPercent: clampPercent(w.usedPercent), windowMinutes: mins, resetsAt: normalizeEpochMs(w.resetsAtMs) })
      : null
  );
  const session = mapWin(allowance.window, SESSION_WINDOW_MINUTES, 'session', '5h');
  const weekly = mapWin(allowance.weekly, WEEKLY_WINDOW_MINUTES, 'weekly', '7d');

  return makeProviderResult('muse', {
    status: session || weekly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    session,
    weekly,
    planType: typeof allowance.tier === 'string' && allowance.tier ? allowance.tier : null,
    activeProfile: { id: 'muse-cli', name: 'Muse', kind: 'subscription', mode: 'cli' },
    usageMetadata: { source: 'cli', credentialSource: 'muse-cli', lastSuccessfulSource: 'cli' },
  });
}
