import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyOuterBlocking,
  computeQuotaPace,
  displayPercent,
  healthTone,
  parseRetryAfterMs,
  redactSecrets,
  withoutResetWindows,
} from '../../lib/agent-quota/model.js';
import { createQuotaCredentialsStore } from '../../lib/agent-quota/credentials-store.js';
import { createReadingsStore, thinReadingPoints } from '../../lib/agent-quota/readings-store.js';

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'anymux-quota-model-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('agent-quota model', () => {
  it('computes consistent used vs remaining display percentages', () => {
    expect(displayPercent(34.6, 'used')).toBe(35);
    expect(displayPercent(34.6, 'remaining')).toBe(65);
    expect(displayPercent(120, 'used')).toBe(100);
    expect(displayPercent(-5, 'remaining')).toBe(100);
  });

  it('classifies health tones at 80/90/99.5 thresholds', () => {
    expect(healthTone(79.9)).toBe('healthy');
    expect(healthTone(80)).toBe('warning');
    expect(healthTone(89.9)).toBe('warning');
    expect(healthTone(90)).toBe('urgent');
    expect(healthTone(99.5)).toBe('exhausted');
  });

  it('strips expired windows on stale snapshots and marks outer-blocked inner windows', () => {
    const now = 2_000_000_000_000;
    const stripped = withoutResetWindows({
      session: { id: 'session', label: '5h', usedPercent: 95, windowMinutes: 300, resetsAt: now - 1000 },
      weekly: { id: 'weekly', label: '7d', usedPercent: 50, windowMinutes: 10080, resetsAt: now + 3600_000 },
      buckets: [
        { id: 'b1', label: 'old', usedPercent: 80, windowMinutes: 60, resetsAt: now - 5 },
        { id: 'b2', label: 'live', usedPercent: 20, windowMinutes: 60, resetsAt: now + 60_000 },
      ],
    }, now);
    expect(stripped.session).toBeNull();
    expect(stripped.weekly.usedPercent).toBe(50);
    expect(stripped.buckets.map((b) => b.id)).toEqual(['b2']);

    const blocked = applyOuterBlocking([
      { id: 'session', label: '5h', usedPercent: 10, windowMinutes: 300, resetsAt: now + 1000 },
      { id: 'weekly', label: '7d', usedPercent: 100, windowMinutes: 10080, resetsAt: now + 10000 },
    ]);
    expect(blocked[0].blockedBy).toBe('7d');
    expect(blocked[1].blockedBy).toBeUndefined();
  });

  it('calculates quota pace, retry-after, and redacts secrets', () => {
    const now = 1_700_000_000_000;
    const totalMs = 300 * 60_000;
    const pace = computeQuotaPace(70, now + totalMs * 0.8, 300, now);
    expect(pace.elapsedPct).toBe(20);
    expect(pace.status).toBe('ahead');
    expect(parseRetryAfterMs('45', now)).toBe(45_000);
    expect(redactSecrets('failed Bearer tok_abc123456 with sk-proj-secret123456', ['tok_abc123456'])).not.toContain('tok_abc123456');
  });
});

describe('credentials-store', () => {
  it('writes 0o600 credentials and returns masked hints without exposing raw secrets', async () => {
    const dir = await tempDir();
    const store = createQuotaCredentialsStore({ configDir: dir });
    await store.setSecret('deepseek', { apiKey: 'sk-deepseek-secret-9876' });
    await store.setSecret('zcode', { apiKey: 'zp-test-123456', site: 'zai' });

    const pub = await store.getPublicStatus();
    expect(pub.deepseek.configured).toBe(true);
    expect(pub.deepseek.hint).toBe('sk-d...9876');
    expect(JSON.stringify(pub)).not.toContain('sk-deepseek-secret-9876');
    expect(pub.zcode.site).toBe('zai');

    const secret = await store.getSecret('deepseek');
    expect(secret.apiKey).toBe('sk-deepseek-secret-9876');

    if (process.platform !== 'win32') {
      const info = await stat(store.storePath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    await store.deleteSecret('deepseek');
    const after = await store.getPublicStatus();
    expect(after.deepseek.configured).toBe(false);
    await expect(store.setSecret('cursor', { apiKey: 'abc' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('readings-store', () => {
  it('records, thins beyond 400 points preserving reset drops, and persists atomically', async () => {
    const dir = await tempDir();
    const baseSec = 1_700_000_000;
    const points = [];
    for (let i = 0; i < 450; i += 1) {
      const used = i === 200 ? 95 : (i === 201 ? 5 : i % 90);
      points.push([baseSec + i * 120, used, baseSec + 50_000]);
    }
    const thinned = thinReadingPoints(points);
    expect(thinned.length).toBeLessThanOrEqual(400);
    expect(thinned.some((p) => p[0] === baseSec + 200 * 120 && p[1] === 95)).toBe(true);
    expect(thinned.some((p) => p[0] === baseSec + 201 * 120 && p[1] === 5)).toBe(true);

    let nowMs = 1_700_000_000_000;
    const store = createReadingsStore({ configDir: dir, debounceMs: 5, now: () => nowMs });
    await store.record({
      provider: 'claude',
      status: 'ok',
      session: { id: 'session', label: '5h', usedPercent: 42, windowMinutes: 300, resetsAt: nowMs + 7_200_000 },
    }, nowMs);
    await store.flush();

    const queried = await store.query({ provider: 'claude', days: 14 });
    expect(Object.keys(queried.series)).toHaveLength(1);
    const raw = JSON.parse(await readFile(store.storePath, 'utf8'));
    expect(raw.version).toBe(1);
    await store.dispose();
  });
});
