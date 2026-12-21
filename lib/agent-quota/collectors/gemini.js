// Gemini CLI quota collector (STRICTLY READ-ONLY).
// Never extracts third-party CLI clientSecret and never writes back to
// ~/.gemini/oauth_creds.json. When tokens are unexpired, queries Cloud Code
// quota endpoints; when expired or 401, reports delegated-refresh-required so
// stale retention preserves last reading, and attaches session-vault local stats.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { STATUS_ENUM, clampPercent, normalizeEpochMs, normalizeWindow, selectTightestWindow } from '../model.js';
import { fetchJsonWithTimeout, makeProviderResult } from './common.js';

const LOAD_CODE_ASSIST_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const RETRIEVE_QUOTA_URL = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota';
const TIMEOUT_MS = 10_000;

const MODEL_NAMES = {
  'gemini-3.1-pro': '3.1 Pro',
  'gemini-3.1-flash': '3.1 Flash',
  'gemini-3.1-flash-lite': '3.1 Flash Lite',
  'gemini-3.0-pro': '3.0 Pro',
  'gemini-3.0-flash': '3.0 Flash',
  'gemini-2.5-pro': '2.5 Pro',
  'gemini-2.5-flash': '2.5 Flash',
  'gemini-2.5-flash-lite': '2.5 Flash Lite',
  'gemini-2.0-pro': '2.0 Pro',
  'gemini-2.0-flash': '2.0 Flash',
};

function labelForModel(modelId) {
  if (MODEL_NAMES[modelId]) return MODEL_NAMES[modelId];
  return String(modelId || '')
    .replace(/^gemini-/i, '')
    .split('-')
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join(' ');
}

function mapGeminiBuckets(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.buckets) ? raw.buckets : []);
  const deduped = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.remainingFraction !== 'number' || !Number.isFinite(item.remainingFraction)) continue;
    if (typeof item.modelId !== 'string' || !item.modelId) continue;
    const usedPercent = clampPercent(Math.round((1 - item.remainingFraction) * 100));
    const resetsAt = normalizeEpochMs(item.resetTime);
    const key = `${usedPercent}:${resetsAt || 0}`;
    const candidate = normalizeWindow({
      id: item.modelId,
      label: labelForModel(item.modelId),
      usedPercent,
      windowMinutes: 60,
      resetsAt,
    });
    if (!candidate) continue;
    const prev = deduped.get(key);
    if (!prev || (item.modelId in MODEL_NAMES && !(prev.id in MODEL_NAMES)) || candidate.label.length < prev.label.length) {
      deduped.set(key, candidate);
    }
  }
  return [...deduped.values()];
}

export async function collectGeminiQuota({
  home = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  vaultSummary = null,
  now = Date.now(),
  signal,
} = {}) {
  const geminiHome = env.GEMINI_CLI_HOME?.trim() || join(home, '.gemini');
  const credsPath = join(geminiHome, 'oauth_creds.json');
  const vaultBucket = vaultSummary?.byProvider?.gemini || null;
  const localSpend = vaultBucket && (vaultBucket.sessions > 0 || vaultBucket.inputTokens > 0 || vaultBucket.outputTokens > 0)
    ? {
        day: new Date(now).toISOString().slice(0, 10),
        costUsd: null,
        tokens: (vaultBucket.inputTokens || 0) + (vaultBucket.outputTokens || 0),
        sessions: vaultBucket.sessions || 0,
        pricesKnown: false,
      }
    : null;

  let creds = null;
  try {
    creds = JSON.parse(await readFile(credsPath, 'utf8'));
  } catch { creds = null; }

  if (!creds || typeof creds.access_token !== 'string' || !creds.access_token) {
    return makeProviderResult('gemini', {
      status: localSpend ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      apiSpend: localSpend,
      error: localSpend ? null : '未检测到 Gemini CLI 登录',
      usageMetadata: {
        source: localSpend ? 'local' : 'oauth',
        ...(localSpend ? { apiKeyBilling: true } : { failureKind: 'missing-credentials' }),
      },
    });
  }

  const expiry = normalizeEpochMs(creds.expiry_date);
  if (expiry && expiry <= now + 60_000) {
    return makeProviderResult('gemini', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      apiSpend: localSpend,
      error: '待 Gemini CLI 刷新（不代刷第三方登录态）',
      usageMetadata: {
        source: 'oauth',
        credentialSource: 'gemini-oauth-creds',
        failureKind: 'delegated-refresh-required',
      },
    });
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${creds.access_token}`,
  };

  const projectRes = await fetchJsonWithTimeout(LOAD_CODE_ASSIST_URL, {
    fetchImpl,
    method: 'POST',
    headers,
    body: JSON.stringify({ metadata: { ideType: 'GEMINI_CLI', pluginType: 'GEMINI' } }),
    timeoutMs: TIMEOUT_MS,
    signal,
    secrets: [creds.access_token],
  });

  if (!projectRes.ok) {
    return makeProviderResult('gemini', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      apiSpend: localSpend,
      error: projectRes.status === 401 ? '待 Gemini CLI 刷新' : `Gemini 项目读取失败 (${projectRes.error})`,
      usageMetadata: {
        source: 'oauth',
        credentialSource: 'gemini-oauth-creds',
        failureKind: projectRes.status === 401 ? 'delegated-refresh-required' : projectRes.failureKind,
        ...(projectRes.retryAtMs ? { retryAtMs: projectRes.retryAtMs } : {}),
      },
    });
  }

  const projectId = projectRes.data?.cloudaicompanionProject;
  if (!projectId) {
    return makeProviderResult('gemini', {
      status: localSpend ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      apiSpend: localSpend,
      error: localSpend ? null : '未检测到 Gemini Code Assist 项目',
      usageMetadata: { source: 'oauth', failureKind: 'usage-unavailable' },
    });
  }

  const quotaRes = await fetchJsonWithTimeout(RETRIEVE_QUOTA_URL, {
    fetchImpl,
    method: 'POST',
    headers,
    body: JSON.stringify({ project: projectId }),
    timeoutMs: TIMEOUT_MS,
    signal,
    secrets: [creds.access_token],
  });

  if (!quotaRes.ok) {
    return makeProviderResult('gemini', {
      status: STATUS_ENUM.ERROR,
      updatedAt: now,
      apiSpend: localSpend,
      error: quotaRes.status === 401 ? '待 Gemini CLI 刷新' : `Gemini 配额读取失败 (${quotaRes.error})`,
      usageMetadata: {
        source: 'oauth',
        credentialSource: 'gemini-oauth-creds',
        failureKind: quotaRes.status === 401 ? 'delegated-refresh-required' : quotaRes.failureKind,
        ...(quotaRes.retryAtMs ? { retryAtMs: quotaRes.retryAtMs } : {}),
      },
    });
  }

  const buckets = mapGeminiBuckets(quotaRes.data);
  const tight = selectTightestWindow({ buckets });
  return makeProviderResult('gemini', {
    status: buckets.length ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    session: tight ? { ...tight, id: 'session', label: tight.label || '模型池' } : null,
    buckets,
    apiSpend: localSpend,
    planType: 'Gemini CLI',
    activeProfile: { id: 'gemini-cli', name: 'Gemini OAuth', kind: 'subscription', mode: 'official' },
    usageMetadata: {
      source: 'oauth',
      credentialSource: 'gemini-oauth-creds',
      lastSuccessfulSource: 'oauth',
    },
  });
}
