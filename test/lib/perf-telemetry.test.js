import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'node:events';

vi.mock('../../lib/tmux.js', () => ({
  snapshotServerState: vi.fn(async () => ({
    serverInstance: '50:1',
    sessions: [],
    windowsBySession: new Map(),
    paneCommandsBySession: new Map(),
  })),
  listSessions: vi.fn(async () => []),
  listWindows: vi.fn(async () => []),
  listPaneCommands: vi.fn(async () => []),
  ensurePaneBorderConfig: vi.fn(async () => {}),
  ensureHyperlinkEnvironment: vi.fn(async () => {}),
}));

vi.mock('../../lib/api/perf-history.js', async () => {
  const { Router } = await import('express');
  return {
    default: Router(),
    startSampler: vi.fn(),
    stopSampler: vi.fn(),
  };
});

import { PerfTelemetryService, SHARED_ATTRIBUTION_TTL_MS } from '../../lib/perf-telemetry.js';
import { OrphanEnvCache } from '../../lib/perf-attribution.js';
import windowStatsRouter, {
  sampleWindowStats,
  setSharedTelemetry as setWindowStatsTelemetry,
  _resetWindowStatsCacheForTests,
} from '../../lib/api/window-stats.js';
import { apply as applyStatusPlugin } from '../../plugins/status/index.js';
import { apply as applyMetricsPlugin } from '../../plugins/metrics/index.js';

const MB = 1024 * 1024;

function makeProc(overrides = {}) {
  const pid = overrides.pid ?? 1000;
  const comm = overrides.comm ?? 'node';
  return {
    pid,
    ppid: 1,
    pgid: pid,
    sid: 0,
    ttyDev: '0',
    stat: 'S',
    foreground: false,
    cpuPercent: 0,
    cputimeSec: 0,
    rssKb: 1024,
    swapKb: 0,
    ioBps: 0,
    comm,
    cmdline: overrides.cmdline ?? comm,
    basename: overrides.basename ?? comm,
    startKey: overrides.startKey ?? `${comm}:1`,
    ...overrides,
  };
}

function makeSnapshot(procs, { cpuCount = 8, available = true, stale = false, reason, sampledAt = 1_734_350_000_000 } = {}) {
  const byPid = new Map();
  const children = new Map();
  for (const p of procs) {
    byPid.set(p.pid, p);
    if (p.ppid > 0 && p.ppid !== p.pid) {
      let list = children.get(p.ppid);
      if (!list) {
        list = [];
        children.set(p.ppid, list);
      }
      list.push(p.pid);
    }
  }
  return {
    available,
    ...(reason ? { reason } : {}),
    stale,
    sampledAt,
    cpuCount,
    byPid,
    children,
  };
}

function makeSessions() {
  return [
    {
      id: '$1',
      name: 'main',
      windows: 1,
      windowDetails: [
        {
          id: '@4',
          index: 1,
          name: 'dev',
          panes: [{ id: '%12', command: 'zsh', path: '/repo', ports: [] }],
        },
      ],
      _paneCommands: [
        {
          windowIndex: 1,
          paneId: '%12',
          command: 'zsh',
          path: '/repo',
          pid: 100,
          tty: '/dev/ttys012',
          label: 'dev-shell',
        },
      ],
    },
  ];
}

