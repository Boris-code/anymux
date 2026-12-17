import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const TELEMETRY_PATH = 'plugins/metrics/client/js/perf-telemetry.js';
const ROUTER_PATH = 'plugins/ui/client/js/router.js';
const STORE_PATH = 'plugins/ui/client/js/store.js';
const SHELL_PATH = 'plugins/ui/client/js/app-shell.js';

const TELEMETRY_SRC = readFileSync(TELEMETRY_PATH, 'utf8');
const ROUTER_SRC = readFileSync(ROUTER_PATH, 'utf8');
const STORE_SRC = readFileSync(STORE_PATH, 'utf8');
const SHELL_SRC = readFileSync(SHELL_PATH, 'utf8');

const doms = [];

afterEach(() => {
  while (doms.length) doms.pop().window.close();
  vi.restoreAllMocks();
});

const SHELL_CHROME_HTML = `
  <div class="ms-app">
    <header class="workspace-chrome" aria-label="工作台">
      <div class="brand">
        <button class="sidebar-toggle" data-action="sidebar-toggle"></button>
      </div>
      <div class="ms-topbar" id="ms-topbar">
        <div class="crumbs"><div class="window-context" id="ms-window-context"><div class="crumb" id="ms-crumb"></div><h1 id="ms-page-title"></h1><button type="button" id="ms-window-context-copy" hidden></button></div></div>
        <div class="top-actions" id="ms-top-actions"></div>
        <button type="button" class="needs-you-pill" id="ms-needs-you-pill" hidden></button>
        <button type="button" class="icon-btn workspace-notification" data-action="notifications"></button>
      </div>
    </header>
    <aside class="ms-sidebar" id="ms-sidebar">
      <div class="sidebar-resizer"></div>
      <div class="server-context" id="ms-server-context"></div>
      <div class="sidebar-footer">
        <div class="rail-radar" id="ms-rail-radar"></div>
      </div>
    </aside>
    <main class="ms-main">
      <header class="mobile-header">
        <button class="mobile-workspace-trigger" data-action="mobile-workspace" aria-expanded="false">
          <span id="ms-mobile-title"></span><small id="ms-mobile-subtitle"></small>
        </button>
        <button type="button" class="mobile-header-action" data-action="mobile-search" aria-label="搜索"></button>
        <button type="button" class="mobile-header-action notification-bell" data-action="notifications"></button>
        <div class="mobile-tools" id="ms-mobile-tools"></div>
      </header>
      <div class="ms-content" id="ms-view"></div>
    </main>
  </div>
  <div id="ms-server-popover" hidden></div>
  <div class="rail-radar-popover" id="ms-rail-radar-popover" hidden></div>
  <div id="ms-toast"></div>
`;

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
        top: [
          { pid: 4102, comm: 'node', cmd: 'node server.js', cpu: 18.2, memMB: 620, tier: 'ppid' },
          { pid: 4199, comm: 'worker', cmd: 'worker --daemon', cpu: 6.1, memMB: 910, tier: 'env' },
        ],
      },
      '%13': {
        cpu: 2.3,
        memMB: 536,
        procs: 2,
        orphanCount: 0,
        top: [
          { pid: 4301, comm: 'zsh', cmd: 'zsh', cpu: 0.4, memMB: 12, tier: 'ppid' },
        ],
      },
    },
    ...overrides,
  };
}

function bootShellDom({
  extraBody = '',
  activeServer = 'local',
  withAppShell = false,
  apiGet = null,
  readyState = 'complete',
} = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body>' + SHELL_CHROME_HTML + extraBody + '</body></html>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  doms.push(dom);
  const w = dom.window;
  if (readyState !== 'loading') {
    Object.defineProperty(w.document, 'readyState', { value: readyState, configurable: true });
  }

  let currentServer = activeServer;
  const sent = [];

  w.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  w.StatusSocket = {
    send: vi.fn((payload) => sent.push(payload)),
  };
  w.Router = {
    go: vi.fn(),
  };
  w.Api = {
    activeServerId: () => currentServer,
    nodeUrl: (sid, path) => (!sid || sid === 'local' ? path : '/n/' + encodeURIComponent(sid) + path),
    get: apiGet || vi.fn(async () => ({ pane: { paneId: '%12' }, procs: [] })),
  };

  if (withAppShell) {
    loadSlots(w, { sections: true });
    w.eval(ROUTER_SRC);
    w.eval(STORE_SRC);
    w.eval(TELEMETRY_SRC);
    w.eval(SHELL_SRC);
  } else {
    w.eval(TELEMETRY_SRC);
  }

  return {
    dom,
    w,
    doc: w.document,
    sent,
    setActiveServer(next) {
      currentServer = next;
    },
  };
}

