import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  cancelWorkplaneDrag,
  createWingCard,
  createGroupWingCard,
  renderCockpitView,
  renderDeckView,
  renderRibbonView,
  renderWorkplaneView,
  refreshWingContainer,
  refreshDeckBackCards,
} from '../../plugins/workbench/client/stage-view.js';
import { buildPaneGroupCardModel } from '../../plugins/workbench/client/stage-card-model.js';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';

const TELEMETRY_SRC = readFileSync('plugins/metrics/client/js/perf-telemetry.js', 'utf8');
const PANES_SRC = readFileSync('plugins/terminal/client/js/panes.js', 'utf8');

const doms = [];

afterEach(() => {
  while (doms.length) doms.pop().window.close();
  vi.restoreAllMocks();
});

function createPerfViewEnv({ activeServer = 'local', mobile = false, syncRaf = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'https://panel.test/',
    runScripts: 'outside-only',
  });
  doms.push(dom);
  const win = dom.window;
  const doc = win.document;
  const host = doc.getElementById('host');
  const sockets = [];
  const rafQueue = [];

  class Terminal {
    constructor(options) {
      this.options = options;
      this.cols = 80;
      this.rows = 24;
      this.scrollListeners = new Set();
      this.writeParsedListeners = new Set();
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      this._core = {
        coreService: { triggerDataEvent() {} },
        _renderService: { dimensions: { css: { cell: { width: 8, height: 18 } } } },
      };
      this.buffer = { active: { viewportY: 0, baseY: 0, type: 'normal', getLine: () => null } };
      this.modes = { mouseTrackingMode: 'none' };
    }
    open(container) {
      this.element = doc.createElement('div');
      this.element.className = 'xterm';
      const screen = doc.createElement('div');
      screen.className = 'xterm-screen';
      this.element.append(screen);
      this.textarea = doc.createElement('textarea');
      this.element.append(this.textarea);
      container.append(this.element);
    }
    loadAddon() {}
    attachCustomWheelEventHandler() {}
    onData() { return { dispose() {} }; }
    onBinary() { return { dispose() {} }; }
    onTitleChange() { return { dispose() {} }; }
    onWriteParsed() { return { dispose() {} }; }
    onScroll() { return { dispose() {} }; }
    clearSelection() {}
    write(_data, done) { done?.(); }
    reset() {}
    resize(cols, rows) { this.cols = cols; this.rows = rows; }
    focus() { this.textarea?.focus(); }
    dispose() { this.element?.remove(); }
    refresh() {}
    clearTextureAtlas() {}
    getSelection() { return ''; }
  }

  class Socket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }

  win.Terminal = Terminal;
  win.WebSocket = Socket;
  win.FitAddon = { FitAddon: class { fit() {} } };
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };
  win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
  win.Auth = { wsTokenParam: () => 'token=secret' };
  win.MobileUI = { isMobile: () => mobile };
  win.Api = {
    activeServerId: () => activeServer,
    nodeUrl: (sid, path) => (!sid || sid === 'local' ? path : '/n/' + encodeURIComponent(sid) + path),
    workspaceUrl: (sid, path) => (!sid || sid === 'local' ? path : '/n/' + encodeURIComponent(sid) + path),
    get: vi.fn(async (url) => ({ pane: { paneId: new URL(url, 'https://panel.test').searchParams.get('paneId') }, procs: [] })),
  };
  win.StatusSocket = { send: vi.fn() };
  win.Router = { go: vi.fn() };

  if (syncRaf) {
    win.requestAnimationFrame = vi.fn((cb) => {
      cb();
      return 1;
    });
  } else {
    win.requestAnimationFrame = vi.fn((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  }

  Object.defineProperties(host, {
    clientWidth: { configurable: true, get: () => 1000 },
    clientHeight: { configurable: true, get: () => 680 },
  });

  win.eval(TELEMETRY_SRC);
  return {
    dom,
    win,
    doc,
    host,
    sockets,
    PerfTelemetry: win.PerfTelemetry,
    flushRaf() {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb();
    },
  };
}

function makeMockEntry(doc, paneId, index, title) {
  const el = doc.createElement('div');
  el.className = 'seam-pane';
  el.dataset.paneId = paneId;
  const titleEl = doc.createElement('span');
  titleEl.textContent = title;
  return {
    paneId,
    el,
    titleEl,
    meta: { index, title, command: 'zsh', cwd: '/repo' },
  };
}

function makeSnapshot(panes = {}) {
  return {
    available: true,
    ts: 1734350000000,
    serverInstance: '100:1',
    host: {
      cpu: 35,
      memUsedMB: 8192,
      memTotalMB: 32768,
      memPct: 25,
      load1: 1.5,
      cpuCount: 8,
      tmuxCpu: 35,
      tmuxMemMB: 2048,
      extCpu: 0,
      extMemMB: 6144,
      uptime: 1000,
    },
    windows: {},
    panes,
  };
}

function hydrateSessionPanes(socket, panes) {
  socket.readyState = 1;
  socket.onopen?.();
  socket.onmessage({ data: JSON.stringify({
    type: 'ready',
    protocol: 1,
    instanceId: '42:123',
    sessionId: '$1',
    windowId: '@1',
    windowCols: 120,
    windowRows: 36,
    zoomed: false,
    sizeLease: 'owner',
    inputAllowed: true,
    foreignClient: false,
    soloClient: true,
    stageLayout: false,
  }) });
  socket.onmessage({ data: JSON.stringify({
    type: 'layout',
    windowId: '@1',
    windowCols: 120,
    windowRows: 36,
    zoomed: false,
    activePaneId: panes[0].id,
    layoutString: 'mock',
    tree: {
      type: 'split',
      dir: 'row',
      width: 120,
      height: 36,
      children: panes.map(({ id, width, height }) => ({ type: 'pane', paneId: id, width, height })),
    },
    panes: panes.map((p, idx) => ({ ...p, active: idx === 0 })),
  }) });
}

describe('Task 7: Declarative perf telemetry mounts across all workbench & terminal views', () => {
  it('mounts .seam-perf-chip in bottom .seam-wing-meta-right / .seam-wing-compact-telemetry on createWingCard (never .seam-wing-head)', () => {
    const { doc, host, PerfTelemetry } = createPerfViewEnv();
    const onSelect = vi.fn();

    // 1. Normal card with context chip and metadata
    const e2 = makeMockEntry(doc, '%2', 1, 'claude');
    const cardNormal = createWingCard(doc, e2, {
      status: 'working',
      cardModel: {
        paneId: '%2',
        index: 1,
        title: 'claude',
        status: 'working',
        compact: false,
        primaryText: 'Editing files',
        metaItems: ['opus', '±2'],
        contextPct: 86,
        contextLevel: 'danger',
        updatedAt: Date.now() - 60_000,
      },
      onSelect,
      onSplitIn: vi.fn(),
    });
    expect(cardNormal.querySelector('.seam-wing-head .seam-perf-chip')).toBeNull();
    const metaRight = cardNormal.querySelector('.seam-wing-summary .seam-wing-meta .seam-wing-meta-right');
    expect(metaRight).not.toBeNull();
    const chipNormal = metaRight.querySelector('.seam-perf-chip[data-perf-pane="%2"][data-perf-variant="chip"][data-perf-clickable="1"]');
    expect(chipNormal).not.toBeNull();
    expect(chipNormal.hidden).toBe(true);
    expect(cardNormal.querySelector('.seam-wing-summary').classList.contains('is-perf-only')).toBe(false);
    expect(cardNormal.querySelector('.seam-wing-meta').classList.contains('is-perf-only')).toBe(false);

    // 2. Normal idle shell with empty primaryText and metaItems marks summary/meta .is-perf-only
    const e3 = makeMockEntry(doc, '%3', 2, 'zsh');
    const cardIdleNormal = createWingCard(doc, e3, {
      status: 'idle',
      cardModel: {
        paneId: '%3',
        index: 2,
        title: 'zsh',
        status: 'idle',
        compact: false,
        primaryText: '',
        metaItems: [],
        contextLevel: null,
      },
      onSelect,
      onSplitIn: vi.fn(),
    });
    expect(cardIdleNormal.querySelector('.seam-wing-head .seam-perf-chip')).toBeNull();
    expect(cardIdleNormal.querySelector('.seam-wing-summary.is-perf-only')).not.toBeNull();
    expect(cardIdleNormal.querySelector('.seam-wing-meta.is-perf-only .seam-wing-meta-right .seam-perf-chip[data-perf-pane="%3"]')).not.toBeNull();

    // 3. Compact idle shell ensures .seam-wing-compact-telemetry.is-perf-only holds .seam-perf-chip (not direct head child)
    const e4 = makeMockEntry(doc, '%4', 3, 'bash');
    const cardIdleCompact = createWingCard(doc, e4, {
      status: 'idle',
      cardModel: {
        paneId: '%4',
        index: 3,
        title: 'bash',
        status: 'idle',
        compact: true,
        primaryText: '',
        metaItems: [],
        contextLevel: null,
      },
      onSelect,
      onSplitIn: vi.fn(),
    });
    expect(cardIdleCompact.querySelector('.seam-wing-head > .seam-perf-chip')).toBeNull();
    const compactTel = cardIdleCompact.querySelector('.seam-wing-head > .seam-wing-compact-telemetry.is-perf-only');
    expect(compactTel).not.toBeNull();
    expect(compactTel.querySelector('.seam-perf-chip[data-perf-pane="%4"][data-perf-variant="chip"][data-perf-clickable="1"]')).not.toBeNull();

    // 4. Compact card with contextLevel omits .is-perf-only
    const e5 = makeMockEntry(doc, '%5', 4, 'codex');
    const cardCtxCompact = createWingCard(doc, e5, {
      status: 'working',
      cardModel: {
        paneId: '%5',
        index: 4,
        title: 'codex',
        status: 'working',
        compact: true,
        metaItems: [],
        contextPct: 72,
        contextLevel: 'warn',
      },
      onSelect,
    });
    const compactCtxTel = cardCtxCompact.querySelector('.seam-wing-compact-telemetry');
    expect(compactCtxTel.classList.contains('is-perf-only')).toBe(false);
    expect(compactCtxTel.querySelector('.seam-perf-chip[data-perf-pane="%5"]')).not.toBeNull();

    host.append(cardNormal, cardIdleNormal, cardIdleCompact, cardCtxCompact);

    // Patching populates chips, forbids bare percent next to .seam-ctx-chip, and clicking opens popover without onSelect
    PerfTelemetry.setMode('single');
    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%2': { cpu: 68, memMB: 210, procs: 3, orphanCount: 0, top: [] },
      '%3': { cpu: 12, memMB: 512, procs: 2, orphanCount: 0, top: [] },
      '%4': { cpu: 2, memMB: 128, procs: 1, orphanCount: 0, top: [] },
    }));

    expect(chipNormal.hidden).toBe(false);
    expect(chipNormal.textContent).toContain('68%');
    expect(chipNormal.textContent).toContain('210M');
    expect(cardIdleNormal.querySelector('.seam-perf-chip').hidden).toBe(false);
    expect(cardIdleNormal.querySelector('.seam-perf-chip').textContent).toBe('512M');
    expect(cardIdleCompact.querySelector('.seam-perf-chip').hidden).toBe(false);
    expect(cardIdleCompact.querySelector('.seam-perf-chip').textContent).toBe('128M');

    chipNormal.click();
    expect(doc.querySelector('[data-perf-popover="pane"][data-pane-id="%2"]')).not.toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('mounts .seam-group-perf (including overflowed members in sum) and .seam-member-perf on createGroupWingCard', () => {
    const { doc, host, PerfTelemetry } = createPerfViewEnv();
    const entries = ['%2', '%3', '%4', '%5', '%6'].map((id, i) => [id, makeMockEntry(doc, id, i + 1, 'p' + (i + 1))]);
    const groupModel = buildPaneGroupCardModel({
      groupId: 'sg-big',
      root: {
        type: 'split',
        dir: 'row',
        children: entries.map(([paneId]) => ({ type: 'pane', paneId })),
      },
      entriesByPaneId: new Map(entries),
    });
    expect(groupModel.overflowCount).toBe(1);

    const wrap = createGroupWingCard(doc, groupModel, {
      onSelectGroup: vi.fn(),
      onDissolveGroup: vi.fn(),
      onClosePane: vi.fn(),
    });
    host.append(wrap);

    const groupPerf = wrap.querySelector('.seam-wing-head .seam-group-perf');
    expect(groupPerf).not.toBeNull();
    expect(groupPerf.dataset.perfGroup).toBe('%2,%3,%4,%5,%6');
    expect(groupPerf.dataset.perfVariant).toBe('group-pill');
    expect(groupPerf.previousElementSibling?.classList.contains('seam-group-count')).toBe(true);
    expect(groupPerf.hidden).toBe(true);

    const rows = [...wrap.querySelectorAll('.seam-group-member-row')];
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const mPerf = row.querySelector('.seam-member-perf');
      expect(mPerf).not.toBeNull();
      expect(mPerf.dataset.perfPane).toBe(row.dataset.paneId);
      expect(mPerf.dataset.perfVariant).toBe('inline');
      const closeBtn = row.querySelector('.seam-member-close');
      expect(closeBtn).not.toBeNull();
      expect(mPerf.compareDocumentPosition(closeBtn) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%2': { cpu: 10, memMB: 100, procs: 1, orphanCount: 0, top: [] },
      '%3': { cpu: 20, memMB: 200, procs: 1, orphanCount: 0, top: [] },
      '%4': { cpu: 5, memMB: 300, procs: 1, orphanCount: 0, top: [] },
      '%5': { cpu: 3, memMB: 400, procs: 1, orphanCount: 0, top: [] },
      '%6': { cpu: 15, memMB: 500, procs: 1, orphanCount: 0, top: [] }, // overflowed from visibleMembers!
    }));

    expect(groupPerf.hidden).toBe(false);
    // Sum across all 5 members: cpu=53%, mem=1500M -> 1.5G
    expect(groupPerf.textContent).toContain('53%');
    expect(groupPerf.textContent).toContain('1.5G');
    expect(wrap.querySelector('.seam-group-member-row[data-pane-id="%2"] .seam-member-perf').textContent).toContain('10%');
    expect(wrap.querySelector('.seam-group-member-row[data-pane-id="%2"] .seam-member-perf').textContent).toContain('100M');
  });

  it('mounts edge, deck, ribbon, and workplane hooks + toggles body.is-workplane-dragging during workplane drag', () => {
    const { win, doc, host, PerfTelemetry } = createPerfViewEnv({ syncRaf: false });
    const e1 = makeMockEntry(doc, '%1', 0, 'main');
    const e2 = makeMockEntry(doc, '%2', 1, 'claude');
    const e3 = makeMockEntry(doc, '%3', 2, 'codex');
    const e4 = makeMockEntry(doc, '%4', 3, 'zsh');
    const gm = buildPaneGroupCardModel({
      groupId: 'sg-1',
      root: { type: 'split', dir: 'row', children: [{ type: 'pane', paneId: '%3' }, { type: 'pane', paneId: '%4' }] },
      entriesByPaneId: new Map([['%3', e3], ['%4', e4]]),
    });
    const wingItems = [
      { kind: 'pane', orderKey: 'pane:%2', minIndex: 1, entry: e2 },
      { kind: 'group', orderKey: gm.orderKey, minIndex: gm.minIndex, groupModel: gm },
    ];

    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%1': { cpu: 8, memMB: 256, procs: 2, orphanCount: 0, top: [] },
      '%2': { cpu: 110, memMB: 640, procs: 5, orphanCount: 0, top: [] },
      '%3': { cpu: 25, memMB: 512, procs: 3, orphanCount: 0, top: [] },
      '%4': { cpu: 35, memMB: 768, procs: 4, orphanCount: 0, top: [] },
    }));
    const flush = () => {
      const pending = win.requestAnimationFrame.mock.calls.length;
      if (pending > 0) {
        for (const [cb] of win.requestAnimationFrame.mock.calls.splice(0)) cb();
      }
    };

    // 1. Cockpit edge strip
    const onSelect = vi.fn();
    const onSelectGroup = vi.fn();
    renderCockpitView({
      doc,
      host,
      activeEntry: e1,
      bgEntries: [e2, e3, e4],
      wingItems,
      cockpitLayout: 'edge',
      edgeOpen: false,
      getStatus: () => 'working',
      onSelect,
      onSelectGroup,
    });
    const edgeSegPane = host.querySelector('.seam-edge-seg[data-pane-id="%2"]');
    const edgeSegGroup = host.querySelector('.seam-edge-seg[data-group-id="sg-1"]');
    expect(edgeSegPane.dataset.perfPane).toBe('%2');
    expect(edgeSegPane.dataset.perfVariant).toBe('edge');
    expect(edgeSegGroup.dataset.perfGroup).toBe('%3,%4');
    expect(edgeSegGroup.dataset.perfVariant).toBe('edge');
    flush();
    expect(edgeSegPane.hidden).toBe(false);
    expect(edgeSegPane.classList.contains('is-hot')).toBe(true);
    expect(edgeSegGroup.hidden).toBe(false);
    expect(edgeSegGroup.classList.contains('is-warn')).toBe(true); // sum cpu=60 >= 50, mem=1280 >= 1024
    edgeSegPane.click();
    expect(onSelect).toHaveBeenCalledWith('%2');

    // 2. Deck back spines (single pane + group)
    onSelect.mockClear();
    renderDeckView({
      doc,
      host,
      activeEntry: e1,
      bgEntries: [e2, e3, e4],
      wingItems,
      viewportWidth: 900,
      getStatus: () => 'working',
      onSelect,
      onSelectGroup,
      onSplitIn: vi.fn(),
      onDissolveGroup: vi.fn(),
    });
    const deckPaneChip = host.querySelector('.seam-deck-back[data-pane-id="%2"] .seam-deck-spine .seam-perf-chip[data-perf-pane="%2"][data-perf-variant="chip"][data-perf-clickable="1"]');
    const deckGroupChip = host.querySelector('.seam-deck-back[data-group-id="sg-1"] .seam-deck-spine .seam-perf-chip[data-perf-group="%3,%4"][data-perf-variant="chip"]');
    expect(deckPaneChip).not.toBeNull();
    expect(deckGroupChip).not.toBeNull();
    expect(deckGroupChip.dataset.perfClickable).toBeUndefined();
    flush();
    expect(deckPaneChip.hidden).toBe(false);
    expect(deckPaneChip.textContent).toContain('110%');
    expect(deckGroupChip.hidden).toBe(false);
    expect(deckGroupChip.textContent).toContain('60%');
    expect(deckGroupChip.textContent).toContain('1.3G');
    deckPaneChip.click();
    expect(doc.querySelector('[data-perf-popover="pane"][data-pane-id="%2"]')).not.toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    // 3. Ribbon minimap (single-metric inline)
    renderRibbonView({
      doc,
      host,
      entries: [e1, e2],
      activePaneId: '%1',
      ribbonWidthPct: 68,
      nativeMode: false,
      getStatus: () => 'working',
      onSelect,
    });
    const mini1Perf = host.querySelector('.seam-ribbon-mini-item[data-pane-id="%1"] .seam-ribbon-mini-perf');
    const mini2Perf = host.querySelector('.seam-ribbon-mini-item[data-pane-id="%2"] .seam-ribbon-mini-perf');
    expect(mini1Perf?.dataset.perfPane).toBe('%1');
    expect(mini1Perf?.dataset.perfVariant).toBe('inline');
    expect(mini1Perf?.dataset.perfSingle).toBe('1');
    expect(mini2Perf?.dataset.perfPane).toBe('%2');
    flush();
    expect(mini1Perf.hidden).toBe(false);
    expect(mini1Perf.textContent).toBe('256M');
    expect(mini2Perf.hidden).toBe(false);
    expect(mini2Perf.textContent).toBe('110%');

    // 4. Workplane sheets + drag guard
    const wpState = { panX: 0, panY: 0, zoom: 1, positions: new Map() };
    renderWorkplaneView({
      doc,
      host,
      entries: [e1, e2],
      activePaneId: '%1',
      workplaneState: wpState,
      getStatus: () => 'idle',
      getCardModel: (entry) => ({
        paneId: entry.paneId,
        index: entry.meta.index,
        title: entry.meta.title,
        status: 'idle',
        primaryText: '',
        metaItems: [],
        contextLevel: null,
      }),
      onZoomPane: vi.fn(),
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
    });
    const sheet1 = host.querySelector('.seam-wp-sheet[data-pane-id="%1"]');
    const sheet1Meta = sheet1.querySelector('.seam-wp-tail .seam-wing-meta.is-perf-only');
    const sheet1Chip = sheet1Meta?.querySelector('.seam-wing-meta-right .seam-perf-chip[data-perf-pane="%1"][data-perf-variant="chip"][data-perf-clickable="1"]');
    expect(sheet1Chip).not.toBeNull();
    flush();
    expect(sheet1Chip.hidden).toBe(false);
    expect(sheet1Chip.textContent).toContain('8%');
    expect(sheet1Chip.textContent).toContain('256M');

    // Drag start adds body.is-workplane-dragging and defers PerfTelemetry patches until drag ends
    sheet1.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 100, clientY: 100, button: 0, bubbles: true }));
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(true);
    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%1': { cpu: 92, memMB: 1024, procs: 2, orphanCount: 0, top: [] },
      '%2': { cpu: 110, memMB: 640, procs: 5, orphanCount: 0, top: [] },
    }));
    flush();
    // Deferred during drag: old text preserved
    expect(sheet1Chip.textContent).toContain('8%');
    expect(sheet1Chip.textContent).not.toContain('92%');

    // End drag via pointerup -> removes class and reschedules patch
    win.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true }));
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(false);
    flush();
    expect(sheet1Chip.textContent).toContain('92%');
    expect(sheet1Chip.textContent).toContain('1.0G');
  });

  it('mounts seam-stage data-perf-server, rail, chromeless bar, and mobile bar/drawer perf hooks in SeamWindowSession', async () => {
    const env = createPerfViewEnv({ activeServer: 'stale-other-server', mobile: false });
    const target = { serverId: 'dev-node', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c1' };
    const actions = [];
    const session = new SeamWindowSession(env.win, {
      container: env.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    try {
      await session.ready;
      const socket = env.sockets[0];
      hydrateSessionPanes(socket, [
        { id: '%1', index: 0, width: 60, height: 36, cwd: '/app', command: 'claude' },
        { id: '%2', index: 1, width: 60, height: 36, cwd: '/app', command: 'zsh' },
      ]);

      expect(session.stage.dataset.perfServer).toBe('dev-node');

      const rail1 = env.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
      const gitSlot1 = rail1.querySelector('.pane-git-slot');
      const actions1 = rail1.querySelector('.pane-actions');
      const railPerf1 = rail1.querySelector('.pane-rail-perf-chip');
      expect(railPerf1).not.toBeNull();
      expect(railPerf1.tagName).toBe('BUTTON');
      expect(railPerf1.dataset.perfPane).toBe('%1');
      expect(railPerf1.dataset.perfVariant).toBe('rail');
      expect(railPerf1.dataset.perfClickable).toBe('1');
      expect(railPerf1.hidden).toBe(true);
      expect(gitSlot1.nextElementSibling).toBe(railPerf1);
      expect(railPerf1.nextElementSibling).toBe(actions1);

      const chromelessBar1 = env.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-chromeless-bar');
      const chromelessPerf1 = chromelessBar1.querySelector('.chromeless-perf-btn');
      const chromelessMenu1 = chromelessBar1.querySelector('[data-pane-action="menu"]');
      expect(chromelessPerf1).not.toBeNull();
      expect(chromelessPerf1.dataset.perfPane).toBe('%1');
      expect(chromelessPerf1.dataset.perfVariant).toBe('chromeless');
      expect(chromelessPerf1.dataset.perfClickable).toBe('1');
      expect(chromelessPerf1.hidden).toBe(true);
      expect(chromelessPerf1.nextElementSibling).toBe(chromelessMenu1);

      // Telemetry for dev-node (NOT activeServer 'stale-other-server') populates both rail & chromeless buttons
      env.PerfTelemetry.setSnapshot('dev-node', makeSnapshot({
        '%1': { cpu: 44, memMB: 1024, procs: 4, orphanCount: 0, top: [] },
        '%2': { cpu: 2, memMB: 64, procs: 1, orphanCount: 0, top: [] },
      }));
      expect(railPerf1.hidden).toBe(false);
      expect(railPerf1.textContent).toContain('44%');
      expect(railPerf1.textContent).toContain('1.0G');
      expect(chromelessPerf1.hidden).toBe(false);
      expect(chromelessPerf1.textContent).toContain('44%');

      // Clicking chromelessPerf1 opens pane popover scoped to dev-node without triggering split/menu
      chromelessPerf1.click();
      const pop = env.doc.querySelector('[data-perf-popover="pane"][data-server-id="dev-node"][data-pane-id="%1"]');
      expect(pop).not.toBeNull();
      expect(actions).toEqual([]);
      env.PerfTelemetry.closePopover();

      // Mobile bar & drawer hooks
      env.win.MobileUI = { isMobile: () => true };
      session._renderMobilePaneBar();
      const currentPerf = session.mobilePaneBar.querySelector('.seam-mobile-pane-current .pane-pill-perf');
      expect(currentPerf).not.toBeNull();
      expect(currentPerf.dataset.perfPane).toBe('%1');
      expect(currentPerf.dataset.perfVariant).toBe('inline');
      expect(currentPerf.dataset.perfSingle).toBe('1');
      expect(currentPerf.hidden).toBe(false);
      expect(currentPerf.textContent).toBe('1.0G');

      const drawerRows = [...session.mobilePaneBar.querySelectorAll('.seam-mobile-pane-row')];
      expect(drawerRows).toHaveLength(2);
      expect(drawerRows[0].querySelector('.pane-pill-perf[data-perf-pane="%1"][data-perf-single="1"]')?.textContent).toBe('1.0G');
      expect(drawerRows[1].querySelector('.pane-pill-perf[data-perf-pane="%2"][data-perf-single="1"]')?.textContent).toBe('64M');
    } finally {
      session.dispose();
    }
  });

  it('appends .pane-pill-perf[data-perf-pane][data-perf-single="1"] inside each legacy .pane-pill in renderPanePills', () => {
    const { win, doc, PerfTelemetry } = createPerfViewEnv();
    win.eval('function escapeHtml(s){ var d = document.createElement("div"); d.textContent = s; return d.innerHTML; }');
    win.eval(PANES_SRC);

    const container = doc.getElementById('host');
    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%10': { cpu: 75, memMB: 512, procs: 2, orphanCount: 0, top: [] },
      '%11': { cpu: 1, memMB: 96, procs: 1, orphanCount: 0, top: [] },
    }));

    win.renderPanePills(container, [
      { id: '%10', index: 0, command: 'node' },
      { id: '%11', index: 1, command: 'zsh' },
    ], '%10', vi.fn());

    const pills = [...container.querySelectorAll('.pane-pill')];
    expect(pills).toHaveLength(2);
    const p0Perf = pills[0].querySelector('.pane-pill-perf');
    const p1Perf = pills[1].querySelector('.pane-pill-perf');
    expect(p0Perf).not.toBeNull();
    expect(p0Perf.dataset.perfPane).toBe('%10');
    expect(p0Perf.dataset.perfVariant).toBe('inline');
    expect(p0Perf.dataset.perfSingle).toBe('1');
    expect(p0Perf.hidden).toBe(false);
    expect(p0Perf.textContent).toBe('75%');
    expect(p1Perf.dataset.perfPane).toBe('%11');
    expect(p1Perf.hidden).toBe(false);
    expect(p1Perf.textContent).toBe('96M');
  });

  it('clears body.is-workplane-dragging and resumes PerfTelemetry patching on pointercancel, cancelWorkplaneDrag, tile switch, and dispose', async () => {
    const { win, doc, host, PerfTelemetry, flushRaf } = createPerfViewEnv({ syncRaf: false });
    const e1 = makeMockEntry(doc, '%1', 0, 'shell');
    const wpState = { panX: 0, panY: 0, zoom: 1, positions: new Map() };

    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%1': { cpu: 10, memMB: 128, procs: 1, orphanCount: 0, top: [] },
    }));

    renderWorkplaneView({
      doc,
      host,
      entries: [e1],
      activePaneId: '%1',
      workplaneState: wpState,
      getStatus: () => 'idle',
      getCardModel: (entry) => ({
        paneId: entry.paneId,
        index: entry.meta.index,
        title: entry.meta.title,
        status: 'idle',
        primaryText: '',
        metaItems: [],
        contextLevel: null,
      }),
      onZoomPane: vi.fn(),
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
    });
    const sheet1 = host.querySelector('.seam-wp-sheet[data-pane-id="%1"]');
    const sheet1Chip = sheet1.querySelector('.seam-perf-chip[data-perf-pane="%1"]');
    flushRaf();
    expect(sheet1Chip.textContent).toContain('10%');

    // 1. pointercancel must end drag and resume patching
    sheet1.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 50, clientY: 50, button: 0, bubbles: true }));
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(true);
    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%1': { cpu: 55, memMB: 512, procs: 2, orphanCount: 0, top: [] },
    }));
    flushRaf();
    expect(sheet1Chip.textContent).toContain('10%');

    win.dispatchEvent(new win.Event('pointercancel'));
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(false);
    flushRaf();
    expect(sheet1Chip.textContent).toContain('55%');

    // 2. cancelWorkplaneDrag(host) must end drag and resume patching
    sheet1.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 60, clientY: 60, button: 0, bubbles: true }));
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(true);
    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%1': { cpu: 88, memMB: 1024, procs: 3, orphanCount: 0, top: [] },
    }));
    flushRaf();
    expect(sheet1Chip.textContent).toContain('55%');

    cancelWorkplaneDrag(host);
    expect(doc.body.classList.contains('is-workplane-dragging')).toBe(false);
    flushRaf();
    expect(sheet1Chip.textContent).toContain('88%');

    // 3. SeamWindowSession switching from workplane -> tile and dispose() also cancel active drags
    const env = createPerfViewEnv({ activeServer: 'local', mobile: false });
    const session = new SeamWindowSession(env.win, {
      container: env.host,
      target: { serverId: 'local', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c1' },
    });
    try {
      await session.ready;
      hydrateSessionPanes(env.sockets[0], [
        { id: '%1', index: 0, width: 60, height: 36, cwd: '/app', command: 'zsh' },
        { id: '%2', index: 1, width: 60, height: 36, cwd: '/app', command: 'zsh' },
      ]);
      session.setStageMode('workplane');
      const wpSheet = env.host.querySelector('.seam-wp-sheet[data-pane-id="%1"]');
      expect(wpSheet).not.toBeNull();
      wpSheet.dispatchEvent(new env.win.MouseEvent('mousedown', { clientX: 30, clientY: 30, button: 0, bubbles: true }));
      expect(env.doc.body.classList.contains('is-workplane-dragging')).toBe(true);
      session.setStageMode('tile');
      expect(env.doc.body.classList.contains('is-workplane-dragging')).toBe(false);

      // And dispose() during an active workplane drag clears body.is-workplane-dragging
      session.setStageMode('workplane');
      const wpSheet2 = env.host.querySelector('.seam-wp-sheet[data-pane-id="%1"]');
      wpSheet2.dispatchEvent(new env.win.MouseEvent('mousedown', { clientX: 40, clientY: 40, button: 0, bubbles: true }));
      expect(env.doc.body.classList.contains('is-workplane-dragging')).toBe(true);
    } finally {
      session.dispose();
    }
    expect(env.doc.body.classList.contains('is-workplane-dragging')).toBe(false);
  });

  it('mounts .seam-perf-chip[data-perf-pane] in cockpit team worker wing cards when worker.pane_id is set', () => {
    const { doc, host, PerfTelemetry } = createPerfViewEnv();
    const active = makeMockEntry(doc, '%1', 0, 'main');
    const onSelect = vi.fn();
    const onTeamAction = vi.fn();

    renderCockpitView({
      doc,
      host,
      activeEntry: active,
      bgEntries: [],
      teamWorkers: [
        { id: 'w-1', name: 'worker-alpha', pane_id: '%9', status: 'running', worktree_path: '/repo/wt-alpha', summary: 'Running tests' },
        { id: 'w-2', name: 'worker-no-pane', pane_id: '', status: 'idle', worktree_path: '/repo/wt-beta' },
      ],
      pendingGates: [],
      onTeamAction,
      cockpitLayout: 'right',
      getStatus: () => 'working',
      onSelect,
    });

    const alphaCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="w-1"]');
    const betaCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="w-2"]');
    expect(alphaCard).not.toBeNull();
    expect(betaCard).not.toBeNull();

    const alphaMeta = alphaCard.querySelector('.seam-wing-meta.is-perf-only');
    const alphaChip = alphaMeta?.querySelector('.seam-wing-meta-right .seam-perf-chip[data-perf-pane="%9"][data-perf-variant="chip"][data-perf-clickable="1"]');
    expect(alphaMeta).not.toBeNull();
    expect(alphaChip).not.toBeNull();
    expect(alphaChip.hidden).toBe(true);
    expect(betaCard.querySelector('.seam-perf-chip')).toBeNull();

    PerfTelemetry.setSnapshot('local', makeSnapshot({
      '%9': { cpu: 64, memMB: 1536, procs: 4, orphanCount: 0, top: [] },
    }));

    expect(alphaChip.hidden).toBe(false);
    expect(alphaChip.textContent).toContain('64%');
    expect(alphaChip.textContent).toContain('1.5G');

    alphaChip.click();
    expect(doc.querySelector('[data-perf-popover="pane"][data-pane-id="%9"]')).not.toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });
});
