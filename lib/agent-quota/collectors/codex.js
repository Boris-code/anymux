// Codex quota collector:
// 1. Active identity routing FIRST (enterprise relay / Zhipu / third-party / official)
// 2. Official mode uses active Codex Switcher account (wham/usage), then optional
//    codex app-server JSON-RPC probe (lock-safe), then ~/.codex/auth.json HTTP,
//    then local codex-usage JSONL rate limits.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { resolveActiveCodexIdentity } from '../active-identity.js';
import {
  MONTHLY_WINDOW_MINUTES,
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
} from '../model.js';
import { probeCodexAppServer } from './codex-rpc.js';
import { fetchJsonWithTimeout, makeProviderResult } from './common.js';

const CHATGPT_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const WHAM_TIMEOUT_MS = 8_000;

function mapSwitcherWindows(usage, now) {
  if (!usage || typeof usage !== 'object') return null;
  const raw = [usage.primary, usage.secondary].filter(Boolean);
  let session = null;
  let weekly = null;
  for (const w of raw) {
    const mins = Number(w.windowMinutes ?? w.window_minutes);
    const norm = normalizeWindow(w);
    if (!norm) continue;
    if (Math.abs(mins - WEEKLY_WINDOW_MINUTES) <= 1 && !weekly) {
      weekly = { ...norm, id: 'weekly', label: '7d' };
    } else if (Math.abs(mins - SESSION_WINDOW_MINUTES) <= 1 && !session) {
      session = { ...norm, id: 'session', label: '5h' };
    } else if (!session) {
      session = { ...norm, id: 'session' };
    } else if (!weekly) {
      weekly = { ...norm, id: 'weekly' };
    }
  }
  if (!session && !weekly) return null;
  const credits = usage.credits && typeof usage.credits === 'object' ? {
    unit: 'credits',
    enabled: Boolean(usage.credits.hasCredits || usage.credits.unlimited || Number(usage.credits.balance) > 0),
    unlimited: Boolean(usage.credits.unlimited),
    balance: Number.isFinite(Number(usage.credits.balance)) ? Number(usage.credits.balance) : 0,
  } : null;
  return {
    session,
    weekly,
    extraUsage: credits,
    planType: usage.planType || null,
    updatedAt: normalizeEpochMs(usage.observedAt) || now,
  };
}

function mapWhamPayload(payload, now) {
  if (!payload || typeof payload.plan_type !== 'string') return null;
  const rate = payload.rate_limit || {};
  const convert = (raw) => {
    if (!raw || typeof raw.used_percent !== 'number') return null;
    const mins = Number(raw.limit_window_seconds) > 0 ? Math.ceil(Number(raw.limit_window_seconds) / 60) : 0;
    return { usedPercent: clampPercent(raw.used_percent), windowMinutes: mins, resetsAt: normalizeEpochMs(raw.reset_at) };
  };
  const mapped = mapSwitcherWindows({
    planType: payload.plan_type,
    primary: convert(rate.primary_window),
    secondary: convert(rate.secondary_window),
    credits: payload.credits ? {
      hasCredits: payload.credits.has_credits,
      unlimited: payload.credits.unlimited,
      balance: payload.credits.balance,
    } : null,
    observedAt: now,
  }, now);
  if (mapped) return mapped;
  const ind = payload.spend_control?.individual_limit;
  if (ind && Number.isFinite(Number(ind.remaining_percent))) {
    return {
      session: null,
      weekly: null,
      monthly: normalizeWindow({
        id: 'monthly',
        label: '月额度',
        usedPercent: clampPercent(100 - Number(ind.remaining_percent)),
        windowMinutes: MONTHLY_WINDOW_MINUTES,
        resetsAt: normalizeEpochMs(ind.reset_at),
      }),
      planType: payload.plan_type,
      updatedAt: now,
    };
  }
  return null;
}