describe('PerfTelemetry topbar host chip & Review Focus #3', () => {
  it('mounts host chips before #ms-needs-you-pill and mobile search, displays host metrics, and hides when unavailable', () => {
    const { w, doc, setActiveServer } = bootShellDom({ withAppShell: true });
    const P = w.PerfTelemetry;

    const topbarChip = doc.querySelector('#ms-topbar > .topbar-perf-chip');
    const mobileChip = doc.querySelector('.mobile-header > .topbar-perf-chip.is-mobile');
    expect(topbarChip).not.toBeNull();
    expect(mobileChip).not.toBeNull();
    expect(doc.querySelector('#ms-top-actions .topbar-perf-chip')).toBeNull();
    expect(topbarChip.nextElementSibling?.id).toBe('ms-needs-you-pill');
    expect(mobileChip.nextElementSibling?.dataset?.action).toBe('mobile-search');
    expect(topbarChip.getAttribute('aria-haspopup')).toBe('dialog');
    expect(topbarChip.getAttribute('aria-expanded')).toBe('false');
    expect(topbarChip.hidden).toBe(true);
    expect(mobileChip.hidden).toBe(true);
    expect(topbarChip.querySelector('.perf-ico svg')).not.toBeNull();

    // Idempotent mountHostChips call
    P.mountHostChips(doc);
    expect(doc.querySelectorAll('#ms-topbar .topbar-perf-chip')).toHaveLength(1);
    expect(doc.querySelectorAll('.mobile-header .topbar-perf-chip')).toHaveLength(1);

    P.setSnapshot('local', makeSampleFrame());
    expect(topbarChip.hidden).toBe(false);
    expect(mobileChip.hidden).toBe(false);
    expect(topbarChip.querySelector('.perf-val .perf-cpu')?.textContent).toBe('43%');
    expect(topbarChip.querySelector('.perf-val .perf-mem')?.textContent).toBe('41.4G');
    expect(topbarChip.textContent).toContain('43%');
    expect(topbarChip.textContent).toContain('41.4G');

    // Review Focus #3: switching to server with available: false hides chip cleanly
    setActiveServer('remote-win');
    P.setSnapshot('remote-win', { available: false, ts: 1734350001000, host: null, windows: {}, panes: {} });
    P.notifyServerChange('remote-win');
    expect(topbarChip.hidden).toBe(true);
    expect(mobileChip.hidden).toBe(true);

    // Basic SSH server hides chip even if snapshot map had data
    w.Store.setServers([
      { id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } },
      { id: 'ssh-basic', name: '跳板机', kind: 'remote', address: { host: '10.0.0.5' } },
    ]);
    w.Store.setHealth('ssh-basic', { state: 'online', node: { installed: false }, capabilities: { ssh: { available: true } } });
    setActiveServer('ssh-basic');
    P.setSnapshot('ssh-basic', makeSampleFrame());
    P.notifyServerChange('ssh-basic');
    expect(topbarChip.hidden).toBe(true);
    expect(mobileChip.hidden).toBe(true);
  });

  it('auto-mounts host chips on DOMContentLoaded when loaded while document.readyState === loading', () => {
    const { w, doc } = bootShellDom({ readyState: 'loading' });
    expect(doc.querySelector('#ms-topbar > .topbar-perf-chip')).toBeNull();
    doc.dispatchEvent(new w.Event('DOMContentLoaded'));
    expect(doc.querySelector('#ms-topbar > .topbar-perf-chip')).not.toBeNull();
    expect(doc.querySelector('.mobile-header > .topbar-perf-chip.is-mobile')).not.toBeNull();
  });
});

