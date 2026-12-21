// Claude quota collector:
// - Active identity routing FIRST (Zhipu / Enterprise relay / third-party API / official)
// - Read-only macOS Keychain lookup (3s timeout, silent on lockscreen) + ~/.claude/.credentials.json
// - Never rotates refresh tokens; freezes 401 tokens for 1h as delegated-refresh-required
// - Merges passive opt-in statusLine readings when fresher than active OAuth polls

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

import { resolveActiveClaudeIdentity } from '../active-identity.js';
import {
  MONTHLY_WINDOW_MINUTES,
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
} from '../model.js';
import { execCommand, fetchJsonWithTimeout, makeProviderResult } from './common.js';

const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const KEYCHAIN_TIMEOUT_MS = 3_000;
const OAUTH_TIMEOUT_MS = 10_000;
const STALE_TOKEN_FREEZE_MS = 60 * 60_000;
const LIVE_STATUSLINE_FRESH_MS = 10 * 60_000;

const frozenTokens = new Map();

function keychainAccountName(env = process.env) {
  let user = '';
  try {
    user = env.USER || env.USERNAME || userInfo().username || '';
  } catch {
    user = '';
  }
  return /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

export function decodeKeychainText(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^(?:[0-9a-f]{2})+$/i.test(trimmed) && !trimmed.startsWith('{')) {
    try {
      const decoded = Buffer.from(trimmed, 'hex').toString('utf8');
      if (decoded.trimStart().startsWith('{')) return decoded;
    } catch { /* keep raw */ }
  }
  return trimmed;
}

function claudeKeychainServices(configDir, home) {
  const services = [];
  if (configDir && configDir !== join(home, '.claude')) {
    const clean = configDir.replace(/[\\/]+$/, '');
    const suffix = createHash('sha256').update(clean.normalize('NFC')).digest('hex').slice(0, 8);
    services.push(`${KEYCHAIN_SERVICE}-${suffix}`);
  }
  services.push(KEYCHAIN_SERVICE);
  return [...new Set(services)];
}

/**
 * Read Claude credentials read-only from ~/.claude/.credentials.json or macOS Keychain.
 * Never prompts interactively and never writes/refreshes tokens.
 */
export async function readClaudeCredentials({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  exec = execCommand,
  claudeDir = null,
} = {}) {
  const dir = claudeDir || env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  try {
    const raw = await readFile(join(dir, '.credentials.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.claudeAiOauth?.accessToken) {
      return { credentials: parsed, source: 'file' };
    }
  } catch { /* try keychain */ }

  if (platform === 'darwin') {
    const account = keychainAccountName(env);
    for (const service of claudeKeychainServices(dir, home)) {
      const run = await exec('security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
        timeoutMs: KEYCHAIN_TIMEOUT_MS,
        env,
      }).catch(() => null);
      if (run && run.code === 0 && !run.timedOut && run.stdout.trim()) {
        try {
          const decoded = decodeKeychainText(run.stdout);
          const parsed = JSON.parse(decoded);
          if (parsed && typeof parsed === 'object' && parsed.claudeAiOauth?.accessToken) {
            return { credentials: parsed, source: 'keychain' };
          }
        } catch { /* ignore malformed keychain blob */ }
      }
      const fallback = await exec('security', ['find-generic-password', '-s', service, '-w'], {
        timeoutMs: KEYCHAIN_TIMEOUT_MS,
        env,
      }).catch(() => null);
      if (fallback && fallback.code === 0 && !fallback.timedOut && fallback.stdout.trim()) {
        try {
          const decoded = decodeKeychainText(fallback.stdout);
          const parsed = JSON.parse(decoded);
          if (parsed && typeof parsed === 'object' && parsed.claudeAiOauth?.accessToken) {
            return { credentials: parsed, source: 'keychain' };
          }
        } catch { /* ignore malformed keychain blob */ }
      }
    }
  }

  return { credentials: null, source: null };
}

