import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const TELEMETRY_PATH = 'plugins/metrics/client/js/perf-telemetry.js';
const APP_PATH = 'plugins/ui/client/js/app.js';
const PAGE_JSON_PATH = 'plugins/metrics/client/page.json';

const doms = [];

afterEach(() => {
  while (doms.length) doms.pop().window.close();
  vi.restoreAllMocks();
});

function bootPerfDom({
  html = '',
  activeServer = 'local',
  storedMode = null,
  syncRaf = true,
} = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body>' + html + '</body></html>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  doms.push(dom);
  const w = dom.window;

  if (storedMode !== null) {
    w.localStorage.setItem('anymux.perf.mode', storedMode);
  }

  let currentServer = activeServer;
  const sent = [];
  const rafQueue = [];

  w.Api = {
    activeServerId: () => currentServer,
    nodeUrl: (sid, path) => (!sid || sid === 'local' ? path : '/n/' + encodeURIComponent(sid) + path),
    get: vi.fn(async () => ({})),
  };
  w.StatusSocket = {
    send: vi.fn((payload) => sent.push(payload)),
  };
  w.Router = {
    go: vi.fn(),
  };

  if (syncRaf) {
    w.requestAnimationFrame = vi.fn((cb) => {
      cb();
      return 1;
    });
  } else {
    w.requestAnimationFrame = vi.fn((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  }

  const src = readFileSync(TELEMETRY_PATH, 'utf8');
  w.eval(src);

  return {
    dom,
    w,
    doc: w.document,
    sent,
    rafQueue,
    flushRaf() {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb();
    },
    setActiveServer(next) {
      currentServer = next;
    },
  };
}

function makeSampleFrame(overrides = {}) {
  return {
    available: true,
    ts: 1734350000000,
    serverInstance: '6165:1734200000',
    host: {
      cpu: 43.2,
      memUsedMB: 42394,
      memTotalMB: 49152,
      memPct: 86.2,
      load1: 5.42,
      cpuCount: 15,
      tmuxCpu: 112.4,
      tmuxMemMB: 8240,
      extCpu: 535.0,
      extMemMB: 34154,
      uptime: 362000,
    },
    windows: {
      '@4': {
        sessionId: '$1',
        sessionName: 'main',
        windowIndex: 1,
        windowName: 'dev',
        cpu: 80.1,
        memMB: 5734,
        procs: 28,
      },
      '@5': {
        sessionId: '$1',
        sessionName: 'main',
        windowIndex: 2,
        windowName: 'idle',
        cpu: 1.8,
        memMB: 320,
        procs: 2,
      },
    },
    panes: {
      '%12': {
        cpu: 27.4,
        memMB: 1843,
        procs: 9,
        orphanCount: 2,
        top: [{ pid: 4102, comm: 'node', cmd: 'node server.js', cpu: 18.2, memMB: 620, tier: 'ppid' }],
      },
      '%13': {
        cpu: 2.3,
        memMB: 536,
        procs: 2,
        orphanCount: 0,
        top: [],
      },
      '%14': {
        cpu: 65.0,
        memMB: 1843,
        procs: 4,
        orphanCount: 0,
        top: [],
      },
    },
    ...overrides,
  };
}

describe('PerfTelemetry formatting grammar & thresholds', () => {
  it('formats memory (<1M, M, G), host, window, and pane grammar across modes', () => {
    const { w } = bootPerfDom();
    const P = w.PerfTelemetry;

    expect(P.formatMem(0)).toBe('<1M');
    expect(P.formatMem(0.4)).toBe('<1M');
    expect(P.formatMem(536)).toBe('536M');
    expect(P.formatMem(1843)).toBe('1.8G');
    expect(P.formatMem(42394)).toBe('41.4G');

    // Standard mode: cpu < 5 omits % on pane/window/group
    expect(P.formatMetricParts('pane', { cpu: 2.3, memMB: 536 }, { mode: 'standard' })).toMatchObject({
      visible: true,
      cpuText: '',
      memText: '536M',
      cpuTone: 'cool',
      memTone: 'cool',
      overallTone: 'cool',
    });

    // Standard mode: cpu >= 5 shows cpu% + mem
    expect(P.formatMetricParts('pane', { cpu: 27.4, memMB: 1843 }, { mode: 'standard' })).toMatchObject({
      visible: true,
      cpuText: '27%',
      memText: '1.8G',
      cpuTone: 'cool',
      memTone: 'warn',
      overallTone: 'warn',
      primary: 'mem',
    });

    // Host always shows both even when cpu < 5%
    expect(
      P.formatMetricParts('host', { cpu: 3.2, memUsedMB: 42394, memTotalMB: 49152, memPct: 86.2 }, { mode: 'standard' }),
    ).toMatchObject({
      visible: true,
      cpuText: '3%',
      memText: '41.4G',
      cpuTone: 'cool',
      memTone: 'warn',
      overallTone: 'warn',
    });

    // Window thresholds scale MEM by 5%/8% of memTotalMB when higher than 2048/4096
    expect(P.toneFor('window', { cpu: 80, memMB: 5734, memTotalMB: 49152 })).toEqual({
      cpuTone: 'warn',
      memTone: 'hot',
      overallTone: 'hot',
    });
    expect(P.toneFor('window', { cpu: 40, memMB: 5000, memTotalMB: 131072 })).toEqual({
      cpuTone: 'cool',
      memTone: 'cool',
      overallTone: 'cool',
    });

    // Single mode picks dominant metric
    expect(P.formatMetricParts('pane', { cpu: 65, memMB: 500 }, { mode: 'single' })).toMatchObject({
      visible: true,
      cpuText: '65%',
      memText: '',
      overallTone: 'warn',
    });
    expect(P.formatMetricParts('pane', { cpu: 27.4, memMB: 1843 }, { mode: 'single' })).toMatchObject({
      visible: true,
      cpuText: '',
      memText: '1.8G',
      overallTone: 'warn',
    });
    expect(P.formatMetricParts('pane', { cpu: 55, memMB: 500 }, { mode: 'single' })).toMatchObject({
      visible: true,
      cpuText: '55%',
      memText: '',
    });

    // hot-only hides cool and renders warn/hot using standard formatting
    expect(P.formatMetricParts('pane', { cpu: 12, memMB: 500 }, { mode: 'hot-only' })).toMatchObject({
      visible: false,
      overallTone: 'cool',
    });
    expect(P.formatMetricParts('pane', { cpu: 2.3, memMB: 2100 }, { mode: 'hot-only' })).toMatchObject({
      visible: true,
      cpuText: '',
      memText: '2.1G',
      overallTone: 'hot',
    });

    // off hides everything
    expect(P.formatMetricParts('host', { cpu: 95, memUsedMB: 45000, memTotalMB: 49152, memPct: 92 }, { mode: 'off' })).toMatchObject({
      visible: false,
    });
  });

  it('Review Focus #4: forbidBarePercent pairs CPU with memory when next to .seam-ctx-chip in single mode', () => {
    const { w, doc } = bootPerfDom({
      storedMode: 'single',
      html: `
        <div class="seam-wing-meta-right">
          <span class="seam-ctx-chip is-warn">82%</span>
          <button id="with-ctx" class="seam-perf-chip" data-perf-pane="%14" data-perf-variant="chip"></button>
        </div>
        <div class="seam-wing-meta-right">
          <button id="no-ctx" class="seam-perf-chip" data-perf-pane="%14" data-perf-variant="chip"></button>
        </div>
      `,
    });
    const P = w.PerfTelemetry;

    // Pure function contract
    expect(
      P.formatMetricParts('pane', { cpu: 65, memMB: 1843 }, { mode: 'single', forbidBarePercent: true }),
    ).toMatchObject({
      visible: true,
      cpuText: '65%',
      memText: '1.8G',
      cpuTone: 'warn',
      memTone: 'warn',
      overallTone: 'warn',
    });

    P.setSnapshot('local', makeSampleFrame());

    const withCtx = doc.getElementById('with-ctx');
    const noCtx = doc.getElementById('no-ctx');

    expect(withCtx.hidden).toBe(false);
    expect(withCtx.querySelector('.perf-cpu')?.textContent).toBe('65%');
    expect(withCtx.querySelector('.perf-sep')?.textContent).toBe('·');
    expect(withCtx.querySelector('.perf-mem')?.textContent).toBe('1.8G');

    expect(noCtx.hidden).toBe(false);
    expect(noCtx.querySelector('.perf-cpu')?.textContent).toBe('65%');
    expect(noCtx.querySelector('.perf-sep')).toBeNull();
    expect(noCtx.querySelector('.perf-mem')).toBeNull();
  });

  it('renders perf-sec on the less dominant metric, preserves .perf-ico, and respects data-perf-has-pills', () => {
    const { w, doc } = bootPerfDom({
      html: `
        <button id="host" class="topbar-perf-chip" data-perf-host>
          <svg class="perf-ico" aria-hidden="true"></svg>
        </button>
        <button id="pane-dual" class="pane-rail-perf-chip" data-perf-pane="%12" data-perf-variant="rail"></button>
        <span id="win-single" class="sb-win-pill is-perf" data-perf-win="@4" data-perf-has-pills="1"></span>
      `,
    });
    w.PerfTelemetry.setSnapshot('local', makeSampleFrame());

    const host = doc.getElementById('host');
    expect(host.querySelector('.perf-ico')).not.toBeNull();
    expect(host.querySelector('.perf-val .perf-cpu')?.textContent).toBe('43%');
    expect(host.querySelector('.perf-val .perf-mem')?.textContent).toBe('41.4G');
    expect(host.classList.contains('is-warn')).toBe(true);
    expect(host.classList.contains('is-cool')).toBe(false);
    expect(host.classList.contains('is-hot')).toBe(false);

    // %12: cpu=27.4 (cool), memMB=1843 (warn) -> mem is dominant, cpu + sep get perf-sec
    const paneDual = doc.getElementById('pane-dual');
    expect(paneDual.querySelector('.perf-cpu')?.classList.contains('perf-sec')).toBe(true);
    expect(paneDual.querySelector('.perf-sep')?.classList.contains('perf-sec')).toBe(true);
    expect(paneDual.querySelector('.perf-mem')?.classList.contains('perf-sec')).toBe(false);
    expect(paneDual.querySelector('.perf-mem')?.classList.contains('is-warn')).toBe(true);

    // @4 with data-perf-has-pills="1" collapses to single dominant value in standard mode
    const winSingle = doc.getElementById('win-single');
    expect(winSingle.querySelector('.perf-sep')).toBeNull();
    expect(winSingle.querySelector('.perf-mem')?.textContent).toBe('5.6G');
    expect(winSingle.classList.contains('is-hot')).toBe(true);
  });
});

describe('PerfTelemetry store isolation, drag guard & memoization', () => {
  it('Review Focus #3: isolates multi-server state and hides unavailable or missing servers without leaking local', () => {
    const { w, doc, setActiveServer } = bootPerfDom({
      activeServer: 'local',
      html: `
        <button id="host" data-perf-host></button>
        <span id="win" data-perf-win="@4"></span>
        <button id="pane" data-perf-pane="%12" data-perf-variant="rail"></button>
        <span id="pinned-local" data-perf-win="@4" data-perf-server="local"></span>
      `,
    });
    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());

    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('pane').textContent).toContain('27%');

    // Switch to remote-win reporting available: false
    setActiveServer('remote-win');
    P.setSnapshot('remote-win', { available: false, ts: 1734350001000, host: null, windows: {}, panes: {} });
    P.notifyServerChange('remote-win');

    expect(doc.getElementById('host').hidden).toBe(true);
    expect(doc.getElementById('win').hidden).toBe(true);
    expect(doc.getElementById('pane').hidden).toBe(true);
    expect(doc.getElementById('host').textContent).toBe('');
    expect(doc.getElementById('pane').textContent).toBe('');
    expect(doc.getElementById('pinned-local').hidden).toBe(false);
    expect(doc.getElementById('pinned-local').textContent).toContain('5.6G');

    // Switch to remote-ssh with no snapshot at all
    setActiveServer('remote-ssh');
    P.notifyServerChange('remote-ssh');
    expect(doc.getElementById('host').hidden).toBe(true);
    expect(doc.getElementById('win').hidden).toBe(true);
    expect(doc.getElementById('pane').hidden).toBe(true);

    // Switch back to local restores immediately
    setActiveServer('local');
    P.notifyServerChange('local');
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('pane').textContent).toContain('27%');

    // tmux serverInstance restart drops stale entries
    P.setSnapshot('local', makeSampleFrame({ serverInstance: '9999:1734359999', windows: {}, panes: {} }));
    expect(P.getPane('local', '%12')).toBeNull();
    expect(doc.getElementById('pane').hidden).toBe(true);
  });

  it('Review Focus #4: defers DOM mutation while is-workplane-dragging, coalesces rAF, and skips unchanged _perfKey', () => {
    const { w, doc, flushRaf } = bootPerfDom({
      syncRaf: false,
      html: `
        <button id="pane" data-perf-pane="%12" data-perf-variant="rail"></button>
        <button id="host" data-perf-host></button>
      `,
    });
    const P = w.PerfTelemetry;
    const paneEl = doc.getElementById('pane');
    const hostEl = doc.getElementById('host');

    // Initial render
    P.setSnapshot('local', makeSampleFrame());
    expect(w.requestAnimationFrame).toHaveBeenCalledTimes(1);
    flushRaf();
    expect(paneEl.querySelector('.perf-cpu')?.textContent).toBe('27%');

    // Patching same snapshot (and sub-rounding change 27.4 -> 27.1) performs ZERO DOM mutations
    const replaceSpy = vi.spyOn(paneEl, 'replaceChildren');
    const hiddenSetter = vi.fn();
    const origHiddenDesc = Object.getOwnPropertyDescriptor(w.HTMLElement.prototype, 'hidden');
    Object.defineProperty(paneEl, 'hidden', {
      configurable: true,
      get: () => origHiddenDesc.get.call(paneEl),
      set: (v) => {
        hiddenSetter(v);
        origHiddenDesc.set.call(paneEl, v);
      },
    });

    const mo = new w.MutationObserver(() => {});
    mo.observe(paneEl, { childList: true, subtree: true, characterData: true, attributes: true });

    P.setSnapshot('local', makeSampleFrame());
    flushRaf();
    const subRounded = makeSampleFrame();
    subRounded.panes['%12'].cpu = 27.1;
    P.setSnapshot('local', subRounded);
    flushRaf();

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(hiddenSetter).not.toHaveBeenCalled();
    expect(mo.takeRecords()).toHaveLength(0);
    mo.disconnect();
    delete paneEl.hidden;

    // Drag guard: defers DOM writes while body.is-workplane-dragging is active
    doc.body.classList.add('is-workplane-dragging');
    const updated = makeSampleFrame();
    updated.panes['%12'].cpu = 91.0;
    updated.host.cpu = 88.0;
    P.setSnapshot('local', updated);
    P.setMode('standard');
    flushRaf();

    // Unchanged while dragging
    expect(paneEl.querySelector('.perf-cpu')?.textContent).toBe('27%');
    expect(hostEl.querySelector('.perf-cpu')?.textContent).toBe('43%');

    // End drag and schedulePatch -> applies deferred update cleanly
    doc.body.classList.remove('is-workplane-dragging');
    P.schedulePatch();
    flushRaf();
    expect(paneEl.querySelector('.perf-cpu')?.textContent).toBe('91%');
    expect(hostEl.querySelector('.perf-cpu')?.textContent).toBe('88%');
  });

  it('auto-schedules patch when is-workplane-dragging is removed after a deferred update', async () => {
    const { w, doc, flushRaf } = bootPerfDom({
      syncRaf: false,
      html: '<button id="host" data-perf-host></button>',
    });
    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());
    flushRaf();
    expect(doc.getElementById('host').querySelector('.perf-cpu')?.textContent).toBe('43%');

    doc.body.classList.add('is-workplane-dragging');
    const updated = makeSampleFrame();
    updated.host.cpu = 77.0;
    P.setSnapshot('local', updated);
    flushRaf();
    expect(doc.getElementById('host').querySelector('.perf-cpu')?.textContent).toBe('43%');

    doc.body.classList.remove('is-workplane-dragging');
    await Promise.resolve();
    await Promise.resolve();
    flushRaf();
    expect(doc.getElementById('host').querySelector('.perf-cpu')?.textContent).toBe('77%');
  });

  it('coalesces multiple schedulePatch calls in a single frame into one rAF', () => {
    const { w, flushRaf } = bootPerfDom({
      syncRaf: false,
      html: '<button id="host" data-perf-host></button>',
    });
    const P = w.PerfTelemetry;
    w.requestAnimationFrame.mockClear();

    P.setSnapshot('local', makeSampleFrame());
    P.schedulePatch();
    P.schedulePatch();
    expect(w.requestAnimationFrame).toHaveBeenCalledTimes(1);

    flushRaf();
    P.schedulePatch();
    expect(w.requestAnimationFrame).toHaveBeenCalledTimes(2);
  });
});