describe('PerfTelemetryService', () => {
  it('quantizes cpu to 0.1% and memMB to integer MB in the Spec 3.4 wire frame shape', async () => {
    let nowMs = 1_734_350_000_000;
    const procs = [
      makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: 1.24, rssKb: 10 * 1024 }),
      makeProc({ pid: 101, ppid: 100, comm: 'node', cmdline: 'node server.js', cpuPercent: 18.26, rssKb: 620.4 * 1024 }),
      makeProc({ pid: 900, ppid: 1, comm: 'chrome', cpuPercent: 40.34, rssKb: 1000.6 * 1024 }),
    ];
    const svc = new PerfTelemetryService({
      loadSnapshot: async () => makeSnapshot(procs, { cpuCount: 15, sampledAt: nowMs }),
      readMemory: async () => ({
        total: 49152 * MB,
        used: 42394.4 * MB,
        cached: 1000 * MB,
        availablePercent: 13.75,
        metric: 'activity-monitor',
      }),
      sampleCpu: () => 43.24,
      cpuCount: 15,
      loadAvg: () => [5.423, 4.1, 3.2],
      uptime: () => 362000.8,
      now: () => nowMs,
      platform: 'darwin',
    });

    const res = await svc.updateFromMonitor({
      sessions: makeSessions(),
      serverInstance: '6165:1734200000',
      serverPid: '6165',
      now: nowMs,
    });

    expect(res.changed).toBe(true);
    expect(res.frame).toEqual({
      available: true,
      ts: nowMs,
      serverInstance: '6165:1734200000',
      host: {
        cpu: 43.2,
        memUsedMB: 42394,
        memTotalMB: 49152,
        memPct: 86.3,
        load1: 5.42,
        cpuCount: 15,
        tmuxCpu: 19.5,
        tmuxMemMB: 630,
        extCpu: 40.3,
        extMemMB: 1001,
        uptime: 362000,
      },
      windows: {
        '@4': {
          sessionId: '$1',
          sessionName: 'main',
          windowIndex: 1,
          windowName: 'dev',
          cpu: 19.5,
          memMB: 630,
          procs: 2,
        },
      },
      panes: {
        '%12': {
          cpu: 19.5,
          memMB: 630,
          procs: 2,
          orphanCount: 0,
        },
      },
    });
    expect(res.frame.panes['%12']).not.toHaveProperty('top');
    expect(SHARED_ATTRIBUTION_TTL_MS).toBe(4_500);
    expect(JSON.parse(res.serialized)).toEqual({ type: 'perf-telemetry', data: res.frame });
    expect(svc.getLatestFrame()).toEqual(res.frame);
    expect(svc.getLatestSerialized()).toBe(res.serialized);
  });

  it('suppresses duplicate frames when delta CPU < 1.0%, delta MEM < 4 MB, same tone tier, and same key set; emits on delta, threshold crossing, or 30s keepalive', async () => {
    let nowMs = 1_700_000_000_000;
    let hostCpu = 58.0;
    let memUsedMB = 20000;
    let paneCpu = 48.0;
    let paneRssKb = 1020 * 1024;
    let extraPane = false;

    const svc = new PerfTelemetryService({
      loadSnapshot: async () => {
        const procs = [
          makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: paneCpu, rssKb: paneRssKb }),
        ];
        if (extraPane) {
          procs.push(makeProc({ pid: 200, ppid: 50, comm: 'zsh', cpuPercent: 0.1, rssKb: 1024 }));
        }
        return makeSnapshot(procs, { cpuCount: 8, sampledAt: nowMs });
      },
      readMemory: async () => ({ total: 49152 * MB, used: memUsedMB * MB }),
      sampleCpu: () => hostCpu,
      cpuCount: 8,
      now: () => nowMs,
      platform: 'darwin',
    });

    const sessions = () => {
      const s = makeSessions();
      if (extraPane) {
        s[0].windowDetails[0].panes.push({ id: '%13', command: 'zsh', path: '/repo', ports: [] });
        s[0]._paneCommands.push({ windowIndex: 1, paneId: '%13', command: 'zsh', path: '/repo', pid: 200 });
      }
      return s;
    };

    // Initial emission
    const r1 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r1.changed).toBe(true);

    // Small drift (< 1.0% CPU, < 4 MB MEM, same tone tier, same keys) -> suppressed
    nowMs += 2_000;
    hostCpu = 58.6;
    memUsedMB = 20003;
    paneCpu = 48.8;
    paneRssKb = 1023 * 1024;
    const r2 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r2.changed).toBe(false);

    // Total drift from last broadcast crosses >= 1.0% CPU -> emitted immediately
    nowMs += 2_000;
    paneCpu = 49.3; // 49.3 - 48.0 = +1.3% >= 1.0%
    const r3 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r3.changed).toBe(true);

    // Small delta (< 1.0% CPU, < 4 MB MEM) that crosses pane CPU warn threshold (50%) -> emitted immediately
    nowMs += 2_000;
    paneCpu = 50.1; // delta 0.8 < 1.0, but crosses 50% warn tier
    const r4 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r4.changed).toBe(true);

    // Small delta (< 4 MB) crossing pane MEM warn threshold (1024 MB) -> emitted immediately
    nowMs += 2_000;
    paneRssKb = 1025 * 1024; // 1023 -> 1025 (delta 2MB < 4MB, crosses 1024MB)
    const r5 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r5.changed).toBe(true);

    // Small delta (< 1.0% CPU) crossing host CPU warn threshold (60%) -> emitted immediately
    nowMs += 2_000;
    hostCpu = 59.5;
    const r5b = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r5b.changed).toBe(false);
    nowMs += 2_000;
    hostCpu = 60.2; // from 58.6 last broadcast -> delta > 1 anyway; test pure threshold crossing:
    const r5c = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r5c.changed).toBe(true);

    // Key set change -> emitted immediately even when delta is tiny
    nowMs += 2_000;
    extraPane = true;
    const r6 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r6.changed).toBe(true);

    // Keepalive after 30_000 ms with zero changes
    nowMs += 29_000;
    const r7 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r7.changed).toBe(false);
    nowMs += 1_000;
    const r8 = await svc.updateFromMonitor({ sessions: sessions(), serverInstance: '100:1', now: nowMs });
    expect(r8.changed).toBe(true);
  });

  it('emits explicit available: false frame on unsupported platform (e.g. win32) and deduplicates identical unavailable frames', async () => {
    let nowMs = 1_700_000_000_000;
    const svc = new PerfTelemetryService({
      loadSnapshot: async () => ({
        available: false,
        reason: 'unsupported_platform',
        sampledAt: nowMs,
        cpuCount: 4,
        byPid: new Map(),
        children: new Map(),
      }),
      now: () => nowMs,
      platform: 'win32',
    });

    const r1 = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(r1.changed).toBe(true);
    expect(r1.frame).toEqual({
      available: false,
      reason: 'unsupported_platform',
      ts: nowMs,
      serverInstance: '100:1',
      host: null,
      windows: {},
      panes: {},
    });

    nowMs += 2_000;
    const r2 = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(r2.changed).toBe(false);
  });

  it('caches readMemory for 1500 ms and preserves last valid snapshot when a cold scan fails', async () => {
    let nowMs = 1_700_000_000_000;
    const readMemory = vi.fn(async () => ({ total: 16384 * MB, used: 8192 * MB }));
    let failSnapshot = false;
    const svc = new PerfTelemetryService({
      loadSnapshot: async () => {
        if (failSnapshot) throw new Error('ps failed');
        return makeSnapshot([makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: 12, rssKb: 64 * 1024 })], { sampledAt: nowMs });
      },
      readMemory,
      sampleCpu: () => 25,
      now: () => nowMs,
      platform: 'darwin',
    });

    const r1 = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(r1.changed).toBe(true);
    expect(readMemory).toHaveBeenCalledTimes(1);

    nowMs += 1_000; // within 1500ms memory cache
    await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(readMemory).toHaveBeenCalledTimes(1);

    nowMs += 1_000; // 2000ms total -> refreshes memory
    const r3 = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(readMemory).toHaveBeenCalledTimes(2);

    // Subsequent snapshot failure must NOT blank the last valid frame
    failSnapshot = true;
    nowMs += 2_000;
    const rFail = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(rFail).toBeNull();
    expect(svc.getLatestFrame()).toEqual(r3.frame);
    expect(svc.getLatestAttribution()).not.toBeNull();
  });

  it('keeps broadcast frames lean (omitting inline topProcs) and hydrates Linux cmdlines lazily in getPaneProcesses with 4500ms TTL fallback', async () => {
    let nowMs = 1_700_000_000_000;
    const procs = [
      makeProc({ pid: 100, ppid: 50, comm: 'bash', cmdline: '', cpuPercent: 1.0, rssKb: 8 * 1024 }),
      makeProc({ pid: 101, ppid: 100, comm: 'node', cmdline: '', cpuPercent: 20.0, rssKb: 128 * 1024 }),
    ];
    const populateCmdlines = vi.fn(async (snap, pids) => {
      for (const pid of pids) {
        const p = snap.byPid.get(pid);
        if (p && pid === 101) p.cmdline = 'node /srv/worker.js --port=3000';
        if (p && pid === 100) p.cmdline = 'bash -l';
      }
    });
    const loadSnapshot = vi.fn(async () => makeSnapshot(procs, { sampledAt: nowMs }));
    const svc = new PerfTelemetryService({
      loadSnapshot,
      readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
      sampleCpu: () => 15,
      now: () => nowMs,
      platform: 'linux',
      populateCmdlines,
      loadPanes: async () => ({
        serverPid: '50',
        panes: [{ paneId: '%12', windowId: '@4', windowIndex: 1, windowName: 'dev', sessionId: '$1', sessionName: 'main', pid: 100, tty: '/dev/pts/1', command: 'bash' }],
      }),
    });

    const res = await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '50:1', serverPid: '50', now: nowMs });
    expect(res.frame.panes['%12']).toEqual({ cpu: 21, memMB: 136, procs: 2, orphanCount: 0 });
    expect(populateCmdlines).toHaveBeenCalledTimes(0);

    // Fresh getPaneProcesses reuses cached attribution without calling loadSnapshot again and lazily hydrates cmdlines
    nowMs += 3_500; // still within 4500ms SHARED_ATTRIBUTION_TTL_MS
    const fresh = await svc.getPaneProcesses('%12');
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(populateCmdlines).toHaveBeenCalledTimes(1);
    expect(fresh.pane.paneId).toBe('%12');
    expect(fresh.procs).toHaveLength(2);
    expect(fresh.procs[0].cmdline).toBe('node /srv/worker.js --port=3000');

    // After > 4500 ms, getPaneProcesses falls back to fresh direct sampling
    nowMs += 1_500;
    const staleFallback = await svc.getPaneProcesses('%12');
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
    expect(staleFallback.procs[0].cmdline).toBe('node /srv/worker.js --port=3000');
  });

  it('reset(serverInstance) clears cached frames, orphan cache, and broadcast state, returning empty reset frame', async () => {
    let nowMs = 1_700_000_000_000;
    const orphanCache = new OrphanEnvCache({ probeFn: async () => new Map() });
    const resetSpy = vi.spyOn(orphanCache, 'reset');

    const svc = new PerfTelemetryService({
      loadSnapshot: async () => makeSnapshot([makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: 10, rssKb: 32 * 1024 })], { sampledAt: nowMs }),
      readMemory: async () => ({ total: 16384 * MB, used: 8192 * MB }),
      sampleCpu: () => 20,
      now: () => nowMs,
      orphanCache,
      platform: 'darwin',
    });

    await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '100:1', now: nowMs });
    expect(svc.getLatestFrame()).not.toBeNull();
    expect(svc.getLatestSerialized()).not.toBeNull();
    expect(svc.getLatestAttribution()).not.toBeNull();

    nowMs += 1_000;
    const resetPayload = svc.reset('200:2');
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(svc.getLatestFrame()).toBeNull();
    expect(svc.getLatestSerialized()).toBeNull();
    expect(svc.getLatestAttribution()).toBeNull();
    expect(resetPayload.frame).toEqual({
      available: true,
      ts: nowMs,
      serverInstance: '200:2',
      host: null,
      windows: {},
      panes: {},
    });
    expect(JSON.parse(resetPayload.serialized)).toEqual({
      type: 'perf-telemetry',
      data: resetPayload.frame,
    });
  });

  it('shares 4-tier attribution in GET /api/window-stats (adding windowId and panes without removing existing keys)', async () => {
    _resetWindowStatsCacheForTests();
    const nowMs = Date.now();
    const orphanCache = new OrphanEnvCache({ probeFn: async () => new Map([[400, '%12']]) });
    orphanCache.enqueue([{ pid: 400, startKey: 'worker:1' }]);
    await orphanCache.flush();

    const procs = [
      makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: 1.0, rssKb: 10 * 1024, ttyDev: '16/12' }),
      makeProc({ pid: 200, ppid: 1, comm: 'tty-job', cpuPercent: 5.0, rssKb: 20 * 1024, ttyDev: '16/12' }),
      makeProc({ pid: 400, ppid: 1, comm: 'worker', cpuPercent: 25.0, rssKb: 100 * 1024, startKey: 'worker:1' }),
      makeProc({ pid: 900, ppid: 1, comm: 'finder', cpuPercent: 3.0, rssKb: 50 * 1024 }),
    ];

    const svc = new PerfTelemetryService({
      loadSnapshot: async () => makeSnapshot(procs, { cpuCount: 8, sampledAt: nowMs }),
      readMemory: async () => ({ total: 16384 * MB, used: 8192 * MB, cached: 512 * MB, availablePercent: 50, metric: 'activity-monitor' }),
      sampleCpu: () => 22.5,
      now: () => nowMs,
      orphanCache,
      platform: 'darwin',
    });
    await svc.updateFromMonitor({ sessions: makeSessions(), serverInstance: '50:1', serverPid: '50', now: nowMs });

    const clear = setWindowStatsTelemetry(svc);
    try {
      const app = express();
      app.use('/api/window-stats', windowStatsRouter);
      const res = await request(app).get('/api/window-stats').expect(200);
      expect(res.body.success).toBe(true);
      const data = res.body.data;
      expect(data).toHaveProperty('capabilities');
      expect(data).toHaveProperty('disks');
      expect(data).toHaveProperty('total');
      expect(data.windows).toHaveLength(1);
      expect(data.windows[0]).toMatchObject({
        windowId: '@4',
        session: 'main',
        windowIndex: 1,
        windowName: 'dev',
        procCount: 3,
      });
      expect(data.windows[0].cpuPercent).toBeCloseTo(31.0, 5);
      expect(data.panes['%12']).toMatchObject({
        paneId: '%12',
        windowId: '@4',
        procCount: 3,
        orphanCount: 1,
      });
      expect(data.external.some((e) => e.comm === 'finder')).toBe(true);
    } finally {
      clear();
      _resetWindowStatsCacheForTests();
    }
  });

  it('GET /api/window-stats falls back cleanly when shared telemetry is unset or stale', async () => {
    _resetWindowStatsCacheForTests();
    const tmuxMod = await import('../../lib/tmux.js');
    tmuxMod.snapshotServerState.mockResolvedValueOnce({
      serverInstance: '50:1',
      sessions: [{ id: '$1', name: 'main', windows: 1 }],
      windowsBySession: new Map([['$1', [{ id: '@4', index: 1, name: 'dev' }]]]),
      paneCommandsBySession: new Map([['$1', [{ windowIndex: 1, paneId: '%12', command: 'zsh', pid: process.pid }]]]),
    });

    const staleSvc = {
      getLatestAttribution: () => ({ at: Date.now() - 10_000 }),
      orphanCache: new OrphanEnvCache({ probeFn: async () => new Map() }),
    };
    const clear = setWindowStatsTelemetry(staleSvc);
    try {
      const data = await sampleWindowStats();
      expect(data).toHaveProperty('capabilities');
      expect(data).toHaveProperty('disks');
      expect(data).toHaveProperty('total');
      expect(data).toHaveProperty('panes');
      expect(data.windows).toHaveLength(1);
      expect(data.windows[0].windowId).toBe('@4');
    } finally {
      clear();
      _resetWindowStatsCacheForTests();
    }
  });

  it('wires /ws/status perf-sub messages and Cordis metrics -> status injection cleanly', () => {
    const routes = [];
    const wsHandlers = [];
    const provided = new Map();
    const emitted = [];
    const effects = [];
    const injectCallbacks = [];

    const statusCtx = {
      launch: { pollInterval: 60_000 },
      http: {
        mount: (path, router) => routes.push({ path, router }),
        websocket: (path, fn) => wsHandlers.push({ path, fn }),
      },
      on: vi.fn(),
      emit: (ev, data) => emitted.push({ ev, data }),
      inject: (deps, fn) => injectCallbacks.push({ deps, fn }),
      effect: (fn, label) => effects.push({ label, cleanup: fn() }),
      provide: (key, val) => provided.set(key, val),
    };

    applyStatusPlugin(statusCtx);
    const monitor = provided.get('status');
    expect(monitor).toBeTruthy();

    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.send = vi.fn();
    ws.close = vi.fn();

    const wsHandler = wsHandlers.find((h) => h.path === '/ws/status');
    wsHandler.fn({ ws });
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'perf-sub', active: false, hidden: true })));
    expect(monitor._perfSubs.get(ws)).toEqual({ active: false, hidden: true });
    // Malformed message does not throw
    expect(() => ws.emit('message', Buffer.from('{bad json'))).not.toThrow();

    // Now wire metrics plugin into status via Cordis inject
    const metricsEffects = [];
    const metricsCtx = {
      status: monitor,
      http: {
        mount: (path, router) => routes.push({ path, router }),
      },
      inject: (deps, fn) => {
        if (deps.includes('status')) fn(metricsCtx);
      },
      effect: (fn, label) => metricsEffects.push({ label, cleanup: fn() }),
      provide: (key, val) => provided.set(key, val),
    };

    applyMetricsPlugin(metricsCtx);
    expect(monitor._perfTelemetry).toBeTruthy();

    // Disposing cleans up monitor & shared telemetry references
    for (const eff of metricsEffects) {
      if (typeof eff.cleanup === 'function') eff.cleanup();
    }
    expect(monitor._perfTelemetry).toBeNull();

    ws.emit('close');
    expect(monitor._perfSubs.has(ws)).toBe(false);
    monitor.stop();
  });

  it('captures local snapshot across await _populateCmdlines in getPaneProcesses and getFreshWindowProcesses', async () => {
    const now = 1_700_000_000_000;
    const snap = makeSnapshot([
      makeProc({ pid: 100, ppid: 50, comm: 'bash', cmdline: '', cpuPercent: 1, rssKb: 8 * 1024 }),
      makeProc({ pid: 101, ppid: 100, comm: 'node', cmdline: '', cpuPercent: 15, rssKb: 128 * 1024 }),
    ]);

    let pauseNextHydrate = false;
    let releaseHydrate;
    const hydrateStarted = new Promise((resolve) => {
      releaseHydrate = resolve;
    });
    let allowContinue;
    const continueHydrate = new Promise((resolve) => {
      allowContinue = resolve;
    });

    const populateCmdlines = vi.fn(async (targetSnap, pids) => {
      if (!pauseNextHydrate) return;
      releaseHydrate();
      await continueHydrate;
      for (const pid of pids) {
        const p = targetSnap.byPid.get(pid);
        if (p && pid === 101) {
          p.cmdline = 'node /usr/local/bin/claude --resume';
        }
      }
    });

    const svc = new PerfTelemetryService({
      loadSnapshot: async () => snap,
      populateCmdlines,
      readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
      sampleCpu: () => 20,
      now: () => now,
      platform: 'linux',
    });

    await svc.updateFromMonitor({
      sessions: [{
        id: '$1',
        name: 'main',
        windowDetails: [{
          id: '@4',
          index: 1,
          name: 'dev',
          panes: [{ id: '%12', command: 'node', pid: 100, tty: '/dev/pts/1' }],
        }],
      }],
      processSnapshot: snap,
      serverInstance: '50:1',
    });

    // Start getPaneProcesses, then reset() clears this._latestSnapshot while _populateCmdlines is awaiting
    pauseNextHydrate = true;
    const panePromise = svc.getPaneProcesses('%12');
    await hydrateStarted;
    svc.reset('51:2');
    allowContinue();
    const paneResult = await panePromise;
    expect(paneResult.procs.find((p) => p.pid === 101)?.cmdline).toBe('node /usr/local/bin/claude --resume');

    // Same invariant for getFreshWindowProcesses
    const snap2 = makeSnapshot([
      makeProc({ pid: 200, ppid: 50, comm: 'bash', cmdline: '', cpuPercent: 1, rssKb: 8 * 1024 }),
      makeProc({ pid: 201, ppid: 200, comm: 'python3', cmdline: '', cpuPercent: 12, rssKb: 96 * 1024 }),
    ]);
    let pauseWinHydrate = false;
    let releaseWinHydrate;
    const winHydrateStarted = new Promise((resolve) => { releaseWinHydrate = resolve; });
    let allowWinContinue;
    const winContinue = new Promise((resolve) => { allowWinContinue = resolve; });

    const svc2 = new PerfTelemetryService({
      loadSnapshot: async () => snap2,
      populateCmdlines: async (targetSnap, pids) => {
        if (!pauseWinHydrate) return;
        releaseWinHydrate();
        await winContinue;
        for (const pid of pids) {
          const p = targetSnap.byPid.get(pid);
          if (p && pid === 201) p.cmdline = 'python3 -m aider';
        }
      },
      readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
      sampleCpu: () => 20,
      now: () => now,
      platform: 'linux',
    });

    await svc2.updateFromMonitor({
      sessions: [{
        id: '$1',
        name: 'main',
        windowDetails: [{
          id: '@4',
          index: 1,
          name: 'dev',
          panes: [{ id: '%12', command: 'python3', pid: 200, tty: '/dev/pts/1' }],
        }],
      }],
      processSnapshot: snap2,
      serverInstance: '50:1',
    });

    pauseWinHydrate = true;
    const winPromise = svc2.getFreshWindowProcesses('main', 1);
    await winHydrateStarted;
    svc2.reset('52:3');
    allowWinContinue();
    const winResult = await winPromise;
    expect(winResult.procs.find((p) => p.pid === 201)?.cmdline).toBe('python3 -m aider');
  });

  it('sets capabilities.processIo and processSwap to false when backed by shared stat-only attribution on Linux (Ruling 9)', async () => {
    vi.resetModules();
    vi.doMock('../../lib/platform-system-stats.js', () => ({
      platformCapabilities: Object.freeze({
        platform: 'linux',
        systemCpu: true,
        systemMemory: true,
        systemSwap: true,
        systemDiskIo: true,
        diskCapacity: true,
        diskIoPerDevice: false,
        processStats: true,
        processCpu: true,
        processMemory: true,
        processSwap: true,
        processIo: true,
        externalProcesses: true,
      }),
      readDiskStats: vi.fn(async () => []),
      readSystemDiskIo: vi.fn(async () => 4096),
      readSystemMemory: vi.fn(async () => ({
        total: 16384 * MB,
        used: 4096 * MB,
        cached: 1024 * MB,
        availablePercent: 75,
        metric: 'linux-meminfo',
      })),
      readSystemSwap: vi.fn(async () => ({ total: 0, used: 0 })),
      sampleSystemCpuPercent: vi.fn(() => 22),
    }));

    try {
      const wsMod = await import('../../lib/api/window-stats.js');
      wsMod._resetWindowStatsCacheForTests();
      const now = Date.now();
      const svc = new PerfTelemetryService({
        loadSnapshot: async () => makeSnapshot([
          makeProc({ pid: 100, ppid: 50, comm: 'zsh', cpuPercent: 3, rssKb: 8 * 1024 }),
        ]),
        readMemory: async () => ({
          total: 16384 * MB,
          used: 4096 * MB,
          cached: 1024 * MB,
          availablePercent: 75,
          metric: 'linux-meminfo',
        }),
        sampleCpu: () => 22,
        now: () => now,
        platform: 'linux',
      });
      await svc.updateFromMonitor({
        sessions: [{
          id: '$1',
          name: 'main',
          windowDetails: [{
            id: '@4',
            index: 1,
            name: 'dev',
            panes: [{ id: '%12', command: 'zsh', pid: 100, tty: '/dev/pts/1' }],
          }],
        }],
        serverInstance: '50:1',
      });

      const clear = wsMod.setSharedTelemetry(svc);
      try {
        const data = await wsMod.sampleWindowStats();
        expect(data.capabilities.platform).toBe('linux');
        expect(data.capabilities.processStats).toBe(true);
        expect(data.capabilities.processIo).toBe(false);
        expect(data.capabilities.processSwap).toBe(false);
      } finally {
        clear();
        wsMod._resetWindowStatsCacheForTests();
      }
    } finally {
      vi.doUnmock('../../lib/platform-system-stats.js');
      vi.resetModules();
    }
  });
});