function mapClaudeWindow(raw, windowMinutes, id, label) {
  if (!raw || typeof raw !== 'object') return null;
  let usedPercent = raw.utilization ?? raw.used_percentage;
  if (usedPercent == null && Number.isFinite(Number(raw.limit)) && Number(raw.limit) > 0 && Number.isFinite(Number(raw.remaining))) {
    usedPercent = ((Number(raw.limit) - Number(raw.remaining)) / Number(raw.limit)) * 100;
  }
  if (!Number.isFinite(Number(usedPercent))) return null;
  return normalizeWindow({
    id,
    label,
    usedPercent: clampPercent(Number(usedPercent)),
    windowMinutes,
    resetsAt: normalizeEpochMs(raw.resets_at ?? raw.reset_at),
  });
}

function moneyToMajor(money) {
  if (typeof money === 'number') return Number.isFinite(money) ? money : null;
  if (!money || typeof money !== 'object' || typeof money.amount_minor !== 'number') return null;
  const exp = Number.isInteger(money.exponent) && money.exponent >= 0 && money.exponent <= 6 ? money.exponent : 2;
  return money.amount_minor / (10 ** exp);
}

function mapExtraUsage(data) {
  const spend = data?.spend;
  if (spend && typeof spend === 'object') {
    const spent = moneyToMajor(spend.used);
    const spendLimit = moneyToMajor(spend.limit) ?? moneyToMajor(spend.cap?.money);
    const balance = moneyToMajor(spend.balance);
    if (spendLimit !== null || balance !== null) {
      const spentPercent = typeof spend.percent === 'number' && Number.isFinite(spend.percent)
        ? clampPercent(spend.percent)
        : (spendLimit > 0 && spent !== null ? clampPercent((spent / spendLimit) * 100) : null);
      return {
        unit: 'currency',
        currencyCode: spend.used?.currency || spend.limit?.currency || 'USD',
        enabled: spend.enabled === true,
        disabledReason: spend.disabled_reason || null,
        balance,
        spent,
        spendLimit,
        spentPercent,
      };
    }
  }
  const extra = data?.extra_usage;
  if (extra && typeof extra === 'object') {
    const spendLimit = moneyToMajor({ amount_minor: extra.monthly_limit, exponent: extra.decimal_places });
    const spent = moneyToMajor({ amount_minor: extra.used_credits, exponent: extra.decimal_places });
    if (spendLimit !== null || extra.is_enabled != null || extra.enabled != null) {
      return {
        unit: 'currency',
        currencyCode: extra.currency || 'USD',
        enabled: Boolean(extra.is_enabled ?? extra.enabled),
        disabledReason: extra.disabled_reason || null,
        balance: null,
        spent,
        spendLimit,
        spentPercent: spendLimit > 0 && spent !== null
          ? clampPercent((spent / spendLimit) * 100)
          : (typeof extra.utilization === 'number' ? clampPercent(extra.utilization) : null),
      };
    }
  }
  return null;
}

function mapOAuthPayload(data, subscription, credentialSource, now) {
  const session = mapClaudeWindow(data?.five_hour, SESSION_WINDOW_MINUTES, 'session', '5h');
  const weekly = mapClaudeWindow(data?.seven_day, WEEKLY_WINDOW_MINUTES, 'weekly', '7d');
  const scopedFable = Array.isArray(data?.limits)
    ? data.limits.find((l) => l?.kind === 'weekly_scoped' && Number.isFinite(l.percent)
      && l.scope?.model?.display_name?.trim().toLowerCase() === 'fable')
    : null;
  const fableWeekly = mapClaudeWindow(
    scopedFable ? { used_percentage: scopedFable.percent, resets_at: scopedFable.resets_at }
      : (data?.fable_weekly || data?.fable_seven_day || data?.seven_day_fable),
    WEEKLY_WINDOW_MINUTES,
    'fableWeekly',
    'Fable',
  );
  const extraUsage = mapExtraUsage(data);
  let monthly = null;
  if (!session && !weekly && extraUsage?.spendLimit > 0 && extraUsage.spentPercent !== null) {
    monthly = normalizeWindow({
      id: 'monthly',
      label: '月预算',
      usedPercent: extraUsage.spentPercent,
      windowMinutes: MONTHLY_WINDOW_MINUTES,
    });
  }
  return makeProviderResult('claude', {
    status: session || weekly || fableWeekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    session,
    weekly,
    fableWeekly,
    monthly,
    extraUsage,
    planType: subscription?.subscriptionType || subscription?.rateLimitTier || null,
    activeProfile: {
      id: 'claude-official',
      name: 'Anthropic 官方',
      kind: 'subscription',
      mode: 'official',
    },
    usageMetadata: {
      source: 'oauth',
      credentialSource,
      lastSuccessfulSource: 'oauth',
    },
  });
}