describe('PerfTelemetry subscriptions, group aggregation, and class-only surfaces', () => {
  it('setMode(off) sends perf-sub, switches host chip to muted icon-only is-off, hides pane/window elements, and visibilitychange updates hidden flag', () => {
    const { w, doc, sent } = bootPerfDom({
      html: '<button id="host" data-perf-host><span class="perf-ico"></span><span class="perf-val"></span></button><span id="pane" data-perf-pane="%12"></span>',
    });
    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').classList.contains('is-off')).toBe(false);
    expect(doc.getElementById('pane').hidden).toBe(false);

    P.setMode('off');
    expect(w.localStorage.getItem('anymux.perf.mode')).toBe('off');
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').classList.contains('is-off')).toBe(true);
    expect(doc.getElementById('host').querySelector('.perf-val').textContent).toBe('');
    expect(doc.getElementById('pane').hidden).toBe(true);
    expect(sent[sent.length - 1]).toEqual({ type: 'perf-sub', active: false, hidden: false });

    // Host chip stays hidden when off on explicitly unavailable (e.g. Windows) nodes
    P.setSnapshot('local', { available: false, ts: Date.now(), host: null, windows: {}, panes: {} });
    expect(doc.getElementById('host').hidden).toBe(true);
    P.setSnapshot('local', makeSampleFrame());
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').classList.contains('is-off')).toBe(true);

    Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
    doc.dispatchEvent(new w.Event('visibilitychange'));
    expect(sent[sent.length - 1]).toEqual({ type: 'perf-sub', active: false, hidden: true });

    P.setMode('standard');
    expect(sent[sent.length - 1]).toEqual({ type: 'perf-sub', active: true, hidden: true });
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').classList.contains('is-off')).toBe(false);
    expect(doc.getElementById('pane').hidden).toBe(false);

    Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
    doc.dispatchEvent(new w.Event('visibilitychange'));
    expect(sent[sent.length - 1]).toEqual({ type: 'perf-sub', active: true, hidden: false });
  });

  it('aggregates data-perf-group panes and patches radar/edge elements class-only', () => {
    const { w, doc } = bootPerfDom({
      html: `
        <span id="grp" data-perf-group="%12,%13,%12" data-perf-variant="group-pill"></span>
        <span id="grp-empty" data-perf-group="%999" data-perf-variant="group-pill"></span>
        <span id="radar-hot" class="radar-perf-bar" data-perf-radar-win="@4"></span>
        <span id="radar-cool" class="radar-perf-bar" data-perf-radar-win="@5"></span>
        <span id="edge" data-perf-pane="%12" data-perf-variant="edge"></span>
      `,
    });
    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());

    // %12 (27.4, 1843) + %13 (2.3, 536) deduplicated -> 29.7%, 2379M -> 30% · 2.3G (hot mem >= 2048)
    const grp = doc.getElementById('grp');
    expect(grp.hidden).toBe(false);
    expect(grp.classList.contains('is-hot')).toBe(true);
    expect(grp.querySelector('.perf-cpu')?.textContent).toBe('30%');
    expect(grp.querySelector('.perf-mem')?.textContent).toBe('2.3G');
    expect(doc.getElementById('grp-empty').hidden).toBe(true);

    // Radar: visible ONLY on warn/hot, never writes textContent
    const radarHot = doc.getElementById('radar-hot');
    const radarCool = doc.getElementById('radar-cool');
    expect(radarHot.hidden).toBe(false);
    expect(radarHot.classList.contains('is-hot')).toBe(true);
    expect(radarHot.textContent).toBe('');
    expect(radarCool.hidden).toBe(true);
    expect(radarCool.classList.contains('is-cool')).toBe(false);

    // Edge: class-only + hidden, never writes textContent
    const edge = doc.getElementById('edge');
    expect(edge.hidden).toBe(false);
    expect(edge.classList.contains('is-warn')).toBe(true);
    expect(edge.textContent).toBe('');
  });

  it('preserves edge navigation button visibility across off, unavailable, cold, and hot-only cool while toggling tones', () => {
    const { w, doc } = bootPerfDom({
      html: `
        <button id="edge-pane" class="seam-edge-seg" data-perf-pane="%12" data-perf-variant="edge"></button>
        <button id="edge-group" class="seam-edge-seg" data-perf-group="%12,%13" data-perf-variant="edge"></button>
        <button id="edge-cold" class="seam-edge-seg" data-perf-pane="%999" data-perf-variant="edge"></button>
      `,
    });
    const P = w.PerfTelemetry;
    const edgePane = doc.getElementById('edge-pane');
    const edgeGroup = doc.getElementById('edge-group');
    const edgeCold = doc.getElementById('edge-cold');

    // Cold (no snapshot yet): buttons remain visible with no tone classes
    P.schedulePatch();
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-cool') || edgePane.classList.contains('is-warn') || edgePane.classList.contains('is-hot')).toBe(false);
    expect(edgeCold.hidden).toBe(false);

    // Active warn/hot snapshot applies tones and keeps missing pane visible with zero tones
    P.setSnapshot('local', makeSampleFrame());
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-warn')).toBe(true);
    expect(edgeGroup.hidden).toBe(false);
    expect(edgeGroup.classList.contains('is-hot')).toBe(true);
    expect(edgeCold.hidden).toBe(false);
    expect(edgeCold.classList.contains('is-cool') || edgeCold.classList.contains('is-warn') || edgeCold.classList.contains('is-hot')).toBe(false);

    // hot-only + cool clears tone classes without hiding the edge button
    P.setSnapshot('local', makeSampleFrame({
      panes: {
        '%12': { cpu: 10, memMB: 256, procs: 1, orphanCount: 0, top: [] },
        '%13': { cpu: 5, memMB: 128, procs: 1, orphanCount: 0, top: [] },
      },
    }));
    P.setMode('hot-only');
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-cool')).toBe(false);
    expect(edgePane.classList.contains('is-warn')).toBe(false);
    expect(edgePane.classList.contains('is-hot')).toBe(false);
    expect(edgeGroup.hidden).toBe(false);
    expect(edgeGroup.classList.contains('is-cool')).toBe(false);

    // hot-only + warn/hot applies tone classes and stays visible
    P.setSnapshot('local', makeSampleFrame());
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-warn')).toBe(true);
    expect(edgeGroup.hidden).toBe(false);
    expect(edgeGroup.classList.contains('is-hot')).toBe(true);

    // setMode('off') clears tone classes without hiding edge buttons
    P.setMode('off');
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-warn')).toBe(false);
    expect(edgeGroup.hidden).toBe(false);
    expect(edgeGroup.classList.contains('is-hot')).toBe(false);

    // available: false clears tone classes without hiding edge buttons
    P.setMode('standard');
    P.setSnapshot('local', { available: false, ts: 1734350002000, host: null, windows: {}, panes: {} });
    expect(edgePane.hidden).toBe(false);
    expect(edgePane.classList.contains('is-cool') || edgePane.classList.contains('is-warn') || edgePane.classList.contains('is-hot')).toBe(false);
    expect(edgeGroup.hidden).toBe(false);
    expect(edgeGroup.classList.contains('is-cool') || edgeGroup.classList.contains('is-warn') || edgeGroup.classList.contains('is-hot')).toBe(false);
  });

  it('computes host memTone from memUsedMB/memTotalMB when memPct is null or omitted during DOM patch', () => {
    const { w, doc } = bootPerfDom({
      html: '<button id="host" data-perf-host></button>',
    });
    const P = w.PerfTelemetry;

    // 45000 / 49152 = 91.55% >= 88% -> memTone: 'hot', overallTone: 'hot'
    P.setSnapshot('local', makeSampleFrame({
      host: {
        cpu: 20,
        memMB: null,
        memUsedMB: 45000,
        memTotalMB: 49152,
        memPct: null,
      },
    }));

    const hostEl = doc.getElementById('host');
    expect(hostEl.hidden).toBe(false);
    expect(hostEl.classList.contains('is-hot')).toBe(true);
    expect(hostEl.querySelector('.perf-mem')?.classList.contains('is-hot')).toBe(true);
    expect(hostEl.querySelector('.perf-mem')?.textContent).toBe('43.9G');

    // Omitted memPct and memMB should also fall back cleanly
    expect(P.formatMetricParts('host', { cpu: 20, memUsedMB: 45000, memTotalMB: 49152 })).toMatchObject({
      visible: true,
      memTone: 'hot',
      overallTone: 'hot',
      memText: '43.9G',
    });
  });

  it('keeps host telemetry visible in hot-only mode when cool while hiding cool windows, panes, and groups (Ruling 8)', () => {
    const { w, doc } = bootPerfDom({
      html: [
        '<button id="host" data-perf-host></button>',
        '<span id="win" data-perf-win="@1"></span>',
        '<span id="pane" data-perf-pane="%1"></span>',
        '<span id="grp" data-perf-group="%1,%2"></span>',
      ].join(''),
    });
    const P = w.PerfTelemetry;

    const coolHost = { cpu: 12, memUsedMB: 4096, memTotalMB: 16384, memPct: 25 };
    expect(P.formatMetricParts('host', coolHost, { mode: 'hot-only' })).toMatchObject({
      visible: true,
      overallTone: 'cool',
      cpuText: '12%',
      memText: '4.0G',
    });
    expect(P.formatMetricParts('pane', { cpu: 8, memMB: 128 }, { mode: 'hot-only' })).toMatchObject({
      visible: false,
      overallTone: 'cool',
    });
    expect(P.formatMetricParts('host', coolHost, { mode: 'off' })).toMatchObject({
      visible: false,
    });

    P.setMode('hot-only');
    P.setSnapshot('local', makeSampleFrame({
      host: coolHost,
      windows: {
        '@1': { cpu: 10, memMB: 256, procs: 2 },
      },
      panes: {
        '%1': { cpu: 8, memMB: 128, procs: 1, orphanCount: 0, top: [] },
        '%2': { cpu: 2, memMB: 128, procs: 1, orphanCount: 0, top: [] },
      },
    }));

    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').textContent).toContain('12%');
    expect(doc.getElementById('host').textContent).toContain('4.0G');
    expect(doc.getElementById('win').hidden).toBe(true);
    expect(doc.getElementById('pane').hidden).toBe(true);
    expect(doc.getElementById('grp').hidden).toBe(true);

    // Off mode switches the host chip to icon-only is-off and keeps windows/panes/groups hidden
    P.setMode('off');
    expect(doc.getElementById('host').hidden).toBe(false);
    expect(doc.getElementById('host').classList.contains('is-off')).toBe(true);
    expect(doc.getElementById('host').textContent).toBe('');
    expect(doc.getElementById('win').hidden).toBe(true);
    expect(doc.getElementById('pane').hidden).toBe(true);
    expect(doc.getElementById('grp').hidden).toBe(true);
  });
});