describe('PerfTelemetry unified Host & Pane popovers', () => {
  it('opens Host popover on topbar chip click, supports mode switching, window navigation, live refresh, and Esc/outside dismissal', () => {
    const { w, doc } = bootShellDom({ withAppShell: true });
    w.Store.setServers([{ id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } }]);
    const routerGo = vi.spyOn(w.Router, 'go');
    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());

    const chip = doc.querySelector('#ms-topbar .topbar-perf-chip');
    chip.click();

    const pop = doc.querySelector('.blk-menu.perf-popover');
    expect(pop).not.toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(pop.textContent).toContain('43%');
    expect(pop.textContent).toContain('5.42');
    expect(pop.textContent).toContain('41.4G');
    expect(pop.textContent).toContain('48.0G');
    expect(pop.textContent).toContain('tmux');
    expect(pop.textContent).toContain('外部');

    const modeBtns = [...pop.querySelectorAll('.perf-pop-modes [data-perf-mode]')];
    expect(modeBtns.map((b) => b.dataset.perfMode)).toEqual(['standard', 'single', 'hot-only']);
    expect(modeBtns.map((b) => b.textContent.trim())).toEqual(['常规双值', '极简单值', '仅异常']);
    expect(modeBtns[0].classList.contains('is-active')).toBe(true);
    // "关闭显示" is separated in the footer rather than inside the 3-mode density segmented row
    expect(pop.querySelector('.perf-pop-modes [data-perf-mode="off"]')).toBeNull();
    expect(pop.querySelector('.perf-pop-foot .perf-pop-off-btn[data-perf-mode="off"]')?.textContent.trim()).toBe('关闭显示');

    // Clicking mode button updates mode & active button
    modeBtns[1].click();
    expect(P.getMode()).toBe('single');
    expect(modeBtns[1].classList.contains('is-active')).toBe(true);
    expect(modeBtns[0].classList.contains('is-active')).toBe(false);

    // Windows ranked by pressure: @4 (dev) before @5 (idle)
    const winRows = [...pop.querySelectorAll('.perf-pop-win-row')];
    expect(winRows).toHaveLength(2);
    expect(winRows[0].textContent).toContain('dev');
    expect(winRows[0].textContent).toContain('main');
    expect(winRows[0].textContent).toContain('80%');
    expect(winRows[0].textContent).toContain('5.6G');
    expect(winRows[1].textContent).toContain('idle');

    // Live refresh while open preserves scrollTop
    const list = pop.querySelector('.perf-pop-list');
    list.scrollTop = 42;
    const nextFrame = makeSampleFrame();
    nextFrame.host.cpu = 61.0;
    P.setSnapshot('local', nextFrame);
    expect(doc.querySelector('.blk-menu.perf-popover')).toBe(pop);
    expect(pop.querySelector('.perf-pop-list').scrollTop).toBe(42);
    expect(pop.textContent).toContain('61%');

    // Clicking a window row calls Router.go and closes popover
    pop.querySelector('.perf-pop-win-row').click();
    expect(routerGo).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$1', windowId: '@4' },
    });
    expect(doc.querySelector('.perf-popover')).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');

    // Re-open and click "打开完整性能面板 →"
    P.setMode('standard');
    chip.click();
    const linkBtn = doc.querySelector('.perf-popover [data-perf-panel-link="1"]');
    expect(linkBtn?.textContent).toContain('打开完整性能面板 →');
    linkBtn.click();
    expect(routerGo).toHaveBeenLastCalledWith({
      name: 'server',
      params: { serverId: 'local', section: 'performance' },
    });
    expect(doc.querySelector('.perf-popover')).toBeNull();

    // Clicking off button in footer closes popover and keeps topbar chip as muted icon-only re-enable trigger
    chip.click();
    doc.querySelector('.perf-popover .perf-pop-foot [data-perf-mode="off"]').click();
    expect(P.getMode()).toBe('off');
    expect(doc.querySelector('.perf-popover')).toBeNull();
    expect(chip.hidden).toBe(false);
    expect(chip.classList.contains('is-off')).toBe(true);

    // Clicking the muted icon-only chip re-opens paused popover; picking a mode restores live KPIs immediately
    chip.click();
    const pausedPop = doc.querySelector('.perf-popover');
    expect(pausedPop).not.toBeNull();
    expect(pausedPop.textContent).toContain('已关闭终端实时性能显示');
    expect(pausedPop.querySelector('[data-perf-mode="off"]')).toBeNull();
    pausedPop.querySelector('[data-perf-mode="standard"]').click();
    expect(P.getMode()).toBe('standard');
    expect(chip.classList.contains('is-off')).toBe(false);
    expect(doc.querySelector('.perf-popover .perf-pop-kpis')).not.toBeNull();
    P.closePopover();

    // Re-open -> Escape dismisses
    chip.click();
    expect(doc.querySelector('.perf-popover')).not.toBeNull();
    doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.querySelector('.perf-popover')).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');

    // Re-open -> outside mousedown dismisses; clicking same anchor toggles closed
    chip.click();
    expect(doc.querySelector('.perf-popover')).not.toBeNull();
    doc.body.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }));
    expect(doc.querySelector('.perf-popover')).toBeNull();

    // Clamps inside viewport near bottom-right corner with 8px margin
    Object.defineProperty(w, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, configurable: true });
    chip.getBoundingClientRect = () => ({ left: 1200, right: 1270, top: 760, bottom: 786, width: 70, height: 26 });
    chip.click();
    const clampedPop = doc.querySelector('.perf-popover');
    expect(clampedPop).not.toBeNull();
    expect(parseInt(clampedPop.style.left, 10)).toBeGreaterThanOrEqual(8);
    expect(parseInt(clampedPop.style.left, 10)).toBeLessThanOrEqual(1280 - 340 - 8);
    expect(parseInt(clampedPop.style.top, 10)).toBeGreaterThanOrEqual(8);
    expect(parseInt(clampedPop.style.top, 10)).toBeLessThanOrEqual(800 - 320 - 8);

    chip.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }));
    chip.click();
    expect(doc.querySelector('.perf-popover')).toBeNull();
  });

  it('opens Pane popover with stopPropagation(), cached procs + tier badges, lazy drilldown merge, stale-token guard, and zero kill buttons', async () => {
    let resolvePane12;
    let resolvePane13;
    const apiGet = vi.fn((url) => {
      if (url.includes('%2512')) {
        return new Promise((resolve) => { resolvePane12 = resolve; });
      }
      if (url.includes('%2513')) {
        return new Promise((resolve) => { resolvePane13 = resolve; });
      }
      return Promise.resolve({ pane: {}, procs: [] });
    });

    const { w, doc } = bootShellDom({
      apiGet,
      extraBody: `
        <div id="card-wrap" class="seam-pane" data-perf-server="local">
          <button id="pane-chip-12" type="button" data-perf-pane="%12" data-perf-variant="rail" data-perf-clickable="1"></button>
          <button id="pane-chip-13" type="button" data-perf-pane="%13" data-perf-variant="rail" data-perf-clickable="1"></button>
        </div>
      `,
    });

    const parentClick = vi.fn();
    doc.getElementById('card-wrap').addEventListener('click', parentClick);

    const P = w.PerfTelemetry;
    P.setSnapshot('local', makeSampleFrame());

    const chip12 = doc.getElementById('pane-chip-12');
    chip12.click();

    expect(parentClick).not.toHaveBeenCalled();

    const pop = doc.querySelector('.blk-menu.perf-popover');
    expect(pop).not.toBeNull();
    expect(pop.textContent).toContain('27%');
    expect(pop.textContent).toContain('1.8G');
    expect(pop.textContent).toContain('4102');
    expect(pop.textContent).toContain('node');
    expect(pop.textContent).toContain('PPID树');
    expect(pop.textContent).toContain('ENV');
    expect(pop.textContent).toContain('打开完整性能面板 →');
    expect(pop.querySelector('[data-action*="kill"], [data-action*="term"], .perf-kill-btn')).toBeNull();
    expect(pop.textContent).not.toMatch(/终止|杀死|Kill/i);
    expect(apiGet).toHaveBeenCalledWith('/api/perf/drilldown?paneId=%2512');

    // Duplicate open while in-flight deduplicates HTTP request
    P.openPanePopover(chip12, 'local', '%12'); // closes toggle
    expect(doc.querySelector('.perf-popover')).toBeNull();
    P.openPanePopover(chip12, 'local', '%12'); // re-opens while %12 is still in flight
    expect(apiGet).toHaveBeenCalledTimes(1);
    const pop2 = doc.querySelector('.blk-menu.perf-popover');

    // Resolve %12 drilldown with full 4-tier processes
    resolvePane12({
      pane: { paneId: '%12', windowName: 'dev', command: 'zsh', cpuPercent: 27.4, memMB: 1843 },
      procs: [
        { pid: 4102, comm: 'node', cmd: 'node server.js', cpuPercent: 18.2, memMB: 620, tier: 'ppid' },
        { pid: 4150, comm: 'tail', cmd: 'tail -f app.log', cpuPercent: 1.5, memMB: 32, tier: 'tty' },
        { pid: 4180, comm: 'esbuild', cmd: 'esbuild --watch', cpuPercent: 4.2, memMB: 180, tier: 'pgid' },
        { pid: 4199, comm: 'worker', cmd: 'worker --daemon', cpuPercent: 6.1, memMB: 910, tier: 'env' },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(pop2.textContent).toContain('tail');
    expect(pop2.textContent).toContain('TTY');
    expect(pop2.textContent).toContain('esbuild');
    expect(pop2.textContent).toContain('PGID');
    expect(pop2.textContent).not.toMatch(/终止|杀死|Kill/i);

    // Stale response guard: open %12 again (new in-flight), switch to %13, resolve %12 after %13
    apiGet.mockClear();
    let resolveStale12;
    apiGet.mockImplementation((url) => {
      if (url.includes('%2512')) return new Promise((resolve) => { resolveStale12 = resolve; });
      if (url.includes('%2513')) return new Promise((resolve) => { resolvePane13 = resolve; });
      return Promise.resolve({ pane: {}, procs: [] });
    });

    P.closePopover();
    chip12.click();
    doc.getElementById('pane-chip-13').click();
    const pop13 = doc.querySelector('.blk-menu.perf-popover');
    expect(pop13.dataset.paneId).toBe('%13');

    resolvePane13({
      pane: { paneId: '%13', windowName: 'idle', command: 'zsh', cpuPercent: 2.3, memMB: 536 },
      procs: [
        { pid: 4301, comm: 'zsh', cmd: 'zsh', cpuPercent: 2.3, memMB: 536, tier: 'ppid' },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));

    resolveStale12({
      pane: { paneId: '%12', windowName: 'dev' },
      procs: [
        { pid: 9999, comm: 'stale-ghost-proc', cmd: 'stale-ghost-proc', cpuPercent: 99, memMB: 9999, tier: 'env' },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(pop13.textContent).toContain('zsh');
    expect(pop13.textContent).not.toContain('stale-ghost-proc');

    // Remote server pane popover uses Api.nodeUrl for /n/:serverId/api/perf/drilldown
    apiGet.mockClear();
    const remoteCard = doc.createElement('div');
    remoteCard.dataset.perfServer = 'remote-1';
    const remoteChip = doc.createElement('button');
    remoteChip.type = 'button';
    remoteChip.dataset.perfPane = '%12';
    remoteChip.dataset.perfClickable = '1';
    remoteCard.appendChild(remoteChip);
    doc.body.appendChild(remoteCard);
    P.setSnapshot('remote-1', makeSampleFrame());
    remoteChip.click();
    expect(apiGet).toHaveBeenCalledWith('/n/remote-1/api/perf/drilldown?paneId=%2512');
  });

  it('re-clamps .perf-popover inside viewport after lazy drilldown expansion, drilldown error note, and live snapshot refresh', async () => {
    let resolveDrill;
    let rejectDrill;
    let callIdx = 0;
    const apiGet = vi.fn(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((resolve) => { resolveDrill = resolve; });
      }
      return new Promise((_resolve, reject) => { rejectDrill = reject; });
    });

    const { w, doc } = bootShellDom({
      apiGet,
      extraBody: `
        <button id="bottom-pane-chip" type="button" data-perf-pane="%13" data-perf-server="local" data-perf-clickable="1"></button>
        <button id="bottom-host-chip" type="button" data-perf-host="1" data-perf-server="local"></button>
      `,
    });

    Object.defineProperty(w, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, configurable: true });

    const paneChip = doc.getElementById('bottom-pane-chip');
    paneChip.getBoundingClientRect = () => ({ left: 40, right: 120, top: 600, bottom: 620, width: 80, height: 20 });

    const hostChip = doc.getElementById('bottom-host-chip');
    hostChip.getBoundingClientRect = () => ({ left: 900, right: 980, top: 600, bottom: 620, width: 80, height: 20 });

    const P = w.PerfTelemetry;
    // Initial frame: %13 has 1 small cached proc; initial popover height fits below anchor (626 + 140 = 766 <= 792)
    P.setSnapshot('local', makeSampleFrame());

    const origProtoRect = w.HTMLElement.prototype.getBoundingClientRect;
    let currentPopHeight = 140;
    vi.spyOn(w.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.classList && this.classList.contains('perf-popover')) {
        return { left: 0, top: 0, right: 340, bottom: currentPopHeight, width: 340, height: currentPopHeight };
      }
      return origProtoRect.call(this);
    });

    // 1. Lazy drilldown success expands popover height to 380px -> must re-clamp inside [8, vh - 8]
    paneChip.click();
    const panePop = doc.querySelector('.blk-menu.perf-popover');
    expect(panePop).not.toBeNull();
    expect(parseFloat(panePop.style.top)).toBe(626);

    currentPopHeight = 380;
    resolveDrill({
      pane: { paneId: '%13', windowName: 'idle', command: 'zsh', cpuPercent: 12.0, memMB: 536 },
      procs: [
        { pid: 4301, comm: 'zsh', cmd: 'zsh', cpuPercent: 0.4, memMB: 12, tier: 'ppid' },
        { pid: 4302, comm: 'node', cmd: 'node a.js', cpuPercent: 3.1, memMB: 140, tier: 'ppid' },
        { pid: 4303, comm: 'esbuild', cmd: 'esbuild', cpuPercent: 4.5, memMB: 180, tier: 'pgid' },
        { pid: 4304, comm: 'worker', cmd: 'worker', cpuPercent: 4.0, memMB: 204, tier: 'env' },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));

    const reClampedTop = parseFloat(panePop.style.top);
    expect(reClampedTop).toBeGreaterThanOrEqual(8);
    expect(reClampedTop + 380).toBeLessThanOrEqual(w.innerHeight - 8);

    // 2. Drilldown error render when popover height changes also re-clamps inside viewport
    P.closePopover();
    currentPopHeight = 140;
    P.setSnapshot('local', makeSampleFrame({
      panes: {
        '%13': { cpu: 2.3, memMB: 536, procs: 0, orphanCount: 0, top: [] },
      },
    }));
    paneChip.click();
    const errPop = doc.querySelector('.blk-menu.perf-popover');
    expect(parseFloat(errPop.style.top)).toBe(626);

    currentPopHeight = 300;
    rejectDrill(new Error('network error'));
    await new Promise((r) => setTimeout(r, 0));

    const errTop = parseFloat(errPop.style.top);
    expect(errTop).toBeGreaterThanOrEqual(8);
    expect(errTop + 300).toBeLessThanOrEqual(w.innerHeight - 8);

    // 3. Live snapshot refresh expanding host popover re-clamps inside viewport
    P.closePopover();
    currentPopHeight = 150;
    P.setSnapshot('local', makeSampleFrame({ windows: {} }));
    hostChip.click();
    const hostPop = doc.querySelector('.blk-menu.perf-popover');
    expect(parseFloat(hostPop.style.top)).toBe(626);

    currentPopHeight = 410;
    P.setSnapshot('local', makeSampleFrame());
    const hostTop = parseFloat(hostPop.style.top);
    expect(hostTop).toBeGreaterThanOrEqual(8);
    expect(hostTop + 410).toBeLessThanOrEqual(w.innerHeight - 8);
  });
});

describe('AppShell sidebar, agent rows, collapsed radar, and overlay integration', () => {
  it('mounts sidebar .sb-win-pill.is-perf, .agent-row-perf, .radar-perf-bar, and .rail-radar-perf without disturbing existing elements', () => {
    const { w, doc } = bootShellDom({ withAppShell: true });
    w.Store.setServers([{ id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } }]);
    w.Store.setHealth('local', {
      state: 'online',
      latencyMs: 2,
      capabilities: { ssh: { available: true }, tmux: { available: true } },
    });
    w.Store.setWorkspace('local', {
      serverId: 'local',
      provider: 'tmux',
      transport: 'local',
      persistence: 'tmux',
      revision: 1,
      actions: { createSession: true, createWindow: true },
      sessions: [
        {
          id: '$1',
          name: 'main',
          active: true,
          windows: [
            {
              id: '@4',
              index: 1,
              name: 'dev',
              active: true,
              panes: [
                { id: '%12', index: 0, command: 'codex', active: true },
                { id: '%13', index: 1, command: 'zsh', active: false },
              ],
            },
            {
              id: '@5',
              index: 2,
              name: 'idle',
              active: false,
              panes: [{ id: '%14', index: 0, command: 'fish', active: true }],
            },
          ],
        },
      ],
    });
    w.AgentStatus = {
      getWindow: (_sid, win) => (win.id === '@4' ? { status: 'working', updatedAt: Date.now() } : null),
      getWindowAgentPanes: (_sid, win) => (win.id === '@4'
        ? [
            { pane: { id: '%12', index: 0, command: 'codex' }, info: { status: 'working', appKind: 'codex', label: 'codex', shortModel: 'o3', updatedAt: Date.now() } },
            { pane: { id: '%13', index: 1, command: 'zsh' }, info: { status: 'idle', appKind: 'shell', label: 'zsh' } },
          ]
        : []),
      getPane: (_sid, pid) => (pid === '%12' ? { status: 'working', appKind: 'codex' } : null),
    };
    w.AgentIcons = {
      statusIcon: (st) => '<span class="agent-state-ico is-' + st + '"></span>',
      appIcon: (k) => '<span class="agent-app-ico is-' + k + '"></span>',
      resolveKind: (cmd, agentType) => agentType || (cmd === 'codex' ? 'codex' : ''),
      labelOf: (k) => k || 'shell',
      formatRelativeTime: () => '1m',
      stripTitle: (t) => t,
      isAgentKind: (k) => k === 'codex',
      isShellCommand: (c) => c === 'fish' || c === 'zsh',
    };

    w.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@4', paneId: '%12' } });
    w.AppShell.setSidebarCollapsed(false);
    w.AppShell.render();

    // Sidebar window rows before snapshot: .sb-win-pill.is-perf is hidden & empty
    const win4Row = doc.querySelector('.tree-window-row[data-window="@4"]');
    const win5Row = doc.querySelector('.tree-window-row[data-window="@5"]');
    const perfPill4 = win4Row.querySelector('.sb-win-right .sb-win-pill.is-perf');
    const perfPill5 = win5Row.querySelector('.sb-win-right .sb-win-pill.is-perf');

    expect(perfPill4).not.toBeNull();
    expect(perfPill4.dataset.perfHasPills).toBe('1');
    expect(perfPill4.hidden).toBe(true);
    expect(perfPill4.textContent).toBe('');

    expect(perfPill5).not.toBeNull();
    expect(perfPill5.dataset.perfHasPills).toBe('0');
    expect(win5Row.querySelector('.sb-win-right').classList.contains('is-perf-only')).toBe(true);
    expect(perfPill5.hidden).toBe(true);
    expect(perfPill5.textContent).toBe('');

    // Collapsed radar before snapshot: .radar-perf-bar exists alongside untouched .radar-status-dot
    const radarDot4 = doc.querySelector('#ms-rail-radar .radar-dot-btn[data-window="@4"]');
    const radarBar4 = radarDot4.querySelector('.radar-perf-bar');
    expect(radarDot4.querySelector('.radar-status-dot')).not.toBeNull();
    expect(radarBar4).not.toBeNull();
    expect(radarBar4.dataset.perfRadarWin).toBe('@4');
    expect(radarBar4.dataset.perfServer).toBe('local');
    expect(radarBar4.hidden).toBe(true);

    // _renderAgentRows includes .agent-row-perf with inline variant (dual in standard mode!)
    const agentHolder = doc.createElement('div');
    agentHolder.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, w.AppShell.workspace('local').sessions[0].windows[0], { windowId: '@4', paneId: '%12' });
    doc.body.appendChild(agentHolder);
    const agentPerf12 = agentHolder.querySelector('.tree-agent-btn .agent-row-perf[data-perf-pane="%12"]');
    expect(agentPerf12).not.toBeNull();
    expect(agentPerf12.dataset.perfVariant).toBe('inline');
    expect(agentPerf12.hidden).toBe(true);

    // Seed telemetry snapshot -> verify patches across all mounted surfaces
    w.PerfTelemetry.setSnapshot('local', makeSampleFrame());

    // @4 collapses to single value '5.6G' due to data-perf-has-pills="1"
    expect(perfPill4.hidden).toBe(false);
    expect(perfPill4.querySelector('.perf-sep')).toBeNull();
    expect(perfPill4.querySelector('.perf-mem')?.textContent).toBe('5.6G');
    expect(perfPill4.classList.contains('is-hot')).toBe(true);

    // @5 shows memory '320M'
    expect(perfPill5.hidden).toBe(false);
    expect(perfPill5.querySelector('.perf-mem')?.textContent).toBe('320M');

    // .agent-row-perf stays dual in standard mode ('27% · 1.8G')
    expect(agentPerf12.hidden).toBe(false);
    expect(agentPerf12.querySelector('.perf-cpu')?.textContent).toBe('27%');
    expect(agentPerf12.querySelector('.perf-sep')?.textContent).toBe('·');
    expect(agentPerf12.querySelector('.perf-mem')?.textContent).toBe('1.8G');

    // Radar perf bar lights up hot without touching textContent
    expect(radarBar4.hidden).toBe(false);
    expect(radarBar4.classList.contains('is-hot')).toBe(true);
    expect(radarBar4.textContent).toBe('');

    // showRailRadarPopover mounts .rail-radar-perf with data-perf-single="1" -> single compact value '1.8G'
    w.AppShell.showRailRadarPopover(radarDot4, 'local', '$1', '@4');
    const radarPop = doc.getElementById('ms-rail-radar-popover');
    const radarPerf12 = radarPop.querySelector('.rail-radar-row .rail-radar-perf[data-perf-pane="%12"]');
    expect(radarPerf12).not.toBeNull();
    expect(radarPerf12.dataset.perfSingle).toBe('1');
    expect(radarPerf12.hidden).toBe(false);
    expect(radarPerf12.querySelector('.perf-sep')).toBeNull();
    expect(radarPerf12.querySelector('.perf-mem')?.textContent).toBe('1.8G');

    // Switching active server route via AppShell.render notifies PerfTelemetry and hides unavailable node stats
    w.Store.setServers([
      { id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } },
      { id: 'remote-win', name: 'WinNode', kind: 'remote', address: { host: '10.0.0.8' } },
    ]);
    w.Store.setHealth('remote-win', { state: 'online', capabilities: { ssh: { available: true } } });
    w.PerfTelemetry.setSnapshot('remote-win', { available: false, ts: 1734350002000, host: null, windows: {}, panes: {} });
    w.Store.setRoute({ name: 'terminal', params: { serverId: 'remote-win' } });
    w.AppShell.render();
    expect(doc.querySelector('#ms-topbar .topbar-perf-chip').hidden).toBe(true);
  });

  it('registers .perf-popover in OVERLAY_MUTATION_SELECTOR and drops native titlebar drag height to 0 while open', async () => {
    expect(SHELL_SRC).toMatch(/OVERLAY_MUTATION_SELECTOR\s*=\s*['"][^'"]*\.perf-popover/);

    const dom = new JSDOM('<header class="workspace-chrome"><div id="ms-topbar"></div></header>', {
      url: 'http://localhost/', runScripts: 'outside-only',
    });
    doms.push(dom);
    const win = dom.window;
    win.document.querySelector('header').getBoundingClientRect = () => ({ height: 44, top: 0 });
    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: (msg) => messages.push(msg) } } };
    win.requestAnimationFrame = (cb) => { cb(); return 1; };
    win.eval(SHELL_SRC);

    expect(messages.at(-1)).toMatchObject({ height: 44 });

    const pop = win.document.createElement('div');
    pop.className = 'blk-menu perf-popover';
    win.document.body.appendChild(pop);
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0 });

    pop.remove();
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 44 });
  });

  it('closes server picker on popover open, repositions on window resize, closes on hashchange, and unbinds cleanly', () => {
    const { w, doc } = bootShellDom();
    const P = w.PerfTelemetry;
    const hideServerPicker = vi.fn();
    w.AppShell = {
      server: () => ({ id: 'local', name: '本机' }),
      health: () => ({ state: 'online', node: { installed: true } }),
      hideServerPicker,
    };

    Object.defineProperty(w, 'innerWidth', { value: 1200, writable: true, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, writable: true, configurable: true });

    const chip = doc.querySelector('#ms-topbar .topbar-perf-chip');
    chip.getBoundingClientRect = () => ({ left: 900, top: 8, right: 1020, bottom: 34, width: 120, height: 26 });

    const origProtoRect = w.HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(w.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.classList && this.classList.contains('perf-popover')) {
        return { left: 0, top: 0, right: 340, bottom: 260, width: 340, height: 260 };
      }
      return origProtoRect.call(this);
    });

    P.setSnapshot('local', makeSampleFrame());
    chip.click();
    expect(hideServerPicker).toHaveBeenCalledTimes(1);

    const pop = doc.querySelector('.blk-menu.perf-popover');
    expect(pop).not.toBeNull();
    expect(parseFloat(pop.style.left)).toBe(680); // 1020 - 340

    // Shrink viewport -> resize event repositions popover inside new bounds
    w.innerWidth = 420;
    w.dispatchEvent(new w.Event('resize'));
    expect(parseFloat(pop.style.left) + 340).toBeLessThanOrEqual(420 - 8);
    expect(parseFloat(pop.style.left)).toBeGreaterThanOrEqual(8);

    // hashchange closes open popover cleanly
    w.dispatchEvent(new w.Event('hashchange'));
    expect(doc.querySelector('.blk-menu.perf-popover')).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');

    // Pane popover open also closes server picker and unbinds listeners after close
    const paneChip = doc.createElement('button');
    paneChip.dataset.perfPane = '%12';
    paneChip.dataset.perfClickable = '1';
    doc.body.appendChild(paneChip);
    paneChip.click();
    expect(hideServerPicker).toHaveBeenCalledTimes(2);
    expect(doc.querySelector('.blk-menu.perf-popover[data-perf-popover="pane"]')).not.toBeNull();
    P.closePopover();
    expect(() => {
      w.dispatchEvent(new w.Event('resize'));
      w.dispatchEvent(new w.Event('hashchange'));
    }).not.toThrow();
  });

  it('re-patches telemetry immediately when active server health transitions to Basic SSH without changing route', () => {
    const { w, doc } = bootShellDom({ withAppShell: true });
    w.Store.setServers([{ id: 'ssh-box', name: 'SSHBox', kind: 'remote', address: { host: '10.0.0.9' } }]);
    w.Store.setHealth('ssh-box', {
      state: 'online',
      node: { installed: true },
      capabilities: { ssh: { available: true }, tmux: { available: true } },
    });
    w.Store.setWorkspace('ssh-box', {
      serverId: 'ssh-box',
      provider: 'tmux',
      sessions: [{ id: '$1', name: 'main', active: true, windows: [{ id: '@1', index: 0, name: 'dev', active: true, panes: [{ id: '%1', index: 0, command: 'zsh', active: true }] }] }],
    });
    w.Store.setRoute({ name: 'terminal', params: { serverId: 'ssh-box', sessionId: '$1', windowId: '@1', paneId: '%1' } });
    w.AppShell.render();

    w.PerfTelemetry.setSnapshot('ssh-box', makeSampleFrame());
    const chip = doc.querySelector('#ms-topbar .topbar-perf-chip');
    expect(chip.hidden).toBe(false);

    // Same route, but health transitions to Basic SSH (node.installed === false)
    const scheduleSpy = vi.spyOn(w.PerfTelemetry, 'schedulePatch');
    w.Store.setHealth('ssh-box', {
      state: 'online',
      node: { installed: false },
      capabilities: { ssh: { available: true }, tmux: { available: true } },
    });
    w.AppShell.render();

    expect(scheduleSpy).toHaveBeenCalled();
    expect(chip.hidden).toBe(true);
  });
});
