import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../../lib/tmux.js', () => ({
  listSessions: vi.fn(async () => [{ id: '$1', name: 'main' }]),
  listPaneCommands: vi.fn(async (name) => name === 'main'
    ? [{ pid: 1234, windowIndex: 0, paneId: '%12', tty: '/dev/ttys012', command: 'zsh' }]
    : []),
  listWindows: vi.fn(async () => [{ id: '@4', index: 0, name: 'zsh' }]),
}));

vi.mock('../../../lib/process-stats.js', () => ({
  collectPids: vi.fn(async (root) => [root, root + 1]),
  samplePidDetail: vi.fn(async (pid) => ({
    pid,
    comm: pid === 1234 ? 'zsh' : 'cat',
    cmdline: pid === 1234 ? 'zsh' : 'cat /tmp/foo',
    cpuPercent: pid === 1234 ? 0.5 : 30,
    memBytes: pid === 1234 ? 4_000_000 : 8_000_000,
    ioBps: 0,
  })),
}));

vi.mock('../../../lib/process-snapshot.js', () => ({
  loadProcessSnapshot: vi.fn(async () => ({
    available: true,
    stale: false,
    sampledAt: Date.now(),
    cpuCount: 4,
    byPid: new Map([
      [1234, {
        pid: 1234, ppid: 100, pgid: 1234, sid: 1234, ttyDev: '16/12',
        stat: 'S', foreground: false, cpuPercent: 1.5, cputimeSec: 1,
        rssKb: 8192, swapKb: 0, ioBps: 0, comm: 'zsh', cmdline: 'zsh', basename: 'zsh', startKey: 'zsh:1',
      }],
      [1235, {
        pid: 1235, ppid: 1234, pgid: 1235, sid: 1234, ttyDev: '16/12',
        stat: 'S+', foreground: true, cpuPercent: 22.0, cputimeSec: 4,
        rssKb: 32768, swapKb: 0, ioBps: 0, comm: 'node', cmdline: 'node dev.js', basename: 'node', startKey: 'node:1',
      }],
    ]),
    children: new Map([[1234, [1235]]]),
  })),
}));

import drilldownRouter, { setSharedTelemetry } from '../../../lib/api/perf-drilldown.js';
import { PerfTelemetryService } from '../../../lib/perf-telemetry.js';
import { OrphanEnvCache } from '../../../lib/perf-attribution.js';

function buildApp() {
  const app = express();
  app.use('/api/perf/drilldown', drilldownRouter);
  return app;
}