export async function collectCodexQuota({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  configDir = null,
  fetchImpl = globalThis.fetch,
  activeIdentity = null,
  hubData = null,
  enterpriseData = null,
  codexUsageData = null,
  enableRpcProbe = true,
  rpcProbe = probeCodexAppServer,
  now = Date.now(),
  signal,
} = {}) {
  const identity = activeIdentity || await resolveActiveCodexIdentity({ home, env });
  const accounts = hubData?.codexSwitcher?.accounts || [];
  const activeSwitcher = accounts.find((a) => a.active);
  const ccProviders = (hubData?.ccSwitch?.providers || []).filter((p) => p.agent === 'codex');

  const inactiveProfiles = accounts
    .filter((a) => !a.active || identity.mode !== 'official')
    .map((a) => {
      const w = mapSwitcherWindows(a.usage, now);
      return {
        id: a.id,
        name: a.name || a.email || a.id,
        planType: a.planType || 'ChatGPT',
        kind: a.authKind === 'api_key' ? 'api' : 'subscription',
        session: w?.session || null,
        weekly: w?.weekly || null,
        error: a.usage?.error || a.usage?.unavailable || null,
      };
    });

  // 1. Enterprise relay active
  if (identity.mode === 'enterprise-relay') {
    const entPool = (enterpriseData?.pools || []).find((p) => p.id === 'enterprise');
    const usage = entPool?.usage || {};
    const monthly = usage.usedPercent != null
      ? normalizeWindow({ ...usage, id: 'enterprise', label: '集团', windowMinutes: MONTHLY_WINDOW_MINUTES })
      : null;
    return makeProviderResult('codex', {
      status: monthly ? STATUS_ENUM.OK : (entPool?.status === 'paused' ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE),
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
      inactiveProfiles,
      usageMetadata: { source: 'web', credentialSource: 'enterprise-relay' },
    });
  }

  // 2. Zhipu Coding Plan active
  if (identity.mode === 'zhipu') {
    const activeProvider = ccProviders.find((p) => p.active);
    const usage = activeProvider?.usage || {};
    const session = normalizeWindow(usage.primary ? { ...usage.primary, id: 'session', label: '5h' } : null);
    const weekly = normalizeWindow(usage.secondary ? { ...usage.secondary, id: 'weekly', label: '7d' } : null);
    return makeProviderResult('codex', {
      status: session || weekly ? STATUS_ENUM.OK : (usage.error ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE),
      updatedAt: now,
      error: usage.error || usage.unavailable || null,
      session,
      weekly,
      planType: usage.planType || '智谱 Coding Plan',
      extraUsage: Number.isFinite(Number(usage.balance)) ? {
        unit: 'currency',
        currencyCode: 'CNY',
        enabled: true,
        balance: Number(usage.balance),
      } : null,
      activeProfile: {
        id: activeProvider?.id || identity.providerId || 'zhipu',
        name: activeProvider?.name || identity.label || '智谱 Coding Plan',
        kind: 'subscription',
        mode: 'zhipu',
      },
      inactiveProfiles,
      usageMetadata: { source: 'web', credentialSource: 'cc-switch-zhipu' },
    });
  }

  // 3. Third-party API provider active (no official OAuth / no codex app-server probe)
  if (identity.mode === 'third-party') {
    const tokens = Number(codexUsageData?.aggregate?.totalTokens || 0);
    return makeProviderResult('codex', {
      status: tokens > 0 ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      planType: identity.label || 'API 服务',
      apiSpend: tokens > 0 ? { day: new Date(now).toISOString().slice(0, 10), costUsd: null, tokens, pricesKnown: false } : null,
      activeProfile: {
        id: identity.providerId || 'third-party',
        name: identity.label || '第三方接口',
        kind: 'api',
        mode: 'third-party',
      },
      inactiveProfiles,
      usageMetadata: { source: 'local', apiKeyBilling: true, credentialSource: 'third-party' },
    });
  }

  // 4. Official mode: try Switcher active usage -> codex app-server RPC -> auth.json wham/usage -> local JSONL
  const switcherProfile = activeSwitcher ? {
    id: activeSwitcher.id,
    name: activeSwitcher.name || activeSwitcher.email || activeSwitcher.id,
    kind: activeSwitcher.authKind === 'api_key' ? 'api' : 'subscription',
    mode: 'official',
  } : { id: 'codex-official', name: 'OpenAI 官方', kind: 'subscription', mode: 'official' };

  if (activeSwitcher && activeSwitcher.authKind === 'chatgpt') {
    const mapped = mapSwitcherWindows(activeSwitcher.usage, now);
    if (mapped) {
      return makeProviderResult('codex', {
        status: STATUS_ENUM.OK,
        ...mapped,
        activeProfile: switcherProfile,
        inactiveProfiles,
        usageMetadata: { source: 'web', credentialSource: 'codex-switcher', lastSuccessfulSource: 'web' },
      });
    }
  }

  // Direct ~/.codex/auth.json check
  const codexDir = env.CODEX_HOME?.trim() || join(home, '.codex');
  let localAuth = null;
  try {
    localAuth = JSON.parse(await readFile(join(codexDir, 'auth.json'), 'utf8'));
  } catch { localAuth = null; }

  const accessToken = localAuth?.tokens?.access_token;
  const accountId = localAuth?.tokens?.account_id;

  if (accessToken) {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      Origin: 'https://chatgpt.com',
      Referer: 'https://chatgpt.com/',
      'User-Agent': 'Mozilla/5.0 anymux-agent-quota',
    };
    if (accountId) headers['chatgpt-account-id'] = accountId;
    const res = await fetchJsonWithTimeout(CHATGPT_USAGE_URL, {
      fetchImpl,
      headers,
      timeoutMs: WHAM_TIMEOUT_MS,
      signal,
      secrets: [accessToken],
    });
    if (res.ok) {
      const mapped = mapWhamPayload(res.data, now);
      if (mapped) {
        return makeProviderResult('codex', {
          status: STATUS_ENUM.OK,
          ...mapped,
          activeProfile: switcherProfile,
          inactiveProfiles,
          usageMetadata: { source: 'web', credentialSource: 'codex-auth-json', lastSuccessfulSource: 'web' },
        });
      }
    }
  }

  if (enableRpcProbe && (accessToken || localAuth)) {
    const rpcRes = await rpcProbe({ home, env, platform, configDir, signal, now });
    if (rpcRes?.ok && rpcRes.reading) {
      return makeProviderResult('codex', {
        ...rpcRes.reading,
        activeProfile: switcherProfile,
        inactiveProfiles,
      });
    }
  }

  // Fallback to local session JSONL rate_limits
  const localUtil = codexUsageData?.utilization;
  const localMapped = localUtil ? mapSwitcherWindows({
    planType: codexUsageData?.subscription?.type,
    primary: localUtil.primary ? {
      usedPercent: localUtil.primary.used_percent,
      windowMinutes: localUtil.primary.window_minutes,
      resetsAt: localUtil.primary.resets_at,
    } : null,
    secondary: localUtil.secondary ? {
      usedPercent: localUtil.secondary.used_percent,
      windowMinutes: localUtil.secondary.window_minutes,
      resetsAt: localUtil.secondary.resets_at,
    } : null,
    observedAt: localUtil.observedAt,
  }, now) : null;

  if (localMapped) {
    return makeProviderResult('codex', {
      status: STATUS_ENUM.OK,
      ...localMapped,
      activeProfile: switcherProfile,
      inactiveProfiles,
      usageMetadata: { source: 'cli', credentialSource: 'codex-sessions-jsonl', lastSuccessfulSource: 'cli' },
    });
  }

  return makeProviderResult('codex', {
    status: activeSwitcher?.usage?.error ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    error: activeSwitcher?.usage?.error || activeSwitcher?.usage?.unavailable || (localAuth?.OPENAI_API_KEY ? '使用 OpenAI API Key 计费' : '未检测到 Codex 官方登录'),
    activeProfile: switcherProfile,
    inactiveProfiles,
    usageMetadata: {
      source: 'web',
      failureKind: activeSwitcher?.usage?.error ? 'stale-token' : 'missing-credentials',
      ...(localAuth?.OPENAI_API_KEY ? { apiKeyBilling: true } : {}),
    },
  });
}
