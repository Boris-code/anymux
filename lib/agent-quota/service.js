// Unified Agent Quota scheduler & state coordinator.
// - Viewer-driven on-demand polling (zero timers when idle)
// - 15m default refresh / 5m min refetch throttle / exponential backoff + Retry-After
// - 30m transient / 24h delegated-refresh & rate-limited stale retention with expired-window stripping
// - Atomic 0o600 snapshot persistence + 14-day readings history

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { replaceFile } from '../atomic-file.js';
import { configDirectory } from '../runtime-config.js';
import { resolveActiveClaudeIdentity, resolveActiveCodexIdentity } from './active-identity.js';
import { collectAntigravityQuota } from './collectors/antigravity.js';
import { collectClaudeQuota } from './collectors/claude.js';
import { collectCodexQuota } from './collectors/codex.js';
import { makeProviderResult } from './collectors/common.js';
import { collectCopilotQuota } from './collectors/copilot.js';
import { collectEnterpriseQuotaFromData, collectQoderQuotaFromData } from './collectors/existing-bridge.js';
import { collectGeminiQuota } from './collectors/gemini.js';
import {
  collectDeepSeekQuota,
  collectGrokQuota,
  collectKimiQuota,
  collectMiniMaxQuota,
  collectMistralVibeQuota,
  collectMuseQuota,
  collectOpenCodeGoQuota,
  collectZcodeQuota,
} from './collectors/longtail.js';
import { createQuotaCredentialsStore } from './credentials-store.js';
import {
  LONG_RETENTION_FAILURE_KINDS,
  PROVIDER_BY_ID,
  PROVIDER_CATALOG,
  PROVIDER_IDS,
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  collectWindows,
  normalizeEpochMs,
  normalizeWindow,
  withoutResetWindows,
} from './model.js';
import { createReadingsStore } from './readings-store.js';

export const DEFAULT_REFRESH_MS = 15 * 60_000;
export const MIN_REFETCH_MS = 5 * 60_000;
export const VIEWER_TTL_MS = 20 * 60_000;
export const TRANSIENT_STALE_MS = 30 * 60_000;
export const LONG_STALE_MS = 24 * 60 * 60_000;
export const MISSING_SKIP_COOLDOWN_MS = 6 * 60 * 60_000;
export const SLOW_CLI_PROVIDERS = new Set(['antigravity']);
export const MISSING_SKIP_FAILURE_KINDS = new Set(['missing-credentials', 'cli-unavailable']);
export const NON_RETRYABLE_FAILURE_KINDS = new Set([
  'missing-credentials',
  'cli-unavailable',
  'missing-scope',
  'no-subscription',
  'usage-unavailable',
  'paused',
  'unsupported',
  'delegated-refresh-required',
]);
const SHARED_CONTEXT_PROVIDERS = new Set(['claude', 'codex', 'gemini', 'qoder', 'enterprise']);
const LIVE_DEDUPE_MS = 30_000;
const SAME_WINDOW_TOLERANCE_MS = 60_000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_STREAK = 8;