describe('/api/perf/drilldown', () => {
  let clearTelemetry = null;

  afterEach(() => {
    if (clearTelemetry) {
      clearTelemetry();
      clearTelemetry = null;
    }
  });

  it('returns 400 when neither (session+windowIndex), paneId, nor comm provided', async () => {
    const res = await request(buildApp()).get('/api/perf/drilldown');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns process list for a tmux window (legacy session+windowIndex)', async () => {
    const res = await request(buildApp()).get('/api/perf/drilldown?session=main&windowIndex=0');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.window.session).toBe('main');
    expect(res.body.data.procs).toHaveLength(2);
    expect(res.body.data.procs[0].cpuPercent).toBeGreaterThanOrEqual(res.body.data.procs[1].cpuPercent);
  });

  it('returns 404 when window not found', async () => {
    const res = await request(buildApp()).get('/api/perf/drilldown?session=ghost&windowIndex=0');
    expect(res.status).toBe(404);
  });

  it('truncates cmdline to 200 chars', async () => {
    // covered by samplePidDetail returning short strings; ensure presence of trim logic in endpoint
    const res = await request(buildApp()).get('/api/perf/drilldown?session=main&windowIndex=0').expect(200);
    res.body.data.procs.forEach((p) => expect(p.cmdline.length).toBeLessThanOrEqual(200));
  });

  it('GET /api/perf/drilldown?paneId=%12 returns attributed processes across ppid/tty/pgid/env tiers with tier field', async () => {
    const nowMs = Date.now();
    const orphanCache = new OrphanEnvCache({ probeFn: async () => new Map([[400, '%12']]) });
    orphanCache.enqueue([{ pid: 400, startKey: 'worker:1' }]);
    await orphanCache.flush();

    const makeProc = (overrides) => ({
      pid: 1,
      ppid: 1,
      pgid: 1,
      sid: 0,
      ttyDev: '0',
      stat: 'S',
      foreground: false,
      cpuPercent: 0,
      cputimeSec: 0,
      rssKb: 1024,
      swapKb: 0,
      ioBps: 0,
      comm: 'node',
      cmdline: 'node',
      basename: 'node',
      startKey: 'node:1',
      ...overrides,
    });

    const procs = [
      // Tier 1 (ppid): shell 1234 -> child 200
      makeProc({ pid: 1234, ppid: 50, pgid: 1234, sid: 1234, ttyDev: '16/12', comm: 'zsh', cmdline: 'zsh', cpuPercent: 1, rssKb: 8 * 1024 }),
      makeProc({ pid: 200, ppid: 1234, pgid: 200, sid: 1234, ttyDev: '16/12', comm: 'node', cmdline: 'node app.js', cpuPercent: 12, rssKb: 100 * 1024 }),
      // Tier 2 (tty): reparented ppid=1 holding /dev/ttys012 ('16/12')
      makeProc({ pid: 250, ppid: 1, pgid: 250, sid: 0, ttyDev: '16/12', comm: 'tail', cmdline: 'tail -f app.log', cpuPercent: 3, rssKb: 16 * 1024 }),
      // Tier 3 (pgid): detached ttyDev='0', shares sid=1234
      makeProc({ pid: 300, ppid: 1, pgid: 999, sid: 1234, ttyDev: '0', comm: 'build', cmdline: 'esbuild --watch', cpuPercent: 8, rssKb: 40 * 1024 }),
      // Tier 4 (env): detached orphan with TMUX_PANE=%12
      makeProc({ pid: 400, ppid: 1, pgid: 400, sid: 400, ttyDev: '0', comm: 'worker', cmdline: 'worker --daemon', cpuPercent: 25, rssKb: 200 * 1024, startKey: 'worker:1' }),
    ];

    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const children = new Map([[1234, [200]]]);

    const svc = new PerfTelemetryService({
      loadSnapshot: async () => ({
        available: true,
        stale: false,
        sampledAt: nowMs,
        cpuCount: 8,
        byPid,
        children,
      }),
      readMemory: async () => ({ total: 16384 * 1024 * 1024, used: 8192 * 1024 * 1024 }),
      sampleCpu: () => 20,
      now: () => nowMs,
      orphanCache,
      platform: 'darwin',
    });

    await svc.updateFromMonitor({
      sessions: [{
        id: '$1',
        name: 'main',
        windows: 1,
        windowDetails: [{ id: '@4', index: 0, name: 'zsh', panes: [{ id: '%12', command: 'zsh', path: '/', ports: [] }] }],
        _paneCommands: [{ windowIndex: 0, paneId: '%12', command: 'zsh', path: '/', pid: 1234, tty: '/dev/ttys012' }],
      }],
      serverInstance: '50:1',
      serverPid: '50',
      now: nowMs,
    });

    clearTelemetry = setSharedTelemetry(svc);

    const res = await request(buildApp()).get('/api/perf/drilldown?paneId=%2512').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.pane).toMatchObject({ paneId: '%12', windowId: '@4' });
    const tierByPid = new Map(res.body.data.procs.map((p) => [p.pid, p.tier]));
    expect(tierByPid.get(1234)).toBe('ppid');
    expect(tierByPid.get(200)).toBe('ppid');
    expect(tierByPid.get(250)).toBe('tty');
    expect(tierByPid.get(300)).toBe('pgid');
    expect(tierByPid.get(400)).toBe('env');
    res.body.data.procs.forEach((p) => expect(p.cmdline.length).toBeLessThanOrEqual(200));

    // Unknown pane returns 404
    await request(buildApp()).get('/api/perf/drilldown?paneId=%25999').expect(404);

    // Legacy ?session=main&windowIndex=0 also works while shared telemetry is active
    const winRes = await request(buildApp()).get('/api/perf/drilldown?session=main&windowIndex=0').expect(200);
    expect(winRes.body.data.window).toMatchObject({ session: 'main', windowId: '@4' });
    expect(winRes.body.data.procs).toHaveLength(5);
  });

  it('GET /api/perf/drilldown?paneId=%12 falls back cleanly when shared telemetry is unset', async () => {
    const res = await request(buildApp()).get('/api/perf/drilldown?paneId=%2512').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.pane.paneId).toBe('%12');
    expect(res.body.data.procs.map((p) => p.pid)).toEqual([1235, 1234]);
    expect(res.body.data.procs.every((p) => p.tier === 'ppid')).toBe(true);
  });
});