function tokenFingerprint(token) {
  return createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16);
}

export function clearClaudeFreezeCache() {
  frozenTokens.clear();
}

export async function collectClaudeQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  exec = execCommand,
  activeIdentity = null,
  liveReading = null,
  hubData = null,
  enterpriseData = null,
  claudeUsageData = null,
  now = Date.now(),
  signal,
} = {}) {
  const identity = activeIdentity || await resolveActiveClaudeIdentity({ home, env });

  // 1. Non-official active identity routes strictly to its owning provider.
  if (identity.mode === 'zhipu') {
    const activeProvider = (hubData?.ccSwitch?.providers || []).find((p) => p.agent === 'claude' && p.active);
    const usage = activeProvider?.usage || {};
    const session = normalizeWindow(usage.primary ? { ...usage.primary, id: 'session', label: '5h' } : null);
    const weekly = normalizeWindow(usage.secondary ? { ...usage.secondary, id: 'weekly', label: '7d' } : null);
    const hasBalance = Number.isFinite(Number(usage.balance));
    const hasError = Boolean(usage.error);
    return makeProviderResult('claude', {
      status: (session || weekly) ? STATUS_ENUM.OK : (hasError ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE),
      updatedAt: now,
      error: usage.error || usage.unavailable || null,
      session,
      weekly,
      planType: usage.planType || '智谱 Coding Plan',
      extraUsage: hasBalance ? {
        unit: 'currency',
        currencyCode: 'CNY',
        enabled: true,
        balance: Number(usage.balance),
        spent: Number.isFinite(Number(usage.spent)) ? Number(usage.spent) : null,
        spendLimit: null,
        spentPercent: null,
      } : null,
      activeProfile: {
        id: activeProvider?.id || identity.providerId || 'zhipu',
        name: activeProvider?.name || identity.label || '智谱 Coding Plan',
        kind: 'subscription',
        mode: 'zhipu',
      },
      usageMetadata: {
        source: 'web',
        credentialSource: 'cc-switch-zhipu',
        ...(hasError ? { failureKind: 'usage-unavailable' } : {}),
      },
    });
  }

  if (identity.mode === 'enterprise-relay') {
    const entPool = (enterpriseData?.pools || []).find((p) => p.id === 'enterprise');
    const usage = entPool?.usage || {};
    const monthly = usage.usedPercent != null
      ? normalizeWindow({ ...usage, id: 'enterprise', label: '集团', windowMinutes: MONTHLY_WINDOW_MINUTES })
      : null;
    const status = monthly
      ? STATUS_ENUM.OK
      : (entPool?.status === 'paused' ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE);
    return makeProviderResult('claude', {
      status,
      updatedAt: now,
      error: monthly ? null : (entPool?.reason || '使用集团模型中继中'),
      monthly,
      planType: '集团资源池',
      activeProfile: {
        id: identity.providerId || 'enterprise-relay',
        name: identity.label || '集团中继',
        kind: 'enterprise',
        mode: 'enterprise-relay',
      },
      usageMetadata: {
        source: 'web',
        credentialSource: 'enterprise-relay',
        ...(entPool?.status === 'paused' ? { failureKind: 'paused' } : {}),
      },
    });
  }

  if (identity.mode === 'third-party' || identity.mode === 'api-key') {
    const today = new Date(now).toISOString().slice(0, 10);
    const todayRow = (claudeUsageData?.dailyActivity || []).find((d) => d.date === today);
    const apiSpend = {
      day: today,
      costUsd: Number.isFinite(Number(claudeUsageData?.estimatedCost)) ? Number(claudeUsageData.estimatedCost) : null,
      tokens: Number(todayRow?.tokens || claudeUsageData?.aggregate?.totalTokens || 0),
      pricesKnown: true,
    };
    return makeProviderResult('claude', {
      status: apiSpend.tokens > 0 || apiSpend.costUsd !== null ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      apiSpend,
      planType: identity.label || 'API 服务',
      activeProfile: {
        id: identity.providerId || 'third-party',
        name: identity.label || 'API 服务',
        kind: 'api',
        mode: identity.mode,
      },
      usageMetadata: {
        source: 'local',
        apiKeyBilling: true,
        credentialSource: identity.mode,
      },
    });
  }

  // 2. Official mode: prefer fresh passive statusLine reading if recent & unexpired.
  if (liveReading && (now - (liveReading.receivedAt || 0)) <= LIVE_STATUSLINE_FRESH_MS) {
    const sessionValid = !liveReading.session?.resetsAt || liveReading.session.resetsAt > now;
    const weeklyValid = !liveReading.weekly?.resetsAt || liveReading.weekly.resetsAt > now;
    if ((liveReading.session && sessionValid) || (liveReading.weekly && weeklyValid)) {
      return makeProviderResult('claude', {
        status: STATUS_ENUM.OK,
        updatedAt: liveReading.receivedAt || now,
        session: liveReading.session || null,
        weekly: liveReading.weekly || null,
        planType: liveReading.planType || null,
        activeProfile: {
          id: 'claude-official',
          name: 'Anthropic 官方',
          kind: 'subscription',
          mode: 'official',
        },
        usageMetadata: {
          source: 'live-session',
          credentialSource: 'statusline',
          lastSuccessfulSource: 'live-session',
        },
      });
    }
  }

  // 3. Official OAuth read-only check (Keychain + file).
  const credRead = await readClaudeCredentials({ home, env, platform, exec });
  const oauth = credRead.credentials?.claudeAiOauth;
  const token = oauth?.accessToken;
  if (!token) {
    return makeProviderResult('claude', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未登录 Anthropic 官方账号',
      activeProfile: { id: 'claude-official', name: 'Anthropic 官方', kind: 'subscription', mode: 'official' },
      usageMetadata: { source: 'oauth', failureKind: 'missing-credentials' },
    });
  }

  const fp = tokenFingerprint(token);
  const frozenUntil = frozenTokens.get(fp) || 0;
  if (frozenUntil > now) {
    return makeProviderResult('claude', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: 'Claude 登录已过期，待终端内刷新',
      planType: oauth.subscriptionType || null,
      activeProfile: { id: 'claude-official', name: 'Anthropic 官方', kind: 'subscription', mode: 'official' },
      usageMetadata: {
        source: 'oauth',
        credentialSource: credRead.source,
        failureKind: 'delegated-refresh-required',
        retryAtMs: frozenUntil,
      },
    });
  }

  const res = await fetchJsonWithTimeout(CLAUDE_OAUTH_USAGE_URL, {
    fetchImpl,
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.0',
      Accept: 'application/json',
    },
    timeoutMs: OAUTH_TIMEOUT_MS,
    signal,
    secrets: [token],
  });

  if (!res.ok) {
    if (res.status === 401) {
      frozenTokens.set(fp, now + STALE_TOKEN_FREEZE_MS);
    }
    return makeProviderResult('claude', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      error: res.status === 401
        ? 'Claude 登录已过期，待终端内刷新'
        : (res.status === 429 ? 'Anthropic 配额查询限流 (429)' : `Anthropic 配额读取失败 (${res.error})`),
      planType: oauth.subscriptionType || null,
      activeProfile: { id: 'claude-official', name: 'Anthropic 官方', kind: 'subscription', mode: 'official' },
      usageMetadata: {
        source: 'oauth',
        credentialSource: credRead.source,
        failureKind: res.status === 401 ? 'delegated-refresh-required' : res.failureKind,
        ...(res.retryAtMs ? { retryAtMs: res.retryAtMs } : {}),
      },
    });
  }

  frozenTokens.delete(fp);
  return mapOAuthPayload(res.data, oauth, credRead.source, now);
}
