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
});
