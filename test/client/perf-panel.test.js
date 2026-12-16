import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';

const utils = fs.readFileSync('plugins/metrics/client/js/perf-utils.js', 'utf8');
const panel = fs.readFileSync('plugins/metrics/client/js/perf-panel.js', 'utf8');

function bootDom({ windowStats = null, claudeUsage = null, codexUsage = null, usageFails = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
  });
  // Stub the global `api` ApiClient that perf-panel.js polls through (defined in app.js
  // in real usage). Routing by URL lets a test supply the snapshot the panel paints,
  // which is the only way in now that no tab click forces a synchronous repaint.
  const apiCalls = [];
  dom.window.__apiCalls = apiCalls;
  dom.window.api = {
    get: async (url) => {
      const target = String(url);
      apiCalls.push(target);
      if (usageFails && /claude-usage|codex-usage/.test(target)) return { success: false, data: null };
      if (target.includes('/api/claude-usage')) return { success: true, data: claudeUsage || { aggregate: {} } };
      if (target.includes('/api/codex-usage')) return { success: true, data: codexUsage || { aggregate: {} } };
      if (target.includes('/api/window-stats')) {
        return { success: true, data: windowStats || { total: {}, windows: [], external: [], disks: [] } };
      }
      return { success: true, data: { points: [] } };
    },
  };
  // Defensive: also stub fetch in case any code path falls back to it
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ success: true, data: {} }) });
  dom.window.eval(utils);
  dom.window.eval(panel);
  return dom;
}

