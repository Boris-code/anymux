// Bridge collectors for AnyMux's native Qoder and Enterprise (AliLang / TokenSwitch / DSH)
// pools so the unified quota summary surfaces all existing AnyMux providers seamlessly.

import { MONTHLY_WINDOW_MINUTES, STATUS_ENUM, clampPercent, normalizeEpochMs, normalizeWindow } from '../model.js';
import { makeProviderResult } from './common.js';

export function collectQoderQuotaFromData({ hubData = null, enterpriseData = null, now = Date.now() } = {}) {
  const qoder = hubData?.qoder || {};
  const qoderPool = (enterpriseData?.pools || []).find((p) => p.id === 'qoder-ide');
  const usage = qoderPool?.usage || qoder.usage || null;
  const installed = Boolean(qoder.installed || qoderPool?.status === 'available' || usage?.usedPercent != null);

  if (!installed) {
    return makeProviderResult('qoder', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未检测到 Qoder',
      usageMetadata: { source: 'cli', failureKind: 'cli-unavailable' },
    });
  }

  if (usage && Number.isFinite(Number(usage.usedPercent))) {
    const monthly = normalizeWindow({
      id: 'monthly',
      label: 'Credits',
      usedPercent: clampPercent(Number(usage.usedPercent)),
      windowMinutes: Number(usage.windowMinutes) || MONTHLY_WINDOW_MINUTES,
      resetsAt: normalizeEpochMs(usage.resetsAt || usage.expiresAt),
      used: usage.usedCredits ?? usage.used,
      total: usage.totalCredits ?? usage.total,
      remaining: usage.remainingCredits ?? usage.remaining,
    });
    return makeProviderResult('qoder', {
      status: monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      monthly,
      planType: enterpriseData?.qoder?.userType === 'teams' ? '集团账号' : 'Qoder',
      activeProfile: { id: 'qoder-official', name: 'Qoder 当前登录', kind: 'subscription', mode: 'official' },
      usageMetadata: { source: 'cli', credentialSource: usage.source || 'qoder-usage', lastSuccessfulSource: 'cli' },
    });
  }

  const paused = qoderPool?.status === 'paused' || enterpriseData?.alilang?.status === 'paused';
  const err = usage?.error || qoderPool?.reason || usage?.unavailable || 'Qoder 额度暂不可用';
  return makeProviderResult('qoder', {
    status: usage?.error || paused ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    error: err,
    activeProfile: { id: 'qoder-official', name: 'Qoder 当前登录', kind: 'subscription', mode: 'official' },
    usageMetadata: {
      source: 'cli',
      failureKind: paused ? 'paused' : (usage?.unavailable ? 'missing-credentials' : 'usage-unavailable'),
    },
  });
}

export function collectEnterpriseQuotaFromData({ enterpriseData = null, now = Date.now() } = {}) {
  if (!enterpriseData || !enterpriseData.available) {
    return makeProviderResult('enterprise', {
      status: STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      error: '未检测到集团 AI 资源池',
      usageMetadata: { source: 'web', failureKind: 'missing-credentials' },
    });
  }

  const pool = (enterpriseData.pools || []).find((p) => p.id === 'enterprise');
  const usage = pool?.usage || null;
  if (usage && Number.isFinite(Number(usage.usedPercent))) {
    const monthly = normalizeWindow({
      id: 'enterprise',
      label: 'Credits',
      usedPercent: clampPercent(Number(usage.usedPercent)),
      windowMinutes: Number(usage.windowMinutes) || MONTHLY_WINDOW_MINUTES,
      resetsAt: normalizeEpochMs(usage.resetsAt || usage.expiresAt),
      used: usage.usedCredits ?? usage.used,
      total: usage.totalCredits ?? usage.total,
      remaining: usage.remainingCredits ?? usage.remaining,
    });
    return makeProviderResult('enterprise', {
      status: monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
      updatedAt: now,
      monthly,
      planType: '集团 AI 资源池',
      activeProfile: { id: 'enterprise-pool', name: '集团资源池', kind: 'enterprise', mode: 'official' },
      usageMetadata: { source: 'web', credentialSource: 'alilang', lastSuccessfulSource: 'web' },
    });
  }

  const paused = pool?.status === 'paused' || enterpriseData.alilang?.status === 'paused';
  return makeProviderResult('enterprise', {
    status: paused ? STATUS_ENUM.ERROR : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    error: pool?.reason || enterpriseData.alilang?.reason || '集团额度需刷新验证',
    planType: '集团 AI 资源池',
    activeProfile: { id: 'enterprise-pool', name: '集团资源池', kind: 'enterprise', mode: 'official' },
    usageMetadata: { source: 'web', failureKind: paused ? 'paused' : 'usage-unavailable' },
  });
}