describe('page.json and StatusSocket WS wiring in app.js', () => {
  it('registers perf-telemetry.js in metrics/client/page.json at unique order 242', () => {
    const page = JSON.parse(readFileSync(PAGE_JSON_PATH, 'utf8'));
    const entry = (page.body || []).find((b) => b.script === '/js/perf-telemetry.js?v=1');
    expect(entry).toEqual({ order: 242, script: '/js/perf-telemetry.js?v=1' });
  });

  it('wires StatusSocket.send, perf-telemetry onmessage, and onStatusConnect in app.js', () => {
    const app = readFileSync(APP_PATH, 'utf8');
    const source = app.slice(app.indexOf('class StatusSocket {'), app.indexOf('var statusSocket ='));
    const sockets = [];
    class Socket {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        sockets.push(this);
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
    }
    Socket.OPEN = 1;

    const perfMock = {
      onStatusConnect: vi.fn(),
      setSnapshot: vi.fn(),
    };
    const StatusSocket = new Function(
      'WebSocket',
      'Api',
      'Auth',
      'location',
      'document',
      'PanelSlots',
      'PerfTelemetry',
      source + '; return StatusSocket;',
    )(
      Socket,
      { activeServerId: () => 'box-1', activeUrl: (p) => '/n/box-1' + p },
      { wsTokenParam: () => '' },
      { protocol: 'https:', host: 'panel.test' },
      { visibilityState: 'visible' },
      { openers: { get: () => null } },
      perfMock,
    );

    const sock = new StatusSocket();
    sock.connect();
    sockets[0].onopen();
    expect(perfMock.onStatusConnect).toHaveBeenCalledWith('box-1');

    sock.send({ type: 'perf-sub', active: false, hidden: true });
    expect(sockets[0].sent).toEqual([{ type: 'perf-sub', active: false, hidden: true }]);

    sockets[0].readyState = 3; // CLOSED
    sock.send({ type: 'perf-sub', active: true, hidden: false });
    expect(sockets[0].sent).toHaveLength(1);

    const frame = makeSampleFrame();
    sockets[0].onmessage({ data: JSON.stringify({ type: 'perf-telemetry', data: frame }) });
    expect(perfMock.setSnapshot).toHaveBeenCalledWith('box-1', frame);

    expect(app).toContain('window.StatusSocket = statusSocket');
  });

  it('integrates perf-telemetry.js and full app.js in JSDOM without global/class collisions', () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><button id="host" data-perf-host hidden></button></body></html>',
      { url: 'https://panel.test/', runScripts: 'outside-only' },
    );
    doms.push(dom);
    const w = dom.window;
    const sockets = [];
    w.Auth = { headers: () => ({}), wsTokenParam: () => '' };
    w.Api = { activeUrl: (p) => p, activeServerId: () => 'local', handleUnauthorized: async () => false };
    w.fetch = vi.fn(async () => ({ status: 200, ok: true, json: async () => ({}) }));
    w.requestAnimationFrame = (cb) => {
      cb();
      return 1;
    };
    w.WebSocket = class MockWs {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        sockets.push(this);
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
      close() {}
    };
    w.WebSocket.OPEN = 1;

    w.eval(readFileSync(TELEMETRY_PATH, 'utf8'));
    w.eval(readFileSync(APP_PATH, 'utf8'));

    expect(typeof w.StatusSocket.send).toBe('function');
    w.statusSocket.connect();
    expect(sockets).toHaveLength(1);
    sockets[0].onopen();
    expect(sockets[0].sent).toEqual([{ type: 'perf-sub', active: true, hidden: false }]);

    sockets[0].onmessage({ data: JSON.stringify({ type: 'perf-telemetry', data: makeSampleFrame() }) });
    const hostEl = w.document.getElementById('host');
    expect(hostEl.hidden).toBe(false);
    expect(hostEl.querySelector('.perf-cpu')?.textContent).toBe('43%');

    w.PerfTelemetry.setMode('off');
    expect(sockets[0].sent[1]).toEqual({ type: 'perf-sub', active: false, hidden: false });
    expect(hostEl.hidden).toBe(false);
    expect(hostEl.classList.contains('is-off')).toBe(true);
  });
});