/** Lets the poll promises started by start() settle so the panels paint. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('PerfPanel skeleton', () => {
  let dom, w;
  beforeEach(() => { dom = bootDom(); w = dom.window; });

  it('exposes renderSkeleton, start, stop', () => {
    expect(typeof w.PerfPanel.renderSkeleton).toBe('function');
    expect(typeof w.PerfPanel.start).toBe('function');
    expect(typeof w.PerfPanel.stop).toBe('function');
  });

  it('renderSkeleton returns HTML containing the view containers', () => {
    const html = w.PerfPanel.renderSkeleton();
    expect(html).toContain('id="perf-panel"');
    expect(html).toContain('id="perf-view-root"');
    expect(html).toContain('id="claude-view-root"');
    expect(html).toContain('id="codex-view-root"');
  });

  it('stacks all three panels with their own headings and no tab strip', () => {
    w.document.getElementById('root').innerHTML = w.PerfPanel.renderSkeleton();

    const headings = Array.from(w.document.querySelectorAll('#perf-panel .section-head h3'))
      .map((h) => h.textContent);
    expect(headings).toEqual(['机器性能', 'Claude 用量', 'Codex 用量']);
    // The tab strip competed with the page's own section tabs; it is gone.
    expect(w.document.querySelectorAll('#perf-panel .pp-tt')).toHaveLength(0);
    expect(w.document.querySelector('[data-view]')).toBeNull();
    // No mode preserves the legacy all-in-one dashboard.
    ['perf', 'claude', 'codex'].forEach((name) => {
      expect(w.document.getElementById(name + '-view-root')).not.toBeNull();
    });
  });

  it('renders and polls only machine performance in performance mode', async () => {
    w.document.getElementById('root').innerHTML = w.PerfPanel.renderSkeleton('performance');
    expect(w.document.getElementById('perf-view-root')).not.toBeNull();
    expect(w.document.getElementById('claude-view-root')).toBeNull();
    expect(w.document.getElementById('codex-view-root')).toBeNull();

    w.PerfPanel.start('performance');
    await flush();
    expect(w.__apiCalls.some((url) => url.includes('/api/window-stats'))).toBe(true);
    expect(w.__apiCalls.some((url) => url.includes('/api/perf/history'))).toBe(true);
    expect(w.__apiCalls.some((url) => url.includes('/api/claude-usage'))).toBe(false);
    expect(w.__apiCalls.some((url) => url.includes('/api/codex-usage'))).toBe(false);
    w.PerfPanel.stop();
  });

  it('renders and polls only Claude in claude mode', async () => {
    w.document.getElementById('root').innerHTML = w.PerfPanel.renderSkeleton('claude');
    expect(w.document.getElementById('perf-view-root')).toBeNull();
    expect(w.document.getElementById('claude-view-root')).not.toBeNull();
    expect(w.document.getElementById('codex-view-root')).toBeNull();

    w.PerfPanel.start('claude');
    await flush();
    expect(w.__apiCalls).toEqual(['/api/claude-usage']);
    w.PerfPanel.stop();
  });

  it('renders and polls only Codex in codex mode', async () => {
    w.document.getElementById('root').innerHTML = w.PerfPanel.renderSkeleton('codex');
    expect(w.document.getElementById('perf-view-root')).toBeNull();
    expect(w.document.getElementById('claude-view-root')).toBeNull();
    expect(w.document.getElementById('codex-view-root')).not.toBeNull();

    w.PerfPanel.start('codex');
    await flush();
    expect(w.__apiCalls).toEqual(['/api/codex-usage']);
    w.PerfPanel.stop();
  });

  it('treats the current primary 10080-minute Codex limit as the weekly window', async () => {
    const resetsAt = Math.floor((Date.now() + (3.5 * 24 * 60 * 60 * 1000)) / 1000);
    const weekly = bootDom({
      codexUsage: {
        subscription: { type: 'prolite' },
        utilization: {
          primary: { used_percent: 52, window_minutes: 10080, resets_at: resetsAt },
          secondary: null,
          observedAt: '2026-09-01T05:58:00Z',
        },
        aggregate: {},
      },
    }).window;
    weekly.document.getElementById('root').innerHTML = weekly.PerfPanel.renderSkeleton('codex');
    weekly.PerfPanel.start('codex');
    await flush();

    const root = weekly.document.getElementById('codex-view-root');
    expect(root.textContent).toContain('7d 总量');
    expect(root.textContent).not.toContain('5h 窗口');
    expect(root.querySelectorAll('.cu-meter')).toHaveLength(1);
    expect(root.querySelector('.cu-meter-time')).not.toBeNull();
    expect(root.textContent).toContain('窗口 7d');
    expect(root.textContent).toContain('剩余 3d');
    expect(root.textContent).toContain('超前');
    expect(weekly.document.getElementById('pp-badge-codex').textContent).toBe('7d 52%');
    weekly.PerfPanel.stop();
  });

  it('colors Claude and Codex quota meters by reset-window pacing', async () => {
    const now = Date.parse('2026-09-08T00:00:00Z');
    const scenarios = [
      { used: 80, elapsedPct: 90, color: 'green', status: '健康' },
      { used: 60, elapsedPct: 50, color: 'yellow', status: '略超前' },
      { used: 25, elapsedPct: 10, color: 'red', status: '明显超前' },
      { used: 50, elapsedPct: 50, color: 'green', status: '健康' },
      { used: 75, elapsedPct: null, color: 'neutral', status: '节奏未知' },
    ];
    for (const scenario of scenarios) {
        const claudeDuration = 5 * 60 * 60 * 1000;
        const claudeReset = scenario.elapsedPct === null
          ? null
          : new Date(now + claudeDuration * (1 - scenario.elapsedPct / 100)).toISOString();
        const claude = bootDom({
          claudeUsage: {
            subscription: { type: 'pro' },
            utilization: { five_hour: { utilization: scenario.used, resets_at: claudeReset } },
            aggregate: {}, modelUsage: {}, hourCounts: {}, aggregatedTools: {}, recentSessions: [],
          },
        }).window;
        claude.Date.now = () => now;
        claude.document.getElementById('root').innerHTML = claude.PerfPanel.renderSkeleton('claude');
        claude.PerfPanel.start('claude');
        await flush();
        const claudeRoot = claude.document.getElementById('claude-view-root');
        expect(claudeRoot.querySelector('.cu-meter-fill').classList.contains(scenario.color)).toBe(true);
        expect(claudeRoot.textContent).toContain(scenario.status);
        expect(claudeRoot.querySelector('.cu-meter-time') !== null).toBe(scenario.elapsedPct !== null);
        claude.PerfPanel.stop();

        const codexDuration = 7 * 24 * 60 * 60 * 1000;
        const codexReset = scenario.elapsedPct === null
          ? null
          : Math.floor((now + codexDuration * (1 - scenario.elapsedPct / 100)) / 1000);
        const codex = bootDom({
          codexUsage: {
            subscription: { type: 'pro' },
            utilization: {
              primary: { used_percent: scenario.used, window_minutes: 10080, resets_at: codexReset },
              secondary: null,
            },
            aggregate: {},
          },
        }).window;
        codex.Date.now = () => now;
        codex.document.getElementById('root').innerHTML = codex.PerfPanel.renderSkeleton('codex');
        codex.PerfPanel.start('codex');
        await flush();
        const codexRoot = codex.document.getElementById('codex-view-root');
        expect(codexRoot.querySelector('.cu-meter-fill').classList.contains(scenario.color)).toBe(true);
        expect(codexRoot.textContent).toContain(scenario.status);
        expect(codexRoot.querySelector('.cu-meter-time') !== null).toBe(scenario.elapsedPct !== null);
        codex.PerfPanel.stop();
    }
  });

  it('puts each badge beside its own heading, with the count carrying a unit', async () => {
    const busy = bootDom({
      windowStats: {
        capabilities: { systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 4, systemCpuPercent: 99, windowCpuPercent: 0,
          systemMemTotal: 8 * 1024 ** 3, systemMemUsed: 8 * 1024 ** 3, systemMemCached: 0,
          hostname: 'host.test', load1: 40, uptime: 60,
        },
        windows: [], external: [], disks: [],
      },
    }).window;
    busy.document.getElementById('root').innerHTML = busy.PerfPanel.renderSkeleton();
    busy.PerfPanel.start();
    await flush();

    const perfBadge = busy.document.getElementById('pp-badge-perf');
    // A count and a percentage used to share one row and one style; the unit
    // keeps them apart now that each sits by its own heading.
    expect(perfBadge.hidden).toBe(false);
    expect(perfBadge.textContent).toMatch(/^\d+ 项告警$/);
    expect(perfBadge.className).toBe('ms-badge red');
    expect(perfBadge.closest('.section-head').querySelector('h3').textContent).toBe('机器性能');
    busy.PerfPanel.stop();
  });

  it('hides the alert badge when nothing is firing', async () => {
    const idle = bootDom({
      windowStats: {
        capabilities: { systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 8, systemCpuPercent: 3, windowCpuPercent: 0,
          systemMemTotal: 16 * 1024 ** 3, systemMemUsed: 1024 ** 3, systemMemCached: 0,
          hostname: 'host.test', load1: 0.1, uptime: 60,
        },
        windows: [], external: [], disks: [],
      },
    }).window;
    idle.document.getElementById('root').innerHTML = idle.PerfPanel.renderSkeleton();
    idle.PerfPanel.start();
    await flush();

    expect(idle.document.getElementById('pp-badge-perf').hidden).toBe(true);
    idle.PerfPanel.stop();
  });

  it('says a usage panel has no data rather than sitting on its load message', async () => {
    const noUsage = bootDom({ usageFails: true }).window;
    noUsage.document.getElementById('root').innerHTML = noUsage.PerfPanel.renderSkeleton();
    noUsage.PerfPanel.start();
    await flush();

    ['claude', 'codex'].forEach((name) => {
      const text = noUsage.document.getElementById(name + '-view-root').textContent;
      // Permanently on screen now, so a stuck "loading" would read as a hang.
      expect(text).not.toContain('加载');
      expect(text).toContain('不可用');
    });
    expect(noUsage.document.getElementById('pp-badge-claude').hidden).toBe(true);
    expect(noUsage.document.getElementById('pp-badge-codex').hidden).toBe(true);
    noUsage.PerfPanel.stop();
  });

  it('renders Darwin capabilities without fake process IO or NaN widths', async () => {
    const mac = bootDom({
      windowStats: {
        capabilities: { processIo: false, diskIoPerDevice: false, systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 14, systemCpuPercent: 23, windowCpuPercent: 140,
          systemMemTotal: 24 * 1024 ** 3, systemMemUsed: 10 * 1024 ** 3,
          systemMemCached: 2 * 1024 ** 3,
          systemMemoryMetric: 'activity-monitor', systemDiskIoBps: 1024 ** 2,
          windowIoBps: 0, hostname: 'mac.test', load1: 2, uptime: 3600,
        },
        windows: [{
          session: 'main', windowIndex: 1, windowName: 'zsh', cpuPercent: 50,
          memBytes: 512 * 1024 ** 2, swapBytes: 0, ioBps: 0, procCount: 3,
        }],
        external: [],
        disks: [{ mount: '/', percent: 44, readBps: null, writeBps: null }],
      },
    }).window;
    mac.document.getElementById('root').innerHTML = mac.PerfPanel.renderSkeleton();
    mac.PerfPanel.start();
    await flush();

    const text = mac.document.getElementById('perf-view-root').textContent;
    const html = mac.document.getElementById('perf-view-root').innerHTML;
    expect(text).toContain('23%');
    expect(text).toContain('缓存 2.0 GB');
    expect(text).not.toContain('内存压力口径');
    expect(text).toContain('进程 IO 不可用');
    expect(text).toContain('I/O —（仅提供整机吞吐）');
    expect(html).not.toContain('NaN%');
    mac.PerfPanel.stop();
  });

  it('keeps painting after a remount, which the old tab tracking broke', async () => {
    const remounted = bootDom({
      windowStats: {
        capabilities: { systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 8, systemCpuPercent: 41, windowCpuPercent: 0,
          systemMemTotal: 16 * 1024 ** 3, systemMemUsed: 4 * 1024 ** 3, systemMemCached: 0,
          hostname: 'host.test', load1: 1, uptime: 60,
        },
        windows: [], external: [], disks: [],
      },
    }).window;

    // MsApp renders and starts the panel twice per navigation. The singleton used
    // to keep a stale activeTab across that, leaving the visible panel unpainted.
    for (let i = 0; i < 2; i += 1) {
      remounted.document.getElementById('root').innerHTML = remounted.PerfPanel.renderSkeleton();
      remounted.PerfPanel.start();
      await flush();
    }

    expect(remounted.document.getElementById('perf-view-root').textContent).toContain('41%');
    remounted.PerfPanel.stop();
  });

  it('keeps [sys] rows non-expandable and supports keyboard drilldown on tmux rows', async () => {
    const domWithRows = bootDom({
      windowStats: {
        capabilities: { systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 4, systemCpuPercent: 18, windowCpuPercent: 10,
          systemMemTotal: 8 * 1024 ** 3, systemMemUsed: 2 * 1024 ** 3, systemMemCached: 0,
          hostname: 'host.test', load1: 0.5, uptime: 120,
        },
        windows: [{ session: 'main', windowIndex: 0, windowName: 'dev', cpuPercent: 12, memBytes: 1e8, swapBytes: 0, ioBps: 0, procCount: 2 }],
        external: [{ comm: 'node', cpuPercent: 20, memBytes: 2e8, ioBps: 0, procCount: 1 }],
        disks: [],
      },
    });
    const win = domWithRows.window;
    const origGet = win.api.get;
    win.api.get = async (url) => {
      if (String(url).includes('/api/perf/drilldown')) {
        return { success: true, data: { procs: [{ pid: 42, comm: 'zsh', cpuPercent: 2.1, memBytes: 1024, cmdline: 'zsh -l' }] } };
      }
      return origGet(url);
    };
    win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
    win.PerfPanel.start('performance');
    await flush();

    const sysRow = win.document.querySelector('[data-key="sys|node"]');
    expect(sysRow.classList.contains('is-expandable')).toBe(false);
    expect(sysRow.hasAttribute('tabindex')).toBe(false);
    sysRow.click();
    expect(sysRow.querySelector('.pp-wt-drill')).toBeNull();
    expect(win.document.body.textContent).not.toContain('comm group drilldown not implemented');

    const tmuxRow = win.document.querySelector('[data-key="main|0"]');
    expect(tmuxRow.getAttribute('role')).toBe('button');
    expect(tmuxRow.getAttribute('tabindex')).toBe('0');
    expect(tmuxRow.getAttribute('aria-expanded')).toBe('false');
    tmuxRow.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(tmuxRow.getAttribute('aria-expanded')).toBe('true');
    expect(tmuxRow.querySelector('.pp-wt-drill table')).not.toBeNull();
    expect(tmuxRow.querySelector('.pp-wt-cmd').textContent).toBe('zsh -l');
    win.PerfPanel.stop();
  });

  it('shows an error and retry action when initial performance snapshot fails', async () => {
    const domErr = bootDom();
    const win = domErr.window;
    let shouldFail = true;
    win.api.get = async (url) => {
      if (String(url).includes('/api/window-stats')) {
        if (shouldFail) return { success: false, error: 'node offline' };
        return {
          success: true,
          data: {
            total: { cpuCount: 4, systemCpuPercent: 27, windowCpuPercent: 0, systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: 'h', load1: 0.2, uptime: 60 },
            windows: [], external: [], disks: [],
          },
        };
      }
      return { success: true, data: { points: [] } };
    };
    win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
    win.PerfPanel.start('performance');
    await flush();

    const retry = win.document.querySelector('[data-pp-retry]');
    expect(retry).not.toBeNull();
    expect(win.document.querySelector('.pp-error').textContent).toContain('node offline');
    shouldFail = false;
    retry.click();
    await flush();
    expect(win.document.getElementById('perf-view-root').textContent).toContain('27%');
    win.PerfPanel.stop();
  });

  it('pauses polling while hidden, resumes on visibilitychange, and cleans up on stop', async () => {
    vi.useFakeTimers();
    try {
      const domHidden = bootDom({
        windowStats: {
          capabilities: { systemCpu: true, systemMemory: true },
          total: {
            cpuCount: 4, systemCpuPercent: 21, windowCpuPercent: 5,
            systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: 'h', load1: 0.3, uptime: 120,
          },
          windows: [], external: [], disks: [],
        },
        claudeUsage: { subscription: { type: 'pro' }, aggregate: {} },
        codexUsage: { subscription: { type: 'pro' }, aggregate: {} },
      });
      const win = domHidden.window;
      let isHidden = true;
      Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => isHidden });
      Object.defineProperty(win.document, 'visibilityState', {
        configurable: true,
        get: () => (isHidden ? 'hidden' : 'visible'),
      });

      win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton();
      win.PerfPanel.start();
      await vi.advanceTimersByTimeAsync(35000);
      expect(win.__apiCalls).toEqual([]);

      isHidden = false;
      win.document.dispatchEvent(new win.Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(win.__apiCalls.some((u) => u.includes('/api/window-stats'))).toBe(true);
      expect(win.__apiCalls.some((u) => u.includes('/api/perf/history'))).toBe(true);
      expect(win.__apiCalls.some((u) => u.includes('/api/claude-usage'))).toBe(true);
      expect(win.__apiCalls.some((u) => u.includes('/api/codex-usage'))).toBe(true);

      win.PerfPanel.stop();
      win.__apiCalls.length = 0;
      isHidden = true;
      win.document.dispatchEvent(new win.Event('visibilitychange'));
      isHidden = false;
      win.document.dispatchEvent(new win.Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10000);
      expect(win.__apiCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces overlapping in-flight window-stats and perf/history polls', async () => {
    vi.useFakeTimers();
    try {
      const domSlow = bootDom();
      const win = domSlow.window;
      const pending = { snap: [], hist: [] };
      const counts = { snap: 0, hist: 0 };
      win.api.get = (url) => {
        const target = String(url);
        if (target.includes('/api/window-stats')) {
          counts.snap += 1;
          return new Promise((resolve) => pending.snap.push(resolve));
        }
        if (target.includes('/api/perf/history')) {
          counts.hist += 1;
          return new Promise((resolve) => pending.hist.push(resolve));
        }
        return Promise.resolve({ success: true, data: {} });
      };

      win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
      win.PerfPanel.start('performance');
      expect(counts).toEqual({ snap: 1, hist: 1 });

      // Slow remote node hasn't responded across multiple 2s/4s intervals: no overlapping polls.
      await vi.advanceTimersByTimeAsync(6500);
      expect(counts).toEqual({ snap: 1, hist: 1 });

      pending.snap.shift()({
        success: true,
        data: {
          total: {
            cpuCount: 4, systemCpuPercent: 33, windowCpuPercent: 5,
            systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: 'ssh-node', load1: 0.4, uptime: 120,
          },
          windows: [], external: [], disks: [],
        },
      });
      pending.hist.shift()({ success: true, data: { points: [] } });
      await vi.advanceTimersByTimeAsync(0);
      expect(win.document.getElementById('perf-view-root').textContent).toContain('33%');

      // Once settled, subsequent intervals poll again normally.
      await vi.advanceTimersByTimeAsync(4000);
      expect(counts.snap).toBe(2);
      expect(counts.hist).toBe(2);
      win.PerfPanel.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards stale cross-server responses and resets cached metrics when switching servers', async () => {
    const domSwitch = bootDom();
    const win = domSwitch.window;
    let activeServer = 'server-a';
    win.Api = { activeServerId: () => activeServer };

    const deferredA = {};
    const deferredB = {};
    let phase = 'a-initial';

    const snapOf = (host, cpu, winName) => ({
      success: true,
      data: {
        capabilities: { systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 4, systemCpuPercent: cpu, windowCpuPercent: 10,
          systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: host, load1: 0.5, uptime: 120,
        },
        windows: [{ session: 'main', windowIndex: 0, windowName: winName, cpuPercent: 10, memBytes: 1e8, ioBps: 0, procCount: 1 }],
        external: [], disks: [],
      },
    });

    win.api.get = (url) => {
      const target = String(url);
      if (phase === 'a-initial') {
        if (target.includes('/api/window-stats')) return Promise.resolve(snapOf('alpha', 88, 'alpha-win'));
        if (target.includes('/api/perf/history')) return Promise.resolve({ success: true, data: { points: [] } });
        if (target.includes('/api/claude-usage')) return Promise.resolve({ success: true, data: { subscription: { type: 'alpha-plan' }, utilization: { seven_day: { utilization: 70 } }, aggregate: {} } });
        if (target.includes('/api/codex-usage')) return Promise.resolve({ success: true, data: { subscription: { type: 'alpha-codex' }, aggregate: {} } });
        if (target.includes('/api/perf/drilldown')) return Promise.resolve({ success: true, data: { procs: [{ pid: 10, comm: 'node', cpuPercent: 1, memBytes: 1024, cmdline: 'node alpha' }] } });
      }
      if (phase === 'a-slow') {
        return new Promise((resolve) => { deferredA[target] = resolve; });
      }
      return new Promise((resolve) => { deferredB[target] = resolve; });
    };

    win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton();
    win.PerfPanel.start();
    await flush();
    expect(win.document.getElementById('perf-view-root').textContent).toContain('alpha');
    expect(win.document.getElementById('perf-view-root').textContent).toContain('88%');
    // Populate drilldown cache on Server A too.
    win.document.querySelector('[data-key="main|0"]').click();
    await flush();
    expect(win.PerfPanel._state.drilldown.size).toBe(1);

    // Kick off slow in-flight requests on Server A.
    phase = 'a-slow';
    win.PerfPanel.start();
    expect(Object.keys(deferredA).some((u) => u.includes('/api/window-stats'))).toBe(true);

    // Switch to Server B before Server A's slow requests settle.
    activeServer = 'server-b';
    phase = 'b-slow';
    win.PerfPanel.start();

    // Server A's metrics and drilldowns must be cleared immediately so they never flash on Server B.
    expect(win.PerfPanel._state.snapshot).toBeNull();
    expect(win.PerfPanel._state.drilldown.size).toBe(0);
    expect(win.document.getElementById('perf-view-root').textContent).not.toContain('alpha');
    expect(win.document.getElementById('perf-view-root').textContent).not.toContain('88%');

    // Late Server A responses arrive after mountSeq incremented: must all be ignored.
    Object.entries(deferredA).forEach(([url, resolve]) => {
      if (url.includes('/api/window-stats')) resolve(snapOf('alpha-late', 99, 'stale'));
      else if (url.includes('/api/claude-usage')) resolve({ success: true, data: { subscription: { type: 'alpha-late-plan' }, aggregate: {} } });
      else if (url.includes('/api/codex-usage')) resolve({ success: true, data: { subscription: { type: 'alpha-late-codex' }, aggregate: {} } });
      else resolve({ success: true, data: { points: [{ total: { cpu: 99, mem: 1, io: 0 }, top: [] }] } });
    });
    await flush();
    expect(win.PerfPanel._state.snapshot).toBeNull();
    expect(win.document.getElementById('perf-view-root').textContent).not.toContain('alpha-late');
    expect(win.document.getElementById('claude-view-root').textContent).not.toContain('alpha-late-plan');
    expect(win.document.getElementById('codex-view-root').textContent).not.toContain('alpha-late-codex');

    // Server B responses settle cleanly.
    Object.entries(deferredB).forEach(([url, resolve]) => {
      if (url.includes('/api/window-stats')) resolve(snapOf('beta', 14, 'beta-win'));
      else if (url.includes('/api/claude-usage')) resolve({ success: true, data: { subscription: { type: 'beta-plan' }, aggregate: {} } });
      else if (url.includes('/api/codex-usage')) resolve({ success: true, data: { subscription: { type: 'beta-codex' }, aggregate: {} } });
      else resolve({ success: true, data: { points: [] } });
    });
    await flush();
    expect(win.document.getElementById('perf-view-root').textContent).toContain('beta');
    expect(win.document.getElementById('perf-view-root').textContent).toContain('14%');
    expect(win.document.getElementById('perf-view-root').textContent).not.toContain('alpha');
    win.PerfPanel.stop();
  });

  it('preserves open .pp-wt-drill tables and keyboard focus across subsequent 2s paintPerf() ticks', async () => {
    vi.useFakeTimers();
    try {
      const domDrill = bootDom();
      const win = domDrill.window;
      let tick = 0;
      let drillCalls = 0;
      win.api.get = async (url) => {
        const target = String(url);
        if (target.includes('/api/perf/drilldown')) {
          drillCalls += 1;
          return {
            success: true,
            data: { procs: [{ pid: 42, comm: 'zsh', cpuPercent: 2.1, memBytes: 1024, cmdline: 'zsh -l' }] },
          };
        }
        if (target.includes('/api/window-stats')) {
          tick += 1;
          const mainCpu = tick === 1 ? 12 : 75;
          const sysCpu = tick === 1 ? 18 : 64;
          return {
            success: true,
            data: {
              capabilities: { systemCpu: true, systemMemory: true },
              total: {
                cpuCount: 4, systemCpuPercent: sysCpu, windowCpuPercent: mainCpu + 30,
                systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: 'host.test', load1: 0.5, uptime: 120 + tick * 2,
              },
              windows: [
                { session: 'main', windowIndex: 0, windowName: 'dev', cpuPercent: mainCpu, memBytes: 1e8, swapBytes: 0, ioBps: 0, procCount: 2 },
                { session: 'main', windowIndex: 1, windowName: 'build', cpuPercent: 30, memBytes: 2e8, swapBytes: 0, ioBps: 0, procCount: 3 },
              ],
              external: [{ comm: 'node', cpuPercent: 20, memBytes: 2e8, ioBps: 0, procCount: 1 }],
              disks: [],
            },
          };
        }
        return {
          success: true,
          data: { points: [{ total: { cpu: 20, mem: 2e9, io: 0 }, top: [{ key: 'main|0', cpu: 12 }] }] },
        };
      };

      win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
      win.PerfPanel.start('performance');
      await vi.advanceTimersByTimeAsync(0);

      const tmuxRow = win.document.querySelector('[data-key="main|0"]');
      tmuxRow.focus();
      tmuxRow.click();
      await vi.advanceTimersByTimeAsync(0);

      const drillEl = tmuxRow.querySelector('.pp-wt-drill');
      expect(tmuxRow.getAttribute('aria-expanded')).toBe('true');
      expect(drillEl).not.toBeNull();
      expect(drillEl.textContent).toContain('zsh -l');
      expect(drillCalls).toBe(1);

      // Next 2s snapshot updates metrics and reorders main|0 to the top without destroying its open drilldown.
      await vi.advanceTimersByTimeAsync(2000);
      expect(win.document.getElementById('perf-view-root').textContent).toContain('64%');
      const rowsAfter = Array.from(win.document.querySelectorAll('.pp-wt-row'));
      expect(rowsAfter[0].getAttribute('data-key')).toBe('main|0');
      expect(rowsAfter[0]).toBe(tmuxRow);
      expect(tmuxRow.querySelector('.pp-wt-cpu-val').textContent).toBe('75%');
      expect(tmuxRow.getAttribute('aria-expanded')).toBe('true');
      expect(tmuxRow.classList.contains('is-open')).toBe(true);
      expect(drillEl.isConnected).toBe(true);
      expect(tmuxRow.querySelector('.pp-wt-drill')).toBe(drillEl);
      expect(drillCalls).toBe(1);
      expect(win.document.activeElement).toBe(tmuxRow);

      // 4s history + snapshot tick also keeps the drilldown open.
      await vi.advanceTimersByTimeAsync(2000);
      expect(drillEl.isConnected).toBe(true);
      expect(tmuxRow.getAttribute('aria-expanded')).toBe('true');

      // Explicit collapse removes the drilldown and stays collapsed across the next tick.
      tmuxRow.click();
      expect(tmuxRow.getAttribute('aria-expanded')).toBe('false');
      expect(tmuxRow.querySelector('.pp-wt-drill')).toBeNull();
      await vi.advanceTimersByTimeAsync(2000);
      expect(tmuxRow.querySelector('.pp-wt-drill')).toBeNull();

      win.PerfPanel.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers paintPerf() while text is selected inside #perf-view-root and flushes once cleared', async () => {
    vi.useFakeTimers();
    try {
      const domSel = bootDom();
      const win = domSel.window;
      let cpu = 18;
      win.api.get = async (url) => {
        const target = String(url);
        if (target.includes('/api/perf/drilldown')) {
          return {
            success: true,
            data: { procs: [{ pid: 99, comm: 'python', cpuPercent: 4.5, memBytes: 2048, cmdline: 'python train.py' }] },
          };
        }
        if (target.includes('/api/window-stats')) {
          return {
            success: true,
            data: {
              capabilities: { systemCpu: true, systemMemory: true },
              total: {
                cpuCount: 4, systemCpuPercent: cpu, windowCpuPercent: 10,
                systemMemTotal: 8e9, systemMemUsed: 2e9, hostname: 'host.test', load1: 0.5, uptime: 120,
              },
              windows: [{ session: 'main', windowIndex: 0, windowName: 'dev', cpuPercent: 12, memBytes: 1e8, ioBps: 0, procCount: 2 }],
              external: [], disks: [],
            },
          };
        }
        return { success: true, data: { points: [] } };
      };

      win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
      win.PerfPanel.start('performance');
      await vi.advanceTimersByTimeAsync(0);

      const tmuxRow = win.document.querySelector('[data-key="main|0"]');
      tmuxRow.click();
      await vi.advanceTimersByTimeAsync(0);
      const cmdCell = tmuxRow.querySelector('.pp-wt-cmd');
      expect(cmdCell.textContent).toBe('python train.py');

      // Select text inside the drilldown command line.
      const range = win.document.createRange();
      range.selectNodeContents(cmdCell);
      const sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      expect(sel.isCollapsed).toBe(false);

      // Next 2s tick should defer DOM mutation until the selection clears.
      cpu = 77;
      await vi.advanceTimersByTimeAsync(2000);
      expect(win.PerfPanel._state.pendingPaint).toBe(true);
      expect(win.document.querySelector('.pp-kpi-cpu .pp-kpi-value').textContent).toBe('18%');

      // Clearing selection flushes the deferred paint while keeping the drilldown open.
      sel.removeAllRanges();
      win.document.dispatchEvent(new win.Event('selectionchange'));
      expect(win.PerfPanel._state.pendingPaint).toBe(false);
      expect(win.document.querySelector('.pp-kpi-cpu .pp-kpi-value').textContent).toBe('77%');
      expect(win.document.querySelector('[data-key="main|0"] .pp-wt-cmd').textContent).toBe('python train.py');

      win.PerfPanel.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the compact desktop horizontal metric strip with hover tooltips, disk-count metadata, and responsive CSS contracts', async () => {
    const stripDom = bootDom({
      windowStats: {
        capabilities: { processIo: true, diskIoPerDevice: true, systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 8, systemCpuPercent: 34, windowCpuPercent: 120,
          systemMemTotal: 16 * 1024 ** 3, systemMemUsed: 8 * 1024 ** 3,
          systemMemCached: 2 * 1024 ** 3, systemDiskIoBps: 4 * 1024 ** 2,
          windowIoBps: 1024 ** 2, hostname: 'zen-host', load1: 1.4, uptime: 7200,
        },
        windows: [{ session: 'main', windowIndex: 0, windowName: 'dev', cpuPercent: 60, memBytes: 5e8, ioBps: 5e5, procCount: 4 }],
        external: [],
        disks: [
          { mount: '/', percent: 52, readBps: 2 * 1024 ** 2, writeBps: 1024 ** 2 },
          { mount: '/data', percent: 71, readBps: 0, writeBps: 512 * 1024 },
        ],
      },
    });
    const win = stripDom.window;
    win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
    win.PerfPanel.start('performance');
    await flush();

    const strip = win.document.querySelector('.pp-kpis.pp-kpi-strip');
    expect(strip).not.toBeNull();
    expect(strip.getAttribute('role')).toBe('region');
    expect(strip.querySelectorAll('.pp-kpi')).toHaveLength(4);

    const cpuEl = strip.querySelector('.pp-kpi-cpu');
    const memEl = strip.querySelector('.pp-kpi-mem');
    const ioEl = strip.querySelector('.pp-kpi-io');
    const diskEl = strip.querySelector('.pp-kpi-disk');
    expect(cpuEl.getAttribute('title')).toContain('CPU 34%');
    expect(memEl.getAttribute('title')).toContain('内存 50%');
    expect(ioEl.getAttribute('title')).toContain('磁盘 IO');
    expect(diskEl.dataset.diskCount).toBe('2');
    expect(diskEl.getAttribute('title')).toContain('/ 52%');
    expect(diskEl.getAttribute('title')).toContain('/data 71%');
    expect(cpuEl.querySelector('.pp-kpi-bar').getAttribute('aria-hidden')).toBe('true');

    const metricsCss = fs.readFileSync('plugins/metrics/client/css/metrics.css', 'utf8');
    expect(metricsCss).toContain('@media (min-width: 1024px)');
    expect(metricsCss).toMatch(/@media \(min-width: 1024px\)[\s\S]*?\.pp-kpis\.pp-kpi-strip[\s\S]*?grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);[\s\S]*?gap:\s*0;/);
    expect(metricsCss).toContain('@media (max-width: 1023px)');
    expect(metricsCss).toContain('@media (min-width: 1024px) and (prefers-reduced-transparency: reduce)');
    win.PerfPanel.stop();
  });

  it('provides an in-app terminal telemetry mode switcher to recover from off mode and stays synced via onModeChange (Ruling 8)', async () => {
    const modeDom = bootDom({
      windowStats: {
        capabilities: { processIo: false, diskIoPerDevice: false, systemCpu: true, systemMemory: true },
        total: {
          cpuCount: 8, systemCpuPercent: 18, windowCpuPercent: 40,
          systemMemTotal: 16 * 1024 ** 3, systemMemUsed: 4 * 1024 ** 3,
          systemMemCached: 1024 ** 3, systemDiskIoBps: 0,
          windowIoBps: 0, hostname: 'box.test', load1: 0.7, uptime: 3600,
        },
        windows: [],
        external: [],
        disks: [],
      },
    });
    const win = modeDom.window;
    let mode = 'off';
    const modeListeners = new Set();
    const setModeSpy = vi.fn((next) => {
      mode = next;
      modeListeners.forEach((fn) => fn(next));
    });
    win.PerfTelemetry = {
      getMode: () => mode,
      setMode: setModeSpy,
      onModeChange: (fn) => {
        modeListeners.add(fn);
        return () => modeListeners.delete(fn);
      },
    };

    win.document.getElementById('root').innerHTML = win.PerfPanel.renderSkeleton('performance');
    win.PerfPanel.start('performance');
    await flush();

    const modeControl = win.document.querySelector('.pp-hdr-r .pp-telemetry-mode');
    expect(modeControl).not.toBeNull();
    expect(modeControl.textContent).toContain('终端实时显示');
    const buttons = Array.from(modeControl.querySelectorAll('.pp-tm-btn[data-perf-mode]'));
    expect(buttons.map((b) => b.getAttribute('data-perf-mode'))).toEqual(['standard', 'single', 'hot-only', 'off']);
    expect(buttons.map((b) => b.textContent)).toEqual(['常规双值', '极简单值', '仅异常', '关闭']);

    const offBtn = modeControl.querySelector('[data-perf-mode="off"]');
    const stdBtn = modeControl.querySelector('[data-perf-mode="standard"]');
    const hotBtn = modeControl.querySelector('[data-perf-mode="hot-only"]');
    expect(offBtn.getAttribute('aria-pressed')).toBe('true');
    expect(offBtn.classList.contains('pp-active')).toBe(true);
    expect(stdBtn.getAttribute('aria-pressed')).toBe('false');

    // Recover from 'off' by clicking '常规双值'
    stdBtn.click();
    expect(setModeSpy).toHaveBeenCalledWith('standard');
    expect(stdBtn.getAttribute('aria-pressed')).toBe('true');
    expect(stdBtn.classList.contains('pp-active')).toBe(true);
    expect(offBtn.getAttribute('aria-pressed')).toBe('false');

    // External mode change syncs buttons immediately via onModeChange
    win.PerfTelemetry.setMode('hot-only');
    expect(hotBtn.getAttribute('aria-pressed')).toBe('true');
    expect(hotBtn.classList.contains('pp-active')).toBe(true);
    expect(stdBtn.getAttribute('aria-pressed')).toBe('false');

    // Range switcher still works independently without breaking mode buttons
    const range600 = win.document.querySelector('.pp-rb[data-range="600"]');
    range600.click();
    await flush();
    expect(range600.classList.contains('pp-active')).toBe(true);
    expect(hotBtn.classList.contains('pp-active')).toBe(true);

    // Stop unsubscribes from onModeChange cleanly
    win.PerfPanel.stop();
    expect(modeListeners.size).toBe(0);
  });
});