async function atomicWriteJson(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await replaceFile(tmp, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

function isSameWindowReset(a, b) {
  if (!a || !b) return a === b;
  return Math.abs(a - b) <= SAME_WINDOW_TOLERANCE_MS;
}

function isStaleIncomingWindow(prev, incoming, now) {
  if (!prev || !prev.resetsAt || !incoming?.resetsAt) return false;
  if (prev.resetsAt <= now) return false;
  if (incoming.resetsAt < prev.resetsAt - SAME_WINDOW_TOLERANCE_MS) return true;
  return isSameWindowReset(incoming.resetsAt, prev.resetsAt) && incoming.usedPercent < prev.usedPercent;
}

function sameIdentityProfile(a, b) {
  const ma = a?.activeProfile?.mode || '';
  const mb = b?.activeProfile?.mode || '';
  if (ma && mb && ma !== mb) return false;
  const ia = a?.activeProfile?.id || '';
  const ib = b?.activeProfile?.id || '';
  if (ma && mb && ia && ib && ia !== ib && (ma === 'zhipu' || ma === 'enterprise-relay')) return false;
  return true;
}

export function createAgentQuotaService(options = {}) {
  const home = options.home || homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const configDir = configDirectory({ configDir: options.configDir, home });
  const snapshotPath = options.snapshotPath || join(configDir, 'agent-quota-snapshot.json');
  const prefsPath = options.prefsPath || join(configDir, 'agent-quota-prefs.json');
  const nowFn = options.now || (() => Date.now());
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const refreshMs = Number.isFinite(options.refreshMs) ? Math.max(1_000, options.refreshMs) : DEFAULT_REFRESH_MS;
  const minRefetchMs = Number.isFinite(options.minRefetchMs) ? Math.max(0, options.minRefetchMs) : MIN_REFETCH_MS;
  const viewerTtlMs = Number.isFinite(options.viewerTtlMs) ? Math.max(10_000, options.viewerTtlMs) : VIEWER_TTL_MS;
  const baseBackoffMs = Number.isFinite(options.baseBackoffMs) ? Math.max(10, options.baseBackoffMs) : BASE_BACKOFF_MS;
  const missingSkipCooldownMs = Number.isFinite(options.missingSkipCooldownMs)
    ? Math.max(0, options.missingSkipCooldownMs)
    : MISSING_SKIP_COOLDOWN_MS;
  const dueSlopMs = Math.min(50, Math.floor(baseBackoffMs / 4));

  const credentialsStore = options.credentialsStore || createQuotaCredentialsStore({ configDir });
  const readingsStore = options.readingsStore || createReadingsStore({ configDir, now: nowFn });

  const getAgentHub = options.getAgentHub || (() => null);
  const getEnterpriseService = options.getEnterpriseService || (() => null);
  const getClaudeUsage = options.getClaudeUsage || (() => null);
  const getCodexUsage = options.getCodexUsage || (() => null);
  const getVaultSummary = options.getVaultSummary || (() => null);

  const customCollectors = options.collectors || {};
  const activeProviderIds = Array.isArray(options.providers) && options.providers.length
    ? options.providers.filter((id) => PROVIDER_BY_ID[id])
    : PROVIDER_IDS;
  const activeProviderSet = new Set(activeProviderIds);
  const mainProviderIds = activeProviderIds.filter((id) => !SLOW_CLI_PROVIDERS.has(id));
  const slowProviderIds = activeProviderIds.filter((id) => SLOW_CLI_PROVIDERS.has(id));

  let loaded = false;
  let loadPromise = null;
  let disposed = false;
  let hasRestoredSnapshot = false;
  let lastViewerAt = 0;
  let pollTimer = null;
  let inFlightMain = null;
  let inFlightSlow = null;
  const inFlightByProvider = new Map();
  let lastPollAt = 0;
  let lastMainPollAt = 0;
  let lastSlowPollAt = 0;
  let dirtyPersist = false;
  let persistQueue = Promise.resolve();

  const stateByProvider = new Map();
  const lastOkByProvider = new Map();
  const backoffByProvider = new Map();
  const skippedMissingByProvider = new Map();
  let disabledProviders = new Set();
  let liveClaudeReading = null;
  let lastLiveIngestKey = '';
  let lastLiveIngestAt = 0;

  for (const id of PROVIDER_IDS) {
    stateByProvider.set(id, makeProviderResult(id, { status: STATUS_ENUM.IDLE, updatedAt: 0 }));
  }

  async function ensureLoaded() {
    if (loaded) return;
    if (!loadPromise) {
      loadPromise = Promise.all([
        readFile(snapshotPath, 'utf8')
          .then((raw) => {
            const parsed = JSON.parse(raw);
            const providers = parsed?.providers;
            if (providers && typeof providers === 'object') {
              const t = nowFn();
              for (const [id, entry] of Object.entries(providers)) {
                if (!PROVIDER_BY_ID[id] || !entry || typeof entry !== 'object') continue;
                const cleaned = withoutResetWindows(entry, t);
                const restored = makeProviderResult(id, {
                  ...cleaned,
                  stale: cleaned.status === STATUS_ENUM.OK ? true : Boolean(cleaned.stale),
                });
                stateByProvider.set(id, restored);
                if (restored.status !== STATUS_ENUM.IDLE) {
                  hasRestoredSnapshot = true;
                }
                if (cleaned.status === STATUS_ENUM.OK) {
                  lastOkByProvider.set(id, restored);
                }
              }
            }
          })
          .catch(() => {}),
        readFile(prefsPath, 'utf8')
          .then((raw) => {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.disabledProviders)) {
              const next = new Set();
              for (const rawId of parsed.disabledProviders) {
                const id = typeof rawId === 'string' ? rawId.trim() : '';
                if (id && PROVIDER_BY_ID[id]) next.add(id);
              }
              disabledProviders = next;
            }
          })
          .catch(() => {}),
      ]).finally(() => { loaded = true; });
    }
    await loadPromise;
  }

  function persistSnapshot() {
    if (disposed || !dirtyPersist) return persistQueue;
    dirtyPersist = false;
    const providers = {};
    for (const id of PROVIDER_IDS) {
      const entry = stateByProvider.get(id);
      if (entry && entry.status !== STATUS_ENUM.IDLE) {
        providers[id] = entry;
      }
    }
    const payload = { version: 1, updatedAt: nowFn(), providers };
    persistQueue = persistQueue.catch(() => {}).then(() => atomicWriteJson(snapshotPath, payload)).catch(() => {});
    return persistQueue;
  }

  function applyResultPolicy(id, fresh, now) {
    if (!fresh) return stateByProvider.get(id);
    if (id === 'claude' && fresh.status === STATUS_ENUM.UNAVAILABLE && liveClaudeReading
      && (now - liveClaudeReading.receivedAt) <= 10 * 60_000
      && !['zhipu', 'enterprise-relay', 'third-party', 'api-key'].includes(fresh.activeProfile?.mode)) {
      return stateByProvider.get('claude');
    }
    if (fresh.status === STATUS_ENUM.OK) {
      backoffByProvider.delete(id);
      skippedMissingByProvider.delete(id);
      const normalized = makeProviderResult(id, { ...fresh, stale: false, updatedAt: fresh.updatedAt || now });
      stateByProvider.set(id, normalized);
      lastOkByProvider.set(id, normalized);
      dirtyPersist = true;
      void readingsStore.record(normalized, now).catch(() => {});
      return normalized;
    }

    const kind = fresh.usageMetadata?.failureKind || 'unknown';

    if (fresh.status === STATUS_ENUM.ERROR) {
      skippedMissingByProvider.delete(id);
      let retryAtMs = 0;
      if (!NON_RETRYABLE_FAILURE_KINDS.has(kind)) {
        const prev = backoffByProvider.get(id) || { streak: 0, retryAtMs: 0 };
        const streak = Math.min(MAX_BACKOFF_STREAK, prev.streak + 1);
        const expWait = Math.min(refreshMs, baseBackoffMs * (2 ** (streak - 1)));
        const explicitRetry = Number(fresh.usageMetadata?.retryAtMs) || 0;
        retryAtMs = Math.max(now + expWait, explicitRetry);
        backoffByProvider.set(id, { streak, retryAtMs, retryable: true, failureKind: kind });
      } else {
        backoffByProvider.delete(id);
      }

      const lastOk = lastOkByProvider.get(id);
      const retentionMs = LONG_RETENTION_FAILURE_KINDS.has(kind) ? LONG_STALE_MS : TRANSIENT_STALE_MS;
      if (lastOk && sameIdentityProfile(lastOk, fresh) && (now - lastOk.updatedAt) <= retentionMs) {
        const stripped = withoutResetWindows(lastOk, now);
        const windows = collectWindows(stripped);
        if (windows.length > 0) {
          const retained = makeProviderResult(id, {
            ...stripped,
            status: STATUS_ENUM.OK,
            stale: true,
            error: fresh.error || null,
            usageMetadata: {
              ...(stripped.usageMetadata || {}),
              staleReason: kind,
              lastError: fresh.error || null,
              lastErrorAt: now,
              ...(retryAtMs ? { retryAtMs } : {}),
            },
          });
          stateByProvider.set(id, retained);
          dirtyPersist = true;
          return retained;
        }
      }
    } else {
      backoffByProvider.delete(id);
      if (fresh.status === STATUS_ENUM.UNAVAILABLE && MISSING_SKIP_FAILURE_KINDS.has(kind) && missingSkipCooldownMs > 0) {
        skippedMissingByProvider.set(id, { failureKind: kind, skipUntilMs: now + missingSkipCooldownMs });
      } else {
        skippedMissingByProvider.delete(id);
      }
    }

    const normalized = makeProviderResult(id, { ...fresh, stale: false, updatedAt: fresh.updatedAt || now });
    stateByProvider.set(id, normalized);
    dirtyPersist = true;
    return normalized;
  }

  function needsSharedContext(ids) {
    return ids.some((id) => SHARED_CONTEXT_PROVIDERS.has(id) || typeof customCollectors[id] === 'function');
  }

  async function buildSharedContext() {
    const hub = getAgentHub();
    const ent = getEnterpriseService();
    const [hubData, enterpriseData, claudeUsageData, codexUsageData, vaultSummary] = await Promise.all([
      hub && typeof hub.status === 'function'
        ? hub.status({ claude: true, codex: true, includeInactive: false, triggerBackgroundInactive: false }).catch(() => null)
        : null,
      ent && typeof ent.status === 'function' ? ent.status({ claude: true, codex: true }).catch(() => null) : null,
      Promise.resolve(getClaudeUsage?.()).catch(() => null),
      Promise.resolve(getCodexUsage?.()).catch(() => null),
      Promise.resolve(getVaultSummary?.()).catch(() => null),
    ]);
    return { hubData, enterpriseData, claudeUsageData, codexUsageData, vaultSummary };
  }

  async function runSingleCollector(id, shared, { force = false, signal } = {}) {
    if (typeof customCollectors[id] === 'function') {
      return customCollectors[id]({ home, env, platform, configDir, fetchImpl, credentialsStore, liveReading: id === 'claude' ? liveClaudeReading : null, ...shared, force, now: nowFn(), signal });
    }
    const now = nowFn();
    switch (id) {
      case 'claude': {
        const activeIdentity = await resolveActiveClaudeIdentity({ home, env });
        return collectClaudeQuota({
          home, env, platform, fetchImpl, activeIdentity,
          liveReading: liveClaudeReading,
          hubData: shared.hubData,
          enterpriseData: shared.enterpriseData,
          claudeUsageData: shared.claudeUsageData,
          now,
          signal,
        });
      }
      case 'codex': {
        const activeIdentity = await resolveActiveCodexIdentity({ home, env });
        return collectCodexQuota({
          home, env, platform, configDir, fetchImpl, activeIdentity,
          hubData: shared.hubData,
          enterpriseData: shared.enterpriseData,
          codexUsageData: shared.codexUsageData,
          enableRpcProbe: options.enableCodexRpc !== false,
          now,
          signal,
        });
      }
      case 'antigravity':
        return collectAntigravityQuota({ home, env, platform, force, now, signal });
      case 'gemini':
        return collectGeminiQuota({ home, env, fetchImpl, vaultSummary: shared.vaultSummary, now, signal });
      case 'qoder':
        return collectQoderQuotaFromData({ hubData: shared.hubData, enterpriseData: shared.enterpriseData, now });
      case 'enterprise':
        return collectEnterpriseQuotaFromData({ enterpriseData: shared.enterpriseData, now });
      case 'copilot':
        return collectCopilotQuota({ home, env, platform, now, signal });
      case 'deepseek':
        return collectDeepSeekQuota({ home, env, fetchImpl, credentialsStore, now, signal });
      case 'kimi':
        return collectKimiQuota({ home, env, fetchImpl, now, signal });
      case 'zcode':
        return collectZcodeQuota({ home, env, fetchImpl, credentialsStore, now, signal });
      case 'opencode-go':
        return collectOpenCodeGoQuota({ home, env, platform, fetchImpl, credentialsStore, now, signal });
      case 'minimax':
        return collectMiniMaxQuota({ env, fetchImpl, credentialsStore, now, signal });
      case 'grok':
        return collectGrokQuota({ home, env, fetchImpl, now, signal });
      case 'mistral-vibe':
        return collectMistralVibeQuota({ home, env, fetchImpl, now, signal });
      case 'muse':
        return collectMuseQuota({ home, env, platform, now, signal });
      default:
        return makeProviderResult(id, { status: STATUS_ENUM.UNAVAILABLE, updatedAt: now });
    }
  }

  function shouldSkipForBackoff(id, force, now) {
    if (force) return false;
    const b = backoffByProvider.get(id);
    if (!b) return false;
    return (now + dueSlopMs) < b.retryAtMs;
  }

  function shouldSkipForMissing(id, force, now) {
    if (force || missingSkipCooldownMs <= 0) return false;
    const entry = skippedMissingByProvider.get(id);
    if (!entry) return false;
    if (now >= entry.skipUntilMs) {
      skippedMissingByProvider.delete(id);
      return false;
    }
    return true;
  }

  async function refreshProvider(id, { force = false, signal } = {}) {
    if (!PROVIDER_BY_ID[id]) return null;
    const existing = inFlightByProvider.get(id);
    if (existing) return existing;
    const p = (async () => {
      await ensureLoaded();
      const now = nowFn();
      if (!force && disabledProviders.has(id)) {
        return stateByProvider.get(id);
      }
      if (force) {
        skippedMissingByProvider.delete(id);
      } else if (shouldSkipForBackoff(id, force, now) || shouldSkipForMissing(id, force, now)) {
        return stateByProvider.get(id);
      }
      const shared = needsSharedContext([id]) ? await buildSharedContext() : {};
      const raw = await runSingleCollector(id, shared, { force, signal }).catch((err) => (
        makeProviderResult(id, {
          status: STATUS_ENUM.ERROR,
          updatedAt: nowFn(),
          error: err?.message || '采集异常',
          usageMetadata: { failureKind: 'unknown' },
        })
      ));
      const applied = applyResultPolicy(id, raw, nowFn());
      await persistSnapshot();
      return applied;
    })().finally(() => {
      if (inFlightByProvider.get(id) === p) inFlightByProvider.delete(id);
      scheduleNextPoll();
    });
    inFlightByProvider.set(id, p);
    return p;
  }

  async function runLaneBatch(laneIds, { force = false, signal } = {}) {
    const now = nowFn();
    const enabledIds = laneIds.filter((id) => !disabledProviders.has(id));
    if (force) {
      for (const id of enabledIds) {
        skippedMissingByProvider.delete(id);
      }
    }
    const targets = enabledIds.filter((id) => (
      !shouldSkipForBackoff(id, force, now) && !shouldSkipForMissing(id, force, now)
    ));
    if (!targets.length) {
      return { polledAt: now, updated: false };
    }
    const shared = needsSharedContext(targets) ? await buildSharedContext() : {};
    const results = await Promise.allSettled(
      targets.map((id) => runSingleCollector(id, shared, { force, signal })),
    );
    const settledNow = nowFn();
    results.forEach((res, idx) => {
      const id = targets[idx];
      const value = res.status === 'fulfilled'
        ? res.value
        : makeProviderResult(id, {
            status: STATUS_ENUM.ERROR,
            updatedAt: settledNow,
            error: res.reason?.message || '采集异常',
            usageMetadata: { failureKind: 'unknown' },
          });
      applyResultPolicy(id, value, settledNow);
    });
    await persistSnapshot();
    return { polledAt: settledNow, updated: true };
  }

  function hasEnabledIn(laneIds) {
    return laneIds.some((id) => !disabledProviders.has(id));
  }

  async function refreshMainLane({ force = false, signal } = {}) {
    if (inFlightMain) return inFlightMain;
    await ensureLoaded();
    if (!hasEnabledIn(mainProviderIds)) return null;
    const now = nowFn();
    if (!force && lastMainPollAt > 0 && (now - lastMainPollAt) < minRefetchMs) {
      return null;
    }
    const run = (async () => {
      const res = await runLaneBatch(mainProviderIds, { force, signal });
      lastMainPollAt = res.polledAt;
      lastPollAt = Math.max(lastPollAt, res.polledAt);
      return res;
    })().finally(() => {
      if (inFlightMain === run) inFlightMain = null;
      scheduleNextPoll();
    });
    inFlightMain = run;
    return run;
  }

  async function refreshSlowLane({ force = false, signal } = {}) {
    if (inFlightSlow) return inFlightSlow;
    await ensureLoaded();
    if (!hasEnabledIn(slowProviderIds)) return null;
    const now = nowFn();
    if (!force && lastSlowPollAt > 0 && (now - lastSlowPollAt) < minRefetchMs) {
      return null;
    }
    const run = (async () => {
      const res = await runLaneBatch(slowProviderIds, { force, signal });
      lastSlowPollAt = res.polledAt;
      lastPollAt = Math.max(lastPollAt, res.polledAt);
      return res;
    })().finally(() => {
      if (inFlightSlow === run) inFlightSlow = null;
      scheduleNextPoll();
    });
    inFlightSlow = run;
    return run;
  }

  async function refreshAll({ force = false, signal } = {}) {
    await ensureLoaded();
    await Promise.all([
      refreshMainLane({ force, signal }),
      refreshSlowLane({ force, signal }),
    ]);
    return buildSummaryPayload();
  }

  function onPollTimerFired() {
    pollTimer = null;
    if (disposed) return;
    const now = nowFn();
    if (!lastViewerAt || (now - lastViewerAt) > viewerTtlMs) return;

    let launchedMain = false;
    let launchedSlow = false;
    let launchedSingle = false;

    if (hasEnabledIn(mainProviderIds) && (lastMainPollAt === 0 || (now + dueSlopMs) >= lastMainPollAt + refreshMs)) {
      launchedMain = true;
      void refreshMainLane({ force: false }).catch(() => {});
    }
    if (hasEnabledIn(slowProviderIds) && (lastSlowPollAt === 0 || (now + dueSlopMs) >= lastSlowPollAt + refreshMs)) {
      launchedSlow = true;
      void refreshSlowLane({ force: false }).catch(() => {});
    }

    for (const [id, entry] of backoffByProvider.entries()) {
      if (!activeProviderSet.has(id) || disabledProviders.has(id) || !entry.retryable) continue;
      if (inFlightByProvider.has(id)) continue;
      const isSlow = SLOW_CLI_PROVIDERS.has(id);
      if ((isSlow && (launchedSlow || inFlightSlow)) || (!isSlow && (launchedMain || inFlightMain))) continue;
      if (entry.retryAtMs <= (now + dueSlopMs)) {
        launchedSingle = true;
        void refreshProvider(id, { force: false }).catch(() => {});
      }
    }

    if (!launchedMain && !launchedSlow && !launchedSingle) {
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    if (disposed) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const now = nowFn();
    if (!lastViewerAt || (now - lastViewerAt) > viewerTtlMs) {
      return; // Zero background polling when no viewer is active.
    }

    let nextRegularAt = Infinity;
    if (hasEnabledIn(mainProviderIds)) {
      const mainAt = lastMainPollAt > 0 ? lastMainPollAt + refreshMs : now + refreshMs;
      if (mainAt < nextRegularAt) nextRegularAt = mainAt;
    }
    if (hasEnabledIn(slowProviderIds)) {
      const slowAt = lastSlowPollAt > 0 ? lastSlowPollAt + refreshMs : now + refreshMs;
      if (slowAt < nextRegularAt) nextRegularAt = slowAt;
    }

    let nextFailureAt = Infinity;
    for (const [id, entry] of backoffByProvider.entries()) {
      if (!activeProviderSet.has(id) || disabledProviders.has(id) || !entry.retryable) continue;
      if (inFlightByProvider.has(id)) continue;
      const isSlow = SLOW_CLI_PROVIDERS.has(id);
      if ((isSlow && inFlightSlow) || (!isSlow && inFlightMain)) continue;
      if (entry.retryAtMs < nextFailureAt) {
        nextFailureAt = entry.retryAtMs;
      }
    }

    const nextWakeAt = Math.min(nextRegularAt, nextFailureAt);
    if (!Number.isFinite(nextWakeAt)) return;

    const delayMs = Math.max(10, nextWakeAt - now);
    pollTimer = setTimeout(onPollTimerFired, delayMs);
    pollTimer.unref?.();
  }

  function touchViewer() {
    lastViewerAt = nowFn();
    scheduleNextPoll();
  }

  async function buildSummaryPayload() {
    await ensureLoaded();
    const providers = {};
    for (const entry of PROVIDER_CATALOG) {
      providers[entry.id] = stateByProvider.get(entry.id);
    }
    const credentials = await credentialsStore.getPublicStatus();
    return {
      updatedAt: lastPollAt || nowFn(),
      refreshIntervalMs: refreshMs,
      refreshing: Boolean(inFlightMain || inFlightSlow || inFlightByProvider.size > 0),
      disabledProviders: [...disabledProviders],
      providers,
      catalog: PROVIDER_CATALOG,
      credentials,
    };
  }

  async function getSummary({ force = false, provider = '' } = {}) {
    touchViewer();
    await ensureLoaded();
    if (provider && PROVIDER_BY_ID[provider]) {
      if (force || !disabledProviders.has(provider)) {
        const current = stateByProvider.get(provider);
        if (force || current?.status === STATUS_ENUM.IDLE || (nowFn() - (current?.updatedAt || 0)) >= minRefetchMs) {
          await refreshProvider(provider, { force });
        }
      }
      return buildSummaryPayload();
    }
    if (force) {
      return refreshAll({ force: true });
    }
    const now = nowFn();
    if (lastMainPollAt > 0 || hasRestoredSnapshot) {
      if (hasEnabledIn(mainProviderIds) && (lastMainPollAt === 0 || (now - lastMainPollAt) >= refreshMs)) {
        void refreshMainLane({ force: false }).catch(() => {});
      }
      if (hasEnabledIn(slowProviderIds) && (lastSlowPollAt === 0 || (now - lastSlowPollAt) >= refreshMs)) {
        void refreshSlowLane({ force: false }).catch(() => {});
      }
      return buildSummaryPayload();
    }
    // Cold startup without persisted snapshot: fire slow CLI lane asynchronously and await HTTP main lane.
    if (hasEnabledIn(slowProviderIds)) {
      void refreshSlowLane({ force: false }).catch(() => {});
    }
    if (hasEnabledIn(mainProviderIds)) {
      await refreshMainLane({ force: false });
    }
    return buildSummaryPayload();
  }

  async function refresh({ force = true, provider = '' } = {}) {
    touchViewer();
    if (provider && PROVIDER_BY_ID[provider]) {
      await refreshProvider(provider, { force });
      return buildSummaryPayload();
    }
    return refreshAll({ force });
  }

  async function ingestClaudeLiveStatusLine(payload = {}) {
    await ensureLoaded();
    const now = nowFn();
    const rl = payload.rate_limits && typeof payload.rate_limits === 'object' ? payload.rate_limits : payload;
    const mapWin = (raw, mins, id, label) => {
      if (!raw || typeof raw !== 'object') return null;
      const pct = raw.used_percentage ?? raw.utilization ?? raw.usedPercent;
      if (!Number.isFinite(Number(pct))) return null;
      return normalizeWindow({
        id,
        label,
        usedPercent: clampPercent(Number(pct)),
        windowMinutes: mins,
        resetsAt: normalizeEpochMs(raw.resets_at ?? raw.reset_at ?? raw.resetsAt),
      });
    };

    const incomingSession = mapWin(rl.five_hour || rl.session, SESSION_WINDOW_MINUTES, 'session', '5h');
    const incomingWeekly = mapWin(rl.seven_day || rl.weekly, WEEKLY_WINDOW_MINUTES, 'weekly', '7d');
    if (!incomingSession && !incomingWeekly) {
      return { accepted: false, reason: 'no_rate_limits' };
    }

    const dedupeKey = `${incomingSession?.usedPercent ?? ''}:${incomingSession?.resetsAt ?? ''}|${incomingWeekly?.usedPercent ?? ''}:${incomingWeekly?.resetsAt ?? ''}`;
    if (dedupeKey === lastLiveIngestKey && (now - lastLiveIngestAt) < LIVE_DEDUPE_MS) {
      return { accepted: true, duplicate: true };
    }

    const prev = liveClaudeReading;
    if (prev) {
      if (incomingSession && isStaleIncomingWindow(prev.session, incomingSession, now)) {
        return { accepted: false, reason: 'stale_window' };
      }
      if (incomingWeekly && isStaleIncomingWindow(prev.weekly, incomingWeekly, now)) {
        return { accepted: false, reason: 'stale_window' };
      }
    }

    lastLiveIngestKey = dedupeKey;
    lastLiveIngestAt = now;
    liveClaudeReading = {
      session: incomingSession || prev?.session || null,
      weekly: incomingWeekly || prev?.weekly || null,
      planType: typeof payload.plan_type === 'string' ? payload.plan_type : (prev?.planType || null),
      receivedAt: now,
    };

    const activeIdentity = await resolveActiveClaudeIdentity({ home, env }).catch(() => ({ mode: 'official' }));
    if (activeIdentity.mode === 'official') {
      skippedMissingByProvider.delete('claude');
      const updated = makeProviderResult('claude', {
        status: STATUS_ENUM.OK,
        updatedAt: now,
        session: liveClaudeReading.session,
        weekly: liveClaudeReading.weekly,
        planType: liveClaudeReading.planType,
        activeProfile: { id: 'claude-official', name: 'Anthropic 官方', kind: 'subscription', mode: 'official' },
        usageMetadata: { source: 'live-session', credentialSource: 'statusline', lastSuccessfulSource: 'live-session' },
      });
      applyResultPolicy('claude', updated, now);
      await persistSnapshot();
    }
    return { accepted: true, duplicate: false };
  }

  function invalidate(providerId = '') {
    if (providerId && PROVIDER_BY_ID[providerId]) {
      backoffByProvider.delete(providerId);
      skippedMissingByProvider.delete(providerId);
      if (lastViewerAt && (nowFn() - lastViewerAt) <= viewerTtlMs && !disabledProviders.has(providerId)) {
        void refreshProvider(providerId, { force: true });
      }
      return;
    }
    backoffByProvider.clear();
    skippedMissingByProvider.clear();
    lastPollAt = 0;
    lastMainPollAt = 0;
    lastSlowPollAt = 0;
    if (lastViewerAt && (nowFn() - lastViewerAt) <= viewerTtlMs) {
      void refreshAll({ force: true });
    }
  }

  async function getPreferences() {
    await ensureLoaded();
    return { disabledProviders: [...disabledProviders] };
  }

  async function setDisabledProviders(ids = []) {
    await ensureLoaded();
    const next = new Set();
    if (Array.isArray(ids)) {
      for (const raw of ids) {
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (id && PROVIDER_BY_ID[id]) next.add(id);
      }
    }
    const reEnabled = [];
    for (const prevId of disabledProviders) {
      if (!next.has(prevId)) reEnabled.push(prevId);
    }
    disabledProviders = next;
    const payload = { version: 1, updatedAt: nowFn(), disabledProviders: [...disabledProviders] };
    await atomicWriteJson(prefsPath, payload).catch(() => {});

    for (const id of reEnabled) {
      backoffByProvider.delete(id);
      skippedMissingByProvider.delete(id);
      if (activeProviderSet.has(id) && lastViewerAt && (nowFn() - lastViewerAt) <= viewerTtlMs) {
        void refreshProvider(id, { force: false }).catch(() => {});
      }
    }
    scheduleNextPoll();
    return { disabledProviders: [...disabledProviders] };
  }

  async function dispose() {
    disposed = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    await persistSnapshot().catch(() => {});
    await readingsStore.dispose().catch(() => {});
  }

  return {
    getSummary,
    refresh,
    queryReadings: (opts) => readingsStore.query(opts),
    getCredentialsStatus: () => credentialsStore.getPublicStatus(),
    setCredential: async (provider, input) => {
      const res = await credentialsStore.setSecret(provider, input);
      backoffByProvider.delete(provider);
      skippedMissingByProvider.delete(provider);
      await refreshProvider(provider, { force: true }).catch(() => {});
      return res;
    },
    deleteCredential: async (provider) => {
      const res = await credentialsStore.deleteSecret(provider);
      backoffByProvider.delete(provider);
      skippedMissingByProvider.delete(provider);
      await refreshProvider(provider, { force: true }).catch(() => {});
      return res;
    },
    getPreferences,
    setDisabledProviders,
    ingestClaudeLiveStatusLine,
    invalidate,
    dispose,
    _stateByProvider: stateByProvider,
    _backoffByProvider: backoffByProvider,
    _skippedMissingByProvider: skippedMissingByProvider,
  };
}
