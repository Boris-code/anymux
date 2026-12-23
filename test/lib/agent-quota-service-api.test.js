import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentQuotaService } from '../../lib/agent-quota/service.js';
import { createAgentQuotaRouter } from '../../lib/api/agent-quota.js';

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'anymux-quota-svc-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function requestApp(app, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          server.closeIdleConnections?.();
          server.close(() => {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          });
        });
      });
      req.on('error', (err) => {
        server.closeIdleConnections?.();
        server.close(() => reject(err));
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('agent-quota service & router', () => {
  it('retains stale snapshots up to 24h on rate-limited errors and strips expired windows', async () => {
    const dir = await tempDir();
    let nowMs = 1_700_000_000_000;
    let mode = 'ok';
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      env: {},
      providers: ['claude'],
      now: () => nowMs,
      collectors: {
        claude: async () => (mode === 'ok'
          ? {
              provider: 'claude',
              status: 'ok',
              updatedAt: nowMs,
              session: { id: 'session', label: '5h', usedPercent: 68, windowMinutes: 300, resetsAt: nowMs + 10_000 },
              weekly: { id: 'weekly', label: '7d', usedPercent: 32, windowMinutes: 10080, resetsAt: nowMs + 86_400_000 },
            }
          : {
              provider: 'claude',
              status: 'error',
              updatedAt: nowMs,
              error: 'rate limited',
              usageMetadata: { failureKind: 'rate-limited', retryAtMs: nowMs + 60_000 },
            }),
      },
    });

    const first = await service.getSummary({ force: true });
    expect(first.providers.claude.status).toBe('ok');
    expect(first.providers.claude.stale).toBe(false);

    // Advance 2 hours (past 5h session reset, within 24h long retention for 429)
    mode = '429';
    nowMs += 2 * 3600_000;
    const stale = await service.refresh({ force: true, provider: 'claude' });
    expect(stale.providers.claude.status).toBe('ok');
    expect(stale.providers.claude.stale).toBe(true);
    expect(stale.providers.claude.session).toBeNull();
    expect(stale.providers.claude.weekly.usedPercent).toBe(32);

    await service.dispose();
  });

  it('ingests live Claude statusLine with 30s dedupe and monotonic window protection', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(join(dir, '.claude', 'settings.json'), '{}');

    let nowMs = 1_700_000_000_000;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      env: {},
      providers: ['claude'],
      now: () => nowMs,
      collectors: {
        claude: async () => ({ provider: 'claude', status: 'unavailable', updatedAt: nowMs }),
      },
    });

    const r1 = await service.ingestClaudeLiveStatusLine({
      rate_limits: { five_hour: { used_percentage: 45, resets_at: Math.floor((nowMs + 3_600_000) / 1000) } },
    });
    expect(r1).toEqual({ accepted: true, duplicate: false });

    const rDup = await service.ingestClaudeLiveStatusLine({
      rate_limits: { five_hour: { used_percentage: 45, resets_at: Math.floor((nowMs + 3_600_000) / 1000) } },
    });
    expect(rDup).toEqual({ accepted: true, duplicate: true });

    // Lower percentage in the same window from an idle session is rejected
    nowMs += 40_000;
    const rStale = await service.ingestClaudeLiveStatusLine({
      rate_limits: { five_hour: { used_percentage: 20, resets_at: Math.floor((nowMs + 3_560_000) / 1000) } },
    });
    expect(rStale).toEqual({ accepted: false, reason: 'stale_window' });

    const summary = await service.getSummary({ force: false });
    expect(summary.providers.claude.session.usedPercent).toBe(45);
    await service.dispose();
  });

  it('serves HTTP routes, protects mutations by same-origin, and handles live hook posts', async () => {
    const dir = await tempDir();
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['deepseek'],
      collectors: {
        deepseek: async ({ credentialsStore }) => {
          const s = await credentialsStore.getSecret('deepseek');
          return s ? { provider: 'deepseek', status: 'ok', prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 12, granted: 0, toppedUp: 12 }] } }
            : { provider: 'deepseek', status: 'unavailable' };
        },
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api/agent-quota', createAgentQuotaRouter(service, {
      statusLineManager: {
        inspect: async () => ({ enabled: false, managed: false, conflict: false, existingCommand: null }),
        setEnabled: async () => ({ status: 'conflict', existingCommand: 'orca-statusline' }),
      },
    }));

    const summaryRes = await requestApp(app, 'GET', '/api/agent-quota/summary');
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.success).toBe(true);

    const crossOriginRes = await requestApp(app, 'POST', '/api/agent-quota/credentials/deepseek', { apiKey: 'sk-123456' }, {
      Origin: 'https://evil.example',
    });
    expect(crossOriginRes.status).toBe(403);

    const saveRes = await requestApp(app, 'POST', '/api/agent-quota/credentials/deepseek', { apiKey: 'sk-123456' });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.data.credential.configured).toBe(true);
    expect(JSON.stringify(saveRes.body)).not.toContain('sk-123456');

    const conflictRes = await requestApp(app, 'POST', '/api/agent-quota/claude-statusline', { enabled: true });
    expect(conflictRes.status).toBe(409);

    const liveRes = await requestApp(app, 'POST', '/api/agent-quota/live/claude', {
      rate_limits: { five_hour: { used_percentage: 51, resets_at: 2_000_000_000 } },
    });
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.data.accepted).toBe(true);

    await service.dispose();
  });

  it('returns restored snapshot immediately via SWR and refreshes stale data in background', async () => {
    const dir = await tempDir();
    const nowMs = Date.now();
    await writeFile(join(dir, 'agent-quota-snapshot.json'), JSON.stringify({
      version: 1,
      updatedAt: nowMs - 600_000,
      providers: {
        deepseek: {
          provider: 'deepseek',
          status: 'ok',
          updatedAt: nowMs - 600_000,
          prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 8, granted: 0, toppedUp: 8 }] },
        },
      },
    }));

    let releaseCollector;
    const gate = new Promise((resolve) => { releaseCollector = resolve; });
    let collectorCalls = 0;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['deepseek'],
      minRefetchMs: 0,
      collectors: {
        deepseek: async () => {
          collectorCalls += 1;
          await gate;
          return {
            provider: 'deepseek',
            status: 'ok',
            updatedAt: Date.now(),
            prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 15, granted: 0, toppedUp: 15 }] },
          };
        },
      },
    });

    const swrSummary = await service.getSummary({ force: false });
    expect(swrSummary.providers.deepseek.status).toBe('ok');
    expect(swrSummary.providers.deepseek.stale).toBe(true);
    expect(swrSummary.providers.deepseek.prepaidBalance.entries[0].total).toBe(8);
    expect(swrSummary.refreshing).toBe(true);

    releaseCollector();
    await vi.waitFor(async () => {
      const updated = await service.getSummary({ force: false });
      expect(updated.refreshing).toBe(false);
      expect(updated.providers.deepseek.stale).toBe(false);
      expect(updated.providers.deepseek.prepaidBalance.entries[0].total).toBe(15);
    });
    expect(collectorCalls).toBe(1);

    await service.dispose();
  });

  it('isolates antigravity in an independent slow lane so HTTP providers return immediately on cold start', async () => {
    const dir = await tempDir();
    let releaseAgy;
    let agyGate = new Promise((resolve) => { releaseAgy = resolve; });
    let agyCalls = 0;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['claude', 'antigravity'],
      minRefetchMs: 0,
      collectors: {
        claude: async () => ({
          provider: 'claude',
          status: 'ok',
          session: { id: 'session', label: '5h', usedPercent: 18, windowMinutes: 300 },
        }),
        antigravity: async () => {
          agyCalls += 1;
          const pct = agyCalls === 1 ? 42 : 55;
          await agyGate;
          return {
            provider: 'antigravity',
            status: 'ok',
            session: { id: 'session', label: '5h', usedPercent: pct, windowMinutes: 300 },
          };
        },
      },
    });

    // Cold start awaits main HTTP lane (`claude`) without waiting on slow `antigravity`.
    const cold = await service.getSummary({ force: false });
    expect(cold.providers.claude.status).toBe('ok');
    expect(cold.providers.claude.session.usedPercent).toBe(18);
    expect(cold.providers.antigravity.status).toBe('idle');
    expect(cold.refreshing).toBe(true);

    releaseAgy();
    await vi.waitFor(async () => {
      const settled = await service.getSummary({ force: false });
      expect(settled.providers.antigravity.status).toBe('ok');
      expect(settled.providers.antigravity.session.usedPercent).toBe(42);
      expect(settled.refreshing).toBe(false);
    });

    // Explicit forced refresh awaits both main and slow lanes.
    let releaseSecondAgy;
    agyGate = new Promise((resolve) => { releaseSecondAgy = resolve; });
    let forcedSettled = false;
    const forcedPromise = service.refresh({ force: true }).then((res) => {
      forcedSettled = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(forcedSettled).toBe(false);
    releaseSecondAgy();
    const forced = await forcedPromise;
    expect(forced.providers.antigravity.session.usedPercent).toBe(55);

    await service.dispose();
  });

  it('schedules single-provider retry timer on retryable errors without re-polling healthy or non-retryable providers', async () => {
    const dir = await tempDir();
    let claudeCalls = 0;
    let deepseekCalls = 0;
    let geminiCalls = 0;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['claude', 'deepseek', 'gemini'],
      refreshMs: 60_000,
      minRefetchMs: 0,
      baseBackoffMs: 40,
      collectors: {
        claude: async () => {
          claudeCalls += 1;
          return { provider: 'claude', status: 'ok', session: { id: 'session', label: '5h', usedPercent: 10, windowMinutes: 300 } };
        },
        deepseek: async () => {
          deepseekCalls += 1;
          if (deepseekCalls === 1) {
            return { provider: 'deepseek', status: 'error', error: 'net down', usageMetadata: { failureKind: 'network' } };
          }
          return { provider: 'deepseek', status: 'ok', prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 20 }] } };
        },
        gemini: async () => {
          geminiCalls += 1;
          return { provider: 'gemini', status: 'error', error: 'needs cli', usageMetadata: { failureKind: 'delegated-refresh-required' } };
        },
      },
    });

    await service.getSummary({ force: false });
    expect(claudeCalls).toBe(1);
    expect(deepseekCalls).toBe(1);
    expect(geminiCalls).toBe(1);
    expect(service._backoffByProvider.has('deepseek')).toBe(true);
    expect(service._backoffByProvider.has('gemini')).toBe(false);

    await vi.waitFor(() => {
      expect(deepseekCalls).toBe(2);
    }, { timeout: 1500 });
    expect(claudeCalls).toBe(1);
    expect(geminiCalls).toBe(1);
    const afterRetry = await service.getSummary({ force: false });
    expect(afterRetry.providers.deepseek.status).toBe('ok');

    await service.dispose();
  });

  it('skips unconfigured missing-credentials providers on regular cycles and clears skip memory on credential/manual refresh', async () => {
    const dir = await tempDir();
    let claudeCalls = 0;
    let deepseekCalls = 0;
    let hasKey = false;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['claude', 'deepseek'],
      minRefetchMs: 0,
      missingSkipCooldownMs: 6 * 3600_000,
      collectors: {
        claude: async () => {
          claudeCalls += 1;
          return { provider: 'claude', status: 'ok', session: { id: 'session', label: '5h', usedPercent: 25, windowMinutes: 300 } };
        },
        deepseek: async ({ credentialsStore }) => {
          deepseekCalls += 1;
          const secret = await credentialsStore.getSecret('deepseek');
          if (!secret && !hasKey) {
            return { provider: 'deepseek', status: 'unavailable', usageMetadata: { failureKind: 'missing-credentials' } };
          }
          return { provider: 'deepseek', status: 'ok', prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 33 }] } };
        },
      },
    });

    await service.getSummary({ force: false });
    expect(claudeCalls).toBe(1);
    expect(deepseekCalls).toBe(1);
    expect(service._skippedMissingByProvider.has('deepseek')).toBe(true);

    // Subsequent non-forced cycle skips unconfigured deepseek.
    await service.refresh({ force: false });
    expect(claudeCalls).toBe(2);
    expect(deepseekCalls).toBe(1);

    // Forced manual refresh clears skip memory and re-probes.
    await service.refresh({ force: true });
    expect(claudeCalls).toBe(3);
    expect(deepseekCalls).toBe(2);

    // Setting credential immediately clears skip memory and refreshes deepseek.
    hasKey = true;
    await service.setCredential('deepseek', { apiKey: 'sk-restored-key' });
    expect(deepseekCalls).toBe(3);
    expect(service._skippedMissingByProvider.has('deepseek')).toBe(false);
    const updated = await service.getSummary({ force: false });
    expect(updated.providers.deepseek.status).toBe('ok');

    await service.dispose();
  });

  it('persists disabled providers via /preferences and skips disabled collectors until re-enabled', async () => {
    const dir = await tempDir();
    let claudeCalls = 0;
    let deepseekCalls = 0;
    const service = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['claude', 'deepseek'],
      minRefetchMs: 0,
      collectors: {
        claude: async () => {
          claudeCalls += 1;
          return { provider: 'claude', status: 'ok', session: { id: 'session', label: '5h', usedPercent: 12, windowMinutes: 300 } };
        },
        deepseek: async () => {
          deepseekCalls += 1;
          return { provider: 'deepseek', status: 'ok', prepaidBalance: { available: true, entries: [{ currencyCode: 'USD', total: 9 }] } };
        },
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api/agent-quota', createAgentQuotaRouter(service));

    const initialPrefs = await requestApp(app, 'GET', '/api/agent-quota/preferences');
    expect(initialPrefs.status).toBe(200);
    expect(initialPrefs.body.data.disabledProviders).toEqual([]);

    const crossOrigin = await requestApp(app, 'POST', '/api/agent-quota/preferences', { disabledProviders: ['deepseek'] }, {
      Origin: 'https://evil.example',
    });
    expect(crossOrigin.status).toBe(403);

    await service.getSummary({ force: false });
    expect(claudeCalls).toBe(1);
    expect(deepseekCalls).toBe(1);

    const disableRes = await requestApp(app, 'POST', '/api/agent-quota/preferences', { disabledProviders: ['deepseek'] });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.data.disabledProviders).toEqual(['deepseek']);

    await service.refresh({ force: false });
    expect(claudeCalls).toBe(2);
    expect(deepseekCalls).toBe(1);

    // Re-enabling immediately triggers background refresh for active viewer.
    const enableRes = await requestApp(app, 'POST', '/api/agent-quota/preferences', { disabledProviders: [] });
    expect(enableRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(deepseekCalls).toBe(2);
    });

    await service.dispose();

    // New service instance loads persisted disabled list from disk.
    await service.setDisabledProviders(['deepseek']);
    const reloaded = createAgentQuotaService({
      configDir: dir,
      home: dir,
      providers: ['claude', 'deepseek'],
    });
    expect(await reloaded.getPreferences()).toEqual({ disabledProviders: ['deepseek'] });
    await reloaded.dispose();
  });
});
