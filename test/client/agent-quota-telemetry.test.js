import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SCRIPT_SRC = readFileSync('plugins/agent-hub/client/js/agent-quota-telemetry.js', 'utf8');
const CSS_SRC = readFileSync('plugins/agent-hub/client/css/agent-quota-telemetry.css', 'utf8');
const SHELL_SRC = readFileSync('plugins/ui/client/js/app-shell.js', 'utf8');
const SCRATCH_SRC = readFileSync('plugins/scratch-drawer/client/js/scratch-drawer.js', 'utf8');
const PERF_TELEMETRY_SRC = readFileSync('plugins/metrics/client/js/perf-telemetry.js', 'utf8');

const doms = [];
afterEach(() => {
  while (doms.length) doms.pop().window.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CHROME_HTML = `
  <div class="ms-app">
    <header class="workspace-chrome">
      <div class="ms-topbar" id="ms-topbar">
        <div class="crumbs"><div class="crumb"></div></div>
        <div class="top-actions" id="ms-top-actions"></div>
        <button type="button" class="topbar-perf-chip" data-perf-host="1"></button>
        <button type="button" class="needs-you-pill" id="ms-needs-you-pill" hidden></button>
        <button type="button" class="icon-btn workspace-notification" data-action="notifications"></button>
      </div>
    </header>
    <main class="ms-main">
      <header class="mobile-header">
        <button type="button" class="topbar-perf-chip is-mobile" data-perf-host="1"></button>
        <button type="button" class="mobile-header-action" data-action="mobile-search"></button>
        <div class="mobile-tools" id="ms-mobile-tools"></div>
      </header>
    </main>
  </div>
`;

function createDom({ innerWidth = 1280, topbarWidth = 960, apiGet = null, apiPost = null } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${CHROME_HTML}</body></html>`, {
    url: 'https://panel.test/',
    runScripts: 'outside-only',
  });
  doms.push(dom);
  const w = dom.window;
  Object.defineProperty(w.document, 'readyState', { value: 'complete', configurable: true });
  w.innerWidth = innerWidth;
  w.innerHeight = 800;
  w.requestAnimationFrame = (cb) => { cb(); return 1; };

  const topbar = w.document.getElementById('ms-topbar');
  Object.defineProperty(topbar, 'clientWidth', { value: topbarWidth, configurable: true });

  w.AgentIconLibrary = {
    svg: {
      claude: { viewBox: '0 0 16 16', body: '<circle cx="8" cy="8" r="5" fill="currentColor"/>' },
      codex: { viewBox: '0 0 16 16', body: '<rect x="3" y="3" width="10" height="10" fill="currentColor"/>' },
    },
    img: {
      gemini: 'data:image/png;base64,AAA',
      antigravity: 'data:image/png;base64,BBB',
    },
  };
  w.Router = { go: vi.fn() };
  w.PerfTelemetry = { closePopover: vi.fn() };
  w.AppShell = {
    activeServerId: () => 'local',
    server: (id) => ({ id, name: id === 'local' ? 'Mac Studio' : id }),
    health: () => ({ state: 'online', node: { installed: true, plugins: ['agent-usage', 'agent-hub'] } }),
    workspace: () => null,
    hideServerPicker: vi.fn(),
    hideRailRadarPopover: vi.fn(),
    closeMobileWorkspaceSheet: vi.fn(),
    toast: vi.fn(),
  };
  w.Api = {
    activeServerId: () => 'local',
    nodeUrl: (sid, p) => (sid === 'local' ? p : `/n/${sid}${p}`),
    get: apiGet || vi.fn(async () => ({ providers: {} })),
    post: apiPost || vi.fn(async () => ({ providers: {} })),
  };

  w.eval(SCRIPT_SRC);
  return w;
}

describe('AgentQuotaTelemetry frontend twin telemetry layer', () => {
  it('mounts before perf chip, defaults to used%, supports used/remaining toggle, quiet PNG grayscale, and warns/hots/stale/exhausted', () => {
    const w = createDom();
    const topbar = w.document.getElementById('ms-topbar');
    const quotaChip = topbar.querySelector('.topbar-quota-chip[data-quota-chip]');
    const perfChip = topbar.querySelector('.topbar-perf-chip[data-perf-host]');
    expect(quotaChip).not.toBeNull();
    expect(quotaChip.nextElementSibling).toBe(perfChip);

    const futureReset = Date.now() + 42 * 60_000;
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        claude: { provider: 'claude', name: 'Claude', status: 'ok', stale: false, tightestWindow: { id: 'session', label: '5h', usedPercent: 62, resetsAt: futureReset } },
        gemini: { provider: 'gemini', name: 'Gemini', status: 'ok', stale: true, tightestWindow: { id: 'g', label: '2.5 Pro', usedPercent: 40, resetsAt: futureReset } },
        deepseek: { provider: 'deepseek', name: 'DeepSeek', status: 'unavailable', usageMetadata: { failureKind: 'missing-credentials' } },
      },
    });

    // Healthy order: highest usedPercent first, monochrome/quiet PNG, unconfigured deepseek hidden
    expect(quotaChip.hidden).toBe(false);
    expect(quotaChip.classList.contains('is-warn')).toBe(false);
    expect(quotaChip.classList.contains('is-hot')).toBe(false);
    expect(quotaChip.textContent).toContain('62%');
    expect(quotaChip.textContent).toContain('40%');
    const geminiImg = quotaChip.querySelector('.quota-provider-img');
    expect(geminiImg).not.toBeNull();
    expect(geminiImg.classList.contains('is-quiet-img')).toBe(true);

    // Click opens popover and allows toggling to 'remaining'
    quotaChip.click();
    const pop = w.document.querySelector('.quota-popover');
    expect(pop).not.toBeNull();
    expect(w.PerfTelemetry.closePopover).toHaveBeenCalledTimes(1);
    expect(w.AppShell.hideServerPicker).toHaveBeenCalledTimes(1);
    expect(w.AppShell.hideRailRadarPopover).toHaveBeenCalledTimes(1);

    const remBtn = pop.querySelector('[data-qp-metric="remaining"]');
    remBtn.click();
    expect(quotaChip.textContent).toContain('38%');
    expect(quotaChip.textContent).toContain('60%');
    expect(pop.querySelector('[data-qp-metric="remaining"]').classList.contains('is-active')).toBe(true);
    expect(pop.textContent).toContain('余 38%');

    // Warning >= 80%, Hot >= 90%, Exhausted shows reset timer
    pop.querySelector('[data-qp-metric="used"]').click();
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        claude: { provider: 'claude', name: 'Claude', status: 'ok', stale: false, tightestWindow: { id: 'session', label: '5h', usedPercent: 100, resetsAt: futureReset } },
        gemini: { provider: 'gemini', name: 'Gemini', status: 'ok', stale: false, tightestWindow: { id: 'g', label: '2.5 Pro', usedPercent: 85, resetsAt: futureReset } },
      },
    });
    expect(quotaChip.classList.contains('is-hot')).toBe(true);
    expect(quotaChip.textContent).toContain('100%');
    expect(quotaChip.textContent).toContain('42m');
    expect(quotaChip.querySelector('.quota-provider-img').classList.contains('is-quiet-img')).toBe(false);
  });

  it('folds topbar chip across 4 #ms-topbar container-width tiers and respects warn-only / off modes', () => {
    const w = createDom({ topbarWidth: 960 });
    const topbar = w.document.getElementById('ms-topbar');
    const chip = topbar.querySelector('.topbar-quota-chip');
    const snap = {
      providers: {
        claude: { provider: 'claude', name: 'Claude', status: 'ok', tightestWindow: { usedPercent: 40 } },
        codex: { provider: 'codex', name: 'Codex', status: 'ok', tightestWindow: { usedPercent: 30 } },
        gemini: { provider: 'gemini', name: 'Gemini', status: 'ok', tightestWindow: { usedPercent: 20 } },
      },
    };
    w.AgentQuotaTelemetry.setSnapshot('local', snap);
    expect(chip.dataset.quotaTier).toBe('wide');
    expect(chip.textContent).toContain('+1');

    Object.defineProperty(topbar, 'clientWidth', { value: 780, configurable: true });
    w.AgentQuotaTelemetry.schedulePatch();
    expect(chip.dataset.quotaTier).toBe('compact');
    expect(chip.textContent).toContain('40%');
    expect(chip.textContent).toContain('+2');

    Object.defineProperty(topbar, 'clientWidth', { value: 600, configurable: true });
    w.AgentQuotaTelemetry.schedulePatch();
    expect(chip.dataset.quotaTier).toBe('tight');
    expect(chip.textContent).toBe('40%');

    Object.defineProperty(topbar, 'clientWidth', { value: 500, configurable: true });
    w.AgentQuotaTelemetry.schedulePatch();
    expect(chip.dataset.quotaTier).toBe('icon-only');

    // Popover omits display-mode switcher (managed in Agent Hub console)
    chip.click();
    const pop = w.document.querySelector('.quota-popover');
    expect(pop.querySelector('.qp-mode-seg')).toBeNull();
    expect(pop.querySelector('[data-qp-mode]')).toBeNull();

    // Respect warn-only (hides healthy chip) and off (26x26 icon) via persisted UI pref
    w.localStorage.setItem('anymux.agentQuota.mode', 'warn-only');
    w.AgentQuotaTelemetry.schedulePatch();
    expect(chip.hidden).toBe(true);

    w.localStorage.setItem('anymux.agentQuota.mode', 'off');
    w.AgentQuotaTelemetry.schedulePatch();
    expect(chip.hidden).toBe(false);
    expect(chip.classList.contains('is-off')).toBe(true);
  });

  it('renders outer-blocked dimming, delegated-refresh badge, inline buckets, and boundary countdown timer without 1s polling', () => {
    vi.useFakeTimers();
    const w = createDom();
    const setIntervalSpy = vi.spyOn(w, 'setInterval');
    const resetAt = Date.now() + 90_000;
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        claude: {
          provider: 'claude',
          name: 'Claude',
          status: 'ok',
          session: { id: 'session', label: '5h', usedPercent: 40, windowMinutes: 300, resetsAt: resetAt, blockedByOuter: true },
          weekly: { id: 'weekly', label: '7d', usedPercent: 100, windowMinutes: 10080, resetsAt: resetAt + 3600_000 },
        },
        gemini: {
          provider: 'gemini',
          name: 'Gemini',
          status: 'error',
          stale: true,
          usageMetadata: { failureKind: 'delegated-refresh-required' },
          tightestWindow: { id: 'gemini-3-pro', label: '3.0 Pro', usedPercent: 50, windowMinutes: 1440, resetsAt: resetAt },
          buckets: [
            { id: 'gemini-3-pro', label: '3.0 Pro', usedPercent: 50, windowMinutes: 1440, resetsAt: resetAt },
            { id: 'gemini-2-5-flash', label: '2.5 Flash', usedPercent: 10, windowMinutes: 1440, resetsAt: resetAt },
          ],
        },
      },
    });
    const intervalsBeforePopover = setIntervalSpy.mock.calls.length;
    w.document.querySelector('.topbar-quota-chip').click();
    const pop = w.document.querySelector('.quota-popover');
    expect(pop.querySelector('.qp-win-row.is-outer-blocked')).not.toBeNull();
    expect(pop.textContent).toContain('待 CLI 刷新');
    expect(setIntervalSpy.mock.calls.length).toBe(intervalsBeforePopover);

    const toggleBtn = pop.querySelector('[data-qp-toggle="gemini"]');
    expect(toggleBtn.textContent).toBe('更多');
    toggleBtn.click();
    expect(pop.querySelector('[data-qp-toggle="gemini"]').textContent).toBe('收起');
    const expandedBody = pop.querySelector('[data-qp-provider="gemini"] .qp-accordion-body');
    expect(expandedBody.textContent).toContain('2.5 Flash');
    expect(expandedBody.textContent).not.toContain('3.0 Pro');

    pop.querySelector('[data-qp-action="open-console"]').click();
    expect(w.Router.go).toHaveBeenCalledWith({ name: 'server', params: { serverId: 'local', section: 'agents' } });
    expect(w.document.querySelector('.quota-popover')).toBeNull();
  });

  it('mounts mobile normal-state bar in sheet and yields perf chip in mobile-header when quota alerts >= 80%', () => {
    const w = createDom({ innerWidth: 390 });
    const mobileHeader = w.document.querySelector('.mobile-header');
    const mobileQuota = mobileHeader.querySelector('.topbar-quota-chip.is-mobile');
    expect(mobileQuota).not.toBeNull();

    const sheet = w.document.createElement('section');
    sheet.id = 'ms-mobile-workspace-sheet';
    sheet.innerHTML = '<div class="ms-mobile-workspace-head"><strong>会话</strong></div>';
    w.document.body.appendChild(sheet);

    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        claude: { provider: 'claude', name: 'Claude', status: 'ok', tightestWindow: { usedPercent: 55 } },
      },
    });
    expect(mobileQuota.hidden).toBe(true);
    expect(mobileHeader.classList.contains('has-quota-alert')).toBe(false);
    expect(sheet.querySelector('.mobile-quota-bar')).not.toBeNull();
    expect(sheet.querySelector('.mobile-quota-bar').textContent).toContain('55%');

    // Warning >= 80% activates mobile header chip & alert yield class
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        claude: { provider: 'claude', name: 'Claude', status: 'ok', tightestWindow: { usedPercent: 84 } },
      },
    });
    expect(mobileQuota.hidden).toBe(false);
    expect(mobileHeader.classList.contains('has-quota-alert')).toBe(true);
    expect(CSS_SRC).toContain('.mobile-header.has-quota-alert .topbar-perf-chip.is-mobile:not(.is-warn):not(.is-hot)');

    mobileQuota.click();
    expect(w.document.querySelector('.quota-popover.is-sheet')).not.toBeNull();
  });

  it('verifies all four shell and scratch-drawer overlay contracts', () => {
    expect(SHELL_SRC).toContain('.topbar-perf-chip, .topbar-quota-chip');
    expect(SHELL_SRC).toContain('.quota-popover:not([hidden])');
    expect(SHELL_SRC).toContain('.quota-popover');
    expect(SHELL_SRC).toContain('AgentQuotaTelemetry.notifyServerChange');
    expect(SCRATCH_SRC).toContain("'.perf-popover:not([hidden])'");
    expect(SCRATCH_SRC).toContain("'.quota-popover:not([hidden])'");
    expect(PERF_TELEMETRY_SRC).toContain('AgentQuotaTelemetry.closePopover');
    expect(PERF_TELEMETRY_SRC).toContain('hideRailRadarPopover');
  });

  it('discards out-of-order stale summary responses on the same server', async () => {
    let resolveFirst;
    let resolveSecond;
    const apiGet = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));
    const apiPost = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const w = createDom({ apiGet, apiPost });
    // First summary trigger (seq 1) stays pending from boot; trigger forced refresh (seq 2)
    const p2 = w.AgentQuotaTelemetry.refresh('local');
    resolveSecond({ providers: { claude: { provider: 'claude', name: 'Claude', status: 'ok', tightestWindow: { usedPercent: 75 } } } });
    await p2;
    expect(w.AgentQuotaTelemetry.getSnapshot('local').providers.claude.tightestWindow.usedPercent).toBe(75);

    // Late arrival of older seq 1 response must be ignored
    resolveFirst({ providers: { claude: { provider: 'claude', name: 'Claude', status: 'ok', tightestWindow: { usedPercent: 12 } } } });
    await Promise.resolve();
    expect(w.AgentQuotaTelemetry.getSnapshot('local').providers.claude.tightestWindow.usedPercent).toBe(75);
  });

  it('formats Codex credits with Credits unit (never $) and hides zero extra balance', () => {
    const w = createDom();
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        codex: {
          provider: 'codex',
          name: 'Codex',
          status: 'ok',
          monthly: { id: 'monthly', label: '月', usedPercent: 66 },
          extraUsage: { unit: 'credits', enabled: true, unlimited: false, balance: 58991.62 },
        },
        claude: {
          provider: 'claude',
          name: 'Claude',
          status: 'ok',
          session: { id: 'session', label: '5h', usedPercent: 28 },
          extraUsage: { unit: 'currency', currencyCode: 'CNY', enabled: true, unlimited: false, balance: 0 },
        },
      },
    });
    w.document.querySelector('.topbar-quota-chip').click();
    const pop = w.document.querySelector('.quota-popover');
    expect(pop.textContent).toContain('58,992 Credits');
    expect(pop.textContent).not.toContain('$58991.62');
    expect(pop.textContent).not.toContain('¥0.00');
  });

  it('uses AgentIconLibrary img icon for zcode when available', () => {
    const w = createDom();
    w.AgentIconLibrary.img.zcode = 'data:image/png;base64,ZCD';
    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        zcode: {
          provider: 'zcode',
          name: 'ZCode (GLM)',
          status: 'ok',
          session: { id: 'session', label: '5h', usedPercent: 12 },
        },
      },
    });
    w.document.querySelector('.topbar-quota-chip').click();
    const img = w.document.querySelector('[data-qp-provider="zcode"] img.quota-provider-img');
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('data:image/png;base64,ZCD');
  });

  it('syncs disabled providers with dedupe and queries inline profiles with inactive=0', async () => {
    const apiGet = vi.fn(async (url) => {
      if (url.includes('/api/agent-hub')) return { codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] } };
      return { providers: {} };
    });
    const apiPost = vi.fn(async () => ({ disabledProviders: [] }));
    const w = createDom({ apiGet, apiPost });

    await w.AgentQuotaTelemetry.syncDisabledProviders('local', ['kimi', 'deepseek']);
    await w.AgentQuotaTelemetry.syncDisabledProviders('local', ['deepseek', 'kimi']);
    const prefPosts = apiPost.mock.calls.filter(([url]) => url === '/api/agent-quota/preferences');
    expect(prefPosts).toHaveLength(1);
    expect(prefPosts[0][1]).toEqual({ disabledProviders: ['deepseek', 'kimi'] });

    w.AgentQuotaTelemetry.setSnapshot('local', {
      providers: {
        codex: { provider: 'codex', name: 'Codex', status: 'ok', session: { id: 'session', label: '5h', usedPercent: 30 } },
      },
    });
    w.document.querySelector('.topbar-quota-chip').click();
    w.document.querySelector('[data-qp-toggle="codex"]').click();
    await vi.waitFor(() => {
      expect(apiGet.mock.calls.some(([url]) => url === '/api/agent-hub?inactive=0')).toBe(true);
    });
  });
});
